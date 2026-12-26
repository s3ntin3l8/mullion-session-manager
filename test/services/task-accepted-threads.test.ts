// #4647 — approving a task over its review findings: the approve route's 409,
// the resolving of Mullion's own threads, and what the merge hold names. Driven
// through app.inject() and reconcileTasks with GitHub mocked.

import { describe, it, expect, vi, beforeEach } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  createDoneTaskWithPendingMerge,
  getTask,
  mockPr,
  openApp,
  setTask,
  type TestApp,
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
const { approveTask } = await import("../../src/services/task-approve.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockResolveMullionReviewLogins,
  mockGetPullRequestByNumber,
  mockGetPullRequestReviewDecision,
  mockFetchPullRequestReviewThreads,
  mockResolveReviewThread,
  mockCreateComment,
  mockListIssueComments,
  mockPromoteTaskToPR,
  mockMergePullRequest,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-accepted-threads");

// Which threads GitHub currently reports as resolved.
let resolved: Set<string>;
let threadList: { id: string; author: string }[];
let comments: string[];

beforeEach(() => {
  resolved = new Set();
  threadList = [
    { id: "own-1", author: "mullion-reviewer" },
    { id: "own-2", author: "mullion-reviewer" },
    { id: "human-1", author: "octocat" },
  ];
  comments = [];
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockResolveMullionReviewLogins.mockResolvedValue(new Set(["mullion-reviewer"]));
  mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
  mockGetPullRequestReviewDecision.mockResolvedValue("CHANGES_REQUESTED");
  mockFetchPullRequestReviewThreads.mockImplementation(async () => ({
    viewerLogin: "mullion-bot",
    truncated: false,
    threads: threadList.map((t) => ({
      id: t.id,
      isResolved: resolved.has(t.id),
      comments: [
        { author: t.author, createdAt: "2026-08-20T10:00:00Z", path: "a.ts", line: 1, body: "x" },
      ],
    })),
  }));
  mockResolveReviewThread.mockImplementation(async (_token: string, id: string) => {
    resolved.add(id);
  });
  mockCreateComment.mockImplementation(async (...args: unknown[]) => {
    comments.push(args[4] as string);
    return { id: comments.length, htmlUrl: "" };
  });
  mockListIssueComments.mockImplementation(async () => comments.map((body) => ({ body })));
  mockPromoteTaskToPR.mockResolvedValue({
    ok: true,
    prUrl: "https://github.com/o/r/pull/9",
    prNumber: 9,
  });
});

async function reviewing(opts: { verdict?: string; mergeOnApprove?: boolean } = {}) {
  const app = await openApp();
  const { taskId, projectId } = await createDoneTaskWithPendingMerge(app);
  await app.inject({
    method: "PATCH",
    url: `/api/projects/${projectId}`,
    payload: { mergeOnApprove: opts.mergeOnApprove ?? true },
  });
  await setTask(app, taskId, {
    status: "reviewing",
    completedAt: null,
    mergeRequestedAt: null,
    lastReviewVerdict: opts.verdict ?? "changes-requested",
  });
  return { app, taskId, projectId };
}

const approve = (app: TestApp, id: number, openThreads?: string) =>
  app.inject({
    method: "POST",
    url: `/api/tasks/${id}/approve`,
    ...(openThreads ? { payload: { openThreads } } : {}),
  });

async function sweep(app: TestApp, taskId: number) {
  resetMergeBackoff(taskId);
  await reconcileTasks(app);
}

describe("approve over open review findings (#4647)", () => {
  it("answers 409 with both counts and writes nothing", async () => {
    const { app, taskId } = await reviewing();

    const res = await approve(app, taskId);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      code: "open-review-threads",
      openThreads: { own: 2, others: 1 },
    });
    expect((await getTask(app, taskId)).status).toBe("reviewing");
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
    expect(mockCreateComment).not.toHaveBeenCalled();
    expect(mockResolveReviewThread).not.toHaveBeenCalled();
  });

  it("refuses an unknown openThreads value", async () => {
    const { app, taskId } = await reviewing();
    expect((await approve(app, taskId, "yes")).statusCode).toBe(400);
  });

  it("'resolve' posts one comment, resolves only Mullion's threads and merges once mergeable", async () => {
    const { app, taskId } = await reviewing();

    expect((await approve(app, taskId, "resolve")).statusCode).toBe(200);
    expect((await getTask(app, taskId)).openThreadsAccepted).not.toBeNull();
    // Merge-on-approve: the sweep does the resolving.
    expect(mockResolveReviewThread).not.toHaveBeenCalled();

    await sweep(app, taskId);
    expect([...resolved].sort()).toEqual(["own-1", "own-2"]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("2 review findings still open");

    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "clean" }));
    // Skips the stale-base check, which cannot read a fake repository.
    await setTask(app, taskId, { mergeOverrideHeadSha: "sha-head" });
    await sweep(app, taskId);
    expect(mockMergePullRequest).toHaveBeenCalled();
  });

  it("resolves right after the approval when merge-on-approve is off", async () => {
    const { app, taskId } = await reviewing({ mergeOnApprove: false });

    expect((await approve(app, taskId, "resolve")).statusCode).toBe(200);

    expect([...resolved].sort()).toEqual(["own-1", "own-2"]);
    expect(comments).toHaveLength(1);
  });

  it("retries a failed resolve on the next sweep without a second comment", async () => {
    const { app, taskId } = await reviewing();
    await approve(app, taskId, "resolve");
    mockResolveReviewThread.mockRejectedValueOnce(new Error("502"));

    await sweep(app, taskId);
    expect(resolved.size).toBe(1);
    await sweep(app, taskId);

    expect(resolved.size).toBe(2);
    expect(comments).toHaveLength(1);
  });

  it("resolves nothing while the comment cannot be posted", async () => {
    const { app, taskId } = await reviewing();
    await approve(app, taskId, "resolve");
    mockCreateComment.mockRejectedValue(new Error("403"));

    await sweep(app, taskId);

    expect(resolved.size).toBe(0);
  });

  it("names the open conversations and the requested changes in the hold", async () => {
    const { app, taskId } = await reviewing();

    expect((await approve(app, taskId, "leave")).statusCode).toBe(200);
    await sweep(app, taskId);

    const task = await getTask(app, taskId);
    expect(task.openThreadsAccepted).toBeNull();
    expect(mockResolveReviewThread).not.toHaveBeenCalled();
    expect(task.mergeError).toBe(
      "3 review conversations are still open; changes were requested on the PR",
    );
  });

  it("says the conversations were just resolved when nothing else holds the PR", async () => {
    threadList = threadList.slice(0, 2);
    mockGetPullRequestReviewDecision.mockResolvedValue(null);
    const { app, taskId } = await reviewing();
    await approve(app, taskId, "resolve");

    await sweep(app, taskId);

    expect((await getTask(app, taskId)).mergeError).toContain("just resolved");
  });

  it.each([
    ["an approving verdict", () => reviewing({ verdict: "approved" })],
    [
      "no open threads",
      () => {
        threadList = [];
        return reviewing();
      },
    ],
    [
      "unreadable threads",
      () => {
        mockFetchPullRequestReviewThreads.mockRejectedValue(new Error("down"));
        return reviewing();
      },
    ],
  ])("approves in one step with %s", async (_name, setup) => {
    const { app, taskId } = await setup();

    expect((await approve(app, taskId)).statusCode).toBe(200);
    expect((await getTask(app, taskId)).status).toBe("done");
  });

  it("never sets the column on auto-approve", async () => {
    const { app, taskId, projectId } = await reviewing({ verdict: "approved" });
    const { projects } = await import("../../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();

    const outcome = await approveTask(app, await getTask(app, taskId), project, "auto-approve", {
      resolveOpenThreads: true,
    });

    expect(outcome.ok).toBe(true);
    expect((await getTask(app, taskId)).openThreadsAccepted).toBeNull();
  });
});
