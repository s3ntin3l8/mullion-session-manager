// The merge-on-approve sweep (processMergeRequests) and the re-poll behind it.
// What the `blocked` arm decides (task-merge-blocked.ts) is tested in
// task-merge-blocked.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  createDoneTaskWithPendingMerge,
  mockPr,
  openApp,
  setTask,
} from "../helpers/task-reconciler-harness.js";

const gh = vi.hoisted(() => ({
  removeLabel: vi.fn(),
  createComment: vi.fn(),
  closeIssue: vi.fn(),
  getIssueState: vi.fn(),
  getMergedClosingPullRequest: vi.fn(),
}));

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => h.mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", async (io) => ({
  ...(await h.mockGithubWriteFactory(io)),
  ...gh,
}));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks, resetMergeBackoff, MERGE_UNCONFIRMED_PREFIX } =
  await import("../../src/services/task-reconciler.js");
const { subscribeToTaskEvents, clearTaskEventSubscribersForTests } =
  await import("../../src/services/task-events.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { deriveWorktreePath } = await import("../../src/services/git-worktree.js");
const { GitHubApiError } = await import("../../src/services/github.js");
const { recordGitHubRateLimit, resetGitHubRateLimitForTests } =
  await import("../../src/services/github-fetch.js");
const { markTaskMerged } = await import("../../src/services/task-merged.js");
const { syncUnlabeledIssueToLocal, LABEL_DONE } =
  await import("../../src/services/task-github-sync.js");
const { resetRepollLedgerForTests, REPOLL_GRACE_MS } =
  await import("../../src/services/task-merge-repoll.js");
const taskApprove = await import("../../src/services/task-approve.js");
const sessionBackend = await import("../../src/services/session-backend.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockResolveReviewerToken,
  mockGetPullRequestByNumber,
  mockMergePullRequest,
  mockUpdatePullRequestBranch,
  mockDeleteRemoteBranch,
  mockUpdatePullRequestTitle,
  mockFetchCheckRunsForHead,
  mockCreatePullRequestReview,
  mockGetPullRequestReviewDecision,
  mockResumeTaskWorktree,
  mockRemoveWorktree,
  mockPushHostBranch,
} = reconcilerMocks;

type TaskInsert = typeof tasks.$inferInsert;

setupReconcilerTestLifecycle("task-reconciler-merge");

beforeEach(() => {
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  for (const fn of Object.values(gh)) fn.mockReset().mockResolvedValue(undefined);
  gh.getIssueState.mockResolvedValue({ state: "open", labels: [] });
  gh.getMergedClosingPullRequest.mockResolvedValue(null);
});

/** A done task with a merge pending, whose PR reads back as `pr`. */
async function pendingMerge(pr: Record<string, unknown> = { mergeableState: "blocked" }) {
  const app = await openApp();
  const { taskId } = await createDoneTaskWithPendingMerge(app);
  mockGetPullRequestByNumber.mockResolvedValue(mockPr(pr));
  return { app, taskId };
}

/** One reconcile tick, then the task's row. */
async function tick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return getTask(app, taskId);
}

/** The task's recorded merge error, after one reconcile tick. */
async function mergeErrorAfterTick(app: TestApp, taskId: number) {
  return (await tick(app, taskId)).mergeError;
}

/**
 * A "done" task with a PR and a pending merge, plus the fields
 * attemptAutoRebase needs: branchName/agentCommand (a claimed task always has
 * both by the time it's "done" — see task-claim.ts's own reservation
 * transaction). project.autoApprove defaults ON; `autoApprove: null` leaves
 * the project's default alone (no PATCH); `withSession` spawns the task's
 * worker session first.
 */
async function createDoneTaskWithConflict(
  app: TestApp,
  overrides: Partial<TaskInsert> & {
    autoApprove?: boolean | null;
    withSession?: boolean;
    projectName?: string;
  } = {},
) {
  const {
    autoApprove = true,
    withSession = false,
    projectName = `p-rebase-${Math.random()}`,
    ...taskOverrides
  } = overrides;
  const project = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name: projectName, cwd: "/tmp" },
  });
  const projectId = project.json().id;
  if (autoApprove !== null) {
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { autoApprove },
    });
  }
  let sessionId: number | undefined;
  if (withSession) {
    const session = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    sessionId = session.json().id as number;
  }
  const [row] = app.db
    .insert(tasks)
    .values({
      projectId,
      title: "conflicted",
      status: "done",
      claimedAt: new Date(),
      completedAt: new Date(),
      prNumber: 9,
      prUrl: "https://github.com/o/r/pull/9",
      mergeRequestedAt: new Date(),
      branchName: "mullion/task-x",
      agentCommand: "claude",
      ...(sessionId === undefined ? {} : { sessionId }),
      ...taskOverrides,
    })
    .returning()
    .all();
  return { taskId: row.id, projectId, sessionId: sessionId as number };
}

const projectOf = (app: TestApp, task: { projectId: number }) =>
  app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;

const setEnabled = (app: TestApp, enabled: string) =>
  app.inject({ method: "PATCH", url: "/api/settings", payload: { taskMaster: { enabled } } });

describe("reconcileTasks — merge-on-approve sweep", () => {
  describe("merge-on-approve sweep (processMergeRequests)", () => {
    // Inserts a "done" task with a linked PR and mergeRequestedAt already
    // set, exactly the state approve (or a "Merge now" click) leaves behind.
    // worktreePath is deliberately left null (never set) on every task here:
    // the sweep must resolve repoRef/token from the project alone (see
    // attemptMerge's own doc comment) — a task whose worktree was already
    // cleaned up at approve is the REAL shape this sweep always sees, so a
    // test that accidentally depended on worktreePath would be testing a
    // case that can't happen in production.

    it("merges a clean PR and deletes its remote branch, clearing the merge flag", async () => {
      const { app, taskId } = await pendingMerge({ mergeableState: "clean" });
      mockMergePullRequest.mockResolvedValue({ merged: true, sha: "sha-merged" });
      mockDeleteRemoteBranch.mockResolvedValue(undefined);

      const row = await tick(app, taskId);

      expect(mockMergePullRequest).toHaveBeenCalledWith("tok", "o", "r", 9, {
        sha: "sha-head",
        commitTitle: "feat: do the thing",
      });
      expect(mockDeleteRemoteBranch).toHaveBeenCalledWith("tok", "o", "r", "mullion/task-x");
      expect(row.mergeRequestedAt).toBeNull();
      expect(row.mergeError).toBeNull();
    });

    it("still merges when the remote-branch delete fails — the merge itself is the outcome that matters", async () => {
      const { app, taskId } = await pendingMerge({ mergeableState: "clean" });
      mockMergePullRequest.mockResolvedValue({ merged: true, sha: "sha-merged" });
      mockDeleteRemoteBranch.mockRejectedValue(new Error("network blip"));

      const row = await tick(app, taskId);

      expect(row.mergeRequestedAt).toBeNull();
      expect(row.mergeError).toBeNull();
    });

    describe("ambiguous merge transport failure (timeout)", () => {
      const timeout = () =>
        new GitHubApiError("Could not reach GitHub: The operation was aborted due to timeout", 0);

      /** A pending merge whose merge call times out, and whose PR reads clean, then `confirm`. */
      async function timedOutMerge(confirm: () => Promise<unknown>) {
        const { app, taskId } = await pendingMerge({ mergeableState: "clean" });
        mockGetPullRequestByNumber
          .mockResolvedValueOnce(mockPr({ mergeableState: "clean" }))
          .mockImplementationOnce(confirm);
        mockMergePullRequest.mockRejectedValue(timeout());
        return { app, taskId };
      }

      afterEach(() => clearTaskEventSubscribersForTests());

      it("finishes the task when the merge landed server-side and only the response timed out", async () => {
        const { app, taskId } = await timedOutMerge(async () =>
          mockPr({ state: "closed", merged: true }),
        );
        // A minimal stand-in for a task-events WS subscriber: records what the
        // refresh broadcast delivers.
        const sent: string[] = [];
        subscribeToTaskEvents({
          readyState: 1,
          OPEN: 1,
          bufferedAmount: 0,
          on: () => {},
          send: (m: string) => sent.push(m),
        } as never);

        const row = await tick(app, taskId);

        expect(row.mergedAt).not.toBeNull();
        expect(row.archivedAt).not.toBeNull();
        expect(row.mergeRequestedAt).toBeNull();
        expect(row.mergeError).toBeNull();
        expect(sent.some((m) => m.includes('"kind":"ingested"'))).toBe(true);
      });

      it("reports an unconfirmed outcome, not a failure, when the confirming read fails too — then recovers", async () => {
        const { app, taskId } = await timedOutMerge(async () => {
          throw timeout();
        });

        let row = await tick(app, taskId);
        expect(row.mergedAt).toBeNull();
        expect(row.mergeRequestedAt).not.toBeNull();
        expect(row.mergeError).toContain(MERGE_UNCONFIRMED_PREFIX);
        expect(row.mergeError).not.toContain("Merge attempt failed");

        // Next sweep (backoff elapsed): GitHub now says it merged.
        resetMergeBackoff(taskId);
        mockGetPullRequestByNumber.mockReset();
        mockGetPullRequestByNumber.mockResolvedValue(mockPr({ state: "closed", merged: true }));

        row = await tick(app, taskId);
        expect(row.mergedAt).not.toBeNull();
        expect(row.mergeError).toBeNull();
        expect(row.mergeRequestedAt).toBeNull();
      });

      it("still reports a definite failure when the confirming read shows the PR open", async () => {
        const { app, taskId } = await pendingMerge({ mergeableState: "clean" });
        mockMergePullRequest.mockRejectedValue(timeout());

        const row = await tick(app, taskId);
        expect(row.mergeError).toContain("Merge attempt failed");
        expect(row.mergedAt).toBeNull();
      });

      it("treats a PR closed without merging as already-done, not merged", async () => {
        const { app, taskId } = await timedOutMerge(async () =>
          mockPr({ state: "closed", merged: false }),
        );

        const row = await tick(app, taskId);
        expect(row.mergedAt).toBeNull();
        expect(row.mergeRequestedAt).toBeNull();
        expect(row.mergeError).toBeNull();
      });

      it("keeps a definite GitHub rejection a failure without a confirming read", async () => {
        const { app, taskId } = await pendingMerge({ mergeableState: "clean" });
        mockMergePullRequest.mockRejectedValue(new GitHubApiError("HTTP 405 not mergeable", 405));

        const mergeError = await mergeErrorAfterTick(app, taskId);

        expect(mockGetPullRequestByNumber).toHaveBeenCalledTimes(1);
        expect(mergeError).toContain("Merge attempt failed");
      });

      it("a late timeout cannot restore a merge error on a task a webhook already merged", async () => {
        const { app, taskId } = await pendingMerge({ mergeableState: "clean" });
        // The webhook lands while the merge request is still in flight, then
        // the request times out and the confirming read times out as well.
        mockMergePullRequest.mockImplementation(async () => {
          await setTask(app, taskId, { mergedAt: new Date(), mergeError: null });
          mockGetPullRequestByNumber.mockRejectedValue(timeout());
          throw timeout();
        });

        const row = await tick(app, taskId);
        expect(row.mergedAt).not.toBeNull();
        expect(row.mergeError).toBeNull();
      });
    });

    function spyLocalBackend(
      app: TestApp,
      rebaseResult: Awaited<
        ReturnType<ReturnType<typeof sessionBackend.resolveBackend>["rebaseBranch"]>
      >,
    ) {
      const backend = sessionBackend.resolveBackend(app, "local");
      const rebaseSpy = vi.spyOn(backend, "rebaseBranch").mockResolvedValue(rebaseResult);
      const removeSpy = vi
        .spyOn(backend, "removeWorktreeIfClean")
        .mockResolvedValue({ removed: true });
      const resolveSpy = vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue(backend);
      return {
        rebaseSpy,
        removeSpy,
        restore: () => {
          resolveSpy.mockRestore();
          rebaseSpy.mockRestore();
          removeSpy.mockRestore();
        },
      };
    }

    it("rebases a behind branch and pushes with force-with-lease instead of calling update-branch", async () => {
      const { app, taskId } = await pendingMerge({
        mergeableState: "behind",
        headRef: "mullion/task-9-behind",
        baseRef: "main",
      });
      const wtPath = "/tmp/.mullion-worktrees/mullion-task-9-behind";
      mockResumeTaskWorktree.mockResolvedValue({
        path: wtPath,
        branch: "mullion/task-9-behind",
      });
      mockPushHostBranch.mockResolvedValue({ ok: true, value: { ok: true } });
      const { rebaseSpy, removeSpy, restore } = spyLocalBackend(app, {
        ok: true,
        detail: "origin/main",
      });

      try {
        const row = await tick(app, taskId);

        expect(mockUpdatePullRequestBranch).not.toHaveBeenCalled();
        expect(mockMergePullRequest).not.toHaveBeenCalled();
        expect(mockResumeTaskWorktree).toHaveBeenCalledWith("/tmp", "mullion/task-9-behind", {
          fromOrigin: true,
        });
        expect(rebaseSpy).toHaveBeenCalledWith(wtPath, "origin/main");
        expect(mockPushHostBranch).toHaveBeenCalledWith(
          app,
          "local",
          wtPath,
          "mullion/task-9-behind",
          "tok",
        );
        expect(removeSpy).toHaveBeenCalledWith(wtPath, "/tmp");
        expect(row.mergeRequestedAt).not.toBeNull();
        expect(row.mergeError).toContain("rebased and pushed");
      } finally {
        restore();
      }
    });

    it("records a merge error when a behind branch cannot be opened for rebasing", async () => {
      const { app, taskId } = await pendingMerge({
        mergeableState: "behind",
        headRef: "mullion/task-9-behind",
        baseRef: "main",
      });
      mockResumeTaskWorktree.mockResolvedValue(null);

      const row = await tick(app, taskId);

      expect(mockUpdatePullRequestBranch).not.toHaveBeenCalled();
      expect(mockPushHostBranch).not.toHaveBeenCalled();
      expect(row.mergeError).toContain("could not open the worktree");
    });

    it("waits when a behind branch already has an auto-rebase in progress", async () => {
      const { app, taskId } = await pendingMerge({
        mergeableState: "behind",
        headRef: "mullion/task-9-behind",
        baseRef: "main",
      });
      await setTask(app, taskId, { rebaseStartedAt: new Date() });

      const row = await tick(app, taskId);

      expect(mockResumeTaskWorktree).not.toHaveBeenCalled();
      expect(mockUpdatePullRequestBranch).not.toHaveBeenCalled();
      expect(row.mergeError).toContain("auto-rebase attempt is in progress");
    });

    it("does not push when a behind branch is already up to date locally", async () => {
      const { app, taskId } = await pendingMerge({
        mergeableState: "behind",
        headRef: "mullion/task-9-behind",
        baseRef: "main",
      });
      const wtPath = "/tmp/.mullion-worktrees/mullion-task-9-behind";
      mockResumeTaskWorktree.mockResolvedValue({ path: wtPath, branch: "mullion/task-9-behind" });
      const { removeSpy, restore } = spyLocalBackend(app, {
        ok: true,
        reason: "already-up-to-date",
        detail: "origin/main",
      });

      try {
        const row = await tick(app, taskId);
        expect(mockPushHostBranch).not.toHaveBeenCalled();
        expect(removeSpy).toHaveBeenCalledWith(wtPath, "/tmp");
        expect(row.mergeError).toContain("already up to date locally");
      } finally {
        restore();
      }
    });

    it("hands off a behind branch with conflicts to auto-rebase after removing its temp worktree", async () => {
      const { app, taskId } = await pendingMerge({
        mergeableState: "behind",
        headRef: "mullion/task-9-behind",
        baseRef: "main",
      });
      const wtPath = "/tmp/.mullion-worktrees/mullion-task-9-behind";
      mockResumeTaskWorktree.mockResolvedValue({ path: wtPath, branch: "mullion/task-9-behind" });
      const { removeSpy, restore } = spyLocalBackend(app, {
        ok: false,
        reason: "conflicts",
        conflicts: ["src/a.ts"],
      });

      try {
        const row = await tick(app, taskId);
        expect(mockPushHostBranch).not.toHaveBeenCalled();
        expect(removeSpy).toHaveBeenCalledWith(wtPath, "/tmp");
        expect(row.mergeError).toContain("Conflicts with main");
      } finally {
        restore();
      }
    });

    it("records a merge error when pushing the rebased behind branch fails", async () => {
      const { app, taskId } = await pendingMerge({
        mergeableState: "behind",
        headRef: "mullion/task-9-behind",
        baseRef: "main",
      });
      const wtPath = "/tmp/.mullion-worktrees/mullion-task-9-behind";
      mockResumeTaskWorktree.mockResolvedValue({ path: wtPath, branch: "mullion/task-9-behind" });
      mockPushHostBranch.mockResolvedValue({ ok: true, value: { ok: false, detail: "rejected" } });
      const { restore } = spyLocalBackend(app, { ok: true, detail: "origin/main" });

      try {
        const row = await tick(app, taskId);
        expect(row.mergeError).toContain("pushing failed (rejected)");
      } finally {
        restore();
      }
    });

    it.each([
      [
        "does not merge on 'unstable' — a non-required check is failing or still running",
        "unstable",
        "non-required check",
      ],
      [
        "backs off and retries on a real conflict ('dirty') rather than giving up",
        "dirty",
        "Conflicts with main",
      ],
      ["backs off and retries when a required check is blocked", "blocked", "Required checks"],
    ])("%s", async (_title, mergeableState, mergeError) => {
      const { app, taskId } = await pendingMerge({ mergeableState });

      const row = await tick(app, taskId);

      expect(mockMergePullRequest).not.toHaveBeenCalled();
      expect(row.mergeRequestedAt).not.toBeNull();
      expect(row.mergeError).toContain(mergeError);
    });

    it("names the red check in the merge hold so a human knows what to fix or override", async () => {
      const { app, taskId } = await pendingMerge({ mergeableState: "unstable" });
      mockFetchCheckRunsForHead.mockResolvedValue([
        {
          name: "codecov/patch",
          conclusion: "failure",
          detail: "66.66% of diff hit (target 75.00%)",
        },
        { name: "test-node / lint-and-test", conclusion: "success" },
      ]);

      const mergeError = await mergeErrorAfterTick(app, taskId);

      expect(mockMergePullRequest).not.toHaveBeenCalled();
      expect(mergeError).toContain("codecov/patch: 66.66% of diff hit (target 75.00%)");
      expect(mergeError).toContain("Merge anyway");
    });

    // #1035 — a red NON-required title-lint check (e.g. one that's
    // deliberately not in branch protection) leaves the task in
    // `unstable` with no auto-merge and no round-cap escape (no round is
    // being spent), so the task strands indefinitely. Self-heal: same
    // `attemptSelfHealPrTitle` helper the red-required path uses; no
    // round consumed, no mergeError recorded (the next tick will
    // re-read mergeable_state and may now be "clean").
    it("self-heals a non-required title-lint 'unstable' failure rather than leaving the task stuck", async () => {
      // A non-conventional title and a Conventional `prTitle` (what the
      // worker would have ingested) — the helper re-derives the conventional
      // one.
      const { app, taskId } = await pendingMerge({
        mergeableState: "unstable",
        title: "Add a thing",
      });
      await setTask(app, taskId, { title: "Add a thing", prTitle: "feat: add a thing" });
      mockFetchCheckRunsForHead.mockResolvedValue([
        { name: "lint-pr-title", conclusion: "failure" },
      ]);

      const finalRow = await tick(app, taskId);

      expect(mockUpdatePullRequestTitle).toHaveBeenCalledWith(
        "tok",
        "o",
        "r",
        9,
        "feat: add a thing",
      );
      // No mergeError recorded — the self-heal short-circuits before
      // recordMergeError, so the task isn't recorded as stranded.
      expect(finalRow.mergeError).toBeNull();
      // mergeRequestedAt is preserved — the task IS still pending merge,
      // the next tick just needs to see the title-lint check clear and
      // mergeable_state -> "clean".
      expect(finalRow.mergeRequestedAt).not.toBeNull();
    });

    describe("auto-rebase on a real conflict (#758)", () => {
      // Unlike the bare merge-sweep tests above (which leave project.autoApprove
      // off to prove the plain-backoff fallback), the project's autoApprove is ON.
      const sessionRow = (app: TestApp, id: number) =>
        app.db.select().from(sessions).where(eq(sessions.id, id)).all()[0];

      /** An app with a conflicted done task; `resume` makes the worktree resume. */
      async function conflict(
        overrides: Parameters<typeof createDoneTaskWithConflict>[1] = {},
        resume = false,
      ) {
        const app = await openApp();
        const created = await createDoneTaskWithConflict(app, overrides);
        mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "dirty" }));
        if (resume) {
          mockResumeTaskWorktree.mockResolvedValue({
            path: "/tmp/.mullion-worktrees/mullion-task-x",
            branch: "mullion/task-x",
          });
        }
        return { app, ...created };
      }

      const stale = () => new Date(Date.now() - 31 * 60_000);

      it("spawns an auto-rebase worker when autoApprove is on", async () => {
        const { app, taskId } = await conflict({}, true);

        const row = await tick(app, taskId);

        expect(mockResumeTaskWorktree).toHaveBeenCalledWith("/tmp", "mullion/task-x");
        expect(row.rebaseAttempts).toBe(1);
        expect(row.rebaseStartedAt).not.toBeNull();
        expect(row.sessionId).not.toBeNull();
        expect(row.worktreePath).toBe("/tmp/.mullion-worktrees/mullion-task-x");
        expect(row.mergeError).toContain("in progress");
        // #9 — the rebase worker is still task #N's worker, named/locked
        // the same as the claim/retry spawns.
        expect(sessionRow(app, row.sessionId!)).toMatchObject({
          name: `Task #${taskId} · worker`,
          nameLocked: true,
        });
      });

      it("clears a stale worktree from a prior attempt before resuming", async () => {
        const { app } = await conflict({}, true);

        await reconcileTasks(app);

        const expectedStalePath = deriveWorktreePath("/tmp", "mullion/task-x");
        expect(mockRemoveWorktree).toHaveBeenCalledWith(expectedStalePath, "/tmp");
        // Cleared BEFORE resuming, not after — a second attempt at the same
        // deterministic path fails outright otherwise (resumeTaskWorktree's
        // own "target path already exists" refusal).
        const removeOrder = mockRemoveWorktree.mock.invocationCallOrder[0];
        const resumeOrder = mockResumeTaskWorktree.mock.invocationCallOrder[0];
        expect(removeOrder).toBeLessThan(resumeOrder);
      });

      it("does not spawn a second worker while one is still in flight", async () => {
        const { app, taskId } = await conflict({ rebaseAttempts: 1, rebaseStartedAt: new Date() });

        const row = await tick(app, taskId);

        expect(mockResumeTaskWorktree).not.toHaveBeenCalled();
        expect(row.rebaseAttempts).toBe(1);
        expect(row.mergeError).toContain("in progress");
      });

      it("retries once the previous attempt's window goes stale", async () => {
        const { app, taskId } = await conflict(
          { rebaseAttempts: 1, rebaseStartedAt: stale() },
          true,
        );

        const row = await tick(app, taskId);

        expect(mockResumeTaskWorktree).toHaveBeenCalledWith("/tmp", "mullion/task-x");
        expect(row.rebaseAttempts).toBe(2);
      });

      // Fresh review, PR #783 — a stale rebaseStartedAt is a TIME check, not
      // proof the previous attempt's session actually died: Task Master
      // workers are told to keep running, so "still active" is normal even
      // for a genuinely long-running (not abandoned) rebase-and-reverify
      // round. This proves the still-active session is terminated (and its
      // row flips to "killed", not left "active") BEFORE the stale-worktree
      // force-remove/retry proceeds — never force-removing a worktree a live
      // process might still be writing to.
      it("terminates a stale attempt's still-active session before clearing its worktree and retrying", async () => {
        const {
          app,
          taskId,
          sessionId: staleSessionId,
        } = await conflict(
          { withSession: true, rebaseAttempts: 1, rebaseStartedAt: stale() },
          true,
        );

        const updatedRow = await tick(app, taskId);

        expect(sessionRow(app, staleSessionId).status).toBe("killed");
        expect(mockResumeTaskWorktree).toHaveBeenCalledWith("/tmp", "mullion/task-x");
        expect(updatedRow.rebaseAttempts).toBe(2);
        expect(updatedRow.sessionId).not.toBe(staleSessionId);
      });

      it("gives up and falls back to plain conflict backoff once attempts are exhausted", async () => {
        const { app, taskId } = await conflict({ rebaseAttempts: 2 });

        const row = await tick(app, taskId);

        expect(mockResumeTaskWorktree).not.toHaveBeenCalled();
        expect(mockRemoveWorktree).not.toHaveBeenCalled();
        expect(row.rebaseAttempts).toBe(2);
        expect(row.mergeRequestedAt).not.toBeNull();
        expect(row.mergeError).toContain("gave up after 2 attempt(s)");
      });

      // Second review, PR #783 — the cap check must run BEFORE the
      // stale-attempt termination, not after: a task that's already at the
      // cap gets no more attempts either way, so terminating a possibly
      // still-working session only to then immediately give up would be a
      // pointless, irreversible kill. This is the one case that combination
      // can actually happen in (stale window + at cap + session still
      // active) — the previous "gives up..." test above never sets
      // rebaseStartedAt, so it can't exercise this ordering.
      // Third review, PR #783 — the in-flight/window check runs BEFORE the
      // cap check specifically so a last-attempt-at-cap still within its
      // window waits for it rather than being reported as "gave up" while
      // it may yet succeed. Every other test here covers rebaseAttempts at
      // 1 (under cap) or a STALE window at the cap — nothing pins the
      // "at cap, but still fresh" combination, which is exactly the case
      // that ordering exists to get right and a future refactor could
      // silently regress.
      it("keeps waiting on an in-flight attempt even when it's the last one allowed (at cap, still within its window)", async () => {
        const { app, taskId } = await conflict({ rebaseAttempts: 2, rebaseStartedAt: new Date() });

        const row = await tick(app, taskId);

        expect(mockResumeTaskWorktree).not.toHaveBeenCalled();
        expect(mockRemoveWorktree).not.toHaveBeenCalled();
        expect(row.rebaseAttempts).toBe(2);
        expect(row.mergeError).toContain("in progress");
        expect(row.mergeError).not.toContain("gave up");
      });

      it("gives up without terminating a stale attempt's still-active session, once attempts are exhausted", async () => {
        const {
          app,
          taskId,
          sessionId: staleSessionId,
        } = await conflict({
          withSession: true,
          rebaseAttempts: 2,
          rebaseStartedAt: stale(),
        });

        const updatedRow = await tick(app, taskId);

        expect(mockResumeTaskWorktree).not.toHaveBeenCalled();
        expect(mockRemoveWorktree).not.toHaveBeenCalled();
        expect(sessionRow(app, staleSessionId).status).toBe("active");
        expect(updatedRow.rebaseAttempts).toBe(2);
        expect(updatedRow.sessionId).toBe(staleSessionId);
        expect(updatedRow.mergeError).toContain("gave up after 2 attempt(s)");
      });

      it("surfaces rather than retries when the branch can't be recreated", async () => {
        const { app, taskId } = await conflict();
        mockResumeTaskWorktree.mockResolvedValue(null);

        const row = await tick(app, taskId);

        // Not retryable by spawning again — attempts/rebaseStartedAt are left
        // untouched so a later merge-sweep tick doesn't mistake this for an
        // in-flight or exhausted attempt; it's surfaced for a human instead.
        expect(row.rebaseAttempts).toBe(0);
        expect(row.rebaseStartedAt).toBeNull();
        expect(row.mergeError).toContain("could not recreate the worktree");
      });

      // Fresh review, PR #783 — a rebased-then-merged task's worktree/session
      // are real again (attemptAutoRebase overwrote them from their
      // post-approve null) nothing else ever cleans them up once the
      // conflict resolves: the task never leaves "done", so approveTask's
      // own cleanup (which only fires on a "-> done" transition) never fires
      // a second time for it. clearMergeState must do that cleanup itself —
      // and must NOT reset rebaseAttempts, a lifetime counter design point 8
      // otherwise has zero coverage for.
      it("cleans up the worktree/session and clears rebaseStartedAt on a successful merge, but preserves rebaseAttempts", async () => {
        const { app, taskId, sessionId } = await conflict({
          autoApprove: null,
          withSession: true,
          projectName: `p-rebase-merge-${Math.random()}`,
          title: "was-conflicted",
          worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
          rebaseAttempts: 1,
          rebaseStartedAt: new Date(),
        });
        mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "clean" }));
        mockMergePullRequest.mockResolvedValue({ merged: true, sha: "sha-merged" });
        mockDeleteRemoteBranch.mockResolvedValue(undefined);

        const updatedRow = await tick(app, taskId);

        expect(updatedRow.mergeRequestedAt).toBeNull();
        expect(updatedRow.rebaseStartedAt).toBeNull();
        // The lifetime counter — never reset, unlike everything else
        // clearMergeState clears.
        expect(updatedRow.rebaseAttempts).toBe(1);
        expect(sessionRow(app, sessionId).status).toBe("killed");
      });
    });
  });
});

describe("reconcileTasks — merge blocked review decision (#737)", () => {
  describe("blocked -> review decision (#737)", () => {
    // Hermes review, PR #827 (round 3): the round-2 memoization
    // (`lastReassertedSha`) was silently defeated by `processMergeRequests`
    // unconditionally overwriting the WHOLE `mergeRetryState` entry
    // (without spreading the prior one) immediately before every
    // `attemptMerge` call — so the re-assert-once-per-SHA guard never
    // actually survived past the tick that set it. The re-assert itself
    // (task-merge-blocked.ts) is tested in task-merge-blocked.test.ts; this
    // is the sweep's half. A plain in-memory Map read via `Date.now()`,
    // which fake timers control directly — scoped tightly to this one test.
    it("does not repost the re-assert APPROVE on the next tick for an unchanged head SHA", async () => {
      const { app } = await pendingMerge();
      mockGetPullRequestReviewDecision.mockResolvedValue("REVIEW_REQUIRED");
      mockResolveReviewerToken.mockResolvedValue("reviewer_tok");
      mockCreatePullRequestReview.mockResolvedValue({ id: 999, htmlUrl: "https://x" });

      // Date only: the in-flight task sweep may probe a leftover exited session (#2602) a fully faked clock stalls that probe.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        await reconcileTasks(app);
        expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);

        // Past MERGE_RETRY_TTL_MS's own per-task backoff, so this second
        // tick actually reaches attemptMerge again rather than being
        // skipped by the unrelated rate limiter — isolating the
        // memoization itself as what's under test.
        vi.setSystemTime(Date.now() + 61_000);
        await reconcileTasks(app);
      } finally {
        vi.useRealTimers();
      }

      // Still exactly once: the same head SHA (mockGetPullRequestByNumber
      // never changes it) must have been recognized as already
      // re-asserted, surviving processMergeRequests' own state write
      // between the two ticks.
      expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    });
  });

  it("waits with no error recorded while GitHub is still computing mergeability (mergeable: null)", async () => {
    const { app, taskId } = await pendingMerge({ mergeable: null, mergeableState: "unknown" });

    const row = await tick(app, taskId);

    expect(mockMergePullRequest).not.toHaveBeenCalled();
    expect(row.mergeRequestedAt).not.toBeNull();
    expect(row.mergeError).toBeNull();
  });

  it("clears the merge flag idempotently when the PR was already merged out of band", async () => {
    const { app, taskId } = await pendingMerge({ merged: true, state: "closed" });

    const row = await tick(app, taskId);

    expect(mockMergePullRequest).not.toHaveBeenCalled();
    expect(row.mergeRequestedAt).toBeNull();
    expect(row.mergeError).toBeNull();
  });

  // Hermes review, PR #763 — clearMergeState must drop the task's
  // mergeRetryState entry, not just the DB flag. Proved indirectly: a
  // fresh merge request for the SAME task right after resolution is
  // attempted on the very next tick rather than being suppressed by a
  // leftover backoff entry from the resolved attempt.
  it("re-attempts a fresh merge request immediately after a prior resolution, not backed off by a stale entry", async () => {
    const app = await openApp();
    const { taskId } = await createDoneTaskWithPendingMerge(app);
    mockGetPullRequestByNumber.mockResolvedValueOnce(mockPr({ merged: true, state: "closed" }));

    expect((await tick(app, taskId)).mergeRequestedAt).toBeNull();

    // mergedAt cleared too: a merged task never records a merge error
    // (recordMergeError's mergedAt guard), so this re-arm models a fresh,
    // unmerged request rather than a merged one.
    await setTask(app, taskId, { mergeRequestedAt: new Date(), mergedAt: null });
    mockGetPullRequestByNumber.mockResolvedValueOnce(mockPr({ mergeableState: "dirty" }));

    const mergeError = await mergeErrorAfterTick(app, taskId);

    expect(mockGetPullRequestByNumber).toHaveBeenCalledTimes(2);
    expect(mergeError).toContain("Conflicts with main");
  });

  it("clears the merge flag and flags a human when the PR was closed (not merged) out of band (#2865)", async () => {
    const { app, taskId } = await pendingMerge({ merged: false, state: "closed" });

    const row = await tick(app, taskId);

    expect(mockMergePullRequest).not.toHaveBeenCalled();
    expect(row.mergeRequestedAt).toBeNull();
    expect(row.mergeError).toContain("closed without merging");
  });

  it("records the failure and keeps retrying when the merge call itself throws (e.g. a 409 head-sha race)", async () => {
    const { app, taskId } = await pendingMerge({ mergeableState: "clean" });
    mockMergePullRequest.mockRejectedValue(
      new Error("GitHub API error (HTTP 409): Head branch was modified"),
    );

    const row = await tick(app, taskId);
    expect(row.mergeRequestedAt).not.toBeNull();
    expect(row.mergeError).toContain("409");
  });

  it("backs off after an attempt instead of retrying on every tick", async () => {
    const { app } = await pendingMerge({ mergeableState: "dirty" });

    await reconcileTasks(app);
    await reconcileTasks(app);

    // Second tick lands well inside the 1-minute TTL — no second lookup.
    expect(mockGetPullRequestByNumber).toHaveBeenCalledTimes(1);
  });

  it("does not attempt a merge while Task Master is disabled", async () => {
    const app = await openApp();
    try {
      await setEnabled(app, "off");
      await createDoneTaskWithPendingMerge(app);

      await reconcileTasks(app);

      expect(mockGetPullRequestByNumber).not.toHaveBeenCalled();
    } finally {
      await setEnabled(app, "inherit");
    }
  });

  it("does not touch a done task with no merge requested", async () => {
    const app = await openApp();
    const { taskId } = await createDoneTaskWithPendingMerge(app);
    await setTask(app, taskId, { title: "done, no merge requested", mergeRequestedAt: null });

    await reconcileTasks(app);

    expect(mockGetPullRequestByNumber).not.toHaveBeenCalled();
  });

  it("#759 — does not attempt a merge while the install-wide GitHub rate-limit budget is in effect", async () => {
    const app = await openApp();
    try {
      await createDoneTaskWithPendingMerge(app);
      recordGitHubRateLimit(Date.now() + 60_000);

      await reconcileTasks(app);

      expect(mockGetPullRequestByNumber).not.toHaveBeenCalled();
    } finally {
      resetGitHubRateLimitForTests();
    }
  });
});

describe("#2750 — merges that need a human", () => {
  // A merge that only a human can unblock is flagged with
  // `tasks.needsHumanReason` (`rebase-exhausted` here; `blocked-threads` in
  // task-merge-blocked.test.ts), and the flag goes away with its cause.
  // The project is autoApprove ON, as attemptAutoRebase needs.
  async function createTask(overrides: Partial<TaskInsert> = {}) {
    const app = await openApp();
    const { taskId } = await createDoneTaskWithConflict(app, {
      title: "merge-pending",
      ...overrides,
    });
    return { app, id: taskId };
  }

  const reviewPostFailed = {
    needsHumanReason: "review-post-failed",
    reviewPostPending: "review-post-failed",
  } as const;

  it("flags rebase-exhausted when the rebase budget is spent and the PR still conflicts", async () => {
    const { app, id } = await createTask({ rebaseAttempts: 2 });
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "dirty" }));

    const row = await tick(app, id);

    expect(row.mergeError).toContain("gave up after 2 attempt(s)");
    expect(row.needsHumanReason).toBe("rebase-exhausted");
  });

  it("does not flag a conflict while the rebase budget is not spent", async () => {
    // No agent command: the rebase cannot spawn, so only an error is recorded.
    const { app, id } = await createTask({ rebaseAttempts: 0, agentCommand: null });
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "dirty" }));

    expect((await tick(app, id)).needsHumanReason).toBeNull();
  });

  it("clears rebase-exhausted when the error changes to a different cause", async () => {
    const { app, id } = await createTask({
      rebaseAttempts: 2,
      mergeError: "Conflicts with main — auto-rebase gave up after 2 attempt(s)",
      needsHumanReason: "rebase-exhausted",
    });
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
    // The check-run lookup does not answer (as an unmocked call to GitHub does here).
    mockFetchCheckRunsForHead.mockRejectedValue(new Error("HTTP 401"));

    const row = await tick(app, id);

    expect(row.mergeError).not.toContain("gave up");
    expect(row.needsHumanReason).toBeNull();
  });

  for (const [title, overrides] of [
    ["clears a merge reason when the task merges", { needsHumanReason: "blocked-threads" }],
    ["clears a review-post-failed hold when the task merges", reviewPostFailed],
  ] as [string, Partial<TaskInsert>][]) {
    it(title, async () => {
      const { app, id } = await createTask(overrides);
      const task = await getTask(app, id);

      expect(markTaskMerged(app, task, projectOf(app, task))).toBe(true);

      expect((await getTask(app, id)).needsHumanReason).toBeNull();
      if (overrides.reviewPostPending) {
        expect((await getTask(app, id)).reviewPostPending).toBeNull();
      }
    });
  }

  it("polling a merged PR clears review-post-failed without autoApprove", async () => {
    const { app, id } = await createTask({
      status: "reviewing",
      mergeRequestedAt: null,
      ...reviewPostFailed,
    });
    const task = await getTask(app, id);
    app.db
      .update(projects)
      .set({ autoApprove: false })
      .where(eq(projects.id, task.projectId))
      .run();
    mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ state: "closed", merged: true, mergedAt: "2026-10-31T09:00:00Z" }),
    );

    const row = await tick(app, id);

    expect(row.status).toBe("done");
    expect(row.mergedAt).not.toBeNull();
    expect(row.archivedAt).not.toBeNull();
    expect(row.needsHumanReason).toBeNull();
    expect(row.reviewPostPending).toBeNull();
  });

  it("archive-merged clears review-post-failed after confirming the PR merged", async () => {
    const { app, id } = await createTask(reviewPostFailed);
    const task = await getTask(app, id);
    mockGetPullRequestByNumber.mockResolvedValue({
      merged: true,
      mergedAt: "2026-10-31T09:00:00Z",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/tasks/archive-merged",
      payload: { projectIds: [task.projectId] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ archived: [id], failed: [], remaining: 0 });
    const row = await getTask(app, id);
    expect(row.needsHumanReason).toBeNull();
    expect(row.reviewPostPending).toBeNull();
  });

  it("closing-PR backfill clears review-post-failed", async () => {
    const { app, id } = await createTask({
      status: "backlog",
      issueNumber: 701,
      prNumber: null,
      ...reviewPostFailed,
    });
    const task = await getTask(app, id);
    gh.getMergedClosingPullRequest.mockResolvedValue({
      number: 77,
      mergedAt: "2026-10-31T09:00:00Z",
    });

    await syncUnlabeledIssueToLocal(app, task, projectOf(app, task), "GitHub issue was closed");

    const row = await getTask(app, id);
    expect(row).toMatchObject({
      status: "done",
      prNumber: 77,
      needsHumanReason: null,
      reviewPostPending: null,
    });
    expect(row.mergedAt).toEqual(new Date("2026-10-31T09:00:00Z"));
    expect(row.archivedAt).not.toBeNull();
  });
});

describe("#2865 — an approved task's PR ends without Mullion's merge", () => {
  // An approved (`done`) task's PR can end without Mullion's own merge: closed
  // WITHOUT merging, or merged by hand with no webhook delivered. The `→ done`
  // sync leaves the issue open until the merge, so both must be caught by the
  // reconciler: the merge sweep's `already-done` arm, and the re-poll behind
  // it for tasks nobody asked Mullion to merge.
  const prState = (overrides: Record<string, unknown>) =>
    mockPr({ title: "chore: something", mergeableState: "blocked", mergedAt: null, ...overrides });
  const closedUnmerged = () => prState({ state: "closed", merged: false });
  const merged = () => prState({ state: "closed", merged: true, mergedAt: "2026-11-10T00:00:00Z" });

  beforeEach(() => {
    resetRepollLedgerForTests();
    // The branch cleanup shells out to git; it is not what is under test.
    vi.spyOn(taskApprove, "cleanupMergedTaskBranch").mockImplementation(() => {});
  });

  /** An approved task with a PR. `mergeRequested` = the project asked Mullion to merge it. */
  async function createTask(
    app: TestApp,
    { mergeRequested, ...overrides }: Partial<TaskInsert> & { mergeRequested?: boolean },
  ) {
    const { taskId } = await createDoneTaskWithConflict(app, {
      autoApprove: null,
      projectName: `p-${Math.random()}`,
      title: "approved",
      issueNumber: 55,
      completedAt: new Date(Date.now() - REPOLL_GRACE_MS - 60_000),
      mergeRequestedAt: mergeRequested ? new Date() : null,
      agentCommand: null,
      ...overrides,
    });
    return taskId;
  }

  /** An app with one approved task whose PR reads `pr`. */
  async function appWithTask(
    opts: Parameters<typeof createTask>[1],
    pr: Record<string, unknown> = closedUnmerged(),
  ) {
    const app = await openApp();
    const id = await createTask(app, opts);
    mockGetPullRequestByNumber.mockResolvedValue(pr);
    return { app, id };
  }

  describe("a PR closed without merging", () => {
    it("flags the task, drops the done label, comments once, and keeps the issue open", async () => {
      const { app, id } = await appWithTask({ mergeRequested: true });

      const row = await tick(app, id);

      expect(row.needsHumanReason).toBe("pr-closed");
      expect(row.mergeError).toContain("closed without merging");
      expect(row.mergedAt).toBeNull();
      expect(gh.removeLabel).toHaveBeenCalledWith("tok", "o", "r", 55, LABEL_DONE);
      expect(gh.createComment).toHaveBeenCalledTimes(1);
      expect(gh.createComment).toHaveBeenCalledWith(
        "tok",
        "o",
        "r",
        55,
        expect.stringContaining("closed without merging"),
      );
      expect(gh.closeIssue).not.toHaveBeenCalled();
    });

    it("does not announce again when a human re-arms the merge and the PR is still closed", async () => {
      const { app, id } = await appWithTask({ mergeRequested: true });
      await reconcileTasks(app);
      expect(gh.createComment).toHaveBeenCalledTimes(1);

      // "Merge now" on the card re-arms the sweep.
      await setTask(app, id, { mergeRequestedAt: new Date() });

      expect((await tick(app, id)).needsHumanReason).toBe("pr-closed");
      expect(gh.createComment).toHaveBeenCalledTimes(1);
    });

    it("is cleared when the PR is reopened and merged", async () => {
      const { app, id } = await appWithTask({ mergeRequested: true });
      expect((await tick(app, id)).needsHumanReason).toBe("pr-closed");

      mockGetPullRequestByNumber.mockResolvedValue(merged());
      await setTask(app, id, { mergeRequestedAt: new Date() });

      const row = await tick(app, id);
      expect(row.mergedAt).not.toBeNull();
      expect(row.needsHumanReason).toBeNull();
    });

    it("is found by the re-poll when no merge was ever requested", async () => {
      const { app, id } = await appWithTask({ mergeRequested: false });

      expect((await tick(app, id)).needsHumanReason).toBe("pr-closed");
      expect(gh.createComment).toHaveBeenCalledTimes(1);
    });

    it("flags the task but leaves an issue a human already closed alone", async () => {
      const { app, id } = await appWithTask({ mergeRequested: true });
      gh.getIssueState.mockResolvedValue({ state: "closed", labels: [] });

      expect((await tick(app, id)).needsHumanReason).toBe("pr-closed");
      expect(gh.removeLabel).not.toHaveBeenCalled();
      expect(gh.createComment).not.toHaveBeenCalled();
    });

    it("is still watched once flagged: a PR reopened and hand-merged with no webhook is finished", async () => {
      const { app, id } = await appWithTask({ mergeRequested: false });
      expect((await tick(app, id)).needsHumanReason).toBe("pr-closed");

      // A human reopens the PR and merges it on github.com; no webhook arrives.
      resetRepollLedgerForTests(); // stands in for the six-hour flagged interval elapsing
      mockGetPullRequestByNumber.mockResolvedValue(merged());
      gh.getIssueState.mockResolvedValue({ state: "open", labels: [] });

      const row = await tick(app, id);
      expect(row.mergedAt).not.toBeNull();
      expect(row.needsHumanReason).toBeNull();
      await vi.waitFor(() => expect(gh.closeIssue).toHaveBeenCalledWith("tok", "o", "r", 55));
    });

    it("looks at a flagged task much less often than an unflagged one, and does not announce again", async () => {
      const { app } = await appWithTask({ mergeRequested: false });
      await reconcileTasks(app); // polled and flagged
      await reconcileTasks(app); // inside the flagged interval

      expect(mockGetPullRequestByNumber).toHaveBeenCalledTimes(1);
      expect(gh.createComment).toHaveBeenCalledTimes(1);

      // Even once polled again, a PR that is still closed is not re-announced.
      resetRepollLedgerForTests();
      await reconcileTasks(app);
      expect(mockGetPullRequestByNumber).toHaveBeenCalledTimes(2);
      expect(gh.createComment).toHaveBeenCalledTimes(1);
    });

    it("keeps the explanation when Merge now is clicked on a PR that is still closed", async () => {
      const { app, id } = await appWithTask({ mergeRequested: true });
      const message = (await tick(app, id)).mergeError;
      expect(message).toContain("Merge now");

      // The route's clear: mergeError blanked, the reason kept, the sweep re-armed.
      await setTask(app, id, { mergeError: null, mergeRequestedAt: new Date() });

      const row = await tick(app, id);
      expect(row.needsHumanReason).toBe("pr-closed");
      expect(row.mergeError).toBe(message);
      expect(gh.createComment).toHaveBeenCalledTimes(1);
    });
  });

  describe("the re-poll of an approved task nobody asked Mullion to merge", () => {
    it("marks a hand-merged task merged and closes its issue when no webhook arrived", async () => {
      const { app, id } = await appWithTask({ mergeRequested: false }, merged());

      const row = await tick(app, id);

      expect(row.mergedAt).toEqual(new Date("2026-11-10T00:00:00Z"));
      expect(row.archivedAt).not.toBeNull();
      await vi.waitFor(() => expect(gh.closeIssue).toHaveBeenCalledWith("tok", "o", "r", 55));
    });

    it("leaves a still-open PR alone and looks at it at most once per interval", async () => {
      const { app, id } = await appWithTask({ mergeRequested: false }, prState({}));

      await reconcileTasks(app);

      expect(mockGetPullRequestByNumber).toHaveBeenCalledTimes(1);
      const row = await tick(app, id);
      expect(mockGetPullRequestByNumber).toHaveBeenCalledTimes(1);
      expect(row.mergedAt).toBeNull();
      expect(row.needsHumanReason).toBeNull();
      expect(gh.closeIssue).not.toHaveBeenCalled();
    });

    for (const [title, overrides] of [
      ["does not poll an archived task", { archivedAt: new Date() }],
      [
        "does not poll a task approved moments ago (the webhook normally wins that race)",
        { completedAt: new Date() },
      ],
    ] as [string, Partial<TaskInsert>][]) {
      it(title, async () => {
        const { app } = await appWithTask({ mergeRequested: false, ...overrides }, merged());

        await reconcileTasks(app);

        expect(mockGetPullRequestByNumber).not.toHaveBeenCalled();
      });
    }

    it("survives one PR's lookup failing and still handles the next task", async () => {
      const app = await openApp();
      const failing = await createTask(app, {
        mergeRequested: false,
        issueNumber: 56,
        prNumber: 8,
      });
      const ok = await createTask(app, { mergeRequested: false, issueNumber: 57, prNumber: 9 });
      mockGetPullRequestByNumber.mockImplementation(
        async (_t: string, _o: string, _r: string, n: number) => {
          if (n === 8) throw new Error("404");
          return merged();
        },
      );

      await reconcileTasks(app);

      expect((await getTask(app, failing)).mergedAt).toBeNull();
      expect((await getTask(app, ok)).mergedAt).not.toBeNull();
    });
  });
});
