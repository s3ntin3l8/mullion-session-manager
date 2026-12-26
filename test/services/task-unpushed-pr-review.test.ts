// #4631 — the workflow-approval retry pushes a reviewing task's later commits:
// only from an idle worker, and never keeping a verdict that did not cover them.
// Driven through the reconciler tick.
import { describe, it, expect, vi } from "vitest";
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

const ahead = vi.hoisted(() => vi.fn());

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
vi.mock("../../src/services/task-worktree-ahead.js", () => ({ worktreeAheadOfPr: ahead }));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { sessions } = await import("../../src/db/schema.js");
const { resetUnpushedPrHeadRead } = await import("../../src/services/task-unpushed-pr.js");
const { resetDraftPrRetryBackoff, resetAutoApproveBackoff } =
  await import("../../src/services/task-reconciler.js");

const {
  mockOpenDraftPRForTask,
  mockResolveHostGitStatus,
  mockGetPullRequestByNumber,
  mockPromoteTaskToPR,
} = reconcilerMocks;

const MIN = 60_000;
const SHELL_JOB = { id: "b1", type: "shell", status: "running", description: "tests" };

describe("reconcileTasks — the push of an approved workflow change (#4631)", () => {
  setupReconcilerTestLifecycle("task-unpushed-pr-review");

  /** A reviewing task with an approving session verdict from five minutes ago. */
  async function approvedWithUnpushedHead() {
    const app = await openApp();
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    const { taskId } = await createSessionAndTaskWithBase(app, "in_progress");
    // Task ids repeat between cases, and both ledgers are module-level.
    resetDraftPrRetryBackoff(taskId);
    resetUnpushedPrHeadRead(taskId);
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
      workflowApprovedSha: "a".repeat(40),
      reviewSessionId: reviewer.id,
      reviewFindingsIngestedSessionId: reviewer.id,
      lastReviewVerdict: "approved",
      lastReviewVerdictAt: new Date(Date.now() - 5 * MIN),
    });
    let prHead = "sha-pushed";
    ahead.mockReset().mockImplementation(async () => ({ ahead: prHead !== "tip", tip: "tip" }));
    reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("tok");
    reconcilerMocks.mockFetchRunsForHead.mockResolvedValue(h.ciRun("success"));
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("tip", true));
    // Unknown until the push, so auto-approve waits out the first tick.
    mockGetPullRequestByNumber.mockImplementation(async () =>
      prHead === "tip"
        ? h.mockPr({ headSha: prHead, mergeable: true, mergeableState: "clean" })
        : h.mockPr({ headSha: prHead, mergeable: null, mergeableState: "unknown" }),
    );
    mockPromoteTaskToPR.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
    mockOpenDraftPRForTask.mockImplementation(async () => {
      prHead = "tip";
      return { ok: true, prUrl: "https://github.com/o/r/pull/9", prNumber: 9 };
    });
    return { app, taskId, reviewerId: reviewer.id };
  }

  it.each([
    ["is in a turn", { lastTurnEndedAt: null }],
    [
      "has a background command running",
      { lastTurnEndedAt: Date.now() - 20 * MIN, outstandingBackgroundTasks: [SHELL_JOB] },
    ],
  ])("pushes nothing while the worker %s", async (_title, info) => {
    const { app } = await approvedWithUnpushedHead();
    mockSessionInfo(app, info);

    await reconcileTasks(app);

    expect(ahead).toHaveBeenCalled();
    expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
  });

  it("drops the verdict when the worker ended a turn after it", async () => {
    const { app, taskId } = await approvedWithUnpushedHead();
    mockSessionInfo(app, { lastTurnEndedAt: Date.now() });

    await reconcileTasks(app);
    resetAutoApproveBackoff(taskId);
    await reconcileTasks(app);

    expect(mockOpenDraftPRForTask).toHaveBeenCalledTimes(1);
    const row = await getTask(app, taskId);
    expect(row.reviewFindingsIngestedSessionId).not.toBe(row.reviewSessionId);
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
  });

  it("keeps the verdict when the worker's last turn ended before it", async () => {
    const { app, taskId, reviewerId } = await approvedWithUnpushedHead();
    mockSessionInfo(app, { lastTurnEndedAt: Date.now() - 20 * MIN });

    await reconcileTasks(app);
    expect((await getTask(app, taskId)).reviewSessionId).toBe(reviewerId);
    resetAutoApproveBackoff(taskId);
    await reconcileTasks(app);

    expect(mockOpenDraftPRForTask).toHaveBeenCalledTimes(1);
    expect(mockPromoteTaskToPR).toHaveBeenCalledTimes(1);
  });
});
