import { describe, it, expect, vi } from "vitest";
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
  mockSessionInfo,
  mockFinishedSessionIds,
  mockPr,
  ciRun,
  writeFindings,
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

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { sessions } = await import("../../src/db/schema.js");

const {
  mockResolveHostGitStatus,
  mockReseedTaskIfSessionExited,
  mockHermesUsable,
  mockDispatchTaskReview,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockMergePullRequest,
  mockFetchRunsForHead,
  mockPromoteTaskToPR,
} = reconcilerMocks;

const START = "startaaa";

describe("reconcileTasks — a round that added no commit waits for a person", () => {
  setupReconcilerTestLifecycle("task-unchanged-round");

  /** An in-progress fix-up whose review was ingested on session `sessionId`. */
  async function round(fields: Record<string, unknown> = {}) {
    const app = await openApp();
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    const { taskId, sessionId } = await createSessionAndTaskWithBase(
      app,
      "in_progress",
      new Date(Date.now() - 60_000),
    );
    await setTask(app, taskId, {
      reviewAgent: "claude",
      lastAutoReturnReason: "review",
      roundOwesCommit: true,
      roundStartHeadSha: START,
      lastReviewedHeadSha: START,
      lastReviewVerdict: "changes-requested",
      lastReviewVerdictAt: new Date(Date.now() - 120_000),
      reviewSessionId: sessionId,
      reviewFindingsIngestedSessionId: sessionId,
      reviewFindings: "## Round 1\nfix it",
      autoReturnRounds: 1,
      ...fields,
    });
    mockSessionInfo(app, () => ({
      lastTurnEndedAt: Date.now(),
      lastAssistantMessage: message,
    }));
    return { app, taskId, sessionId };
  }

  const SAID = "I could not commit: <b>signing</b> failed";
  let message: string | null = SAID;
  const sessionCount = (app: TestApp) => app.db.select().from(sessions).all().length;
  const read = async (app: TestApp, id: number) =>
    (await app.inject({ method: "GET", url: `/api/tasks/${id}` })).json();

  it("parks it, keeps the verdict and the message, and starts no review", async () => {
    const { app, taskId, sessionId } = await round();
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(START, true));
    const before = sessionCount(app);

    await reconcileTasks(app);
    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row).toMatchObject({
      status: "reviewing",
      needsHumanReason: "no-progress",
      reviewSessionId: sessionId,
      reviewFindings: "## Round 1\nfix it",
      lastReviewVerdict: "changes-requested",
    });
    expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
    expect(sessionCount(app)).toBe(before);
    expect((await read(app, taskId)).workerLastMessage).toBe(SAID);
  });

  it.each([
    ["é".repeat(2500), "é".repeat(2000)],
    [null, null],
  ])("stores the message cut short, or none when the CLI reports none (%#)", async (said, kept) => {
    message = said;
    const { app, taskId } = await round();
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(START, true));

    await reconcileTasks(app);

    expect((await read(app, taskId)).workerLastMessage).toBe(kept);
  });

  it("says dirty-worktree when files are left and no nudge can be sent", async () => {
    const { app, taskId } = await round();
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(START, false, [{ path: "x" }]));
    const before = sessionCount(app);

    await reconcileTasks(app);
    await reconcileTasks(app);

    expect(await getTask(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: "dirty-worktree",
    });
    expect(sessionCount(app)).toBe(before);
  });

  it.each([
    ["a new commit", gitStatus("newbbbbb", true)],
    ["an unreadable worktree", { ok: false, reason: "unreachable", detail: "refused" }],
  ])("reviews a round with %s as before", async (_name, status) => {
    const { app, taskId, sessionId } = await round();
    mockResolveHostGitStatus.mockResolvedValue(status as never);
    const before = sessionCount(app);

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBeNull();
    expect(row.roundOwesCommit).toBe(false);
    expect(row.reviewSessionId).not.toBe(sessionId);
    expect(sessionCount(app)).toBe(before + 1);
  });

  it("parks a sent-back approved task without approving it", async () => {
    const { app, taskId } = await round({
      status: "reviewing",
      lastReviewVerdict: "approved",
      lastAutoReturnReason: null,
      roundOwesCommit: false,
      workerLastMessage: "from an earlier round",
      agentCommand: "claude",
    });
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(START, true));
    mockReseedTaskIfSessionExited.mockResolvedValue(true);

    const url = `/api/tasks/${taskId}/reject`;
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(200);
    expect(await getTask(app, taskId)).toMatchObject({
      status: "in_progress",
      roundOwesCommit: true,
      workerLastMessage: null,
    });
    // The finished turn has to be newer than the reject's claim.
    mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() + 1000 }));
    const before = sessionCount(app);

    await reconcileTasks(app);

    expect(await read(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: "no-progress",
      approvalState: "awaiting-human",
    });
    expect(sessionCount(app)).toBe(before);
  });

  it.each(["claude", "hermes"])(
    "starts no %s review when the earlier review's handle is cleared",
    async (reviewAgent) => {
      const { app, taskId } = await round({
        reviewAgent,
        prNumber: 9,
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
      });
      mockResolveHostGitStatus.mockResolvedValue(gitStatus(START, true));
      mockHermesUsable.mockReturnValue(true);
      mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
      mockResolveGitHubToken.mockResolvedValue("t");
      mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: START }));
      mockDispatchTaskReview.mockResolvedValue({ runId: "run-1" });
      const before = sessionCount(app);

      await reconcileTasks(app);
      await reconcileTasks(app);

      expect((await getTask(app, taskId)).needsHumanReason).toBe("no-progress");
      expect(sessionCount(app)).toBe(before);
      expect(mockDispatchTaskReview).not.toHaveBeenCalled();
    },
  );

  it("does not auto-approve a parked task on its earlier approving verdict", async () => {
    const { app, taskId } = await round({
      prNumber: 9,
      lastReviewVerdict: "approved",
      lastAutoReturnReason: null,
    });
    const { projectId } = await getTask(app, taskId);
    const url = `/api/projects/${projectId}`;
    await app.inject({ method: "PATCH", url, payload: { autoApprove: true } });
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(START, true));
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("t");
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: START }));
    mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
    mockPromoteTaskToPR.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });

    await reconcileTasks(app);
    await reconcileTasks(app);

    expect(await getTask(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: "no-progress",
    });
    expect(mockMergePullRequest).not.toHaveBeenCalled();
  });

  it("reviews the same commit when a person asks for a re-review", async () => {
    const { app, taskId } = await round();
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(START, true));
    await reconcileTasks(app);
    const before = sessionCount(app);

    const url = `/api/tasks/${taskId}/re-review`;
    expect((await app.inject({ method: "POST", url })).statusCode).toBe(200);
    expect(await getTask(app, taskId)).toMatchObject({
      needsHumanReason: null,
      roundOwesCommit: false,
      workerLastMessage: null,
    });
    await reconcileTasks(app);

    expect(sessionCount(app)).toBe(before + 1);

    // The new review's verdict ends the hold for good.
    const reviewer = (await getTask(app, taskId)).reviewSessionId!;
    writeFindings(app, taskId, 1, '{"verdict":"clean","findings":[]}');
    mockFinishedSessionIds(app, reviewer);
    await setTask(app, taskId, { roundOwesCommit: true });
    await reconcileTasks(app);

    expect((await getTask(app, taskId)).roundOwesCommit).toBe(false);
  });
});
