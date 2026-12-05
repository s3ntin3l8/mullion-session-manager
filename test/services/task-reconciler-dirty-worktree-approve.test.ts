// Three consecutive dirty-tree auto-approve refusals park the task; a later
// clean attempt clears the reason (#3553). The promote outcome is mocked —
// the streak, not git, is what this file checks.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  reconcilerMocks,
  mockPushDeliveryFactory,
  mockHermesIntegrationFactory,
  mockHermesTaskReviewFactory,
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  mockTaskReseedFactory,
  mockHostGitFactory,
  mockGitWorktreeFactory,
  mockGithubIntegrationFactory,
  mockGithubWriteFactory,
  mockGithubFactory,
  setupReconcilerTestLifecycle,
  restorePassThroughMocks,
  getTask,
  createAutoApproveCandidate,
  mockPr,
  ciRun,
  openApp,
  setTask,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => mockGithubFactory(io));

const { reconcileTasks, resetAutoApproveBackoff } =
  await import("../../src/services/task-reconciler.js");

const {
  mockPromoteTaskToPR,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
} = reconcilerMocks;

describe("auto-approve dirty-tree streak (#3553)", () => {
  setupReconcilerTestLifecycle("task-reconciler-dirty-worktree-approve");

  beforeEach(() => {
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockGetPullRequestByNumber.mockResolvedValue(mockPr());
    mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
  });

  afterEach(async () => {
    restorePassThroughMocks();
  });

  async function tick(app: TestApp, taskId: number) {
    resetAutoApproveBackoff(taskId);
    await reconcileTasks(app);
  }

  it("parks after three consecutive dirty-tree refusals and clears on a clean approve", async () => {
    const app = await openApp();
    const { taskId } = await createAutoApproveCandidate(app);
    mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "dirty-tree" });

    await tick(app, taskId);
    await tick(app, taskId);
    expect((await getTask(app, taskId)).needsHumanReason).toBeNull();
    await tick(app, taskId);

    expect((await getTask(app, taskId)).status).toBe("reviewing");
    expect((await getTask(app, taskId)).needsHumanReason).toBe("dirty-worktree");

    mockPromoteTaskToPR.mockResolvedValueOnce({
      ok: true,
      prUrl: "https://github.com/o/r/pull/9",
      prNumber: 9,
    });
    await tick(app, taskId);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("done");
    expect(row.needsHumanReason).toBeNull();
  });

  it("does not count a refusal that never read the tree, and does not clobber another reason", async () => {
    const app = await openApp();
    const { taskId } = await createAutoApproveCandidate(app);
    await setTask(app, taskId, { needsHumanReason: "cap" });
    mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "dirty-tree" });

    await tick(app, taskId);
    await tick(app, taskId);
    await tick(app, taskId);

    expect((await getTask(app, taskId)).needsHumanReason).toBe("cap");

    const broken = await createAutoApproveCandidate(app);
    mockPromoteTaskToPR.mockResolvedValueOnce({ ok: false, reason: "dirty-tree" });
    await tick(app, broken.taskId);
    mockPromoteTaskToPR.mockResolvedValueOnce({ ok: false, reason: "dirty-tree" });
    await tick(app, broken.taskId);
    mockPromoteTaskToPR.mockResolvedValueOnce({ ok: false, reason: "no-worktree" });
    await tick(app, broken.taskId);
    mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "dirty-tree" });
    await tick(app, broken.taskId);
    await tick(app, broken.taskId);
    expect((await getTask(app, broken.taskId)).needsHumanReason).toBeNull();
    await tick(app, broken.taskId);
    expect((await getTask(app, broken.taskId)).needsHumanReason).toBe("dirty-worktree");
  });
});
