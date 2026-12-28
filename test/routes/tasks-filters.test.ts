import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  setupTasksRouteTestLifecycle,
  createTaskProject,
} from "../helpers/tasks-routes-harness.js";
import { tasks, sessions } from "../../src/db/schema.js";
import { INCONCLUSIVE_REVIEW_REARM_GRACE_MS } from "../../src/services/task-late-findings.js";
import { GET, PATCH, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

type App = Awaited<ReturnType<typeof buildTestApp>>;
type TaskInsert = typeof tasks.$inferInsert;

const insertTask = (app: App, values: TaskInsert) =>
  app.db.insert(tasks).values(values).returning().all()[0];
const getTask = (app: App, id: number) => GET(app, `/api/tasks/${id}`);
async function listedApprovalState(app: App, taskId: number) {
  const list = await GET(app, "/api/tasks");
  return list.json().find((t: { id: number }) => t.id === taskId).approvalState;
}

describe("GET /api/tasks filters (6.2/#215)", () => {
  setupTasksRouteTestLifecycle("tasks-filters-route-test");

  it("filters by status", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/filter-status", "filter-status-p");
    app.db.insert(tasks).values({ projectId, title: "a", status: "backlog" }).run();
    app.db.insert(tasks).values({ projectId, title: "b", status: "ready" }).run();

    const res = await GET(app, "/api/tasks?status=ready");
    expect(res.statusCode).toBe(200);
    const rows = res.json() as { projectId: number; status: string }[];
    expect(rows.filter((t) => t.projectId === projectId)).toHaveLength(1);
    expect(rows.every((t) => t.status === "ready")).toBe(true);
  });

  it("filters by projectId", async () => {
    const app = await buildTestApp();
    const projectA = await createTaskProject(app, "/tmp/filter-project-a", "filter-project-a");
    const projectB = await createTaskProject(app, "/tmp/filter-project-b", "filter-project-b");
    app.db.insert(tasks).values({ projectId: projectA, title: "a" }).run();
    app.db.insert(tasks).values({ projectId: projectB, title: "b" }).run();

    const res = await GET(app, `/api/tasks?projectId=${projectA}`);
    expect(res.statusCode).toBe(200);
    const rows = res.json() as { projectId: number; title: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ projectId: projectA, title: "a" });
  });

  it("400s on an invalid status filter value", async () => {
    const app = await buildTestApp();
    const res = await GET(app, "/api/tasks?status=not-a-status");
    expect(res.statusCode).toBe(400);
  });

  it("GET /api/tasks/:id returns a single task", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/get-one", "get-one-p");
    const created = await POST(app, "/api/tasks", { projectId: projectId, title: "single" });

    const res = await GET(app, `/api/tasks/${created.json().id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ title: "single" });
  });

  it("lists an archived task without its review text, which GET /api/tasks/:id has", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/slim-list", "slim-list-p");
    const values = { projectId, title: "a", reviewFindings: "text" };
    const open = insertTask(app, values);
    const archived = insertTask(app, { ...values, archivedAt: new Date() });

    const rows = (await GET(app, `/api/tasks?projectId=${projectId}`)).json();
    const listed = Object.fromEntries(
      rows.map((t: { id: number; reviewFindings: string | null }) => [t.id, t.reviewFindings]),
    );
    expect(listed).toEqual({ [open.id]: "text", [archived.id]: null });
    expect((await getTask(app, archived.id)).json().reviewFindings).toBe("text");
  });

  it("GET /api/tasks/:id 404s for an unknown id", async () => {
    const app = await buildTestApp();
    const res = await GET(app, "/api/tasks/999999");
    expect(res.statusCode).toBe(404);
  });

  // Hermes review, PR #818 — TASK_ROW_COLUMNS (this file) previously
  // omitted mergeRequestedAt/mergeError/releaseRequestedAt/releaseError
  // entirely, so both GET routes silently dropped them from the response
  // even though the reconciler writes and TaskDetail.tsx reads all four.
  // `undefined !== null` reads as true, so the frontend's pending hint
  // rendered unconditionally and a real error could never surface — a
  // regression that shipped invisibly because every test asserting these
  // fields exercised a POST action's own `.returning()` response, never
  // the GET read path. Covers both GET /api/tasks and GET /api/tasks/:id
  // so a future TASK_ROW_COLUMNS edit can't silently drop them again.
  it("GET /api/tasks and GET /api/tasks/:id include mergeRequestedAt/mergeError/releaseRequestedAt/releaseError", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/row-columns", "row-columns-p");
    const row = insertTask(app, {
      projectId: projectId,
      title: "row-columns",
      status: "done",
      mergeRequestedAt: new Date(),
      mergeError: "conflicts with main",
      releaseRequestedAt: new Date(),
      releaseError: "no open release-please PR yet",
    });

    const listRes = await GET(app, "/api/tasks");
    const listed = (
      listRes.json() as Array<{
        id: number;
        mergeRequestedAt: string | null;
        releaseRequestedAt: string | null;
      }>
    ).find((t) => t.id === row.id);
    expect(listed).toMatchObject({
      mergeError: "conflicts with main",
      releaseError: "no open release-please PR yet",
    });
    expect(listed?.mergeRequestedAt).not.toBeNull();
    expect(listed?.releaseRequestedAt).not.toBeNull();

    const detailRes = await getTask(app, row.id);
    expect(detailRes.json()).toMatchObject({
      mergeError: "conflicts with main",
      releaseError: "no open release-please PR yet",
    });
  });

  // #761 — prTitle was written by task-reconciler.ts and read by
  // task-promote.ts, but never added to TASK_ROW_COLUMNS, the exact
  // silent-drop this suite's own comment above records biting #816/#818.
  // Deliberately reads the GET path, not a POST/insert's own row, since
  // TASK_ROW_COLUMNS is what a `.returning()` bypasses entirely.
  it("GET /api/tasks and GET /api/tasks/:id include prTitle", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/pr-title-columns", "pr-title-p");
    const row = insertTask(app, {
      projectId: projectId,
      title: "pr-title-columns",
      status: "reviewing",
      prTitle: "fix(tasks): stop it exploding on Tuesdays",
    });

    const listRes = await GET(app, "/api/tasks");
    const listed = (listRes.json() as Array<{ id: number }>).find((t) => t.id === row.id);
    expect(listed).toMatchObject({ prTitle: "fix(tasks): stop it exploding on Tuesdays" });

    const detailRes = await getTask(app, row.id);
    expect(detailRes.json()).toMatchObject({
      prTitle: "fix(tasks): stop it exploding on Tuesdays",
    });
  });

  it("GET /api/tasks and GET /api/tasks/:id include a running task's workerHostId", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/worker-host-column", "worker-host-p");
    const running = insertTask(app, {
      projectId,
      title: "running",
      status: "in_progress",
      workerHostId: "local",
    });
    const ready = insertTask(app, { projectId, title: "ready", status: "ready" });

    const listed = (await GET(app, `/api/tasks?projectId=${projectId}`)).json() as Array<{
      id: number;
      workerHostId: string | null;
    }>;
    expect(listed.find((t) => t.id === running.id)?.workerHostId).toBe("local");
    expect(listed.find((t) => t.id === ready.id)?.workerHostId).toBeNull();
    expect((await getTask(app, running.id)).json()).toMatchObject({ workerHostId: "local" });
  });

  // #2234 — withApprovalState (routes/tasks.ts): an approving verdict whose
  // findings are ingested, waiting on a human (or on the auto-approve sweep).
  describe("approvalState", () => {
    async function seed(opts: {
      autoApprove: boolean;
      status?: "reviewing" | "in_progress";
      verdict: string | null;
      ingested: boolean;
      withReviewSession?: boolean;
      prNumber?: number | null;
      taskMasterEnabled?: boolean;
      rebaseStartedAt?: Date;
      // The spawn pass only starts a reviewer for a task with a worktree and
      // a resolvable review agent; reviewPhase promises nothing otherwise.
      worktreePath?: string | null;
      reviewAgent?: string | null;
      reviewRunId?: string | null;
      lastReviewUnfinished?: boolean;
    }) {
      // resolveTaskMasterConfig reads the env at request time; the describe
      // block's default is on (top-level beforeAll), so restore it after.
      if (opts.taskMasterEnabled === false) process.env.MULLION_TASK_MASTER_ENABLED = "false";
      const app = await buildTestApp();
      const projectId = await createTaskProject(app, "/tmp/approval-state", "approval-state");
      await PATCH(app, `/api/projects/${projectId}`, { autoApprove: opts.autoApprove });
      const [session] = app.db
        .insert(sessions)
        .values({ projectId, command: "claude", status: "exited" })
        .returning()
        .all();
      const withReview = opts.withReviewSession !== false;
      const row = insertTask(app, {
        projectId,
        title: "t",
        status: opts.status ?? "reviewing",
        reviewSessionId: withReview ? session.id : null,
        reviewFindingsIngestedSessionId: opts.ingested && withReview ? session.id : null,
        lastReviewVerdict: opts.verdict,
        prNumber: opts.prNumber === undefined ? 12 : opts.prNumber,
        rebaseStartedAt: opts.rebaseStartedAt ?? null,
        rebaseAttempts: opts.rebaseStartedAt ? 1 : 0,
        worktreePath: opts.worktreePath === undefined ? "/tmp/wt-x" : opts.worktreePath,
        reviewAgent: opts.reviewAgent === undefined ? "claude" : opts.reviewAgent,
        reviewRunId: opts.reviewRunId ?? null,
        lastReviewUnfinished: opts.lastReviewUnfinished ?? null,
      });
      return { app, taskId: row.id };
    }

    it.each([
      ["unsent:1:r0:x0", true],
      ["run_abc", false],
      [null, false],
    ])("derives reviewRunUnsent from run id %s (UI never reads the marker)", async (id, want) => {
      const { app, taskId } = await seed({
        autoApprove: false,
        verdict: null,
        ingested: false,
        withReviewSession: false,
        reviewRunId: id,
      });
      const res = await getTask(app, taskId);
      expect(res.json().reviewRunUnsent).toBe(want);
    });

    it("reports reviewPhase=rebasing with a re-review time after an auto-rebase cleared the review", async () => {
      // the timestamp column stores whole seconds
      const started = new Date(Math.floor((Date.now() - 5 * 60_000) / 1000) * 1000);
      const { app, taskId } = await seed({
        autoApprove: true,
        verdict: "approved",
        ingested: false,
        withReviewSession: false,
        rebaseStartedAt: started,
      });
      const res = await getTask(app, taskId);
      const body = res.json();
      expect(body.approvalState).toBeNull();
      expect(body.reviewPhase).toBe("rebasing");
      expect(body.reReviewAt).toBe(started.getTime() + 30 * 60_000);
      expect(body.rebaseAttempts).toBe(1);
      // rebaseStartedAt stays in the payload (the PR sidebar reads it); the
      // reviewer-resolution input does not.
      expect(body.rebaseStartedAt).toBe(started.toISOString());
      expect(body).not.toHaveProperty("projectDefaultReviewAgent");
    });

    it("reports no-reviewer when no review agent resolves, and nothing when Task Master is off", async () => {
      const noReviewer = await seed({
        autoApprove: true,
        verdict: null,
        ingested: false,
        withReviewSession: false,
        reviewAgent: "none",
      });
      const res = await getTask(noReviewer.app, noReviewer.taskId);
      expect(res.json()).toMatchObject({ reviewPhase: "no-reviewer", reReviewAt: null });
      await noReviewer.app.close();

      try {
        const off = await seed({
          autoApprove: true,
          verdict: null,
          ingested: false,
          withReviewSession: false,
          taskMasterEnabled: false,
        });
        const offRes = await getTask(off.app, off.taskId);
        expect(offRes.json().reviewPhase).toBeNull();
      } finally {
        process.env.MULLION_TASK_MASTER_ENABLED = "true";
      }
    });

    it("reports reviewPhase=awaiting-review for a reviewing task with no reviewer and no rebase", async () => {
      const { app, taskId } = await seed({
        autoApprove: true,
        verdict: null,
        ingested: false,
        withReviewSession: false,
      });
      const res = await getTask(app, taskId);
      expect(res.json()).toMatchObject({ reviewPhase: "awaiting-review", reReviewAt: null });
    });

    it("is awaiting-human for an ingested approving verdict on a manual-approve project", async () => {
      const { app, taskId } = await seed({
        autoApprove: false,
        verdict: "approved-with-suggestions",
        ingested: true,
      });
      const res = await getTask(app, taskId);
      expect(res.json().approvalState).toBe("awaiting-human");
      expect(res.json()).not.toHaveProperty("projectAutoApprove");
      expect(await listedApprovalState(app, taskId)).toBe("awaiting-human");
    });

    it("is auto-pending when the project auto-approves", async () => {
      const { app, taskId } = await seed({
        autoApprove: true,
        verdict: "approved",
        ingested: true,
      });
      const res = await getTask(app, taskId);
      expect(res.json().approvalState).toBe("auto-pending");
      expect(res.json()).not.toHaveProperty("lastReviewUnfinished");
    });

    it("is awaiting-human, not auto-pending, when the approving review did not finish (#3348)", async () => {
      const { app, taskId } = await seed({
        autoApprove: true,
        verdict: "approved",
        ingested: true,
        lastReviewUnfinished: true,
      });
      const res = await getTask(app, taskId);
      expect(res.json().approvalState).toBe("awaiting-human");
      expect(res.json()).not.toHaveProperty("lastReviewUnfinished");
      expect(res.json()).not.toHaveProperty("projectAutoApprove");
      expect(await listedApprovalState(app, taskId)).toBe("awaiting-human");
    });

    it("is awaiting-human, not auto-pending, when the sweep can't act: no PR yet", async () => {
      const { app, taskId } = await seed({
        autoApprove: true,
        verdict: "approved",
        ingested: true,
        prNumber: null,
      });
      const res = await getTask(app, taskId);
      expect(res.json().approvalState).toBe("awaiting-human");
    });

    it("is awaiting-human, not auto-pending, when Task Master is off", async () => {
      try {
        const { app, taskId } = await seed({
          autoApprove: true,
          verdict: "approved",
          ingested: true,
          taskMasterEnabled: false,
        });
        const res = await getTask(app, taskId);
        expect(res.json().approvalState).toBe("awaiting-human");
        expect(await listedApprovalState(app, taskId)).toBe("awaiting-human");
      } finally {
        process.env.MULLION_TASK_MASTER_ENABLED = "true";
      }
    });

    it("PATCH returns the same derived shape as GET", async () => {
      const { app, taskId } = await seed({
        autoApprove: false,
        verdict: "approved",
        ingested: true,
      });
      const res = await PATCH(app, `/api/tasks/${taskId}`, { boardOrder: 3 });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ approvalState: "awaiting-human", boardOrder: 3 });
      expect(res.json()).not.toHaveProperty("projectAutoApprove");
    });

    it.each([
      ["changes-requested", true, "reviewing", true],
      [null, true, "reviewing", true],
      ["approved", false, "reviewing", true],
      ["approved", true, "in_progress", true],
      ["approved", true, "reviewing", false],
    ] as const)(
      "is null for verdict=%s ingested=%s status=%s reviewSession=%s",
      async (verdict, ingested, status, withReviewSession) => {
        const { app, taskId } = await seed({
          autoApprove: false,
          verdict,
          ingested,
          status,
          withReviewSession,
        });
        const res = await getTask(app, taskId);
        expect(res.json().approvalState).toBeNull();
      },
    );
  });

  // withPrTitleFallback (routes/tasks.ts) — the actual "should a human
  // look at this" signal, deliberately NOT the same as `prTitle === null`
  // (see that function's own doc comment): only true when the project
  // wants Conventional Commits titles, a PR exists, and the title that
  // would actually be used isn't Conventional-Commits-shaped.
  describe("prTitleFallback", () => {
    const UNCONVENTIONAL = "[T2-7b] OTG: fail stage on BLAKE3 mismatch";
    const PR_URL = "https://github.com/o/r/pull/1";
    for (const c of [
      {
        title: "is true when the flag is on, a PR is open, and neither title is conventional",
        ...{ cwd: "pr-title-fallback-true", flag: true, taskTitle: UNCONVENTIONAL },
        ...{ status: "reviewing", prUrl: PR_URL, prTitle: null, want: true },
      },
      {
        title: "is false when the issue title is already conventional, even with prTitle null",
        ...{ cwd: "pr-title-fallback-issue-ok", flag: true },
        taskTitle: "fix(tasks): stop it exploding on Tuesdays",
        ...{ status: "reviewing", prUrl: PR_URL, prTitle: null, want: false },
      },
      {
        title: "is false when the worker supplied a usable prTitle",
        ...{ cwd: "pr-title-fallback-worker-ok", flag: true, taskTitle: UNCONVENTIONAL },
        ...{ status: "reviewing", prUrl: PR_URL, want: false },
        prTitle: "fix(sync): fail the stage on a BLAKE3 mismatch",
      },
      {
        title: "is false when the project has the flag off",
        ...{ cwd: "pr-title-fallback-flag-off", flag: false, taskTitle: UNCONVENTIONAL },
        ...{ status: "reviewing", prUrl: PR_URL, prTitle: null, want: false },
      },
      {
        title: "is false when no PR has been opened yet",
        ...{ cwd: "pr-title-fallback-no-pr", flag: true, taskTitle: UNCONVENTIONAL },
        ...{ status: "in_progress", prUrl: null, prTitle: null, want: false },
      },
    ] as const) {
      it(c.title, async () => {
        const app = await buildTestApp();
        const projectId = await createTaskProject(app, `/tmp/${c.cwd}`, c.cwd);
        await PATCH(app, `/api/projects/${projectId}`, { conventionalCommitTitles: c.flag });
        const { status, prUrl, prTitle } = c;
        const row = insertTask(app, { projectId, title: c.taskTitle, status, prUrl, prTitle });

        const res = await getTask(app, row.id);
        expect(res.json()).toMatchObject({ prTitleFallback: c.want });
      });
    }
  });

  describe("inconclusiveRetryAt", () => {
    it("returns lastReviewVerdictAt + grace for a first inconclusive run and null for an approved task", async () => {
      const app = await buildTestApp();
      const projectId = await createTaskProject(app, "/tmp/inconclusive-retry", "inc-retry-p");
      const verdictAt = new Date("2026-12-21T01:00:00.000Z");
      const inconclusive = insertTask(app, {
        projectId,
        title: "inconclusive run",
        status: "reviewing",
        reviewRunId: "run_inc",
        reviewRunIngestedId: "run_inc",
        lastReviewVerdict: "inconclusive",
        lastReviewVerdictAt: verdictAt,
        inconclusiveReviewRearmCount: 0,
        autoReturnRounds: 0,
      });
      const approved = insertTask(app, {
        projectId,
        title: "approved run",
        status: "reviewing",
        reviewRunId: "run_ok",
        reviewRunIngestedId: "run_ok",
        lastReviewVerdict: "clean",
        lastReviewVerdictAt: verdictAt,
      });

      const list = (await GET(app, "/api/tasks")).json() as Array<{
        id: number;
        inconclusiveRetryAt: string | null;
      }>;
      const expected = new Date(
        verdictAt.getTime() + INCONCLUSIVE_REVIEW_REARM_GRACE_MS,
      ).toISOString();
      expect(list.find((t) => t.id === inconclusive.id)?.inconclusiveRetryAt).toBe(expected);
      expect(list.find((t) => t.id === approved.id)?.inconclusiveRetryAt).toBeNull();
    });
  });
});
