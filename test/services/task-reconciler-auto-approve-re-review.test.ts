// #4443 — a re-review asked while the auto-approve sweep is visiting the task
// must win over the approval the sweep was about to complete.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  restorePassThroughMocks,
  createAutoApproveCandidate,
  getTask,
  openApp,
  setTask,
  mockPr,
  ciRun,
} from "../helpers/task-reconciler-harness.js";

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

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");

const {
  mockPromoteTaskToPR,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockHermesUsable,
  mockDispatchTaskReview,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-reconciler-auto-approve-re-review");

beforeEach(() => {
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockGetPullRequestByNumber.mockResolvedValue(mockPr());
  mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
  mockPromoteTaskToPR.mockReset().mockResolvedValue({
    ok: true,
    prUrl: "https://github.com/o/r/pull/9",
    prNumber: 9,
  });
});

afterEach(() => {
  mockHermesUsable.mockReset().mockReturnValue(false);
  restorePassThroughMocks();
});

const hermesReview = () => ({
  reviewSessionId: null,
  reviewFindingsIngestedSessionId: null,
  reviewRunId: "run_approved",
  reviewRunDispatchedAt: new Date(),
  reviewRunHeadSha: "sha-head",
  reviewRunIngestedId: "run_approved",
});

async function reReview(app: TestApp, taskId: number) {
  const res = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/re-review` });
  expect(res.statusCode).toBe(200);
}

/** A candidate reviewed by Hermes, on a project whose next review is Hermes too. */
async function hermesCandidate() {
  mockHermesUsable.mockReturnValue(true);
  mockDispatchTaskReview.mockReset().mockResolvedValue({
    runId: "run_next",
    status: "queued",
    replayed: false,
    idempotencyKey: "k",
    sessionId: "s",
  });
  const app = await openApp();
  const created = await createAutoApproveCandidate(app, {
    ...hermesReview(),
    reviewAgent: "hermes",
    worktreePath: "/tmp",
    agentCommand: "codex",
  });
  return { app, ...created };
}

describe("auto-approve and a re-review made meanwhile (#4443)", { timeout: 90_000 }, () => {
  it("stays reviewing when re-reviewed during the promotion, and dispatches the new review", async () => {
    const { app, taskId, projectId } = await hermesCandidate();
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { mergeOnApprove: true },
    });
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const promoting = new Promise<void>((resolve) => (started = resolve));
    mockPromoteTaskToPR.mockImplementationOnce(async () => {
      started();
      await held;
      return { ok: true, prUrl: "https://github.com/o/r/pull/9", prNumber: 9 };
    });

    const sweep = reconcileTasks(app);
    await promoting;
    await reReview(app, taskId);
    release();
    await sweep;

    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.mergeRequestedAt).toBeNull();
    expect(row.completedAt).toBeNull();

    await reconcileTasks(app);
    expect((await getTask(app, taskId)).reviewRunId).toBe("run_next");
  });

  it("does not promote when re-reviewed during the CI lookup", async () => {
    const { app, taskId } = await hermesCandidate();
    mockFetchRunsForHead.mockImplementationOnce(async () => {
      await reReview(app, taskId);
      return ciRun("success");
    });

    await reconcileTasks(app);

    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.autoApproveHold).toBeNull();
  });

  it("keeps a dirty-worktree hold when the comparison is lost before the tree is read", async () => {
    const { app, taskId } = await hermesCandidate();
    await setTask(app, taskId, { needsHumanReason: "dirty-worktree" });
    mockFetchRunsForHead.mockImplementationOnce(async () => {
      await setTask(app, taskId, { reviewingAt: new Date(Date.now() + 5_000) });
      return ciRun("success");
    });

    await reconcileTasks(app);

    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
    expect((await getTask(app, taskId)).needsHumanReason).toBe("dirty-worktree");
  });

  it.each([
    { review: "a session review", overrides: () => ({ lastReviewVerdictAt: new Date() }) },
    { review: "a Hermes run", overrides: hermesReview },
  ])("still completes an undisturbed auto-approval of $review", async ({ overrides }) => {
    const app = await openApp();
    const { taskId } = await createAutoApproveCandidate(app, overrides());

    await reconcileTasks(app);

    expect((await getTask(app, taskId)).status).toBe("done");
  });
});
