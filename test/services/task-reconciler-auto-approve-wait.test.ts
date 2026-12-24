// #4279 — the auto-approve sweep's retry delay when a visit only found
// something still pending (CI, `mergeable`, the review), as opposed to a failure.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  openApp,
  createAutoApproveCandidate,
  mockPr,
  ciRun,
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

const {
  mockPromoteTaskToPR,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockFetchCheckRunsForHead,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-reconciler-auto-approve-wait");

const MINUTE_MS = 60_000;
const PURE_WAIT_MS = 90_000;

beforeEach(() => {
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockGetPullRequestByNumber.mockResolvedValue(mockPr());
  mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => vi.useRealTimers());

const inProgress = () => [
  {
    name: "CI",
    status: "in_progress" as const,
    conclusion: null,
    htmlUrl: "https://x/1",
    headSha: "sha-head",
  },
];

/** One reconcile tick `ms` later; the number of sweep visits it made (each
 * visit reads the workflow runs once). Jumping the clock, not ticking through
 * it: a real tick is too slow to run a half hour of them. */
async function visitsAfter(app: TestApp, ms: number) {
  mockFetchRunsForHead.mockClear();
  vi.setSystemTime(Date.now() + ms);
  await reconcileTasks(app);
  return mockFetchRunsForHead.mock.calls.length;
}

/** The next visit is exactly `ms` after the last one. */
async function expectNextVisitAfter(app: TestApp, ms: number) {
  expect(await visitsAfter(app, ms - 1000)).toBe(0);
  expect(await visitsAfter(app, 1000)).toBe(1);
}

const promoteOk = () =>
  mockPromoteTaskToPR.mockResolvedValue({
    ok: true,
    prUrl: "https://github.com/o/r/pull/9",
    prNumber: 9,
  });

const promoteFails = () =>
  mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "push-failed" });

describe("auto-approve retry delay while waiting (#4279)", { timeout: 90_000 }, () => {
  it("approves within two minutes of CI turning green after several waits", async () => {
    const app = await openApp();
    const { taskId } = await createAutoApproveCandidate(app);
    mockFetchRunsForHead.mockResolvedValue(inProgress());
    promoteOk();

    await reconcileTasks(app);
    // No escalation, and not every tick either.
    for (let i = 0; i < 6; i++) await expectNextVisitAfter(app, PURE_WAIT_MS);
    expect((await getTask(app, taskId)).status).toBe("reviewing");

    mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
    await visitsAfter(app, 2 * MINUTE_MS);

    expect((await getTask(app, taskId)).status).toBe("done");
  });

  it("keeps doubling the delay on a repeating failure", async () => {
    const app = await openApp();
    await createAutoApproveCandidate(app);
    promoteFails();

    await reconcileTasks(app);
    for (const minutes of [1, 2, 4, 8, 16, 30, 30]) {
      await expectNextVisitAfter(app, minutes * MINUTE_MS);
    }
    expect(mockPromoteTaskToPR).toHaveBeenCalledTimes(8);
  });

  it("waits do not add to the failure count", async () => {
    const app = await openApp();
    await createAutoApproveCandidate(app);
    promoteFails();
    await reconcileTasks(app); // failure 1: next in 1 minute

    mockFetchRunsForHead.mockResolvedValue(inProgress());
    await expectNextVisitAfter(app, MINUTE_MS);
    for (let i = 0; i < 3; i++) await expectNextVisitAfter(app, PURE_WAIT_MS);

    mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
    mockPromoteTaskToPR.mockClear();
    await expectNextVisitAfter(app, PURE_WAIT_MS); // failure 2
    expect(mockPromoteTaskToPR).toHaveBeenCalledTimes(1);
    // 2 minutes, as if no wait had happened.
    await expectNextVisitAfter(app, 2 * MINUTE_MS);
  });

  it.each([
    {
      pending: "a check run still running",
      arrange: () =>
        mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI", conclusion: null }]),
      task: {},
    },
    {
      pending: "a check run still running and no workflow runs",
      arrange: () => {
        mockFetchRunsForHead.mockResolvedValue([]);
        mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI", conclusion: null }]);
      },
      task: {},
    },
    {
      pending: "mergeable not computed yet",
      arrange: () =>
        mockGetPullRequestByNumber.mockResolvedValue(
          mockPr({ mergeable: null, mergeableState: "unknown" }),
        ),
      task: {},
    },
    {
      pending: "the review not ingested yet",
      arrange: () => {},
      task: { lastReviewVerdict: null, reviewFindingsIngestedSessionId: null },
    },
  ])("does not escalate on $pending", async ({ arrange, task }) => {
    const app = await openApp();
    await createAutoApproveCandidate(app, task);
    arrange();

    await reconcileTasks(app);
    for (let i = 0; i < 4; i++) await expectNextVisitAfter(app, PURE_WAIT_MS);
  });

  it.each([
    {
      failing: "check runs that cannot be read",
      arrange: () => mockFetchCheckRunsForHead.mockRejectedValue(new Error("403")),
      task: {},
    },
    {
      failing: "check runs that cannot be read before the review is in",
      arrange: () => mockFetchCheckRunsForHead.mockRejectedValue(new Error("403")),
      task: { lastReviewVerdict: null, reviewFindingsIngestedSessionId: null },
    },
    {
      failing: "no review in flight or configured",
      arrange: () => {},
      task: {
        lastReviewVerdict: null,
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        reviewAgent: "none",
      },
    },
    {
      failing: "a configured reviewer with no worktree to run in",
      arrange: () => {},
      task: {
        lastReviewVerdict: null,
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        reviewAgent: "claude",
        worktreePath: null,
      },
    },
  ])("still backs off on $failing", async ({ arrange, task }) => {
    const app = await openApp();
    await createAutoApproveCandidate(app, task);
    arrange();

    await reconcileTasks(app);
    for (const minutes of [1, 2, 4]) await expectNextVisitAfter(app, minutes * MINUTE_MS);
  });
});
