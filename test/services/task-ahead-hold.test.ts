// The hold before a reviewing task's push (task-ahead-hold.ts): an approved task
// that changes the same files merges first. Driven through reconciler ticks.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  createSessionAndTaskWithBase,
  getTask,
  gitStatus,
  ciRun,
  mockFinishedSessionIds,
  mockPr,
  mockSessionInfo,
  openApp,
  setTask,
} from "../helpers/task-reconciler-harness.js";

const fake = vi.hoisted(() => ({
  ownFiles: vi.fn(),
  prFiles: vi.fn(),
  rebase: vi.fn(),
  baseRef: vi.fn(),
  sha: vi.fn(),
  unpushed: vi.fn(),
  reviews: vi.fn(),
}));

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => h.mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", async (io) => ({
  ...(await h.mockHostGitFactory(io)),
  resolveHostBaseRef: fake.baseRef,
}));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", async (io) => ({
  ...(await h.mockGithubWriteFactory(io)),
  listPullRequestReviews: fake.reviews,
}));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));
vi.mock("../../src/services/git-branch-changes.js", () => ({ readBranchChanges: fake.ownFiles }));
vi.mock("../../src/services/git-branch-ops.js", async (io) => ({
  ...(await io<object>()),
  rebaseBranch: fake.rebase,
  operationInProgress: async () => false,
}));
vi.mock("../../src/services/task-worktree-ahead.js", async (io) => ({
  ...(await io<object>()),
  worktreeAheadOfPr: fake.unpushed,
}));
vi.mock("../../src/services/git-refs.js", async (io) => ({
  ...(await io<object>()),
  resolveCommitSha: fake.sha,
}));
vi.mock("../../src/services/task-pr-base-changes.js", async (io) => ({
  ...(await io<object>()),
  readPrChangedPaths: fake.prFiles,
}));

const { reconcileTasks, resetDraftPrRetryBackoff } =
  await import("../../src/services/task-reconciler.js");
const { deriveApprovalState, deriveReviewPhase } =
  await import("../../src/services/task-approval-state.js");
const { pushFinishedRebases } = await import("../../src/services/task-rebase-push.js");
const { MAX_AHEAD_HOLD_MS } = await import("../../src/services/task-ahead-hold.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const {
  mockOpenDraftPRForTask,
  mockResolveHostGitStatus,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchCheckRunsForHead,
  mockGetPullRequestReviewDecision,
  mockHermesUsable,
  mockDispatchTaskReview,
  mockPromoteTaskToPR,
  mockFetchRunsForHead,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-ahead-hold");

const changes = (...files: string[]) => ({ key: "k", files });

beforeEach(() => {
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockResolveHostGitStatus.mockResolvedValue(gitStatus("abc1234", true));
  // "unknown": the merge sweep waits, and the task ahead can still merge.
  mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "unknown" }));
  mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI", conclusion: "success" }]);
  mockOpenDraftPRForTask.mockResolvedValue({
    ok: true,
    prUrl: "https://github.com/o/r/pull/11",
    prNumber: 11,
  });
  fake.ownFiles
    .mockReset()
    .mockResolvedValue(changes("internal/match.go", "internal/poller.go", "README.md"));
  fake.prFiles
    .mockReset()
    .mockResolvedValue(new Set(["internal/match.go", "internal/poller.go", "other.go"]));
  fake.rebase.mockReset().mockResolvedValue({ ok: true });
  fake.baseRef.mockReset().mockResolvedValue({ ok: true, value: { baseRef: "origin/main" } });
  fake.sha.mockReset().mockResolvedValue("sha-new");
  fake.reviews.mockReset().mockResolvedValue([]);
  // What the real comparison answers for a worktree that does not exist.
  fake.unpushed
    .mockReset()
    .mockResolvedValue({ ahead: false, tip: null, carriesCommits: false, sameTree: false });
});

/** B's worker has just finished its turn; A is approved and waits for its merge. */
async function scenario(options: { mergeOnApprove?: boolean } = {}) {
  const app = await openApp();
  const { taskId, sessionId } = await createSessionAndTaskWithBase(app, "in_progress");
  const { projectId } = await getTask(app, taskId);
  app.db
    .update(projects)
    .set({ mergeOnApprove: options.mergeOnApprove ?? true })
    .where(eq(projects.id, projectId))
    .run();
  const [ahead] = app.db
    .insert(tasks)
    .values({
      projectId,
      title: "ahead",
      status: "done",
      claimedAt: new Date(),
      completedAt: new Date(),
      prNumber: 9,
      prUrl: "https://github.com/o/r/pull/9",
      mergeRequestedAt: new Date(),
    })
    .returning()
    .all();
  mockFinishedSessionIds(app, sessionId);
  return { app, taskId, aheadId: ahead.id };
}

const review = (state: string, author = "someone", authorIsBot = false) => ({
  author,
  authorIsBot,
  state,
  commitId: "sha-head",
  submittedAt: null,
});

const pushes = (taskId: number) =>
  mockOpenDraftPRForTask.mock.calls.filter((call) => call[1].id === taskId).length;

async function tick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return getTask(app, taskId);
}

describe("hold before the push for an approved task", () => {
  it("holds the push, then rebases and pushes once after the task ahead merged", async () => {
    const { app, taskId, aheadId } = await scenario();

    const held = await tick(app, taskId);
    expect(held.status).toBe("reviewing");
    expect(held.aheadHoldNote).toBe(
      "Waiting for #9 to merge first (both change match.go, poller.go)",
    );
    expect(held.githubSyncError).toBeNull();
    expect(held.failureReason).toBeNull();
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(0);
    expect(fake.rebase).not.toHaveBeenCalled();

    await setTask(app, aheadId, { mergedAt: new Date(), mergeRequestedAt: null });
    const released = await tick(app, taskId);
    expect(released.aheadHoldNote).toBeNull();
    expect(released.prNumber).toBe(11);
    expect(fake.rebase).toHaveBeenCalledWith("/tmp/mullion-task-worktree", "origin/main");
    expect(fake.rebase.mock.invocationCallOrder[0]).toBeLessThan(
      mockOpenDraftPRForTask.mock.invocationCallOrder[0],
    );
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(1);
  });

  it("pushes on the same tick when no file is shared, Markdown not counted", async () => {
    fake.prFiles.mockResolvedValue(new Set(["README.md", "other.go"]));
    const { app, taskId } = await scenario();
    const row = await tick(app, taskId);
    expect(row.aheadHoldNote).toBeNull();
    expect(pushes(taskId)).toBe(1);
  });

  it.each([
    ["the project does not merge on approve", () => {}, { mergeOnApprove: false }],
    ["its files cannot be read", () => fake.ownFiles.mockResolvedValue(null), {}],
    [
      "GitHub cannot be asked",
      () => mockGetPullRequestByNumber.mockRejectedValue(new Error("offline")),
      {},
    ],
  ])("does not hold when %s", async (_name, arrange, options) => {
    const { app, taskId } = await scenario(options);
    arrange();
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(1);
  });

  it("gives up after the time limit, also across a restart, and does not hold again", async () => {
    const { app, taskId } = await scenario();
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(0);
    const longAgo = new Date(Date.now() - MAX_AHEAD_HOLD_MS - 60_000);
    await setTask(app, taskId, { aheadHoldStartedAt: longAgo, reviewingAt: longAgo });

    await app.close();
    const restarted = await openApp();
    const row = await tick(restarted, taskId);
    expect(pushes(taskId)).toBe(1);
    expect(row.aheadHoldNote).toBeNull();
    // The task ahead is still open, so nothing to rebase onto.
    expect(fake.rebase).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a red check",
      () => mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI", conclusion: "failure" }]),
    ],
    [
      "a conflict",
      () => mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "dirty" })),
    ],
    [
      "a closed pull request",
      () => mockGetPullRequestByNumber.mockResolvedValue(mockPr({ state: "closed" })),
    ],
    [
      "a request for changes",
      () => mockGetPullRequestReviewDecision.mockResolvedValue("CHANGES_REQUESTED"),
    ],
    [
      "a request for changes where no review is required",
      () => fake.reviews.mockResolvedValue([review("CHANGES_REQUESTED"), review("COMMENTED")]),
    ],
    [
      "a bot's request for changes that the decision leaves out",
      () => {
        mockGetPullRequestReviewDecision.mockResolvedValue("APPROVED");
        fake.reviews.mockResolvedValue([review("CHANGES_REQUESTED", "reviewer[bot]", true)]);
      },
    ],
  ])("ends on the next sweep for %s on the task ahead", async (_name, arrange) => {
    const { app, taskId } = await scenario();
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(0);
    arrange();
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(1);
    expect(fake.rebase).not.toHaveBeenCalled();
  });

  it.each([
    ["needs a human", { needsHumanReason: "blocked-threads" as const }],
    ["was sent back from done", { status: "reviewing" as const, mergeRequestedAt: null }],
  ])("releases when the task ahead %s", async (_name, patch) => {
    const { app, taskId, aheadId } = await scenario();
    await tick(app, taskId);
    await setTask(app, aheadId, patch);
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(1);
  });

  it("pushes the branch as it is when the rebase cannot run", async () => {
    fake.rebase.mockRejectedValue(new Error("host gone"));
    const { app, taskId, aheadId } = await scenario();
    await tick(app, taskId);
    await setTask(app, aheadId, { mergedAt: new Date() });
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(1);
  });

  it("retries a push that failed after the rebase, without rebasing again", async () => {
    const { app, taskId, aheadId } = await scenario();
    await setTask(app, taskId, { prNumber: 11, prUrl: "https://github.com/o/r/pull/11" });
    await tick(app, taskId);
    mockOpenDraftPRForTask.mockResolvedValueOnce({ ok: false, reason: "push-failed" });
    await setTask(app, aheadId, { mergedAt: new Date() });
    const owed = await tick(app, taskId);
    expect(owed.aheadHoldNote).toBe("Rebased after a merge, pushing the branch");
    // Inside the backoff: no second attempt.
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(1);

    resetDraftPrRetryBackoff(taskId);
    expect((await tick(app, taskId)).aheadHoldNote).toBeNull();
    expect(pushes(taskId)).toBe(2);
    expect(fake.rebase).toHaveBeenCalledTimes(1);
  });

  it("keeps holding when a failed check of the task ahead was re-run", async () => {
    // GitHub lists the newest run of a name first; the old attempt stays.
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "CI", conclusion: null },
      { name: "CI", conclusion: "failure" },
    ]);
    const { app, taskId } = await scenario();
    await tick(app, taskId);
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(0);
  });

  it.each([
    ["was followed by an approval", [review("CHANGES_REQUESTED"), review("APPROVED")]],
    ["was dismissed", [review("DISMISSED")]],
  ])("keeps holding when a request for changes %s", async (_name, reviews) => {
    fake.reviews.mockResolvedValue(reviews);
    const { app, taskId } = await scenario();
    await tick(app, taskId);
    await tick(app, taskId);
    expect(pushes(taskId)).toBe(0);
  });

  it("names a single shared file the same way", async () => {
    fake.prFiles.mockResolvedValue(new Set(["internal/match.go"]));
    const { app, taskId } = await scenario();
    expect((await tick(app, taskId)).aheadHoldNote).toBe(
      "Waiting for #9 to merge first (both change match.go)",
    );
  });

  describe("no other pass acts on a held task", () => {
    /** B has a PR (11) that is ready; only the ahead PR (9) still waits. */
    async function heldWithPr(patch: Partial<typeof tasks.$inferInsert> = {}) {
      mockGetPullRequestByNumber.mockImplementation(async (_t, _o, _r, number: number) =>
        mockPr({ number, mergeableState: number === 9 ? "unknown" : "clean" }),
      );
      // Green CI, so that only the hold stands between the task and a review.
      mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
      const built = await scenario();
      await setTask(built.app, built.taskId, {
        prNumber: 11,
        prUrl: "https://github.com/o/r/pull/11",
        branchName: "mullion/task-b",
        ...patch,
      });
      return built;
    }

    async function expectStillHeld(app: TestApp, taskId: number) {
      await tick(app, taskId);
      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.aheadHoldNote).toContain("Waiting for #9");
      expect(pushes(taskId)).toBe(0);
      return row;
    }

    it("spawns no review agent", async () => {
      const { app, taskId } = await heldWithPr({ reviewAgent: "claude" });
      expect((await expectStillHeld(app, taskId)).reviewSessionId).toBeNull();
    });

    it("dispatches no Hermes review", async () => {
      mockHermesUsable.mockReturnValue(true);
      const { app, taskId } = await heldWithPr({ reviewAgent: "hermes" });
      await expectStillHeld(app, taskId);
      expect(mockDispatchTaskReview).not.toHaveBeenCalled();
    });

    /** Held first, then the handle a suggestions round keeps for its carried approval. */
    async function heldWithCarriedApproval() {
      fake.unpushed.mockResolvedValue({ ahead: true });
      const built = await heldWithPr();
      await tick(built.app, built.taskId);
      // The review session is the worker's finished one: any real row will do.
      const { sessionId, projectId } = await getTask(built.app, built.taskId);
      await setTask(built.app, built.taskId, {
        reviewSessionId: sessionId,
        reviewFindingsIngestedSessionId: sessionId,
        lastReviewVerdict: "clean",
        approvalCarriedAt: new Date(),
        workflowApprovedSha: "sha-new",
      });
      built.app.db
        .update(projects)
        .set({ autoApprove: true })
        .where(eq(projects.id, projectId))
        .run();
      return built;
    }

    it("neither auto-approves it nor pushes its head as unpushed", async () => {
      mockPromoteTaskToPR.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 11 });
      const { app, taskId } = await heldWithCarriedApproval();
      await expectStillHeld(app, taskId);
      expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
    });

    it("does not push its finished rebase", async () => {
      const { app, taskId } = await heldWithPr();
      await tick(app, taskId);
      await setTask(app, taskId, {
        rebaseSpawnHeadSha: "sha-head",
        rebaseStartedAt: new Date(Date.now() - 60_000),
      });
      mockSessionInfo(app, { workFinishedAt: Date.now() });
      await pushFinishedRebases(app);
      expect(pushes(taskId)).toBe(0);
      expect((await getTask(app, taskId)).aheadHoldNote).toContain("Waiting for #9");
    });
  });

  it("does not start a hold under a review that is already running", async () => {
    const { app, taskId } = await scenario();
    await setTask(app, taskId, { status: "reviewing", reviewingAt: new Date(), reviewRunId: "r1" });
    const row = await tick(app, taskId);
    expect(row.aheadHoldNote).toBeNull();
    expect(pushes(taskId)).toBe(1);
  });

  it("drops the line of a task that left reviewing while held", async () => {
    const { app, taskId } = await scenario();
    await tick(app, taskId);
    await setTask(app, taskId, { status: "done" });
    expect((await tick(app, taskId)).aheadHoldNote).toBeNull();
    expect(pushes(taskId)).toBe(0);
  });

  it("announces no approval and no review phase while held", () => {
    const row = {
      status: "reviewing",
      prNumber: 9,
      reviewSessionId: 1,
      reviewFindingsIngestedSessionId: 1,
      reviewRunId: null,
      reviewRunIngestedId: null,
      lastReviewVerdict: "clean",
      projectAutoApprove: false,
      rebaseStartedAt: null,
      worktreePath: "/tmp",
      aheadHoldNote: "Waiting",
    };
    expect(deriveApprovalState(row, true)).toBeNull();
    expect(
      deriveReviewPhase({ ...row, reviewSessionId: null }, 1, {
        taskMasterEnabled: true,
        reviewerConfigured: true,
      }).reviewPhase,
    ).toBeNull();
  });
});
