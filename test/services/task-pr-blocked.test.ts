// #4636 — the sweep that says why a task's PR cannot be merged in projects with
// auto-approve and merge-on-approve off, driven through reconcileTasks.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  openApp,
  createAutoApproveCandidate,
  createDoneTaskWithPendingMerge,
  mockPr,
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
const { resetBlockedPrReadsForTests } = await import("../../src/services/task-pr-blocked.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockFetchCheckRunsForHead,
  mockFetchPullRequestReviewThreads,
  mockMergePullRequest,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-pr-blocked");

const TITLE = "1 new alert including 1 critical severity security vulnerability";
const codeql = {
  name: "CodeQL",
  conclusion: "failure",
  detail: TITLE,
  app: "github-advanced-security",
};
const build = { name: "build", conclusion: "failure", app: "github-actions" };

beforeEach(() => {
  resetBlockedPrReadsForTests();
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockGetPullRequestByNumber.mockResolvedValue(mockPr());
  mockFetchRunsForHead.mockResolvedValue([]);
  mockFetchCheckRunsForHead.mockResolvedValue([codeql]);
  mockMergePullRequest.mockClear();
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => vi.useRealTimers());

async function reviewingTask(app: TestApp) {
  return createAutoApproveCandidate(app, { autoApprove: false, reviewAgent: "none" });
}

async function doneTask(app: TestApp) {
  const created = await createDoneTaskWithPendingMerge(app);
  await setTask(app, created.taskId, { mergeRequestedAt: null });
  return created;
}

/** One tick past the read interval. */
async function tick(app: TestApp, taskId: number) {
  vi.setSystemTime(Date.now() + 5 * 60_000);
  await reconcileTasks(app);
  return getTask(app, taskId);
}

const blocked = (note: string | null, kind: string | null) => ({
  prBlockedNote: note,
  prBlockedKind: kind,
});

describe("blocked PR detection (#4636)", { timeout: 90_000 }, () => {
  it.each([false, null])(
    "names a red code-scanning check while reviewing with autoApprove %s",
    async (autoApprove) => {
      const app = await openApp();
      const { taskId, projectId } = await reviewingTask(app);
      const { projects } = await import("../../src/db/schema.js");
      const { eq } = await import("drizzle-orm");
      app.db.update(projects).set({ autoApprove }).where(eq(projects.id, projectId)).run();
      const before = await getTask(app, taskId);

      const row = await tick(app, taskId);

      expect(row).toMatchObject({
        ...blocked(`CodeQL: ${TITLE}`, "code-scanning"),
        status: "reviewing",
        // The hold needs no `autoApprove`: it posts nothing and starts no worker.
        needsHumanReason: "code-scanning-alerts",
        sessionId: before.sessionId,
        reviewSessionId: before.reviewSessionId,
      });
      expect(reconcilerMocks.mockCreatePullRequestReview).not.toHaveBeenCalled();
      expect(mockMergePullRequest).not.toHaveBeenCalled();
      const api = await app.inject({ method: "GET", url: `/api/tasks/${taskId}` });
      expect(api.json()).toMatchObject(blocked(`CodeQL: ${TITLE}`, "code-scanning"));
    },
  );

  it("sets the note on a done task and leaves mergeError alone", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([build, codeql]);
    const app = await openApp();
    const { taskId } = await doneTask(app);

    const row = await tick(app, taskId);

    expect(row).toMatchObject({
      ...blocked(`build; CodeQL: ${TITLE}`, "checks"),
      status: "done",
      mergeError: null,
      needsHumanReason: null,
    });
  });

  it("clears the note when the check turns green on the same head", async () => {
    const app = await openApp();
    const { taskId } = await reviewingTask(app);
    await tick(app, taskId);

    mockFetchCheckRunsForHead.mockResolvedValue([{ ...codeql, conclusion: "success" }]);
    expect(await tick(app, taskId)).toMatchObject(blocked(null, null));
  });

  it("does not count checks that are still running", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "build", conclusion: null }]);
    const app = await openApp();
    const { taskId } = await reviewingTask(app);

    expect(await tick(app, taskId)).toMatchObject(blocked(null, null));
  });

  it.each([
    ["the PR", () => mockGetPullRequestByNumber.mockRejectedValue(new Error("502"))],
    ["the check runs", () => mockFetchCheckRunsForHead.mockRejectedValue(new Error("403"))],
    [
      "mergeability",
      () => {
        mockFetchCheckRunsForHead.mockResolvedValue([]);
        mockGetPullRequestByNumber.mockResolvedValue(
          mockPr({ mergeable: null, mergeableState: "unknown" }),
        );
      },
    ],
    [
      "the review threads",
      () => {
        mockFetchCheckRunsForHead.mockResolvedValue([]);
        mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
        mockFetchPullRequestReviewThreads.mockRejectedValue(new Error("502"));
      },
    ],
  ])("keeps an existing note when %s cannot be read", async (_name, arrange) => {
    const app = await openApp();
    const { taskId } = await reviewingTask(app);
    await tick(app, taskId);
    arrange();

    expect(await tick(app, taskId)).toMatchObject(blocked(`CodeQL: ${TITLE}`, "code-scanning"));
  });

  it("names a merge conflict", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([]);
    mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ mergeable: false, mergeableState: "dirty" }),
    );
    const app = await openApp();
    const { taskId } = await doneTask(app);

    expect(await tick(app, taskId)).toMatchObject(blocked("Merge conflict with main", "conflict"));
  });

  it("names unresolved review conversations on a blocked PR", async () => {
    mockFetchCheckRunsForHead.mockResolvedValue([]);
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
    mockFetchPullRequestReviewThreads.mockResolvedValue({
      viewerLogin: null,
      truncated: false,
      threads: [{ id: "t1", isResolved: false, comments: [] }],
    });
    const app = await openApp();
    const { taskId } = await doneTask(app);

    expect(await tick(app, taskId)).toMatchObject(
      blocked("Blocked on 1 unresolved review conversation", "threads"),
    );
    expect(reconcilerMocks.mockResolveReviewThread).not.toHaveBeenCalled();
  });

  it.each([{ state: "closed" }, { state: "closed", merged: true }])(
    "clears the note when the PR ends: %o",
    async (pr) => {
      const app = await openApp();
      const { taskId } = await doneTask(app);
      await tick(app, taskId);
      mockGetPullRequestByNumber.mockResolvedValue(mockPr(pr));

      expect(await tick(app, taskId)).toMatchObject(blocked(null, null));
    },
  );

  it("clears the note without a read when the task leaves the states it covers", async () => {
    const app = await openApp();
    const { taskId } = await reviewingTask(app);
    await tick(app, taskId);
    await setTask(app, taskId, { status: "failed" });
    mockGetPullRequestByNumber.mockClear();

    await reconcileTasks(app);

    expect(await getTask(app, taskId)).toMatchObject(blocked(null, null));
  });

  it("reads a task at most once per 5 minutes", async () => {
    const app = await openApp();
    const { taskId } = await doneTask(app);
    await tick(app, taskId);
    mockFetchCheckRunsForHead.mockClear();

    vi.setSystemTime(Date.now() + 4 * 60_000);
    await reconcileTasks(app);
    expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 60_000);
    await reconcileTasks(app);
    expect(mockFetchCheckRunsForHead).toHaveBeenCalledTimes(1);
  });

  it("caps a sweep and reads the rest on the next one", async () => {
    const app = await openApp();
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) ids.push((await doneTask(app)).taskId);
    const noted = async () =>
      (await Promise.all(ids.map((id) => getTask(app, id)))).filter((t) => t.prBlockedNote).length;

    await reconcileTasks(app);
    expect(await noted()).toBe(10);
    await reconcileTasks(app);
    expect(await noted()).toBe(12);
  });

  it.each([
    ["done with a merge requested", async (app: TestApp) => createDoneTaskWithPendingMerge(app)],
    [
      "reviewing with autoApprove on",
      async (app: TestApp) => createAutoApproveCandidate(app, { reviewAgent: "none" }),
    ],
  ])("never reads a task that is %s", async (_name, create) => {
    const { processBlockedPrs } = await import("../../src/services/task-pr-blocked.js");
    const app = await openApp();
    await create(app);
    mockGetPullRequestByNumber.mockClear();
    mockFetchCheckRunsForHead.mockClear();

    await processBlockedPrs(app);

    expect(mockGetPullRequestByNumber).not.toHaveBeenCalled();
    expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
  });
});
