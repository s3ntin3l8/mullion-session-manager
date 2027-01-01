// #4570 — a worker still running its tests is waited for, and what it commits
// after the handoff is pushed. Driven through the reconciler tick.
import { eq } from "drizzle-orm";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  createSessionAndTaskWithBase,
  getTask,
  gitStatus,
  mockSessionInfo,
  openApp,
  reconcilerMocks,
  setTask,
  setupReconcilerTestLifecycle,
} from "../helpers/task-reconciler-harness.js";

const git = vi.hoisted(() => ({ sha: vi.fn(), inProgress: vi.fn() }));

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
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));
vi.mock("../../src/services/git-refs.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveCommitSha: git.sha,
}));
vi.mock("../../src/services/git-branch-ops.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  operationInProgress: git.inProgress,
}));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { MAX_REBASE_ATTEMPTS } = await import("../../src/services/task-auto-rebase.js");
const { recordTaskPush } = await import("../../src/services/task-push-record.js");
const { sessions } = await import("../../src/db/schema.js");

const {
  mockOpenDraftPRForTask,
  mockResolveHostGitStatus,
  mockGetPullRequestByNumber,
  mockPromoteTaskToPR,
} = reconcilerMocks;

const MIN = 60_000;
const SHELL_JOB = { id: "b1", type: "shell", status: "running", description: "tests" };

function reportCpu(app: TestApp, sessionId: number, busyCores: number | null) {
  vi.spyOn(app.resourceManager, "current").mockReturnValue({
    coresForAll: 4,
    guaranteedCores: 2,
    borrowCores: 4,
    otherBusyCores: 0,
    sessions: { [String(sessionId)]: { busyCores, share: 2, workers: 2, working: true } },
  });
}

describe("reconcileTasks — work that outlives the handoff (#4570)", () => {
  setupReconcilerTestLifecycle("task-reconciler-late-commits");

  describe("a background command after the turn", () => {
    it.each([
      ["is waited for while the session uses the processor", 10, 2, "in_progress"],
      ["is handed off after 45 minutes even so", 46, 2, "reviewing"],
      ["is handed off after five when it uses no processor", 10, 0, "reviewing"],
      ["is handed off after five when the use is unknown", 10, null, "reviewing"],
      ["is handed off after five without a report", 10, undefined, "reviewing"],
    ] as const)("%s", async (_title, endedMinAgo, busyCores, status) => {
      const app = await openApp();
      const claimedAt = new Date(Date.now() - 60 * MIN);
      const { taskId, sessionId } = await createSessionAndTaskWithBase(
        app,
        "in_progress",
        claimedAt,
      );
      const endedAt = Date.now() - endedMinAgo * MIN;
      mockSessionInfo(app, { lastTurnEndedAt: endedAt, outstandingBackgroundTasks: [SHELL_JOB] });
      if (busyCores !== undefined) reportCpu(app, sessionId, busyCores);
      mockResolveHostGitStatus.mockResolvedValue(gitStatus("abcdef1", true));

      await reconcileTasks(app);

      expect((await getTask(app, taskId)).status).toBe(status);
    });
  });

  describe("commits made after the handoff", () => {
    // The worktree's branch tip, and the pull request head GitHub reports.
    let tip = "sha-pushed";
    let prHead = "sha-pushed";

    beforeEach(() => {
      tip = "sha-pushed";
      prHead = "sha-pushed";
      git.sha.mockReset().mockImplementation(async () => tip);
      git.inProgress.mockReset().mockResolvedValue(false);
    });

    /** A reviewing task whose approving review was ingested, pushed as `sha-pushed`. */
    async function handedOff(values: Record<string, unknown> = {}) {
      const app = await openApp();
      vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
      const { taskId, sessionId } = await createSessionAndTaskWithBase(app, "in_progress");
      const projectId = (await getTask(app, taskId)).projectId;
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { autoApprove: true },
      });
      const reviewer = app.db
        .insert(sessions)
        .values({ projectId, command: "claude", cwd: "/tmp", status: "active" })
        .returning()
        .get();
      await setTask(app, taskId, {
        status: "reviewing",
        reviewingAt: new Date(Date.now() - 10 * MIN),
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        lastPushedHeadSha: "sha-pushed",
        lastPushedAt: new Date(Date.now() - 10 * MIN),
        reviewSessionId: reviewer.id,
        reviewFindingsIngestedSessionId: reviewer.id,
        lastReviewVerdict: "approved",
        lastReviewVerdictAt: new Date(),
        rebaseAttempts: MAX_REBASE_ATTEMPTS,
        lastAutoReturnReason: "conflict",
        ...values,
      });
      mockSessionInfo(app, { lastTurnEndedAt: Date.now() });
      reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
      reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("tok");
      reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(h.ciRun("success"));
      mockResolveHostGitStatus.mockImplementation(async () => gitStatus(tip, true));
      // The rebased head no longer conflicts.
      mockGetPullRequestByNumber.mockImplementation(async () =>
        h.mockPr(
          prHead === "sha-pushed"
            ? { headSha: prHead, mergeable: false, mergeableState: "dirty" }
            : { headSha: prHead, mergeable: true, mergeableState: "clean" },
        ),
      );
      mockOpenDraftPRForTask.mockImplementation(async (...args: unknown[]) => {
        const compared = args[4] as { sourceSha: string };
        recordTaskPush(app, taskId, compared.sourceSha);
        prHead = compared.sourceSha;
        (args[5] as () => void)();
        return { ok: true, prUrl: "https://github.com/o/r/pull/9", prNumber: 9 };
      });
      return { app, taskId, sessionId };
    }

    it("pushes a rebase made after the task was parked, once, and unparks it", async () => {
      const { app, taskId } = await handedOff();
      await reconcileTasks(app);
      expect((await getTask(app, taskId)).needsHumanReason).toBe("rebase-exhausted");

      tip = "sha-rebased";
      await reconcileTasks(app);
      await reconcileTasks(app);

      expect(mockOpenDraftPRForTask).toHaveBeenCalledTimes(1);
      expect(mockOpenDraftPRForTask.mock.calls[0]![4]).toEqual({
        expectedRemoteSha: "sha-pushed",
        sourceSha: "sha-rebased",
      });
      const row = await getTask(app, taskId);
      expect(row.needsHumanReason).toBeNull();
      expect(row.lastPushedHeadSha).toBe("sha-rebased");
      // The verdict was for the old head, and no rebase attempt is given back.
      expect(row.reviewFindingsIngestedSessionId).not.toBe(row.reviewSessionId);
      expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
      expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
    });

    it("re-arms a parked review round instead of approving on the old verdict", async () => {
      const { app, taskId } = await handedOff({
        rebaseAttempts: 0,
        autoReturnCapAnnouncedAt: new Date(),
        needsHumanReason: "ci-still-red",
      });
      mockGetPullRequestByNumber.mockImplementation(async () =>
        h.mockPr({ headSha: prHead, mergeable: true, mergeableState: "clean" }),
      );
      tip = "sha-rebased";
      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.autoReturnCapAnnouncedAt).toBeNull();
      expect(row.needsHumanReason).toBeNull();
      expect(row.humanPushRearmed).toBe(true);
      expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
    });

    it("approves a head with nothing newer in the worktree", async () => {
      const { app } = await handedOff({ rebaseAttempts: 0 });
      mockGetPullRequestByNumber.mockImplementation(async () =>
        h.mockPr({ headSha: prHead, mergeable: true, mergeableState: "clean" }),
      );
      mockPromoteTaskToPR.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
      await reconcileTasks(app);
      expect(mockPromoteTaskToPR).toHaveBeenCalledTimes(1);
    });

    it("parks for a person when the worker is gone", async () => {
      const { app, taskId, sessionId } = await handedOff({ rebaseAttempts: 0 });
      app.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, sessionId)).run();
      tip = "sha-rebased";
      await reconcileTasks(app);
      expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
      expect((await getTask(app, taskId)).needsHumanReason).toBe("head-diverged");
    });

    it("leaves a head somebody else pushed alone", async () => {
      const { app } = await handedOff();
      tip = "sha-rebased";
      prHead = "sha-human";
      await reconcileTasks(app);
      expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
    });

    it.each([
      ["the worker is in a turn", () => ({ lastTurnEndedAt: null })],
      [
        "a background command still runs",
        () => ({ lastTurnEndedAt: Date.now(), outstandingBackgroundTasks: [SHELL_JOB] }),
      ],
      ["no turn ended since the push", () => ({ lastTurnEndedAt: Date.now() - 20 * MIN })],
    ])("pushes nothing and does not approve while %s", async (_title, info) => {
      const { app } = await handedOff({ rebaseAttempts: 0 });
      mockSessionInfo(app, info);
      tip = "sha-rebased";
      mockGetPullRequestByNumber.mockImplementation(async () =>
        h.mockPr({ headSha: prHead, mergeable: true, mergeableState: "clean" }),
      );
      await reconcileTasks(app);
      expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
      expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
    });

    it.each([
      ["the worktree is dirty", () => gitStatus(tip, false, [{ path: "x" }])],
      [
        "the worktree is off the task's branch",
        () => ({
          ok: true,
          value: { isRepo: true, status: { branch: "other", files: [], isClean: true } },
        }),
      ],
    ])("pushes nothing while %s", async (_title, status) => {
      const { app } = await handedOff();
      tip = "sha-rebased";
      mockResolveHostGitStatus.mockImplementation(async () => status());
      await reconcileTasks(app);
      expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
    });

    it("pushes nothing while a rebase is unfinished or a review runs", async () => {
      const { app, taskId } = await handedOff();
      tip = "sha-rebased";
      git.inProgress.mockResolvedValue(true);
      await reconcileTasks(app);
      git.inProgress.mockResolvedValue(false);
      await setTask(app, taskId, { reviewFindingsIngestedSessionId: null });
      await reconcileTasks(app);
      expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
    });

    it("keeps today's behaviour for a row with no recorded push", async () => {
      const { app } = await handedOff({ lastPushedHeadSha: null, lastPushedAt: null });
      tip = "sha-rebased";
      await reconcileTasks(app);
      expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
    });
  });
});
