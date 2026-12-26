// #4626 — the review of a human's push on a parked task is not judged against
// the worker round before the push. Every step here is a real reconcile tick.
import { describe, it, expect, vi, afterEach } from "vitest";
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
  createSessionAndTaskWithBase,
  gitStatus,
  openApp,
  setTask,
  mockFinishedSessionIds,
  mockPr,
  writeFindings,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";
import { PR_REVIEW_DEFAULTS } from "../helpers/pr-review-defaults.js";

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

const lifecycle = await import("../../src/services/session-lifecycle.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { setRepoPRsStatus, invalidatePRsCache } = await import("../../src/services/github.js");

const {
  mockResolveHostGitStatus,
  mockReseedTaskIfSessionExited,
  mockHermesUsable,
  mockDispatchTaskReview,
  mockPollTaskReview,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
} = reconcilerMocks;

const START = "startaaa";
const PUSHED = "pushedbb";
const PUSHED_AGAIN = "pushedcc";

const changes = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    verdict: "changes-requested",
    summary: "One blocker.",
    findings: [{ path: "b.ts", line: 2, severity: "critical", body: "NEW-FINDING" }],
    ...extra,
  });
const STILL_OPEN = changes({
  previous: [{ ref: "a.ts:1", status: "still-open", evidence: "probe fails" }],
});

function prCache(headSha: string) {
  setRepoPRsStatus("o", "r", {
    prs: [
      {
        number: 9,
        title: "test pr",
        htmlUrl: "https://github.com/o/r/pull/9",
        author: "dev",
        ...PR_REVIEW_DEFAULTS,
        headSha,
        headBranch: "feature",
        baseBranch: "main",
        ciStatus: null,
        actionsRuns: [],
      },
    ],
    prSummary: { total: 1, pass: 0, fail: 0, pending: 0, unknown: 1 },
  });
}

describe("reconcileTasks — the review after a human push", () => {
  setupReconcilerTestLifecycle("task-human-push-review");
  afterEach(() => invalidatePRsCache("o", "r"));

  function prAt(headSha: string) {
    prCache(headSha);
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha }));
  }

  /** A fix-up round that ends without a commit, parked `no-progress` by a tick. */
  async function parkedAfterEmptyRound(
    reviewAgent: "claude" | "hermes" = "claude",
    maxAutoReturnRounds?: number,
  ) {
    const app = await openApp();
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    const { taskId, sessionId } = await createSessionAndTaskWithBase(
      app,
      "in_progress",
      new Date(Date.now() - 60_000),
    );
    if (maxAutoReturnRounds !== undefined) {
      const { projectId } = await getTask(app, taskId);
      app.db.update(projects).set({ maxAutoReturnRounds }).where(eq(projects.id, projectId)).run();
    }
    await setTask(app, taskId, {
      agentCommand: "claude",
      reviewAgent,
      prNumber: 9,
      autoReturnRounds: 1,
      lastAutoReturnReason: "review",
      roundOwesCommit: true,
      roundStartHeadSha: START,
      lastReviewedHeadSha: START,
      reviewCoveredHeadSha: START,
      lastReviewVerdict: "changes-requested",
      lastReviewVerdictAt: new Date(Date.now() - 120_000),
      reviewFindings:
        "## Round 1\n\n**Verdict:** changes requested — s\n\n### Earlier findings\n- **a.ts:1** — still-open: probe fails",
    });
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(START, true));
    mockReseedTaskIfSessionExited.mockResolvedValue(true);
    mockHermesUsable.mockReturnValue(reviewAgent === "hermes");
    mockDispatchTaskReview.mockResolvedValue({ runId: "run-1" });
    mockPollTaskReview.mockResolvedValue({ status: "running", terminal: false, gone: false });
    prAt(START);
    mockFinishedSessionIds(app, sessionId);

    await reconcileTasks(app);

    expect(await getTask(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: "no-progress",
    });
    return { app, taskId, workerSessionId: sessionId };
  }

  /** The human pushes; the next tick re-arms and starts the review. */
  async function humanPushes(app: TestApp, taskId: number) {
    prAt(PUSHED);
    await reconcileTasks(app);
    const row = await getTask(app, taskId);
    expect(row).toMatchObject({ needsHumanReason: null, humanPushRearmed: true });
    return row;
  }

  /** The session reviewer reports, and a tick ingests it. */
  async function sessionVerdict(app: TestApp, taskId: number, findings: string) {
    const { reviewSessionId } = await getTask(app, taskId);
    expect(reviewSessionId).not.toBeNull();
    mockFinishedSessionIds(app, reviewSessionId!);
    writeFindings(app, taskId, 1, findings);
    await reconcileTasks(app);
    return getTask(app, taskId);
  }

  const sentPrompt = () => String(mockReseedTaskIfSessionExited.mock.calls.at(-1)?.[3]);

  it.each([
    ["a new finding", changes()],
    ["a finding marked still-open", STILL_OPEN],
  ])("sends %s back to the worker", async (_name, findings) => {
    const { app, taskId } = await parkedAfterEmptyRound();
    await humanPushes(app, taskId);

    const row = await sessionVerdict(app, taskId, findings);

    expect(row).toMatchObject({
      status: "in_progress",
      needsHumanReason: null,
      autoReturnRounds: 2,
      humanPushRearmed: false,
    });
    expect(sentPrompt()).toContain("NEW-FINDING");
  });

  it("does the same for a Hermes run", async () => {
    const { app, taskId } = await parkedAfterEmptyRound("hermes");
    const rearmed = await humanPushes(app, taskId);
    expect(rearmed.reviewRunId).toBe("run-1");
    expect(mockDispatchTaskReview.mock.calls.at(-1)?.[1]).toMatchObject({
      target: { headSha: PUSHED, baseSha: START },
    });

    // The auto-returned worker must not read as finished in this same tick.
    mockFinishedSessionIds(app);
    mockPollTaskReview.mockResolvedValue({
      status: "completed",
      output: STILL_OPEN,
      terminal: true,
      gone: false,
    });
    await reconcileTasks(app);

    expect(await getTask(app, taskId)).toMatchObject({
      status: "in_progress",
      needsHumanReason: null,
      humanPushRearmed: false,
    });
    expect(sentPrompt()).toContain("NEW-FINDING");
  });

  // #4630 — the re-arm stamps the pushed head, which must not become the delta base.
  it("names the head the previous review covered as the delta base, and re-arms once", async () => {
    const create = vi.spyOn(lifecycle, "createSessionRecord");
    // The cap is spent, so the verdict on the first push parks the task again.
    const { app, taskId } = await parkedAfterEmptyRound("claude", 1);
    const reviewPrompt = () => String(create.mock.calls.at(-1)?.[1].initialPrompt);
    // No branch: the reviewed commit is the pull request head.
    await setTask(app, taskId, { branchName: null });
    await humanPushes(app, taskId);
    expect(reviewPrompt()).toContain(`git diff ${START}..HEAD`);
    expect(await sessionVerdict(app, taskId, STILL_OPEN)).toMatchObject({
      needsHumanReason: "cap",
      reviewCoveredHeadSha: PUSHED,
    });

    prAt(PUSHED_AGAIN);
    await reconcileTasks(app);

    expect(reviewPrompt()).toContain(`git diff ${PUSHED}..HEAD`);
    expect(reviewPrompt()).not.toContain(`git diff ${PUSHED_AGAIN}`);
    const rearmed = await getTask(app, taskId);
    expect(rearmed).toMatchObject({
      lastReviewedHeadSha: PUSHED_AGAIN,
      reviewCoveredHeadSha: PUSHED,
    });
    const spawned = create.mock.calls.length;
    mockFinishedSessionIds(app);

    await reconcileTasks(app);

    expect(create.mock.calls.length).toBe(spawned);
    expect((await getTask(app, taskId)).reviewSessionId).toBe(rearmed.reviewSessionId);
    create.mockRestore();
  });

  it("does not record a covered head when the reviewed commit cannot be read", async () => {
    const { app, taskId } = await parkedAfterEmptyRound();
    await humanPushes(app, taskId);
    await setTask(app, taskId, { branchName: "mullion/task-unreadable" });

    const row = await sessionVerdict(app, taskId, STILL_OPEN);

    expect(row).toMatchObject({
      lastReviewedHeadSha: PUSHED,
      reviewCoveredHeadSha: START,
    });
  });

  it("asks for a full review when no covered head was recorded", async () => {
    const create = vi.spyOn(lifecycle, "createSessionRecord");
    const { app, taskId } = await parkedAfterEmptyRound();
    await setTask(app, taskId, { reviewCoveredHeadSha: null });

    await humanPushes(app, taskId);

    const prompt = String(create.mock.calls.at(-1)?.[1].initialPrompt);
    expect(prompt).not.toContain("FOLLOW-UP");
    expect(prompt).not.toContain("git diff pushedbb..");
    create.mockRestore();
  });

  it("still parks the next worker round when it adds no commit", async () => {
    const { app, taskId, workerSessionId } = await parkedAfterEmptyRound();
    await humanPushes(app, taskId);
    await sessionVerdict(app, taskId, changes());
    // The finished turn has to be newer than the auto-return's claim.
    await setTask(app, taskId, { claimedAt: new Date(Date.now() - 1000) });
    mockFinishedSessionIds(app, workerSessionId);

    await reconcileTasks(app);

    expect(await getTask(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: "no-progress",
      humanPushRearmed: false,
    });
  });

  it("parks as cap at the round cap", async () => {
    const { app, taskId } = await parkedAfterEmptyRound("claude", 1);
    await humanPushes(app, taskId);

    const row = await sessionVerdict(app, taskId, STILL_OPEN);

    expect(row).toMatchObject({
      status: "reviewing",
      needsHumanReason: "cap",
      autoReturnRounds: 1,
    });
  });

  it("keeps the record through an inconclusive review", async () => {
    const { app, taskId } = await parkedAfterEmptyRound("hermes");
    await humanPushes(app, taskId);
    mockPollTaskReview.mockResolvedValue({ status: "error", terminal: true, gone: false });

    await reconcileTasks(app);

    expect(await getTask(app, taskId)).toMatchObject({
      lastReviewVerdict: "inconclusive",
      humanPushRearmed: true,
    });
  });

  it("drops the record when a worker round runs before the verdict", async () => {
    const { app, taskId, workerSessionId } = await parkedAfterEmptyRound();
    await humanPushes(app, taskId);
    // A round that did not come from a verdict, e.g. a red CI return.
    await setTask(app, taskId, { status: "in_progress", roundOwesCommit: false });
    mockFinishedSessionIds(app, workerSessionId);

    await reconcileTasks(app);

    expect(await getTask(app, taskId)).toMatchObject({
      status: "reviewing",
      humanPushRearmed: false,
    });
  });
});
