import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  taskPromoteMocks,
  fakeSessionBackend,
  git,
  gitOutput,
  createGitRepo,
  createGitRepoWithRemote,
  connectPat,
  createTaskProject,
  insertTaskRow,
  readTaskRow,
  readSessionRow,
  createSessionId,
  stubResolveBackend,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { spawn as childProcessSpawn } from "node:child_process";
import { tasks, sessions } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { seedHostResponse } from "../helpers/hosts.js";
import { GET, POST, PATCH } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

const { retryPendingReviewPosts } = await import("../../src/services/task-review-post.js");

type TaskValues = Parameters<typeof insertTaskRow>[1];

describe("approve/reject (6.2/#215, promotion added in 6.7/#220)", () => {
  setupTasksRouteTestLifecycle("tasks-approve-reject-route-test");

  async function createProjectAndReviewingTask(app: TestApp) {
    const projectId = await createTaskProject(app, "/tmp/approve-reject", "approve-reject-p");
    return insertTaskRow(app, { projectId, title: "under review", status: "reviewing" });
  }

  const approve = (app: TestApp, id: number, query = "") =>
    POST(app, `/api/tasks/${id}/approve${query}`);
  const reject = (app: TestApp, id: number, payload: object) =>
    POST(app, `/api/tasks/${id}/reject`, payload);
  const taskJson = async (app: TestApp, id: number) => (await GET(app, `/api/tasks/${id}`)).json();

  async function appWithReviewingTask() {
    const app = await buildTestApp();
    return { app, task: await createProjectAndReviewingTask(app) };
  }

  it("POST /api/tasks/:id/approve transitions reviewing -> done and records the promoted PR's url", async () => {
    const { app, task } = await appWithReviewingTask();

    const res = await approve(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "done",
      prUrl: "https://github.com/test-owner/test-repo/pull/1",
    });
    expect(res.json().completedAt).not.toBeNull();
    expect(taskPromoteMocks.promoteTaskToPR).toHaveBeenCalledTimes(1);
  });

  it("POST /api/tasks/:id/approve leaves mergeRequestedAt null when the project's mergeOnApprove is off (default)", async () => {
    const { app, task } = await appWithReviewingTask();

    const res = await approve(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().mergeRequestedAt).toBeNull();
  });

  it("POST /api/tasks/:id/approve sets mergeRequestedAt when the project's mergeOnApprove is on", async () => {
    const { app, task } = await appWithReviewingTask();
    await PATCH(app, `/api/projects/${task.projectId}`, { mergeOnApprove: true });

    const res = await approve(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().mergeRequestedAt).not.toBeNull();
  });

  it("POST /api/tasks/:id/approve leaves the task in reviewing (409, no local write) when promotion fails", async () => {
    const { app, task } = await appWithReviewingTask();
    taskPromoteMocks.promoteTaskToPR.mockResolvedValue({
      ok: false,
      reason: "dirty-tree",
      detail: "Worktree has uncommitted changes",
    });

    const res = await approve(app, task.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("uncommitted changes");

    expect(await taskJson(app, task.id)).toMatchObject({ status: "reviewing", prUrl: null });
  });

  it("POST /api/tasks/:id/approve maps a held workflow change to a 409 with a machine-readable code", async () => {
    const { app, task } = await appWithReviewingTask();
    taskPromoteMocks.promoteTaskToPR.mockResolvedValue({
      ok: false,
      reason: "workflow-approval-required",
      detail:
        "This branch changes .github/workflows/ci.yml — approve the workflow change to push it",
    });

    const res = await approve(app, task.id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      code: "workflow-approval-required",
      message: expect.stringContaining("ci.yml"),
    });
    expect((await taskJson(app, task.id)).status).toBe("reviewing");
  });

  describe("POST /api/tasks/:id/approve-workflow-change", () => {
    const SHA = "a".repeat(40);
    const post = (app: TestApp, id: number, body: unknown) =>
      POST(app, `/api/tasks/${id}/approve-workflow-change`, body as object);

    it("rejects a body whose sha is not a full commit id", async () => {
      const { app, task } = await appWithReviewingTask();
      expect((await post(app, task.id, { sha: "abc" })).statusCode).toBe(400);
      expect((await post(app, task.id, {})).statusCode).toBe(400);
    });

    it("404s for an unknown task", async () => {
      const app = await buildTestApp();
      expect((await post(app, 999999, { sha: SHA })).statusCode).toBe(404);
    });

    it("409s when no workflow change is waiting", async () => {
      const { app, task } = await appWithReviewingTask();
      const res = await post(app, task.id, { sha: SHA });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("No workflow change");
    });

    it("approves the head commit the operator was shown, and refuses once the branch moves", async () => {
      const { app, task } = await appWithReviewingTask();

      const wt = fs.mkdtempSync(path.join(os.tmpdir(), "approve-wf-wt-"));
      git(wt, ["init", "-b", "main"]);
      fs.writeFileSync(path.join(wt, "a.txt"), "a\n");
      git(wt, ["add", "-A"]);
      git(wt, ["commit", "-m", "initial", "--no-verify"]);
      git(wt, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      git(wt, ["checkout", "-b", "mullion/task-wf"]);
      fs.mkdirSync(path.join(wt, ".github", "workflows"), { recursive: true });
      fs.writeFileSync(path.join(wt, ".github", "workflows", "ci.yml"), "name: ci\n");
      git(wt, ["add", "-A"]);
      git(wt, ["commit", "-m", "touch ci", "--no-verify"]);
      const head = gitOutput(wt, ["rev-parse", "HEAD"]).trim();

      app.db
        .update(tasks)
        .set({
          worktreePath: wt,
          workflowChange: JSON.stringify({ sha: head, files: [".github/workflows/ci.yml"] }),
        })
        .where(eq(tasks.id, task.id))
        .run();

      // A sha other than the current head is refused as stale.
      const stale = await post(app, task.id, { sha: SHA });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ code: "workflow-change-stale" });

      const ok = await post(app, task.id, { sha: head });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ ok: true, sha: head });
      const row = await readTaskRow(app, task.id);
      expect(row.workflowApprovedSha).toBe(head);
      expect(row.workflowChange).toBeNull();

      fs.rmSync(wt, { recursive: true, force: true });
    });
  });

  for (const [title, reason, expectedStatus, detail] of [
    [
      "POST /api/tasks/:id/approve maps push-failed to a 502, task stays reviewing",
      "push-failed",
      502,
      "git push exited 128",
    ],
    ...(
      [
        ["no-worktree", 502],
        ["no-token", 400],
        ["no-repo", 502],
        ["pr-create-failed", 502],
        ["remote-not-supported", 501],
      ] as const
    ).map(([reason, status]): [string, string, number, string] => [
      `POST /api/tasks/:id/approve maps promotion reason ${reason} to HTTP ${status}`,
      reason,
      status,
      `stub: ${reason}`,
    ]),
  ] satisfies [string, string, number, string][]) {
    it(title, async () => {
      const { app, task } = await appWithReviewingTask();
      taskPromoteMocks.promoteTaskToPR.mockResolvedValue({ ok: false, reason, detail });

      const res = await approve(app, task.id);
      expect(res.statusCode).toBe(expectedStatus);
      expect((await taskJson(app, task.id)).status).toBe("reviewing");
    });
  }

  it("POST /api/tasks/:id/approve 409s and surfaces the PR url when the task left reviewing between promotion succeeding and the local write", async () => {
    const { app, task } = await appWithReviewingTask();
    taskPromoteMocks.promoteTaskToPR.mockImplementation(async () => {
      // Simulates a concurrent reject landing after promoteTaskToPR
      // already pushed + opened a real PR but before this handler's own
      // guarded UPDATE runs — the documented "PR opened, status write
      // lost the race" case (task-promote.ts's own accepted-gap comment).
      app.db
        .update(tasks)
        .set({ status: "in_progress", failureReason: "concurrent reject" })
        .where(eq(tasks.id, task.id))
        .run();
      return { ok: true, prUrl: "https://github.com/test-owner/test-repo/pull/2", prNumber: 2 };
    });

    const res = await approve(app, task.id);

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("https://github.com/test-owner/test-repo/pull/2");
    expect((await taskJson(app, task.id)).status).toBe("in_progress");
  });

  it("POST /api/tasks/:id/approve 409s on a task not in reviewing", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/not-reviewing", "not-reviewing-p");
    const row = await insertTaskRow(app, { projectId, title: "still backlog", status: "backlog" });

    expect((await approve(app, row.id)).statusCode).toBe(409);
  });

  // The tracking-epic tests below share one setup: a GitHub-linked reviewing
  // task in a project with an acme/<repo> remote, a stubbed PAT, and a spied
  // createComment.
  async function epicTask(
    repo: string,
    token: string,
    name: string,
    values: Omit<TaskValues, "projectId" | "htmlUrl" | "status"> & { issueNumber: number },
    commentUrl = "x",
  ) {
    const cwd = createGitRepoWithRemote("acme", repo);
    const app = await buildTestApp();
    await connectPat(app, token);
    const projectId = await createTaskProject(app, cwd, name);
    const task = await insertTaskRow(app, {
      projectId,
      htmlUrl: `https://github.com/acme/${repo}/issues/${values.issueNumber}`,
      status: "reviewing",
      ...values,
    });
    const githubWrite = await import("../../src/services/github-write.js");
    const createCommentSpy = vi
      .spyOn(githubWrite, "createComment")
      .mockResolvedValue({ id: 1, htmlUrl: commentUrl });
    return { app, task, createCommentSpy };
  }

  // #1020 — advisory-only tracking-epic guard. A tracking epic
  // (subIssueTotal > 0) with outstanding OPEN children (total - completed
  // > 0) used to close silently on Approve, leaving its children still
  // open. The fix warns before closing, but does NOT hard-block — a
  // human who wants to close a deprioritized epic should still be able
  // to (the route returns 409, the UI confirms, and the second call uses
  // ?force=true to bypass the warning).
  it("POST /api/tasks/:id/approve 409s with a tracking-epic warning when the underlying issue is a tracking epic with open sub-issues, and posts a heads-up comment on the issue", async () => {
    const { app, task, createCommentSpy } = await epicTask(
      "widgets-1020-warn",
      "ghp_1020_warn",
      "epic-warn-p",
      { issueNumber: 1020, title: "Big epic", subIssueTotal: 5, subIssueCompleted: 2 },
      "https://github.com/acme/widgets-1020-warn/issues/1020#issuecomment-1",
    );

    const res = await approve(app, task.id);

    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.code).toBe("tracking-epic-with-open-sub-issues");
    expect(body.subIssueStatus).toBe("5 sub-issues, 2 completed, 3 open");
    expect(createCommentSpy).toHaveBeenCalledTimes(1);
    const commentArgs = createCommentSpy.mock.calls[0];
    expect(commentArgs[3]).toBe(1020);
    expect(commentArgs[4]).toMatch(/5 sub-issues/);
    expect(commentArgs[4]).toMatch(/2 completed/);
    expect(commentArgs[4]).toMatch(/3 open/);
    expect(taskPromoteMocks.promoteTaskToPR).not.toHaveBeenCalled();
    // Task stayed in reviewing.
    expect((await taskJson(app, task.id)).status).toBe("reviewing");
  });

  it("POST /api/tasks/:id/approve?force=true proceeds with the close when the human confirms despite the tracking-epic warning", async () => {
    const { app, task, createCommentSpy } = await epicTask(
      "widgets-1020-force",
      "ghp_1020_force",
      "epic-force-p",
      {
        issueNumber: 1021,
        title: "Big epic (force-confirmed)",
        subIssueTotal: 5,
        subIssueCompleted: 2,
      },
    );

    const res = await approve(app, task.id, "?force=true");

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("done");
    expect(taskPromoteMocks.promoteTaskToPR).toHaveBeenCalledTimes(1);
    // No warning comment on the force path — the warning's purpose is to
    // prompt a confirmation, and the human just confirmed. A second
    // comment would just clutter the issue.
    expect(createCommentSpy).not.toHaveBeenCalled();
  });

  for (const [title, slug, values] of [
    [
      "POST /api/tasks/:id/approve does not warn when subIssueTotal is zero (a leaf task)",
      "leaf",
      { issueNumber: 1022, title: "Leaf task", subIssueTotal: 0, subIssueCompleted: 0 },
    ],
    [
      "POST /api/tasks/:id/approve treats null subIssueTotal as 0 (untracked legacy row)",
      "null",
      {
        issueNumber: 1023,
        title: "Legacy task with no sub-issue counts",
        subIssueTotal: null,
        subIssueCompleted: null,
      },
    ],
  ] as const) {
    it(title, async () => {
      const { app, task, createCommentSpy } = await epicTask(
        `widgets-1020-${slug}`,
        `ghp_1020_${slug}`,
        `epic-${slug}-p`,
        values,
      );

      expect((await approve(app, task.id)).statusCode).toBe(200);
      expect(taskPromoteMocks.promoteTaskToPR).toHaveBeenCalledTimes(1);
      expect(createCommentSpy).not.toHaveBeenCalled();
    });
  }

  it("POST /api/tasks/:id/reject transitions reviewing -> in_progress and records feedback", async () => {
    const { app, task } = await appWithReviewingTask();

    const res = await reject(app, task.id, { feedback: "needs another pass" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "in_progress",
      failureReason: "needs another pass",
    });
  });

  it("POST /api/tasks/:id/reject works with no feedback", async () => {
    const { app, task } = await appWithReviewingTask();

    // An empty object, not an entirely absent body — the schema declares
    // a body shape (albeit with no required properties), and Fastify's
    // validator expects some JSON body to validate against when a route
    // declares one, same as every other optional-fields PATCH/POST body
    // in this file.
    const res = await reject(app, task.id, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "in_progress" });
  });

  // Issue #1038 — Reject is the escape hatch a capped, genuinely
  // parked task relies on; it must clear autoReturnCapAnnouncedAt in the
  // same write, or the board would keep claiming "needs a human" on a
  // task a human has, in fact, just acted on.
  it("POST /api/tasks/:id/reject clears a stale cap-announced marker", async () => {
    const app = await buildTestApp();
    const row = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp", "reject-clears-cap-p"),
      title: "capped and announced",
      status: "reviewing",
      autoReturnRounds: 2,
      autoReturnCapAnnouncedAt: new Date(),
      needsHumanReason: "ci-unfixable",
      ciHoldNote: "test-merge — dependency-audit fails on base",
    });

    const res = await reject(app, row.id, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "in_progress",
      autoReturnCapAnnouncedAt: null,
      needsHumanReason: null,
      ciHoldNote: null,
    });
  });

  // Independent review, PR #480 — before this, approve/reject had NO
  // server-side gate at all; only the Tasks panel UI disabled the
  // buttons. A scope failure/misconfiguration client-side (or a direct
  // API call) could push a real GitHub write with Task Master
  // effectively off. Matches claim's own existing 403 test.
  it("403s approve when Task Master is disabled (independent review, PR #480)", async () => {
    process.env.MULLION_TASK_MASTER_ENABLED = "false";
    try {
      const { app, task } = await appWithReviewingTask();

      expect((await approve(app, task.id)).statusCode).toBe(403);
      expect(taskPromoteMocks.promoteTaskToPR).not.toHaveBeenCalled();

      const listed = await GET(app, "/api/tasks");
      const stillReviewing = (listed.json() as { id: number; status: string }[]).find(
        (t) => t.id === task.id,
      );
      expect(stillReviewing?.status).toBe("reviewing");
    } finally {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    }
  });

  it("still resolves a reviewing task via reject when Task Master is disabled — the escape hatch from a stranded reviewing task (Hermes review, PR #480, fourth pass)", async () => {
    process.env.MULLION_TASK_MASTER_ENABLED = "false";
    try {
      const { app, task } = await appWithReviewingTask();

      const res = await reject(app, task.id, { feedback: "needs another pass" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        status: "in_progress",
        failureReason: "needs another pass",
      });
    } finally {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    }
  });

  it("404s for an unknown task on both approve and reject", async () => {
    const app = await buildTestApp();
    const approved = await approve(app, 999999);
    const rejected = await reject(app, 999999, {});
    expect(approved.statusCode).toBe(404);
    expect(rejected.statusCode).toBe(404);
  });

  // A git-repo project whose previous session (running `command`) already
  // exited — the starting point of every local reject-reseed test below.
  async function projectWithExitedSession(name: string, command: string) {
    const app = await buildTestApp();
    const cwd = createGitRepo();
    const projectId = await createTaskProject(app, cwd, name);
    const oldSessionId = await createSessionId(app, { projectId, command });
    app.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, oldSessionId)).run();
    return { app, cwd, projectId, oldSessionId };
  }

  it("POST /api/tasks/:id/reject re-seeds a fresh session in the same worktree when the previous session already exited", async () => {
    const { app, cwd, projectId, oldSessionId } = await projectWithExitedSession(
      "reject-reseed-p",
      "bash",
    );
    const task = await insertTaskRow(app, {
      projectId,
      title: "under review",
      status: "reviewing",
      sessionId: oldSessionId,
      worktreePath: cwd,
      branchName: "main",
      agentCommand: "bash",
    });

    const res = await reject(app, task.id, { feedback: "please fix the tests" });

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("in_progress");
    expect(res.json().sessionId).not.toBe(oldSessionId);
    expect(res.json().sessionId).not.toBeNull();
  });

  it("re-seeds with the worker preamble and the task spec, and never states a stale budget deadline", async () => {
    // Unlike the other reject-reseed tests in this block, this one uses a
    // seed-capable command ("claude", not "bash") specifically so the
    // spawned argv actually carries an initial prompt to inspect —
    // buildRejectPrompt's output was previously asserted nowhere at this
    // call site (routes/tasks.ts), the one place where branchName and
    // worktreePath are two independently-typed strings a future edit
    // could silently swap.
    const { app, cwd, projectId, oldSessionId } = await projectWithExitedSession(
      "reject-reseed-content-p",
      "claude",
    );

    const staleClaimedAt = new Date(Date.now() - 200 * 60_000);
    const task = await insertTaskRow(app, {
      projectId,
      title: "under review",
      body: "the widget explodes",
      status: "reviewing",
      sessionId: oldSessionId,
      worktreePath: cwd,
      branchName: "mullion/task-reject-content",
      agentCommand: "claude",
      claimedAt: staleClaimedAt,
    });

    const res = await reject(app, task.id, { feedback: "please fix the tests" });

    expect(res.statusCode).toBe(200);
    expect(res.json().sessionId).not.toBe(oldSessionId);

    const call = vi
      .mocked(childProcessSpawn)
      .mock.calls.findLast(([command]) => command === "systemd-run");
    const args = call?.[1] as string[];
    const spawnedArg = args[args.length - 1];
    expect(spawnedArg).toContain("as a Mullion Task Master worker");
    expect(spawnedArg).toContain(cwd);
    expect(spawnedArg).toContain("mullion/task-reject-content");
    expect(spawnedArg).toContain("please fix the tests");
    expect(spawnedArg).toContain("the widget explodes");
    // Not resolveTaskMasterConfig(app).budgetMinutes's default (120) —
    // the point is that SOME budget line is present at all, proving
    // claimedAt was reset rather than left stale.
    expect(spawnedArg).toMatch(/Budget: \d+ minutes/);

    const reloaded = await readTaskRow(app, task.id);
    // The regression this test guards: reject moves reviewing ->
    // in_progress, which re-enters the reconciler's budget-enforced pool
    // (task-reconciler.ts measures the deadline from claimedAt). Leaving
    // the original claim time would let the reconciler kill this session
    // using a deadline that predates however long the task already sat
    // in review, while the prompt above claims a fresh window.
    expect(reloaded.claimedAt).not.toBeNull();
    expect(reloaded.claimedAt!.getTime()).toBeGreaterThan(staleClaimedAt.getTime());
  });

  it("POST /api/tasks/:id/reject fails the task explicitly when the re-seed spawn fails (issue #987)", async () => {
    // The re-seed's prompt is now delivered as spawn-time initialPrompt
    // argv, not a separate post-spawn stashSeed call (see task-claim.ts's
    // own doc comment) — there's no longer a "spawn already succeeded,
    // then a follow-up delivery step failed" window to test for a local
    // host. What replaces it: createSessionRecord/spawn itself failing
    // outright means the OLD session is confirmed dead and re-seeding it
    // failed too — leaving the task at "in_progress" would strand it
    // forever (issue #987), so this now fails the task explicitly instead,
    // 200ing with the OLD (unreseeded) sessionId left in place as an
    // honest record of which session actually ran.
    //
    // The initial (source) session must actually spawn for real — only
    // installed AFTER it exists does the mock start failing `spawn`, or
    // it would break session creation itself, not just the re-seed.
    const { app, cwd, projectId, oldSessionId } = await projectWithExitedSession(
      "reject-spawn-fail-p",
      "claude",
    );
    await stubResolveBackend({ spawn: () => Promise.reject(new Error("host unreachable")) });

    const task = await insertTaskRow(app, {
      projectId,
      title: "under review",
      status: "reviewing",
      sessionId: oldSessionId,
      worktreePath: cwd,
      branchName: "main",
      agentCommand: "claude",
    });

    const res = await reject(app, task.id, { feedback: "please fix the tests" });

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("failed");
    expect(res.json().failureReason).toBe("re-seed spawn failed after reject");
    expect((await readTaskRow(app, task.id)).resumeSeedPrompt).toBeNull();
    // Re-seed spawn failed — the OLD sessionId is left in place, not
    // silently nulled or 500ing the whole reject request.
    expect(res.json().sessionId).toBe(oldSessionId);
  });

  // Independent post-Hermes review, PR #538 — the reject-flow re-seed
  // shares the exact version-skew risk claimTask/retryTask already cover
  // (test/services/task-claim.test.ts): a remote agent build too old to
  // know about `initialPrompt` silently strips it, so `seedDelivered`
  // must not be trusted as `true` just because the resolved agent's
  // adapter supports it locally.
  it("does not trust seedDelivered:true for a remote host that never confirms the re-seed prompt was applied (version skew)", async () => {
    const sessionBackendModule = await import("../../src/services/session-backend.js");
    // Every other member is fakeSessionBackend's inert default.
    const fakeBackend = fakeSessionBackend({
      acknowledgeAttention: vi.fn().mockResolvedValue(true),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);

    const app = await buildTestApp();
    const warnSpy = vi.spyOn(app.log, "warn");

    const host = await seedHostResponse(app, {
      name: "Remote",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = host.json().id as string;
    const project = await POST(app, "/api/projects", {
      allowDuplicate: true,
      name: "reject-skew-p",
      cwd: "/remote/project",
      hostId,
    });
    const projectId = project.json().id;

    // A real (FK-valid) but non-"active" prior session — reseedIfSessionExited
    // only checks its status, never spawns through it directly.
    const [oldSession] = app.db
      .insert(sessions)
      .values({ projectId, command: "claude", status: "exited" })
      .returning()
      .all();

    const task = await insertTaskRow(app, {
      projectId,
      title: "under review",
      status: "reviewing",
      sessionId: oldSession.id,
      worktreePath: "/remote/project/.mullion-worktrees/mullion-task-x",
      branchName: "mullion/task-x",
      agentCommand: "claude",
    });

    const res = await reject(app, task.id, { feedback: "please fix the tests" });

    expect(res.statusCode).toBe(200);
    expect(res.json().sessionId).not.toBeNull();
    // command "claude" is seed-capable — a naive seedDelivered:seedCapable
    // would have reported true here despite the remote host never
    // confirming it applied the prompt.
    expect(res.json().seedDelivered).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: task.id, hostId }),
      expect.stringContaining("possible version skew"),
    );
  });

  it("POST /api/tasks/:id/approve cleans up the worktree once promotion succeeds (6.8/#283), but not when it fails", async () => {
    const removeWorktreeIfCleanMock = vi.fn().mockResolvedValue({ removed: true });
    await stubResolveBackend({ removeWorktreeIfClean: removeWorktreeIfCleanMock });

    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/approve-cleanup", "approve-cleanup-p");
    const reviewing = (n: number, title: string) =>
      insertTaskRow(app, {
        projectId,
        title,
        status: "reviewing",
        worktreePath: `/tmp/approve-cleanup/.mullion-worktrees/mullion-task-${n}`,
        branchName: `mullion/task-${n}`,
      });
    const task = await reviewing(1, "under review");

    expect((await approve(app, task.id)).statusCode).toBe(200);
    expect(removeWorktreeIfCleanMock).toHaveBeenCalledWith(
      "/tmp/approve-cleanup/.mullion-worktrees/mullion-task-1",
      "/tmp/approve-cleanup",
    );

    removeWorktreeIfCleanMock.mockClear();
    taskPromoteMocks.promoteTaskToPR.mockResolvedValueOnce({
      ok: false,
      reason: "dirty-tree",
      detail: "x",
    });
    const task2 = await reviewing(2, "under review 2");
    expect((await approve(app, task2.id)).statusCode).toBe(409);
    expect(removeWorktreeIfCleanMock).not.toHaveBeenCalled();
  });
});

// The describes below were folded in from tasks-give-up/-merge/
// -reject-rebase-reset.test.ts (#3734); each keeps its own lifecycle.

describe("POST /api/tasks/:id/give-up (#483)", () => {
  setupTasksRouteTestLifecycle("tasks-give-up-route-test");

  async function createProjectAndReviewingTask(app: TestApp) {
    const projectId = await createTaskProject(app, "/tmp/give-up", "give-up-p");
    return insertTaskRow(app, { projectId, title: "under review", status: "reviewing" });
  }

  const giveUp = (app: TestApp, id: number, payload: object = {}) =>
    POST(app, `/api/tasks/${id}/give-up`, payload);

  it("transitions reviewing -> failed and records a default reason", async () => {
    const app = await buildTestApp();
    const task = await createProjectAndReviewingTask(app);

    const res = await giveUp(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "failed",
      failureReason: "given up during review",
    });
    expect(res.json().completedAt).not.toBeNull();
  });

  it("records a custom reason when given", async () => {
    const app = await buildTestApp();
    const task = await createProjectAndReviewingTask(app);

    const res = await giveUp(app, task.id, { reason: "not the right approach" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "failed",
      failureReason: "not the right approach",
    });
  });

  it("409s a task not in reviewing", async () => {
    const app = await buildTestApp();
    const row = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp/give-up-2", "give-up-not-reviewing-p"),
      title: "still backlog",
      status: "backlog",
    });

    expect((await giveUp(app, row.id)).statusCode).toBe(409);
  });

  it("still works when Task Master is disabled — the same escape hatch reject already is", async () => {
    process.env.MULLION_TASK_MASTER_ENABLED = "false";
    try {
      const app = await buildTestApp();
      const task = await createProjectAndReviewingTask(app);

      const res = await giveUp(app, task.id);
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("failed");
    } finally {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    }
  });

  it("calls cleanupTaskWorktree — leaving reviewing for a terminal state, same as approve", async () => {
    const removeWorktreeIfCleanMock = vi.fn().mockResolvedValue({ removed: true });
    await stubResolveBackend({ removeWorktreeIfClean: removeWorktreeIfCleanMock });

    const app = await buildTestApp();
    const task = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp/give-up-cleanup", "give-up-cleanup-p"),
      title: "under review",
      status: "reviewing",
      worktreePath: "/tmp/give-up-cleanup/.mullion-worktrees/mullion-task-1",
      branchName: "mullion/task-1",
    });

    expect((await giveUp(app, task.id)).statusCode).toBe(200);
    expect(removeWorktreeIfCleanMock).toHaveBeenCalledWith(
      "/tmp/give-up-cleanup/.mullion-worktrees/mullion-task-1",
      "/tmp/give-up-cleanup",
    );
  });

  // #772 — nothing terminated a task's sessions on give-up either; both
  // lingered indefinitely once the task reached "failed".
  it("kills both the worker and review sessions on give-up", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/give-up-sessions", "give-up-sessions-p");
    const worker = await createSessionId(app, { projectId, command: "bash" });
    const reviewer = await createSessionId(app, { projectId, command: "bash" });
    const task = await insertTaskRow(app, {
      projectId,
      title: "under review",
      status: "reviewing",
      sessionId: worker,
      reviewSessionId: reviewer,
    });

    expect((await giveUp(app, task.id)).statusCode).toBe(200);

    expect((await readSessionRow(app, worker)).status).toBe("killed");
    expect((await readSessionRow(app, reviewer)).status).toBe("killed");
  });
});

// #2750 — a human Reject resets the auto-rebase budget, so a worker that
// failed to rebase can be followed by a fresh auto-rebase.
describe("POST /api/tasks/:id/reject — rebase budget", () => {
  setupTasksRouteTestLifecycle("tasks-reject-rebase-reset-route-test");

  it("resets rebaseAttempts and clears a merge-tied needs-a-human reason", async () => {
    const app = await buildTestApp();
    const row = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp", "reject-rebase-p"),
      title: "rebase budget spent",
      status: "reviewing",
      rebaseAttempts: 2,
      mergeError: "Conflicts with main — auto-rebase gave up after 2 attempt(s)",
      needsHumanReason: "rebase-exhausted",
    });

    const res = await POST(app, `/api/tasks/${row.id}/reject`, {});

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "in_progress",
      rebaseAttempts: 0,
      needsHumanReason: null,
    });
  });

  it("leaves a failed review-post marker for the sweep, which drops it once the task is in_progress", async () => {
    const app = await buildTestApp();
    const row = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp", "reject-marker-p"),
      title: "post failed",
      status: "reviewing",
      reviewPostPending: "review-post-failed",
      needsHumanReason: "review-post-failed",
    });

    const res = await POST(app, `/api/tasks/${row.id}/reject`, {});

    expect(res.statusCode).toBe(200);
    const read = () => readTaskRow(app, row.id);
    // The route owns the status and the reason; the marker is the sweep's to drop.
    expect((await read()).status).toBe("in_progress");
    expect((await read()).needsHumanReason).toBeNull();
    expect((await read()).reviewPostPending).toBe("review-post-failed");
    await retryPendingReviewPosts(app, () => {});
    expect((await read()).reviewPostPending).toBeNull();
  });
});

describe("POST /api/tasks/:id/merge", () => {
  setupTasksRouteTestLifecycle("tasks-merge-route-test");

  async function createDoneTaskWithPR(app: TestApp, prNumber: number | null = 1) {
    return insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp", `merge-endpoint-p-${Math.random()}`),
      title: "done task",
      status: "done",
      completedAt: new Date(),
      prNumber,
      prUrl: prNumber !== null ? `https://github.com/o/r/pull/${prNumber}` : null,
    });
  }

  const merge = (app: TestApp, id: number) => POST(app, `/api/tasks/${id}/merge`);

  it("sets mergeRequestedAt and clears mergeError for a done task with a linked PR", async () => {
    const app = await buildTestApp();
    const task = await createDoneTaskWithPR(app);
    app.db
      .update(tasks)
      .set({ mergeError: "stale error from a prior attempt" })
      .where(eq(tasks.id, task.id))
      .run();

    const res = await merge(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().mergeRequestedAt).not.toBeNull();
    expect(res.json().mergeError).toBeNull();
  });

  it("409s for a task not in status 'done'", async () => {
    const app = await buildTestApp();
    const row = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp", "merge-endpoint-not-done"),
      title: "still reviewing",
      status: "reviewing",
    });

    expect((await merge(app, row.id)).statusCode).toBe(409);
  });

  it("409s for a done task with no linked pull request", async () => {
    const app = await buildTestApp();
    const task = await createDoneTaskWithPR(app, null);

    expect((await merge(app, task.id)).statusCode).toBe(409);
  });

  it("404s for a task that doesn't exist", async () => {
    const app = await buildTestApp();
    expect((await merge(app, 999999)).statusCode).toBe(404);
  });

  it("403s while Task Master is disabled", async () => {
    const app = await buildTestApp();
    try {
      const task = await createDoneTaskWithPR(app);
      await PATCH(app, "/api/settings", { taskMaster: { enabled: "off" } });

      expect((await merge(app, task.id)).statusCode).toBe(403);
    } finally {
      await PATCH(app, "/api/settings", { taskMaster: { enabled: "inherit" } });
    }
  });
});
