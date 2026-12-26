// #4566 — a cancelled check on an approved task's PR is re-run by the merge
// sweep, in both held merge states, driven through reconcileTasks.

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

const { mockRerunFailedJobs } = vi.hoisted(() => ({ mockRerunFailedJobs: vi.fn() }));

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
  rerunFailedJobs: mockRerunFailedJobs,
}));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));
// These PRs' base changed none of their files (task-merge-stale-base.test.ts).
vi.mock("../../src/services/task-pr-base-changes.js", () => ({
  readBaseChangesSinceChecks: async () => ({ state: "current" }),
}));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { resetMergeBackoff } = await import("../../src/services/task-merge-backoff.js");
const { resetCiRerunSettleForTests } = await import("../../src/services/task-ci-rerun.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchCheckRunsForHead,
  mockMergePullRequest,
  mockIsWorkflowRunActive,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-reconciler-merge-cancelled");

const NAME = "Mobile CI (iOS mock compile)";
const cancelled = {
  name: NAME,
  conclusion: "cancelled",
  url: "https://github.com/o/r/actions/runs/4242/job/1",
};
const rerunning = `${NAME} was cancelled on GitHub; re-running it`;

beforeEach(() => {
  resetCiRerunSettleForTests();
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockRerunFailedJobs.mockReset().mockResolvedValue(true);
  mockIsWorkflowRunActive.mockReset().mockResolvedValue(false);
  mockFetchCheckRunsForHead.mockResolvedValue([cancelled]);
  mockMergePullRequest.mockClear();
});

/** One sweep past the merge backoff; the settle window stays unless cleared. */
async function sweep(app: TestApp, taskId: number) {
  resetMergeBackoff(taskId);
  await reconcileTasks(app);
  return getTask(app, taskId);
}

/** One sweep past the backoff and the re-run waiting time. */
async function tick(app: TestApp, taskId: number) {
  resetCiRerunSettleForTests();
  return sweep(app, taskId);
}

describe.each(["unstable", "blocked"])("a cancelled check on a '%s' PR", (mergeableState) => {
  async function pendingMerge() {
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState }));
    const app = await openApp();
    const { taskId } = await createDoneTaskWithPendingMerge(app);
    return { app, taskId };
  }

  it("is re-run, counted, not repeated while settling, and then needs a person", async () => {
    const { app, taskId } = await pendingMerge();

    let row = await sweep(app, taskId);
    expect(row).toMatchObject({
      status: "done",
      mergeError: `${rerunning} (1 of 2)`,
      mergeWaiting: true,
      needsHumanReason: null,
      ciCancelledRerunHeadSha: "sha-head",
      ciCancelledRerunCount: 1,
    });
    expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);

    row = await sweep(app, taskId);
    expect(row.mergeError).toBe(`${rerunning} (1 of 2)`);
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);

    row = await tick(app, taskId);
    expect(row.mergeError).toBe(`${rerunning} (2 of 2)`);

    row = await tick(app, taskId);
    expect(row).toMatchObject({
      status: "done",
      needsHumanReason: "merge-check-cancelled",
      mergeWaiting: false,
    });
    expect(row.mergeError).toContain(NAME);
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    expect(mockMergePullRequest).not.toHaveBeenCalled();
  });

  it("keeps naming the job while the re-run runs, then merges and drops the reason", async () => {
    const { app, taskId } = await pendingMerge();
    await setTask(app, taskId, { ciCancelledRerunHeadSha: "sha-head", ciCancelledRerunCount: 2 });
    expect((await tick(app, taskId)).needsHumanReason).toBe("merge-check-cancelled");

    await setTask(app, taskId, { ciCancelledRerunCount: 0 });
    await tick(app, taskId);
    mockFetchCheckRunsForHead.mockResolvedValue([{ ...cancelled, conclusion: null }]);
    const running = await tick(app, taskId);
    expect(running).toMatchObject({
      mergeError: `${rerunning} (1 of 2)`,
      needsHumanReason: null,
    });

    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "clean" }));
    mockFetchCheckRunsForHead.mockResolvedValue([{ ...cancelled, conclusion: "success" }]);
    const merged = await tick(app, taskId);
    expect(mockMergePullRequest).toHaveBeenCalledTimes(1);
    expect(merged).toMatchObject({ mergeError: null, needsHumanReason: null });
    expect(merged.mergedAt).not.toBeNull();
  });

  it("starts with a full limit on a new head", async () => {
    const { app, taskId } = await pendingMerge();
    await setTask(app, taskId, { ciCancelledRerunHeadSha: "sha-older", ciCancelledRerunCount: 2 });

    const row = await tick(app, taskId);

    expect(row.mergeError).toBe(`${rerunning} (1 of 2)`);
    expect(row.ciCancelledRerunCount).toBe(1);
  });

  it("waits, spending nothing, while the owning run still has jobs going", async () => {
    mockIsWorkflowRunActive.mockResolvedValue(true);
    const { app, taskId } = await pendingMerge();

    const row = await tick(app, taskId);

    expect(row).toMatchObject({ ciCancelledRerunCount: 0, needsHumanReason: null });
    expect(row.mergeError).toContain("once the workflow run has finished");
    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
  });

  it.each(["rerun", "run read"])("spends nothing when the %s cannot be asked", async (which) => {
    const mock = which === "rerun" ? mockRerunFailedJobs : mockIsWorkflowRunActive;
    mock.mockRejectedValue(new Error("rate limited"));
    const { app, taskId } = await pendingMerge();

    const row = await tick(app, taskId);

    expect(row).toMatchObject({ ciCancelledRerunCount: 0, needsHumanReason: null });
    expect(row.mergeError).toContain("could not be asked");
  });

  it("keeps a recorded reason through a tick GitHub does not answer", async () => {
    mockRerunFailedJobs.mockResolvedValue(false);
    const { app, taskId } = await pendingMerge();
    const parked = await tick(app, taskId);

    mockIsWorkflowRunActive.mockRejectedValueOnce(new Error("rate limited"));
    expect(await tick(app, taskId)).toMatchObject({
      needsHumanReason: "merge-check-cancelled",
      mergeError: parked.mergeError,
    });
    mockFetchCheckRunsForHead.mockRejectedValueOnce(new Error("rate limited"));
    expect(await tick(app, taskId)).toMatchObject({
      needsHumanReason: "merge-check-cancelled",
      mergeError: parked.mergeError,
    });
  });

  it("does not park when no token can be had", async () => {
    mockResolveGitHubToken.mockImplementation(async (_app, _repo, scope) =>
      scope === "dispatch" ? null : "tok",
    );
    const { app, taskId } = await pendingMerge();

    const row = await tick(app, taskId);

    expect(row).toMatchObject({ needsHumanReason: null, ciCancelledRerunCount: 0 });
    expect(row.mergeError).toContain("could not be asked");
  });

  it("stops naming the re-run once another check is the one left running", async () => {
    const { app, taskId } = await pendingMerge();
    await tick(app, taskId);
    mockFetchCheckRunsForHead.mockResolvedValue([
      { ...cancelled, conclusion: "success" },
      { name: "codecov/patch", conclusion: null },
    ]);

    const row = await tick(app, taskId);

    expect(row.mergeError).not.toContain("re-running");
    expect(row.mergeError).toContain("codecov/patch");
  });

  it("needs a person at once when GitHub refuses, and does not ask again", async () => {
    mockRerunFailedJobs.mockResolvedValue(false);
    const { app, taskId } = await pendingMerge();

    await tick(app, taskId);
    const row = await tick(app, taskId);

    expect(row.needsHumanReason).toBe("merge-check-cancelled");
    expect(row.mergeError).toBe(`${NAME} was cancelled on GitHub and GitHub refused to re-run it`);
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
  });

  it("needs a person for a check that is not an Actions run of the repository", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([{ ...cancelled, url: "https://ci.example/1" }]);
    const { app, taskId } = await pendingMerge();
    // A reason the review loop left behind does not hide this one.
    await setTask(app, taskId, { needsHumanReason: "ci-cancelled" });

    const row = await tick(app, taskId);

    expect(row.needsHumanReason).toBe("merge-check-cancelled");
    expect(row.mergeError).toContain("not an Actions run");
    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
  });

  it.each([
    "cap",
    "code-scanning-alerts",
    "no-progress",
    "finding-persisted",
    "review-inconclusive",
  ] as const)("replaces a %s left over from before approval", async (needsHumanReason) => {
    mockRerunFailedJobs.mockResolvedValue(false);
    const { app, taskId } = await pendingMerge();
    await setTask(app, taskId, { needsHumanReason });
    expect((await tick(app, taskId)).needsHumanReason).toBe("merge-check-cancelled");
  });

  it("leaves a red check beside it to today's handling", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([
      cancelled,
      { name: "e2e", conclusion: "failure" },
    ]);
    const { app, taskId } = await pendingMerge();

    const row = await tick(app, taskId);

    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
    expect(row.needsHumanReason).toBeNull();
    expect(row.mergeError).toContain("e2e");
    // "Merge anyway" keys off this wording.
    if (mergeableState === "unstable") expect(row.mergeError).toContain("Held: a non-required");
  });
});
