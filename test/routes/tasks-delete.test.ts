import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  git,
  gitOutput,
  createGitRepo,
  createGitRepoWithRemote,
  connectPat,
  createTaskProject as createProject,
  insertTaskRow,
  taskListed,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import fs from "node:fs";
import { deriveWorktreePath } from "../../src/services/git-worktree.js";
import { tasks } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { DELETE } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

describe("local task DELETE (#729, #1014, #746)", () => {
  setupTasksRouteTestLifecycle("tasks-delete-route-test");

  const del = (app: TestApp, id: number, query = "") => DELETE(app, `/api/tasks/${id}${query}`);

  function createTaskWorktree(cwd: string, branchName: string): string {
    const worktreePath = deriveWorktreePath(cwd, branchName);
    git(cwd, ["worktree", "add", "-b", branchName, worktreePath]);
    return worktreePath;
  }

  // A git repo on an acme/<repo> remote (with a real task worktree on
  // `branchName` when given), an app, and a stubbed PAT when `token` is given
  // — the GitHub-linked setup most tests below start from.
  async function linkedApp(repo: string, token?: string, branchName?: string) {
    const cwd = createGitRepoWithRemote("acme", repo);
    const worktreePath = branchName ? createTaskWorktree(cwd, branchName) : "";
    const app = await buildTestApp();
    if (token) await connectPat(app, token);
    const githubWrite = await import("../../src/services/github-write.js");
    return { cwd, app, githubWrite, worktreePath };
  }

  type GithubWrite = Awaited<ReturnType<typeof linkedApp>>["githubWrite"];
  const issueState = (githubWrite: GithubWrite, state: "open" | "closed", labels: string[]) =>
    vi
      .spyOn(githubWrite, "getIssueState")
      .mockResolvedValue({ state, labels, isPullRequest: false });

  describe("DELETE of a failed GitHub-linked task (#729)", () => {
    async function createLinkedFailedTask(app: TestApp, cwd: string, issueNumber: number) {
      return insertTaskRow(app, {
        projectId: await createProject(app, cwd),
        issueNumber,
        title: "label-lost",
        htmlUrl: `https://github.com/acme/widgets-729/issues/${issueNumber}`,
        status: "failed",
        failureReason: "GitHub issue lost its tracking label",
      });
    }

    for (const [title, token, state, labels, issueNumber, status] of [
      [
        "deletes once the linked issue is confirmed closed",
        "closed",
        "closed",
        "mullion-task",
        601,
        204,
      ],
      [
        "deletes once the linked issue is confirmed open but unlabeled",
        "unlabeled",
        "open",
        "bug",
        602,
        204,
      ],
      [
        "refuses when the linked issue is still open and labeled",
        "still_tracked",
        "open",
        "mullion-task",
        603,
        409,
      ],
    ] as const) {
      it(title, async () => {
        const { cwd, app, githubWrite } = await linkedApp("widgets-729", `ghp_delete_${token}`);
        issueState(githubWrite, state, [labels]);

        const row = await createLinkedFailedTask(app, cwd, issueNumber);
        expect((await del(app, row.id)).statusCode).toBe(status);

        expect(await taskListed(app, row.id)).toBe(status === 409);
      });
    }

    // #729 (Hermes review) — the earlier version of this fix gated only on
    // `status === "failed"`, which also admitted a task that WAS claimed:
    // real worktree/branch behind it, Retry-recoverable, and its issue can
    // independently end up closed/unlabeled later (at promote time, a
    // maintainer tidying labels, ...). Deleting that row would silently
    // discard recoverable work — there's no cascade that cleans up
    // `worktreePath`/`branchName` on a task delete. `branchName !== null`
    // refuses it outright, before any GitHub call, regardless of what the
    // linked issue's current state is (this test's own mocked
    // getIssueState says "closed" and the delete must still be refused).
    it("refuses a claimed-then-failed task with a preserved branch, even if its issue is untrackable", async () => {
      const { cwd, app, githubWrite } = await linkedApp("widgets-729-branch", "ghp_delete_branch");
      const getIssueStateSpy = issueState(githubWrite, "closed", []);

      const row = await insertTaskRow(app, {
        projectId: await createProject(app, cwd),
        issueNumber: 605,
        title: "claimed then died",
        htmlUrl: "https://github.com/acme/widgets-729-branch/issues/605",
        status: "failed",
        failureReason: "session exited unexpectedly",
        worktreePath: `${cwd}/.mullion-worktrees/mullion-task-605`,
        branchName: "mullion/task-605",
      });

      expect((await del(app, row.id)).statusCode).toBe(409);
      expect(getIssueStateSpy).not.toHaveBeenCalled();

      expect(await taskListed(app, row.id)).toBe(true);
    });

    it("refuses a cancelled task that kept a preserved branch", async () => {
      const { cwd, app } = await linkedApp("widgets-729-cancelled", "ghp_delete_cancelled");
      const row = await insertTaskRow(app, {
        projectId: await createProject(app, cwd),
        issueNumber: 606,
        title: "parked then withdrawn",
        htmlUrl: "https://github.com/acme/widgets-729-cancelled/issues/606",
        status: "cancelled",
        branchName: "mullion/task-606",
      });

      expect((await del(app, row.id)).statusCode).toBe(409);
      expect(await taskListed(app, row.id)).toBe(true);
    });

    it("refuses when the linked issue's state can't be confirmed (no GitHub connection)", async () => {
      // No connectPat call — resolveGitHubToken has nothing to hand back,
      // so isIssueStillTrackable returns undefined rather than false.
      const { cwd, app } = await linkedApp("widgets-729-noauth");

      const row = await createLinkedFailedTask(app, cwd, 604);
      expect((await del(app, row.id)).statusCode).toBe(409);
    });
  });

  // #1014 (Abandon) — `?force=true` is the escape hatch past both #729
  // refusals (the preserved-branch guard and the isIssueStillTrackable
  // round-trip), for a task the user has decided against rather than one
  // they intend to Retry. Real git worktrees/branches (not just DB
  // columns) so these tests can assert the actual filesystem cleanup, the
  // same "git subprocesses are left real" posture this file's top-level
  // node-pty/child_process mocks already establish.
  describe("DELETE ?force=true (Abandon, #1014)", () => {
    // A failed GitHub-linked task on acme/<repo>#<issueNumber>, on a real task
    // worktree for `branchName` — or, with `realWorktree` false, on a path
    // and branch that were never created.
    async function abandonable(
      repo: string,
      token: string,
      issueNumber: number,
      title: string,
      branchName: string,
      realWorktree = true,
    ) {
      const linked = await linkedApp(repo, token, realWorktree ? branchName : undefined);
      const { cwd, app } = linked;
      const row = await insertTaskRow(app, {
        projectId: await createProject(app, cwd),
        issueNumber,
        title,
        htmlUrl: `https://github.com/acme/${repo}/issues/${issueNumber}`,
        status: "failed",
        failureReason: "session exited unexpectedly",
        worktreePath: realWorktree
          ? linked.worktreePath
          : `${cwd}/.mullion-worktrees/does-not-exist`,
        branchName,
      });
      return { ...linked, row };
    }

    function branchExists(cwd: string, branchName: string): boolean {
      try {
        gitOutput(cwd, ["rev-parse", "--verify", `refs/heads/${branchName}`]);
        return true;
      } catch {
        return false;
      }
    }

    it("unlabels the issue, deletes the row, and removes the worktree and branch", async () => {
      const branchName = "mullion/task-9001";
      const { cwd, app, githubWrite, worktreePath, row } = await abandonable(
        ...(["widgets-1014", "ghp_abandon_ok", 901, "abandon me", branchName] as const),
      );
      const removeLabelSpy = vi.spyOn(githubWrite, "removeLabel").mockResolvedValue(undefined);

      expect((await del(app, row.id, "?force=true")).statusCode).toBe(204);
      expect(removeLabelSpy).toHaveBeenCalledWith(
        "ghp_abandon_ok",
        "acme",
        "widgets-1014",
        901,
        "mullion-task",
      );

      expect(await taskListed(app, row.id)).toBe(false);
      expect(fs.existsSync(worktreePath)).toBe(false);
      expect(branchExists(cwd, branchName)).toBe(false);
    });

    it("leaves the row, worktree, and branch untouched when the unlabel fails", async () => {
      const branchName = "mullion/task-9002";
      const { cwd, app, githubWrite, worktreePath, row } = await abandonable(
        ...(["widgets-1014-unlabel-fail", "ghp_abandon_fail", 902] as const),
        ...(["abandon me but GitHub is down", branchName] as const),
      );
      vi.spyOn(githubWrite, "removeLabel").mockRejectedValue(new Error("GitHub is down"));

      expect((await del(app, row.id, "?force=true")).statusCode).toBe(502);

      expect(await taskListed(app, row.id)).toBe(true);
      expect(fs.existsSync(worktreePath)).toBe(true);
      expect(branchExists(cwd, branchName)).toBe(true);
    });

    it("force-deletes a local failed task, which has no Delete route access at all without force", async () => {
      const cwd = createGitRepo();
      const branchName = "mullion/task-9003";
      const worktreePath = createTaskWorktree(cwd, branchName);
      const app = await buildTestApp();

      const row = await insertTaskRow(app, {
        projectId: await createProject(app, cwd),
        title: "local task, no issue",
        status: "failed",
        failureReason: "session exited unexpectedly",
        worktreePath,
        branchName,
      });

      // No force: local `failed` is not in LOCAL_CREATABLE_STATUSES/"done",
      // same refusal as before this feature existed.
      expect((await del(app, row.id)).statusCode).toBe(409);

      expect((await del(app, row.id, "?force=true")).statusCode).toBe(204);
      expect(fs.existsSync(worktreePath)).toBe(false);
      expect(branchExists(cwd, branchName)).toBe(false);
    });

    it("still deletes the row when the worktree/branch cleanup itself fails", async () => {
      const branchName = "mullion/task-9004";
      // Deliberately no real worktree/branch created — removeWorktree and
      // deleteBranch will both fail to find anything to act on. Abandon's
      // whole point is that cleanup failures are reported, not fatal: the
      // row (and the GitHub label) are already gone by the time this runs.
      const { app, githubWrite, row } = await abandonable(
        ...(["widgets-1014-cleanup-fail", "ghp_abandon_cleanup_fail", 903] as const),
        ...(["abandon me, no real worktree", branchName, false] as const),
      );
      vi.spyOn(githubWrite, "removeLabel").mockResolvedValue(undefined);

      expect((await del(app, row.id, "?force=true")).statusCode).toBe(204);

      expect(await taskListed(app, row.id)).toBe(false);
    });

    // Review fix — if the row's status changes between checkTaskDeletable's
    // read and the CAS delete (a concurrent Retry, the reconciler, a second
    // concurrent force-delete), the unlabel above already succeeded but the
    // delete then fails: the label is gone, but the row survives. The
    // response must say so rather than the generic "refresh and try again",
    // which reads as "nothing happened yet." Simulated by having the
    // removeLabel mock itself mutate the row's status mid-request — the
    // only await point between the read and the CAS write.
    it("says the label was already removed when a concurrent status change beats the delete", async () => {
      const { app, githubWrite, row } = await abandonable(
        ...(["widgets-1014-race", "ghp_abandon_race", 904] as const),
        ...(["abandon me, but I race", "mullion/task-9005"] as const),
      );

      vi.spyOn(githubWrite, "removeLabel").mockImplementation(async () => {
        app.db.update(tasks).set({ status: "backlog" }).where(eq(tasks.id, row.id)).run();
      });

      const res = await del(app, row.id, "?force=true");
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ message: expect.stringContaining("already removed") });

      expect(await taskListed(app, row.id)).toBe(true);
    });
  });

  // #746 — `done` widens the same DELETE handler #729 already exercises
  // above. Local done tasks need no GitHub round-trip at all; GitHub-linked
  // done tasks reuse isIssueStillTrackable exactly like the failed case
  // does, including its tri-state contract (undefined "couldn't confirm"
  // must never be treated as "confirmed untrackable").
  describe("DELETE of a done task (#746)", () => {
    it("deletes a done local task", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app, "/tmp/local-crud-done-1");
      const row = await insertTaskRow(app, { projectId, title: "finished local", status: "done" });

      expect((await del(app, row.id)).statusCode).toBe(204);

      expect(await taskListed(app, row.id)).toBe(false);
    });

    it("deletes a done GitHub-linked task once its issue is confirmed closed", async () => {
      const { cwd, app, githubWrite } = await linkedApp(
        "widgets-746-done",
        "ghp_delete_done_closed",
      );
      issueState(githubWrite, "closed", ["mullion-done"]);

      const row = await insertTaskRow(app, {
        projectId: await createProject(app, cwd),
        issueNumber: 701,
        title: "shipped",
        htmlUrl: "https://github.com/acme/widgets-746-done/issues/701",
        status: "done",
        worktreePath: null,
        branchName: "mullion/task-701",
      });

      expect((await del(app, row.id)).statusCode).toBe(204);

      expect(await taskListed(app, row.id)).toBe(false);
    });

    // The regression test that justifies keeping the round-trip rather
    // than trusting local status alone (#746's own "Decisions (resolved)"
    // argues the watcher won't re-ingest a done-and-closed issue — true,
    // but doesn't cover a maintainer reopening and re-labeling it after
    // the task finished).
    it("refuses a done GitHub-linked task whose issue was reopened and relabeled", async () => {
      const { cwd, app, githubWrite } = await linkedApp(
        "widgets-746-reopened",
        "ghp_delete_done_reopened",
      );
      issueState(githubWrite, "open", ["mullion-task"]);

      const row = await insertTaskRow(app, {
        projectId: await createProject(app, cwd),
        issueNumber: 702,
        title: "reopened after shipping",
        htmlUrl: "https://github.com/acme/widgets-746-reopened/issues/702",
        status: "done",
        branchName: "mullion/task-702",
      });

      expect((await del(app, row.id)).statusCode).toBe(409);

      expect(await taskListed(app, row.id)).toBe(true);
    });

    it("refuses when a done task's issue state can't be confirmed (no GitHub connection)", async () => {
      const { cwd, app } = await linkedApp("widgets-746-noauth");
      const row = await insertTaskRow(app, {
        projectId: await createProject(app, cwd),
        issueNumber: 703,
        title: "unconfirmable",
        htmlUrl: "https://github.com/acme/widgets-746-noauth/issues/703",
        status: "done",
        branchName: "mullion/task-703",
      });

      expect((await del(app, row.id)).statusCode).toBe(409);
    });
  });

  // #746 — the bulk companion to DELETE /api/tasks/:id, sharing its
  // deletability rules via checkTaskDeletable. Branch-delete cases use a
  // real local git repo/branch (same convention
  // test/routes/projects.test.ts's own git-branch-delete tests use) rather
  // than mocking deleteBranch itself — only the GitHub merge-state read
  // (getPullRequestByNumber) is mocked, since that's the one real network
  // call in the path.
});
