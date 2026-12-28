// A task sent back (POST /api/tasks/:id/reject) while the merge sweep is
// working on it must not be merged, and cannot be sent back mid-merge. The
// workflow-conflict merge call's case is in task-merge-workflow.test.ts.
import { describe, it, expect, vi, beforeEach } from "vitest";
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

/** The stale-base lookup: the last await before the `clean` merge call. */
const baseChanges = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/task-pr-blocked.js", () => ({ processBlockedPrs: vi.fn() }));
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
vi.mock("../../src/services/task-pr-base-changes.js", () => ({
  readBaseChangesSinceChecks: baseChanges,
}));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockMergePullRequest,
  mockResumeTaskWorktree,
  mockRebaseRemoteHostBranch,
  mockPushHostBranch,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-reconciler-merge-send-back");

beforeEach(() => {
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockGetPullRequestByNumber.mockResolvedValue(mockPr());
  mockMergePullRequest.mockResolvedValue({ merged: true, sha: "sha-merged" });
  baseChanges.mockReset().mockResolvedValue({ state: "current" });
  mockResumeTaskWorktree.mockResolvedValue({ path: "/tmp", branch: "mullion/task-x" });
});

/** Makes `mock`'s next call wait until `release()`. */
function hold(mock: ReturnType<typeof vi.fn>, value: unknown) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let reached = false;
  mock.mockImplementationOnce(async () => {
    reached = true;
    await released;
    return value;
  });
  return { release, reached: () => vi.waitFor(() => expect(reached).toBe(true)) };
}

async function pendingMerge(app: TestApp, prNumber = 9) {
  const { taskId } = await createDoneTaskWithPendingMerge(app, prNumber);
  await setTask(app, taskId, { agentCommand: "claude", branchName: "mullion/task-x" });
  return taskId;
}

const sendBack = (app: TestApp, taskId: number) =>
  app.inject({
    method: "POST",
    url: `/api/tasks/${taskId}/reject`,
    payload: { feedback: "not yet" },
  });

async function expectSentBack(app: TestApp, taskId: number) {
  const row = await getTask(app, taskId);
  expect(row.status).toBe("in_progress");
  expect(row.mergedAt).toBeNull();
  expect(row.archivedAt).toBeNull();
}

describe("merge sweep: a task sent back while its merge is pending", () => {
  it.each([
    ["the PR read", () => hold(mockGetPullRequestByNumber, mockPr())],
    [
      "the PR read of a merged PR",
      () => hold(mockGetPullRequestByNumber, mockPr({ merged: true })),
    ],
    ["the last lookup before the merge call", () => hold(baseChanges, { state: "current" })],
  ])("is left alone when sent back during %s", async (_title, holdRead) => {
    const app = await openApp();
    const taskId = await pendingMerge(app);
    const read = holdRead();

    const tick = reconcileTasks(app);
    await read.reached();
    expect((await sendBack(app, taskId)).statusCode).toBe(200);
    read.release();
    await tick;

    expect(mockMergePullRequest).not.toHaveBeenCalled();
    await expectSentBack(app, taskId);
  });

  it("merges the first of two candidates and not the one sent back meanwhile", async () => {
    const app = await openApp();
    const first = await pendingMerge(app);
    const second = await pendingMerge(app, 10);
    const read = hold(mockGetPullRequestByNumber, mockPr());

    const tick = reconcileTasks(app);
    await read.reached();
    expect((await sendBack(app, second)).statusCode).toBe(200);
    read.release();
    await tick;

    expect(mockMergePullRequest.mock.calls.map((call) => call[3])).toEqual([9]);
    expect((await getTask(app, first)).mergedAt).not.toBeNull();
    await expectSentBack(app, second);
  });

  it("does not merge when the merge override changed during the visit", async () => {
    const app = await openApp();
    const taskId = await pendingMerge(app);
    const read = hold(baseChanges, { state: "current" });

    const tick = reconcileTasks(app);
    await read.reached();
    await setTask(app, taskId, { mergeOverrideHeadSha: "sha-head" });
    read.release();
    await tick;

    expect(mockMergePullRequest).not.toHaveBeenCalled();
    expect((await getTask(app, taskId)).mergeError).toBeNull();
  });

  it("does not push a rebase for a task sent back while it ran", async () => {
    const app = await openApp();
    const taskId = await pendingMerge(app);
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "behind" }));
    const rebase = hold(mockRebaseRemoteHostBranch, {
      ok: true,
      value: { ok: true, headSha: "new", remoteHeadSha: "old" },
    });

    const tick = reconcileTasks(app);
    await rebase.reached();
    expect((await sendBack(app, taskId)).statusCode).toBe(200);
    rebase.release();
    await tick;

    expect(mockPushHostBranch).not.toHaveBeenCalled();
    expect((await getTask(app, taskId)).mergeError).toBeNull();
  });

  it("refuses the send back while the merge call is in flight, and allows it after", async () => {
    const app = await openApp();
    const taskId = await pendingMerge(app);
    const merge = hold(mockMergePullRequest, { merged: true, sha: "sha-merged" });

    const tick = reconcileTasks(app);
    await merge.reached();
    const res = await sendBack(app, taskId);

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("merge of the task's pull request is running");
    expect((await getTask(app, taskId)).status).toBe("done");
    merge.release();
    await tick;
    expect((await getTask(app, taskId)).mergedAt).not.toBeNull();
  });

  it("releases the marker when the merge call fails", async () => {
    const app = await openApp();
    const taskId = await pendingMerge(app);
    mockMergePullRequest.mockRejectedValue(new Error("405 not mergeable"));

    await reconcileTasks(app);

    expect((await getTask(app, taskId)).mergeError).toContain("Merge attempt failed");
    expect((await sendBack(app, taskId)).statusCode).toBe(200);
  });

  it("refuses a send back whose worktree was being recreated as the merge call started", async () => {
    const app = await openApp();
    const taskId = await pendingMerge(app);
    const resume = hold(mockResumeTaskWorktree, { path: "/tmp", branch: "mullion/task-x" });
    const merge = hold(mockMergePullRequest, { merged: true, sha: "sha-merged" });

    const res = sendBack(app, taskId).then((r) => r);
    await resume.reached();
    const tick = reconcileTasks(app);
    await merge.reached();
    resume.release();

    expect((await res).statusCode).toBe(409);
    expect((await getTask(app, taskId)).status).toBe("done");
    merge.release();
    await tick;
  });
});
