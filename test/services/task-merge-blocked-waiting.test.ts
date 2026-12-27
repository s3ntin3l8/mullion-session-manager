// #4565 — whether a merge hold is only waiting (`tasks.mergeWaiting`), for both
// held merge states, driven through reconcileTasks.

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
const { resetMergeBackoff } = await import("../../src/services/task-merge-backoff.js");
const { parkOffBranch } = await import("../../src/services/task-off-branch.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockGetPullRequestReviewDecision,
  mockFetchCheckRunsForHead,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-merge-blocked-waiting");

beforeEach(() => {
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
});

const green = { name: "lint", conclusion: "success" };
const running = { name: "visual / visual-check", conclusion: null };
const WAITING = "Waiting for 1 check: visual / visual-check";

async function pendingMerge(mergeableState: string) {
  mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState }));
  const app = await openApp();
  const { taskId } = await createDoneTaskWithPendingMerge(app);
  return { app, taskId };
}

async function tick(app: TestApp, taskId: number) {
  resetMergeBackoff(taskId);
  await reconcileTasks(app);
  return getTask(app, taskId);
}

describe.each(["blocked", "unstable"])("reconcileTasks — a waiting '%s' hold", (state) => {
  it("is waiting, and names the check, while checks only run", async () => {
    const { app, taskId } = await pendingMerge(state);
    mockFetchCheckRunsForHead.mockResolvedValue([green, running]);

    const row = await tick(app, taskId);

    expect(row.mergeError).toBe(WAITING);
    expect(row.mergeWaiting).toBe(true);
  });

  it.each(["failure", "cancelled"])("is not waiting with a %s check", async (conclusion) => {
    const { app, taskId } = await pendingMerge(state);
    mockFetchCheckRunsForHead.mockResolvedValue([running, { name: "e2e", conclusion }]);

    const row = await tick(app, taskId);

    expect(row.mergeError).toContain("e2e");
    expect(row.mergeWaiting).toBe(false);
  });

  it("is not waiting when the check list cannot be read", async () => {
    const { app, taskId } = await pendingMerge(state);
    mockFetchCheckRunsForHead.mockRejectedValue(new Error("boom"));

    const row = await tick(app, taskId);

    expect(row.mergeError).not.toBeNull();
    expect(row.mergeWaiting).toBe(false);
  });

  it("stops waiting on the attempt that finds a check red", async () => {
    const { app, taskId } = await pendingMerge(state);
    mockFetchCheckRunsForHead.mockResolvedValue([running]);
    expect((await tick(app, taskId)).mergeWaiting).toBe(true);

    mockFetchCheckRunsForHead.mockResolvedValue([{ ...running, conclusion: "failure" }]);
    const row = await tick(app, taskId);

    expect(row.mergeWaiting).toBe(false);
  });

  it("has no waiting flag left once the PR is merged", async () => {
    const { app, taskId } = await pendingMerge(state);
    mockFetchCheckRunsForHead.mockResolvedValue([running]);
    expect((await tick(app, taskId)).mergeWaiting).toBe(true);

    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ state: "closed", merged: true }));
    const row = await tick(app, taskId);

    expect(row.mergedAt).not.toBeNull();
    expect(row.mergeError).toBeNull();
    expect(row.mergeWaiting).toBe(false);
  });
});

describe("reconcileTasks — a 'blocked' hold that needs a person", () => {
  it("is not waiting while a required review is missing, running checks or not", async () => {
    const { app, taskId } = await pendingMerge("blocked");
    mockGetPullRequestReviewDecision.mockResolvedValue("REVIEW_REQUIRED");
    mockFetchCheckRunsForHead.mockResolvedValue([running]);

    expect((await tick(app, taskId)).mergeWaiting).toBe(false);
  });

  it("is not waiting when the review decision could not be read", async () => {
    const { app, taskId } = await pendingMerge("blocked");
    mockGetPullRequestReviewDecision.mockRejectedValue(new Error("boom"));
    mockFetchCheckRunsForHead.mockResolvedValue([running]);

    const row = await tick(app, taskId);

    expect(row.mergeError).toBe(WAITING);
    expect(row.mergeWaiting).toBe(false);
  });

  it("is not waiting with an unresolved review thread, running checks or not", async () => {
    const { app, taskId } = await pendingMerge("blocked");
    reconcilerMocks.mockFetchPullRequestReviewThreads.mockResolvedValue({
      viewerLogin: null,
      threads: [{ isResolved: false, comments: [{ author: "octocat", body: "Rename this." }] }],
      truncated: false,
    });
    mockFetchCheckRunsForHead.mockResolvedValue([running]);

    const row = await tick(app, taskId);

    expect(row.mergeError).toContain("conversation");
    expect(row.mergeWaiting).toBe(false);
  });

  it("keeps a refreshed branch's note waiting before any check has registered", async () => {
    const { app, taskId } = await pendingMerge("blocked");
    const note = "main changed 1 file of this pull request: updated the branch, waiting for checks";
    await setTask(app, taskId, { mergeError: note });
    mockFetchCheckRunsForHead.mockResolvedValue([]);

    const row = await tick(app, taskId);

    expect(row.mergeError).toBe(note);
    expect(row.mergeWaiting).toBe(true);
    expect(row.needsHumanReason).toBeNull();
  });

  it("is not waiting once a stalled status replaces the message", async () => {
    const { app, taskId } = await pendingMerge("blocked");
    const startedAt = new Date(Date.now() - 45 * 60_000).toISOString();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "lint", conclusion: "success", status: "completed", app: "github-actions" },
      { name: "codecov/patch", conclusion: null, status: "in_progress", app: "codecov", startedAt },
    ]);
    reconcilerMocks.mockFetchRunsForHead.mockResolvedValue([]);

    const row = await tick(app, taskId);

    expect(row.mergeError).toContain('"codecov/patch" has been pending');
    expect(row.needsHumanReason).toBeNull();
    expect(row.mergeWaiting).toBe(false);
  });
});

describe("a waiting hold sent back to its worker", () => {
  it("has no waiting flag left", async () => {
    const { app, taskId } = await pendingMerge("blocked");
    mockFetchCheckRunsForHead.mockResolvedValue([running]);
    expect((await tick(app, taskId)).mergeWaiting).toBe(true);
    await setTask(app, taskId, { agentCommand: "claude" });
    reconcilerMocks.mockResumeTaskWorktree.mockResolvedValue({
      path: "/tmp/wt",
      branch: "mullion/task-x",
      baseSha: "sha-base",
    });

    const res = await app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/reject`,
      payload: { feedback: "Also rename it." },
    });

    expect(res.statusCode).toBe(200);
    const row = await getTask(app, taskId);
    expect(row.mergeError).toBeNull();
    expect(row.mergeWaiting).toBe(false);
  });
});

describe("parkOffBranch — a waiting hold needs a person again", () => {
  it("replaces a waiting hold with the note", async () => {
    const { app, taskId } = await pendingMerge("blocked");
    mockFetchCheckRunsForHead.mockResolvedValue([running]);
    const held = await tick(app, taskId);
    expect(held.mergeWaiting).toBe(true);

    parkOffBranch(app, held, "The worktree is on a detached HEAD");

    const row = await getTask(app, taskId);
    expect(row.mergeWaiting).toBe(false);
    expect(row.mergeError).toBe("The worktree is on a detached HEAD");
  });

  it("keeps a recorded failure's own message", async () => {
    const { app, taskId } = await pendingMerge("blocked");
    await setTask(app, taskId, { mergeError: "Merge attempt failed: boom" });

    parkOffBranch(app, await getTask(app, taskId), "The worktree is on a detached HEAD");

    expect((await getTask(app, taskId)).mergeError).toBe("Merge attempt failed: boom");
  });
});
