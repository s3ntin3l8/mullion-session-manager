// A failed workflow run explained by a cancelled job (#4290): GitHub found no
// runner, so the check run reads `cancelled` while its run reads `failure`.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  openApp,
  setTask,
  createAutoApproveCandidate,
  mockPr,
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

const { reconcileTasks, resetAutoApproveBackoff } =
  await import("../../src/services/task-reconciler.js");
const { resetCiApprovalGateLogsForTests } =
  await import("../../src/services/task-ci-approval-gate.js");
const { resetCiRerunSettleForTests } = await import("../../src/services/task-ci-return-hold.js");

const {
  mockPromoteTaskToPR,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockFetchCheckRunsForHead,
  mockCreatePullRequestReview,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-reconciler-ci-cancelled");

// A real head is a 40-char lowercase hex SHA; the unfixable-declaration read validates that.
const HEAD_SHA = "a".repeat(40);
const runUrl = (id: number) => `https://github.com/o/r/actions/runs/${id}`;

const run = (conclusion: string, id = 4242, name = "CI/CD") => ({
  name,
  status: "completed" as const,
  conclusion,
  htmlUrl: runUrl(id),
  headSha: HEAD_SHA,
});

const check = (name: string, conclusion: string, id = 4242) => ({
  name,
  conclusion,
  url: `${runUrl(id)}/job/1`,
});

beforeEach(() => {
  resetCiRerunSettleForTests();
  resetCiApprovalGateLogsForTests();
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockRerunFailedJobs.mockReset().mockResolvedValue(true);
  mockCreatePullRequestReview.mockClear();
  reconcilerMocks.mockResolveHostGitStatus.mockResolvedValue({
    ok: true,
    value: { isRepo: false, status: null },
  });
  mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: HEAD_SHA, mergedAt: null }));
  mockFetchRunsForHead.mockResolvedValue([run("failure")]);
  mockFetchCheckRunsForHead.mockResolvedValue([
    check("test-macos", "cancelled"),
    check("test-linux", "success"),
  ]);
});

/** An app with a task the sweep could return to its worker. */
async function candidate() {
  const app = await openApp();
  const { taskId } = await createAutoApproveCandidate(app, {
    worktreePath: "/tmp",
    agentCommand: "claude",
    lastReviewVerdict: "clean",
  });
  const task = await getTask(app, taskId);
  const session = await app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: { projectId: task.projectId, command: "bash" },
  });
  await setTask(app, taskId, { sessionId: session.json().id });
  return { app, taskId };
}

/** One tick, past the backoff and the rerun settle window. */
async function tick(app: TestApp, taskId: number) {
  resetAutoApproveBackoff(taskId);
  resetCiRerunSettleForTests();
  await reconcileTasks(app);
  return getTask(app, taskId);
}

const commentBody = () => mockCreatePullRequestReview.mock.calls[0]?.[4]?.body as string;

describe("a failed workflow run whose only unsuccessful check is cancelled", () => {
  it("re-runs that run instead of returning the worker", async () => {
    const { app, taskId } = await candidate();

    const row = await tick(app, taskId);

    expect(row).toMatchObject({
      status: "reviewing",
      autoReturnRounds: 0,
      // Not "ci-failing": nothing on the head is red.
      autoApproveHold: "ci-cancelled",
    });
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);
  });

  it("parks as ci-cancelled after two reruns, never returning the worker", async () => {
    const { app, taskId } = await candidate();
    await tick(app, taskId);
    await tick(app, taskId);

    const row = await tick(app, taskId);
    await tick(app, taskId);

    expect(row).toMatchObject({
      status: "reviewing",
      autoReturnRounds: 0,
      needsHumanReason: "ci-cancelled",
      ciHoldNote: "test-macos",
    });
    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(2);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
  });

  it("approves as usual once a rerun is green, leaving no reason on the card", async () => {
    const { app, taskId } = await candidate();
    await tick(app, taskId);
    mockFetchRunsForHead.mockResolvedValue([run("success")]);
    mockFetchCheckRunsForHead.mockResolvedValue([check("test-macos", "success")]);
    mockPromoteTaskToPR.mockResolvedValueOnce({ ok: true, prUrl: "https://x/pr", prNumber: 9 });

    const row = await tick(app, taskId);

    expect(row).toMatchObject({ status: "done", needsHumanReason: null, autoReturnRounds: 0 });
  });

  it("holds a red code-scanning alert and still re-runs the cancelled check beside it", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([
      { ...check("CodeQL", "failure"), app: "github-advanced-security" },
      check("test-macos", "cancelled"),
    ]);
    const { app, taskId } = await candidate();

    const row = await tick(app, taskId);

    expect(row).toMatchObject({
      status: "reviewing",
      autoReturnRounds: 0,
      needsHumanReason: "code-scanning-alerts",
    });
    expect(mockRerunFailedJobs).toHaveBeenCalled();
  });

  it("returns the worker when a check of the same run is really red", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([
      check("test-macos", "cancelled"),
      check("test-linux", "failure"),
    ]);
    const { app, taskId } = await candidate();

    const row = await tick(app, taskId);

    expect(row).toMatchObject({ status: "in_progress", lastAutoReturnReason: "ci" });
    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
  });
});

describe("a failed workflow run without check runs", () => {
  it.each([
    ["alone", [run("failure")], [], [4242]],
    [
      "beside a cancelled one",
      [run("failure"), run("failure", 5000, "Visual check")],
      [check("test-macos", "cancelled")],
      [4242, 5000],
    ],
  ])("returns the worker once, re-runs, then parks (%s)", async (_name, runs, checks, rerunIds) => {
    mockFetchRunsForHead.mockResolvedValue(runs);
    mockFetchCheckRunsForHead.mockResolvedValue(checks);
    const { app, taskId } = await candidate();
    expect(await tick(app, taskId)).toMatchObject({ status: "in_progress" });
    await setTask(app, taskId, { status: "reviewing" });

    await tick(app, taskId);
    expect(mockRerunFailedJobs.mock.calls.map((c) => c[3])).toEqual(rerunIds);
    await tick(app, taskId);
    const row = await tick(app, taskId);

    expect(row).toMatchObject({
      status: "reviewing",
      autoReturnRounds: 1,
      needsHumanReason: "ci-still-red",
      ciRerunCount: 2,
    });
    expect(commentBody()).toContain("Re-running the failed jobs twice did not clear it.");
  });

  it("claims no rerun in the comment when GitHub refused it", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([]);
    mockRerunFailedJobs.mockResolvedValue(false);
    const { app, taskId } = await candidate();
    await tick(app, taskId);
    await setTask(app, taskId, { status: "reviewing" });

    const row = await tick(app, taskId);

    expect(row).toMatchObject({ needsHumanReason: "ci-still-red", ciRerunCount: 0 });
    expect(commentBody()).toContain("Mullion could not re-run it automatically");
    expect(commentBody()).not.toContain("did not clear it");
  });
});
