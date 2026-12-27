// #4442 — one task's error, or one sweep's, must not skip the rest of the tick.
import { describe, it, expect, vi } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";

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
const holdModule = await import("../../src/services/task-ci-return-hold.js");
const releaseModule = await import("../../src/services/task-reconciler-release.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
} = h.reconcilerMocks;

h.setupReconcilerTestLifecycle("task-reconciler-containment");

describe("reconcileTasks — error containment (#4442)", { timeout: 90_000 }, () => {
  it("goes on to the next candidate and the merge requests when a visit throws", async () => {
    const app = await h.openApp();
    const first = await h.createAutoApproveCandidate(app, { prNumber: 11 });
    const second = await h.createAutoApproveCandidate(app, { prNumber: 12 });
    await h.createDoneTaskWithPendingMerge(app, 13);
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockFetchRunsForHead.mockResolvedValue(h.ciRun("success"));
    mockGetPullRequestByNumber.mockResolvedValue(h.mockPr());
    // A step of the visit that has no catch of its own.
    const visit = vi
      .spyOn(holdModule, "releaseGreenRedCiPark")
      .mockRejectedValueOnce(new Error("boom"));
    const warn = vi.spyOn(app.log, "warn");

    await reconcileTasks(app);

    expect(visit.mock.calls.map(([, task]) => task.id)).toEqual([first.taskId, second.taskId]);
    expect(mockGetPullRequestByNumber.mock.calls.map((c) => c[3])).toContain(13);
    const contained = warn.mock.calls.filter((c) => String(c[1]).startsWith("task sweep:"));
    expect(contained.map(([fields]) => fields)).toEqual([
      expect.objectContaining({ taskId: first.taskId, sweep: "autoApprovals" }),
    ]);
  });

  it("runs the in_progress pass after a sweep that throws before its loop", async () => {
    const app = await h.openApp();
    vi.spyOn(releaseModule, "processReleaseRequests").mockRejectedValue(new Error("boom"));
    const warn = vi.spyOn(app.log, "warn");
    const liveStatus = vi.spyOn(app.pty, "get");
    const { taskId } = await h.createAutoApproveCandidate(app);
    const { tasks } = await import("../../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    app.db.update(tasks).set({ status: "in_progress" }).where(eq(tasks.id, taskId)).run();

    await reconcileTasks(app);

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sweep: "releaseRequests" }),
      "task reconcile: a sweep failed",
    );
    // The in_progress pass is the only reader of the session's live state here.
    expect(liveStatus).toHaveBeenCalled();
  });
});
