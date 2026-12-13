// A PR whose review comments were not all read is neither approved nor merged.
import { describe, it, expect, vi } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks as m,
  setupReconcilerTestLifecycle,
  getTask,
  openApp,
  createAutoApproveCandidate,
  createDoneTaskWithPendingMerge,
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
setupReconcilerTestLifecycle("task-review-comments-gate");

const REASON = "review-comments-incomplete";

function arrange(truncated: boolean) {
  m.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  m.mockResolveGitHubToken.mockResolvedValue("tok");
  m.mockGetPullRequestByNumber.mockResolvedValue(mockPr({}));
  m.mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
  m.mockFetchPullRequestReviewThreads.mockResolvedValue({
    viewerLogin: null,
    threads: [],
    truncated,
  });
}

describe("incomplete review comments", () => {
  it("holds auto-approve and says why, then clears once all are read", async () => {
    const app = await openApp();
    const { taskId } = await createAutoApproveCandidate(app);
    arrange(true);

    await reconcileTasks(app);
    expect(await getTask(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: REASON,
    });

    const { resetAutoApproveBackoff } =
      await import("../../src/services/task-reconciler-shared.js");
    resetAutoApproveBackoff(taskId);
    arrange(false);
    await reconcileTasks(app);
    expect(await getTask(app, taskId)).toMatchObject({ needsHumanReason: null, mergeError: null });
    await app.close();
  });

  it("holds auto-approve when the comments cannot be read", async () => {
    const app = await openApp();
    const { taskId } = await createAutoApproveCandidate(app);
    arrange(false);
    m.mockFetchPullRequestReviewThreads.mockRejectedValue(new Error("boom"));

    await reconcileTasks(app);

    expect((await getTask(app, taskId)).status).toBe("reviewing");
    await app.close();
  });

  it("holds the merge of an approved task and says why", async () => {
    const app = await openApp();
    const { taskId } = await createDoneTaskWithPendingMerge(app);
    arrange(true);

    await reconcileTasks(app);

    expect(m.mockMergePullRequest).not.toHaveBeenCalled();
    expect((await getTask(app, taskId)).needsHumanReason).toBe(REASON);
    await app.close();
  });
});
