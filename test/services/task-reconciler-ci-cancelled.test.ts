// #3604 — a task held on a CANCELLED required check has a way out.
//
// The auto-approve gate refuses a head whose latest check run is cancelled
// (`check-run-cancelled`): the workflow-run aggregate reads green, but GitHub's
// merge gate refuses the head until the job runs again. A cancelled check is
// not red, so the red-CI return never sees it and nothing re-ran it: the task
// sat in `reviewing` with a clean verdict forever. These tests drive the
// recovery path through `reconcileTasks`: re-run the Actions run that owns the
// cancelled check, then park the task for a human.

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
  getTask,
  createAutoApproveCandidate,
  mockPr,
} from "../helpers/task-reconciler-harness.js";
import { PR_REVIEW_DEFAULTS } from "../helpers/pr-review-defaults.js";

const { mockRerunFailedJobs } = vi.hoisted(() => ({ mockRerunFailedJobs: vi.fn() }));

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
vi.mock("../../src/services/github-write.js", async (io) => ({
  ...(await mockGithubWriteFactory(io)),
  rerunFailedJobs: mockRerunFailedJobs,
}));
vi.mock("../../src/services/github.js", (io) => mockGithubFactory(io));

const { buildApp } = await import("../../src/app.js");
const { reconcileTasks, resetAutoApproveBackoff } =
  await import("../../src/services/task-reconciler.js");
const { resetCiRerunSettleForTests } = await import("../../src/services/task-ci-return-hold.js");
const { resetCiApprovalGateLogsForTests } =
  await import("../../src/services/task-ci-approval-gate.js");
const { setRepoPRsStatus, invalidatePRsCache } = await import("../../src/services/github.js");
const { tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockFetchCheckRunsForHead,
  mockCreatePullRequestReview,
  mockPromoteTaskToPR,
} = reconcilerMocks;

type TestApp = Awaited<ReturnType<typeof buildApp>>;

/** Every workflow run green: the aggregate excludes the cancelled CI/CD run. */
const GREEN_RUNS = [
  {
    name: "CodeQL",
    status: "completed" as const,
    conclusion: "success",
    htmlUrl: "https://x/1",
    headSha: "sha-head",
  },
];

/** A check run's `details_url`: it names the workflow run that owns the check. */
function runUrl(runId: number, job = 1) {
  return `https://github.com/o/r/actions/runs/${runId}/job/${job}`;
}

/** Head H: CodeQL green, CI/CD cancelled by its concurrency group. */
const CANCELLED_HEAD = [
  { name: "Analyze (javascript)", conclusion: "success", url: runUrl(7000) },
  { name: "CI/CD / test", conclusion: "cancelled", url: runUrl(4242) },
];

describe("reconcileTasks — a cancelled required check (#3604)", () => {
  setupReconcilerTestLifecycle("task-reconciler-ci-cancelled");

  beforeEach(() => {
    resetCiRerunSettleForTests();
    resetCiApprovalGateLogsForTests();
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    // `blocked`: GitHub's merge gate refuses the head (the cancelled check is required).
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
    mockFetchRunsForHead.mockResolvedValue(GREEN_RUNS);
    mockFetchCheckRunsForHead.mockResolvedValue(CANCELLED_HEAD);
    mockRerunFailedJobs.mockReset().mockResolvedValue(true);
  });

  afterEach(() => {
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI / test", conclusion: "success" }]);
    invalidatePRsCache("o", "r");
  });

  /** The next sweep tick, past the auto-approve backoff and the rerun settle window. */
  async function nextTick(app: TestApp, taskId: number) {
    resetAutoApproveBackoff(taskId);
    resetCiRerunSettleForTests();
    await reconcileTasks(app);
  }

  it("re-runs the Actions run that owns the cancelled check, with the dispatch token", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);

    await reconcileTasks(app);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);
    expect(mockResolveGitHubToken).toHaveBeenCalledWith(
      expect.anything(),
      { owner: "o", repo: "r" },
      "dispatch",
    );
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.ciCancelledRerunHeadSha).toBe("sha-head");
    expect(row.ciCancelledRerunCount).toBe(1);
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
    expect(row.needsHumanReason).toBeNull();
    // A cancelled check is not red: the worker is not sent back, and the red
    // CI counters are not touched.
    expect(row.ciReturnHeadSha).toBeNull();
    expect(row.ciRerunCount).toBe(0);
    expect(row.autoReturnRounds).toBe(0);
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();

    await app.close();
  });

  it("does not re-run again inside the settle window", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);

    await reconcileTasks(app);
    resetAutoApproveBackoff(taskId);
    await reconcileTasks(app);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect((await getTask(app, taskId)).ciCancelledRerunCount).toBe(1);

    await app.close();
  });

  it("parks the task for a human once the reruns do not clear it, with one PR comment", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);

    await reconcileTasks(app);
    await nextTick(app, taskId);
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    expect((await getTask(app, taskId)).autoReturnCapAnnouncedAt).toBeNull();

    // Two reruns spent and the check is still cancelled: park.
    await nextTick(app, taskId);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("ci-cancelled");
    expect(row.ciHoldNote).toBe("CI/CD / test");
    expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
    // The park's baseline: only a genuine later push re-arms it.
    expect(row.lastReviewedHeadSha).toBe("sha-head");
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    const body = mockCreatePullRequestReview.mock.calls[0][4].body as string;
    expect(body).toContain("(CI/CD / test)");
    expect(body).toContain("was cancelled");
    expect(body).toContain("At least one of them is a required check.");
    expect(body).toContain("so GitHub will not merge this commit");
    expect(body).toContain("Re-running the Actions run that owns it did not clear it.");

    // Parked: a later tick neither re-runs nor comments again.
    await nextTick(app, taskId);
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);

    await app.close();
  });

  it("parks at once when GitHub refuses the rerun", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);
    mockRerunFailedJobs.mockResolvedValue(false);

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.needsHumanReason).toBe("ci-cancelled");
    expect(row.ciHoldNote).toBe("CI/CD / test");
    expect(row.ciCancelledRerunCount).toBe(0);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    // No re-run was accepted, so the comment must not claim one ran.
    const body = mockCreatePullRequestReview.mock.calls[0][4].body as string;
    expect(body).toContain("Mullion could not re-run it automatically");
    expect(body).not.toContain("did not clear it");

    await app.close();
  });

  it("parks at once when the cancelled check is not an Actions run of this repo", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "external/ci", conclusion: "cancelled", url: "https://ci.example.com/build/1" },
    ]);
    // Not a required check: GitHub would merge, so the comment must not say otherwise.
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "unstable" }));

    await reconcileTasks(app);

    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
    expect((await getTask(app, taskId)).needsHumanReason).toBe("ci-cancelled");
    const body = mockCreatePullRequestReview.mock.calls[0][4].body as string;
    expect(body).toContain("None of them is a required check.");
    expect(body).not.toContain("will not merge");

    await app.close();
  });

  it("holds without parking when the rerun request itself fails (a blip)", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);
    mockRerunFailedJobs.mockRejectedValue(new Error("network"));

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.needsHumanReason).toBeNull();
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
    expect(row.ciCancelledRerunCount).toBe(0);
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();

    await app.close();
  });

  it("gives a new head a fresh rerun budget", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);
    app.db
      .update(tasks)
      .set({ ciCancelledRerunHeadSha: "sha-older", ciCancelledRerunCount: 2 })
      .where(eq(tasks.id, taskId))
      .run();

    await reconcileTasks(app);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    const row = await getTask(app, taskId);
    expect(row.ciCancelledRerunHeadSha).toBe("sha-head");
    expect(row.ciCancelledRerunCount).toBe(1);
    expect(row.needsHumanReason).toBeNull();

    await app.close();
  });

  it("approves a parked task once a human re-runs the check green, and lifts the park", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);
    mockRerunFailedJobs.mockResolvedValue(false);
    await reconcileTasks(app);
    expect((await getTask(app, taskId)).needsHumanReason).toBe("ci-cancelled");

    // The human re-ran CI/CD on the same head and it passed.
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "CI/CD / test", conclusion: "success", url: runUrl(4242) },
      { name: "Analyze (javascript)", conclusion: "success", url: runUrl(7000) },
      { name: "CI/CD / test", conclusion: "cancelled", url: runUrl(4242) },
    ]);
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "clean" }));
    mockPromoteTaskToPR.mockResolvedValueOnce({
      ok: true,
      prUrl: "https://github.com/o/r/pull/9",
      prNumber: 9,
    });
    await nextTick(app, taskId);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("done");
    expect(row.needsHumanReason).toBeNull();
    expect(row.ciHoldNote).toBeNull();
    expect(row.autoReturnCapAnnouncedAt).toBeNull();

    await app.close();
  });

  it("re-arms the park when a human pushes a new head", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);
    mockRerunFailedJobs.mockResolvedValue(false);
    await reconcileTasks(app);
    expect((await getTask(app, taskId)).needsHumanReason).toBe("ci-cancelled");

    setRepoPRsStatus("o", "r", {
      prs: [
        {
          number: 9,
          title: "test pr",
          htmlUrl: "https://github.com/o/r/pull/9",
          author: "dev",
          ...PR_REVIEW_DEFAULTS,
          headSha: "sha-human-push",
          headBranch: "feature",
          baseBranch: "main",
          ciStatus: null,
          actionsRuns: [],
        },
      ],
      prSummary: { total: 1, pass: 0, fail: 0, pending: 0, unknown: 1 },
    });
    await nextTick(app, taskId);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBeNull();
    expect(row.ciHoldNote).toBeNull();
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
    expect(row.lastReviewedHeadSha).toBe("sha-human-push");

    await app.close();
  });

  it("re-runs then parks when the only workflow run was cancelled (#3609)", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);
    // computeCiStatus drops cancelled runs, so this head's aggregate is null —
    // the same answer as "no workflow runs" — and the success-path hold never saw it.
    mockFetchRunsForHead.mockResolvedValue([
      {
        name: "CI/CD",
        status: "completed" as const,
        conclusion: "cancelled",
        htmlUrl: "https://x/2",
        headSha: "sha-head",
      },
    ]);
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "CI/CD / test", conclusion: "cancelled", url: runUrl(4242) },
    ]);

    await reconcileTasks(app);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    expect((await getTask(app, taskId)).ciCancelledRerunCount).toBe(1);

    await nextTick(app, taskId);
    await nextTick(app, taskId);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("ci-cancelled");
    expect(row.ciHoldNote).toBe("CI/CD / test");
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);

    await app.close();
  });

  it("does not approve a null aggregate whose checks are all green (#3609)", async () => {
    const app = await buildApp();
    const { taskId } = await createAutoApproveCandidate(app);
    mockFetchRunsForHead.mockResolvedValue([
      {
        name: "CI/CD",
        status: "completed" as const,
        conclusion: "cancelled",
        htmlUrl: "https://x/2",
        headSha: "sha-head",
      },
    ]);
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "CI/CD / test", conclusion: "success", url: runUrl(4242) },
    ]);
    // Clean and mergeable: the only thing that may hold the approval is the
    // null aggregate. A green check list must not turn that into an approve.
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "clean" }));
    mockPromoteTaskToPR.mockResolvedValueOnce({
      ok: true,
      prUrl: "https://github.com/o/r/pull/9",
      prNumber: 9,
    });

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBeNull();
    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();

    await app.close();
  });
});
