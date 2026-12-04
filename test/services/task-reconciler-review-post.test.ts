// #2749 — a review post lost to a transient GitHub failure is retried at the
// reconciler tick, and an approving verdict is not acted on until it lands.
// Its own file: the reconciler's test file is at its file-size ceiling.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  ciRun,
  fakeInfo,
  mockChildProcessFactory,
  mockNodePtyFactory,
  mockPr,
} from "../helpers/task-reconciler-harness.js";

const {
  mockResolveRepoRef,
  mockResolveRepoRefResult,
  mockMergePullRequest,
  mockResolveGitHubToken,
  mockResolveReviewerToken,
  mockResolveMullionReviewLogins,
  mockGetPullRequestByNumber,
  mockCreatePullRequestReview,
  mockListPullRequestReviews,
  mockFetchPullRequestReviewThreads,
  mockResolveReviewThread,
  mockFetchRunsForHead,
  mockFetchCheckRunsForHead,
  mockPromoteTaskToPR,
} = vi.hoisted(() => ({
  mockResolveRepoRef: vi.fn(),
  mockResolveRepoRefResult: vi.fn(),
  mockMergePullRequest: vi.fn(),
  mockResolveGitHubToken: vi.fn(),
  mockResolveReviewerToken: vi.fn(),
  mockResolveMullionReviewLogins: vi.fn(),
  mockGetPullRequestByNumber: vi.fn(),
  mockCreatePullRequestReview: vi.fn(),
  mockListPullRequestReviews: vi.fn(),
  mockFetchPullRequestReviewThreads: vi.fn(),
  mockResolveReviewThread: vi.fn(),
  mockFetchRunsForHead: vi.fn(),
  mockFetchCheckRunsForHead: vi.fn(),
  mockPromoteTaskToPR: vi.fn(),
}));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRepoRef: mockResolveRepoRef,
  resolveRepoRefResult: mockResolveRepoRefResult,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
  resolveReviewerToken: mockResolveReviewerToken,
  resolveMullionReviewLogins: mockResolveMullionReviewLogins,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
  createPullRequestReview: mockCreatePullRequestReview,
  listPullRequestReviews: mockListPullRequestReviews,
  fetchPullRequestReviewThreads: mockFetchPullRequestReviewThreads,
  resolveReviewThread: mockResolveReviewThread,
  mergePullRequest: mockMergePullRequest,
}));
vi.mock("../../src/services/github.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    fetchRunsForHead: mockFetchRunsForHead,
    fetchRunsForHeadChecked: async (...args: unknown[]) => ({
      ok: true,
      runs: await mockFetchRunsForHead(...args),
    }),
    // #3591 — the auto-approve gate reads the head's check runs on the
    // success path too (the workflow-run aggregate excludes a cancelled run),
    // so a green head needs a green check run here as well.
    fetchCheckRunsForHead: mockFetchCheckRunsForHead,
  };
});
vi.mock("../../src/services/task-promote.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  promoteTaskToPR: mockPromoteTaskToPR,
}));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { GitHubRateLimitError } = await import("../../src/services/github-fetch.js");
const { GitHubApiError } = await import("../../src/services/github.js");
const { taskReviewFindingsPath } = await import("../../src/services/task-prompt.js");
const { holdsForReviewPost } = await import("../../src/services/task-review-post.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-reconciler-review-post-${process.pid}.db`);
const rateLimit = () => new GitHubRateLimitError("rate limit in effect", 403, 60_000);
const OWN_THREAD = {
  viewerLogin: "mullion-bot[bot]",
  threads: [
    {
      id: "thread-own",
      isResolved: false,
      comments: [
        {
          author: "mullion-reviewer[bot]",
          createdAt: "2026-08-20T10:00:00Z",
          path: "src/foo.ts",
          line: 1,
          body: "Fix this.",
        },
      ],
    },
  ],
  truncated: false,
};

// The fields of a live session's info the reconciler reads; only the turn end matters here.
const finishedInfo = () => fakeInfo({ lastTurnEndedAt: Date.now(), workFinishedAt: Date.now() });

describe("a review post lost to a transient GitHub failure (#2749)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  // Each test's app, closed here rather than at the end of its body.
  const apps: Array<{ close: () => Promise<unknown> }> = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // A reviewing task on an auto-approving project whose review session has
  // finished and written an approving verdict that the next tick ingests.
  async function setup(name: string) {
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveRepoRefResult
      .mockReset()
      .mockResolvedValue({ ok: true, value: { owner: "o", repo: "r" } });
    mockMergePullRequest.mockReset().mockResolvedValue({ merged: true, sha: "abc" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockResolveReviewerToken.mockResolvedValue("reviewer_tok");
    mockResolveMullionReviewLogins.mockResolvedValue(new Set(["mullion-reviewer[bot]"]));
    mockGetPullRequestByNumber.mockResolvedValue(mockPr());
    mockCreatePullRequestReview.mockReset().mockResolvedValue({ id: 1, htmlUrl: "https://x" });
    mockListPullRequestReviews.mockReset().mockResolvedValue([]);
    mockFetchPullRequestReviewThreads
      .mockReset()
      .mockResolvedValue({ viewerLogin: "mullion-bot[bot]", threads: [], truncated: false });
    mockResolveReviewThread.mockReset().mockResolvedValue(undefined);
    mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
    mockFetchCheckRunsForHead
      .mockReset()
      .mockResolvedValue([{ name: "CI / test", conclusion: "success" }]);
    mockPromoteTaskToPR.mockReset().mockResolvedValue({
      ok: true,
      prUrl: "https://github.com/o/r/pull/9",
      prNumber: 9,
    });

    const app = await buildApp();
    apps.push(app);
    // One sqlite file serves the whole file and reconcileTasks sweeps every
    // task in it: without this a sibling test's leftover task (with its own
    // review-post marker) adds posts to this test's mocks, which made the
    // backoff test count 5 posts instead of 4 under load.
    app.db.delete(tasks).run();
    // sessions.taskId has no FK, so stale session rows would survive the delete above.
    app.db.delete(sessions).run();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name, cwd: "/tmp" },
    });
    const projectId = created.json().id as number;
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { autoApprove: true, defaultReviewAgent: "codex" },
    });
    const [review] = app.db
      .insert(sessions)
      .values({ projectId, command: "codex", cwd: "/tmp", status: "active" })
      .returning()
      .all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "reviewed task",
        status: "reviewing",
        claimedAt: new Date(),
        startedAt: new Date(),
        worktreePath: "/tmp",
        agentCommand: "codex",
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        reviewSessionId: review.id,
      })
      .returning()
      .all();
    vi.spyOn(app.pty, "get").mockImplementation(
      (id: string) =>
        ({
          toInfo: () => (String(id) === String(review.id) ? finishedInfo() : null),
        }) as never,
    );
    fs.writeFileSync(
      taskReviewFindingsPath(path.dirname(app.pty.hookSocketPath), task.id, 0),
      JSON.stringify({ verdict: "clean", summary: "All good." }),
    );
    const read = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    const set = (values: Partial<typeof tasks.$inferInsert>) =>
      app.db.update(tasks).set(values).where(eq(tasks.id, task.id)).run();
    return { app, task, read, set };
  }

  it("retries the post with backoff until it lands, and holds auto-approve until then", async () => {
    const { app, read } = await setup("p-post-retry");
    mockCreatePullRequestReview.mockRejectedValueOnce(rateLimit());

    // Date only: a fully faked clock stalls the leftover-session probe (#2602).
    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);

    // Ingested, post lost — and the approving verdict is NOT acted on in the same tick.
    let row = read();
    expect(row.lastReviewVerdict).toBe("approved");
    expect(row.reviewPostPending).not.toBeNull();
    expect(row.status).toBe("reviewing");
    expect(row.githubSyncError).toBeNull();
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();

    // Inside the backoff window: no retry, still held.
    await reconcileTasks(app);
    expect(read().status).toBe("reviewing");
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);

    // Past it: the retry lands, and auto-approve proceeds in the same tick.
    vi.setSystemTime(Date.now() + 61_000);
    await reconcileTasks(app);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(2);
    const [token, , , , sent] = mockCreatePullRequestReview.mock.calls[1] as [
      string,
      string,
      string,
      number,
      { body: string; event?: string },
    ];
    expect(token).toBe("reviewer_tok");
    expect(sent.event).toBe("APPROVE");
    expect(sent.body).toMatch(/^<!-- mullion-review-post:\d+-\d+ -->\n/);
    row = read();
    expect(row.reviewPostPending).toBeNull();
    expect(row.status).toBe("done");
  });

  it("does not post again when the first post landed but its response was lost", async () => {
    const { app, read } = await setup("p-post-dedupe");
    mockCreatePullRequestReview.mockRejectedValueOnce(new GitHubApiError("socket hang up", 0));

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);
    expect(read().reviewPostPending).not.toBeNull();

    // GitHub did record the review the first call sent.
    const sent = mockCreatePullRequestReview.mock.calls[0]?.[4] as { body: string };
    mockListPullRequestReviews.mockResolvedValue([{ author: "mullion-reviewer", body: sent.body }]);
    vi.setSystemTime(Date.now() + 61_000);
    await reconcileTasks(app);

    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(read().reviewPostPending).toBeNull();
  });

  it("keeps the marker on a 5xx on the initial post, records no sync error, and retries", async () => {
    const { app, read } = await setup("p-post-5xx");
    mockCreatePullRequestReview.mockRejectedValueOnce(new GitHubApiError("Bad Gateway", 502));

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);

    let row = read();
    expect(row.reviewPostPending).not.toBeNull();
    expect(JSON.parse(row.reviewPostPending!).posted).toBe(false);
    expect(row.githubSyncError).toBeNull();
    expect(row.status).toBe("reviewing");
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 61_000);
    await reconcileTasks(app);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(2);
    row = read();
    expect(row.reviewPostPending).toBeNull();
    expect(row.status).toBe("done");
  });

  it("the initial post does not look for an earlier review; the retry finds it by its hidden marker", async () => {
    const { app, read } = await setup("p-post-initial-dedupe");
    mockCreatePullRequestReview.mockRejectedValueOnce(new GitHubApiError("socket hang up", 0));

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);
    expect(mockListPullRequestReviews).not.toHaveBeenCalled();

    // The review the lost response belonged to is on the PR under the key the marker carries.
    const key = JSON.parse(read().reviewPostPending!).key as string;
    const sent = mockCreatePullRequestReview.mock.calls[0]?.[4] as { body: string };
    expect(sent.body).toContain(`<!-- mullion-review-post:${key} -->`);
    mockListPullRequestReviews.mockResolvedValue([
      { author: "mullion-reviewer", body: `<!-- mullion-review-post:${key} -->\nreview` },
    ]);
    vi.setSystemTime(Date.now() + 61_000);
    await reconcileTasks(app);

    expect(mockListPullRequestReviews).toHaveBeenCalled();
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(read().reviewPostPending).toBeNull();
  });

  it("clears the marker and records githubSyncError on a permanent failure, without retrying", async () => {
    const { app, read } = await setup("p-post-permanent");
    mockCreatePullRequestReview.mockRejectedValue(new GitHubApiError("Not Found", 404));

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);

    const row = read();
    expect(row.reviewPostPending).toBe("review-post-failed");
    expect(holdsForReviewPost(row)).toBe(true);
    expect(row.githubSyncError).toContain("Not Found");
    // An approving verdict that never reached GitHub flags the task for a human
    // and is not auto-approved against GitHub's standing CHANGES_REQUESTED.
    expect(row.needsHumanReason).toBe("review-post-failed");
    expect(row.status).toBe("reviewing");
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 3_600_000);
    await reconcileTasks(app);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(read().status).toBe("reviewing");
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
  });

  it("a permanent failure on a non-approving verdict clears the marker and holds nothing", async () => {
    const { app, read, set } = await setup("p-post-permanent-nonapproving");
    const marker = JSON.stringify({
      key: "1-1",
      body: "<!-- mullion-review-post:1-1 -->\nbody",
      verdict: "changes-requested",
      posted: false,
      createdAt: Date.now(),
    });
    set({
      lastReviewVerdict: "changes-requested",
      reviewPostPending: marker,
      reviewSessionId: null,
    });
    mockCreatePullRequestReview.mockRejectedValue(new GitHubApiError("Not Found", 404));

    await reconcileTasks(app);

    const row = read();
    expect(row.reviewPostPending).toBeNull();
    expect(row.githubSyncError).toContain("Not Found");
    expect(row.needsHumanReason).toBeNull();
    expect(holdsForReviewPost(row)).toBe(false);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
  });

  it("a new review round's ingest clears a standing review-post-failed reason", async () => {
    const { app, read, set } = await setup("p-post-ingest-clears");
    set({ needsHumanReason: "review-post-failed" });
    // Keep approveTask out of it: it also clears the reason, which would mask the ingest.
    mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "push-failed", detail: "nope" });

    await reconcileTasks(app);

    expect(read().lastReviewVerdict).toBe("approved");
    expect(read().needsHumanReason).toBeNull();
  });

  it("does not merge an approved done task after its review post failed permanently", async () => {
    const { app, read, set } = await setup("p-post-permanent-merge");
    set({
      status: "done",
      mergeRequestedAt: new Date(),
      lastReviewVerdict: "approved",
      needsHumanReason: "review-post-failed",
      reviewPostPending: null,
      reviewSessionId: null,
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);
    expect(mockMergePullRequest).not.toHaveBeenCalled();
    expect(read().needsHumanReason).toBe("review-post-failed");
  });

  it("merges once a human has cleared the review-post-failed hold", async () => {
    const { app, read, set } = await setup("p-post-permanent-human");
    set({
      status: "done",
      mergeRequestedAt: new Date(),
      lastReviewVerdict: "approved",
      needsHumanReason: "review-post-failed",
      reviewPostPending: null,
      reviewSessionId: null,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);
    expect(mockMergePullRequest).not.toHaveBeenCalled();

    // What approveTask / POST /merge do when a human acts.
    set({ needsHumanReason: null });
    vi.setSystemTime(Date.now() + 3_600_000);
    await reconcileTasks(app);
    expect(read().needsHumanReason).toBeNull();
    expect(mockMergePullRequest).toHaveBeenCalled();
  });

  it("POST /api/tasks/:id/merge clears the review-post-failed hold", async () => {
    const { app, task, read, set } = await setup("p-post-permanent-route");
    set({ status: "done", needsHumanReason: "review-post-failed", reviewPostPending: null });
    const res = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/merge` });
    expect(res.statusCode).toBe(200);
    expect(read().needsHumanReason).toBeNull();
    expect(read().mergeRequestedAt).not.toBeNull();
  });

  it("retries a rate-limited own-thread resolution without re-posting the review", async () => {
    const { app, read } = await setup("p-post-threads");
    mockFetchPullRequestReviewThreads
      .mockRejectedValueOnce(rateLimit())
      .mockResolvedValue(OWN_THREAD);

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);

    // The review landed; the thread resolution did not — the round is not finished.
    let row = read();
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(mockResolveReviewThread).not.toHaveBeenCalled();
    expect(JSON.parse(row.reviewPostPending!).posted).toBe(true);

    vi.setSystemTime(Date.now() + 61_000);
    await reconcileTasks(app);

    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(mockResolveReviewThread).toHaveBeenCalledWith("tok", "thread-own");
    row = read();
    expect(row.reviewPostPending).toBeNull();
  });

  it("retries when the repo ref cannot be resolved because the host is unreachable", async () => {
    const { app, read } = await setup("p-post-host");
    mockResolveRepoRefResult.mockResolvedValueOnce({
      ok: false,
      reason: "unreachable",
      detail: "host down",
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);

    // Not "posted": the marker survives and nothing was sent.
    expect(read().reviewPostPending).not.toBeNull();
    expect(read().status).toBe("reviewing");
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 61_000);
    await reconcileTasks(app);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(read().reviewPostPending).toBeNull();
  });

  it("does not merge an approved done task while its review post is pending", async () => {
    const { app, read, set } = await setup("p-post-merge");
    const marker = JSON.stringify({
      key: "1-1",
      body: "<!-- mullion-review-post:1-1 -->\nbody",
      verdict: "approved",
      posted: false,
      createdAt: Date.now(),
    });
    set({
      status: "done",
      mergeRequestedAt: new Date(),
      lastReviewVerdict: "approved",
      reviewPostPending: marker,
      reviewSessionId: null,
    });
    mockCreatePullRequestReview.mockRejectedValue(rateLimit());

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);
    expect(read().reviewPostPending).not.toBeNull();
    expect(mockMergePullRequest).not.toHaveBeenCalled();

    mockCreatePullRequestReview.mockReset().mockResolvedValue({ id: 2, htmlUrl: "https://x" });
    vi.setSystemTime(Date.now() + 3_600_000);
    await reconcileTasks(app);
    expect(read().reviewPostPending).toBeNull();
    await reconcileTasks(app);
    expect(mockMergePullRequest).toHaveBeenCalled();
  });

  it("gives up on a marker older than a day, and drops one the task no longer owes", async () => {
    const { app, read, set } = await setup("p-post-expiry");
    mockCreatePullRequestReview.mockRejectedValue(rateLimit());

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);
    expect(read().reviewPostPending).not.toBeNull();

    vi.setSystemTime(Date.now() + 25 * 3_600_000);
    await reconcileTasks(app);
    const row = read();
    // The verdict is approving, so giving up holds it instead of releasing it.
    expect(row.reviewPostPending).toBe("review-post-failed");
    expect(row.needsHumanReason).toBe("review-post-failed");
    expect(holdsForReviewPost(row)).toBe(true);
    expect(row.githubSyncError).toContain("Gave up posting");

    set({ status: "failed", reviewPostPending: JSON.stringify({ key: "k", body: "b" }) });
    await reconcileTasks(app);
    expect(read().reviewPostPending).toBeNull();
  });

  function seedMarker(
    app: Awaited<ReturnType<typeof setup>>["app"],
    taskId: number,
    patch: Record<string, unknown>,
    reviewedHeadSha: string | undefined,
    posted = false,
  ) {
    const marker = JSON.stringify({
      key: "1-1",
      body: "body",
      verdict: "approved",
      ...(reviewedHeadSha ? { reviewedHeadSha } : {}),
      posted,
      createdAt: Date.now(),
    });
    app.db
      .update(tasks)
      .set({ reviewPostPending: marker, reviewSessionId: null, ...patch })
      .where(eq(tasks.id, taskId))
      .run();
  }

  it("clears, not holds, a posted marker aged past a day whose thread resolution kept failing", async () => {
    const { app, task, read } = await setup("p-post-expiry-posted");
    seedMarker(app, task.id, { lastReviewVerdict: "approved" }, "sha-reviewed", true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 3_600_000);

    await reconcileTasks(app);

    const row = read();
    expect(row.reviewPostPending).toBeNull();
    expect(row.needsHumanReason).not.toBe("review-post-failed");
    expect(holdsForReviewPost(row)).toBe(false);
    expect(row.githubSyncError).toContain("review itself posted");
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });

  it.each(["reviewing", "claimed", "in_progress"] as const)(
    "drops an aged unposted marker on a %s task whose PR already merged, holding nothing",
    async (status) => {
      const { app, task, read } = await setup(`p-post-merged-${status}`);
      seedMarker(
        app,
        task.id,
        { status, mergedAt: new Date(), lastReviewVerdict: "approved" },
        "sha-reviewed",
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 25 * 3_600_000);

      await reconcileTasks(app);

      const row = read();
      expect(row.reviewPostPending).toBeNull();
      expect(row.needsHumanReason).not.toBe("review-post-failed");
      expect(holdsForReviewPost(row)).toBe(false);
      expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    },
  );

  it.each(["reviewing", "done"] as const)(
    "drops the terminal failed marker on a %s task whose PR already merged",
    async (status) => {
      const { app, read, set } = await setup(`p-post-merged-terminal-${status}`);
      set({
        status,
        mergedAt: new Date(),
        needsHumanReason: null,
        reviewPostPending: "review-post-failed",
        reviewSessionId: null,
      });

      await reconcileTasks(app);

      expect(read().reviewPostPending).toBeNull();
    },
  );

  it("posts a retried review with the stored reviewed head, even though the PR head moved", async () => {
    const { app, task, read } = await setup("p-post-stored-sha");
    seedMarker(app, task.id, { lastReviewVerdict: "approved" }, "sha-reviewed");

    await reconcileTasks(app);

    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    const sent = mockCreatePullRequestReview.mock.calls[0]?.[4] as { commitId: string };
    expect(sent.commitId).toBe("sha-reviewed");
    expect(read().reviewPostPending).toBeNull();
  });

  it("drops a retried review whose task left review and whose PR head moved, posting nothing", async () => {
    const { app, task, read } = await setup("p-post-stale-head");
    seedMarker(app, task.id, { status: "in_progress", lastReviewVerdict: "approved" }, "sha-old");

    await reconcileTasks(app);

    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    const row = read();
    expect(row.reviewPostPending).toBe("review-post-failed");
    expect(row.githubSyncError).toContain("head moved");
  });

  it("holds a done, unmerged task whose approving review was dropped as stale: not merged", async () => {
    const { app, task, read } = await setup("p-post-stale-hold");
    seedMarker(
      app,
      task.id,
      { status: "done", mergeRequestedAt: new Date(), lastReviewVerdict: "approved" },
      "sha-old",
    );

    await reconcileTasks(app);

    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    expect(read().reviewPostPending).toBe("review-post-failed");
    expect(read().needsHumanReason).toBe("review-post-failed");
    expect(mockMergePullRequest).not.toHaveBeenCalled();
  });

  it("a permanent post failure keeps a different needs-human reason", async () => {
    const { app, read } = await setup("p-post-keeps-cap");
    app.db.update(tasks).set({ needsHumanReason: "cap" }).run();
    mockCreatePullRequestReview.mockRejectedValue(new GitHubApiError("Not Found", 404));

    await reconcileTasks(app);

    // The reason is kept, and the hold survives beside it.
    expect(read().reviewPostPending).toBe("review-post-failed");
    expect(read().needsHumanReason).toBe("cap");
    expect(holdsForReviewPost(read())).toBe(true);
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
  });

  for (const reason of ["cap", "rebase-exhausted", "blocked-threads"] as const) {
    it(`a permanent failure on a task carrying ${reason} is neither auto-approved nor merged`, async () => {
      const { app, read, set } = await setup(`p-post-hold-${reason}`);
      set({ needsHumanReason: reason });
      mockCreatePullRequestReview.mockRejectedValue(new GitHubApiError("Not Found", 404));

      vi.useFakeTimers({ toFake: ["Date"] });
      await reconcileTasks(app);
      vi.setSystemTime(Date.now() + 3_600_000);
      await reconcileTasks(app);

      expect(read().needsHumanReason).toBe(reason);
      expect(read().status).toBe("reviewing");
      expect(holdsForReviewPost(read())).toBe(true);
      expect(mockPromoteTaskToPR).not.toHaveBeenCalled();

      // The same task after a human approved it elsewhere (done, merge requested).
      set({ status: "done", mergeRequestedAt: new Date(), reviewSessionId: null });
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      await reconcileTasks(app);
      expect(mockMergePullRequest).not.toHaveBeenCalled();
      expect(read().reviewPostPending).toBe("review-post-failed");
    });
  }

  it("the next round's ingest rewrites a standing failed marker", async () => {
    const { app, read, set } = await setup("p-post-ingest-rewrites");
    set({ reviewPostPending: "review-post-failed" });
    // The new round's post is lost transiently, so its pending record is what remains.
    mockCreatePullRequestReview.mockRejectedValueOnce(rateLimit());

    await reconcileTasks(app);

    const raw = read().reviewPostPending;
    expect(read().lastReviewVerdict).toBe("approved");
    expect(raw).not.toBeNull();
    expect(raw).not.toBe("review-post-failed");
    expect(JSON.parse(raw!).verdict).toBe("approved");
    // The DB is shared across this file: leave no retryable post for later tests.
    set({ status: "failed", reviewPostPending: null });
  });

  // Reject, retry and claim clear needsHumanReason but not the marker; the sweep
  // drops it once the status is no longer one a human can still act on.
  it.each(["in_progress", "claimed", "failed"] as const)(
    "a task a human sent to %s has the failed marker dropped by the next sweep",
    async (status) => {
      const { app, read, set } = await setup(`p-post-exit-${status}`);
      set({
        status,
        needsHumanReason: null,
        reviewPostPending: "review-post-failed",
        reviewSessionId: null,
      });
      await reconcileTasks(app);
      expect(read().reviewPostPending).toBeNull();
    },
  );

  it("keeps the failed marker while the task is still in review or approved and unmerged", async () => {
    for (const status of ["reviewing", "done"] as const) {
      const { app, read, set } = await setup(`p-post-keep-${status}`);
      set({
        status,
        needsHumanReason: "review-post-failed",
        reviewPostPending: "review-post-failed",
        lastReviewVerdict: "approved",
        reviewSessionId: null,
      });
      await reconcileTasks(app);
      expect(read().reviewPostPending).toBe("review-post-failed");
      await apps.pop()?.close();
    }
  });

  it("POST /merge on a task holding cap plus a failed post releases the post hold", async () => {
    const { app, task, read, set } = await setup("p-post-route-cap");
    set({
      status: "done",
      needsHumanReason: "cap",
      reviewPostPending: "review-post-failed",
      lastReviewVerdict: "approved",
    });
    const res = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/merge` });
    expect(res.statusCode).toBe(200);
    expect(read().reviewPostPending).toBeNull();
    expect(holdsForReviewPost(read())).toBe(false);
  });

  it("drops the failed marker once the task leaves review or its PR is merged", async () => {
    const { app, read, set } = await setup("p-post-marker-drop");
    set({
      status: "in_progress",
      reviewPostPending: "review-post-failed",
      reviewSessionId: null,
    });
    await reconcileTasks(app);
    expect(read().reviewPostPending).toBeNull();
  });

  it("still posts for a task that left review when the PR head is the reviewed one", async () => {
    const { app, task, read } = await setup("p-post-same-head");
    seedMarker(app, task.id, { status: "in_progress" }, "sha-head");

    await reconcileTasks(app);

    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(read().reviewPostPending).toBeNull();
  });

  it("records the retry backoff once per failed attempt: 1m, 2m, 4m", async () => {
    const { app, read } = await setup("p-post-backoff");
    mockCreatePullRequestReview.mockRejectedValue(rateLimit());

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app); // ingest + failed post (attempt 1)
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);

    let calls = 1;
    for (const waitMs of [60_000, 120_000, 240_000]) {
      vi.setSystemTime(Date.now() + waitMs - 1_000);
      await reconcileTasks(app);
      expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(calls);
      vi.setSystemTime(Date.now() + 1_000);
      await reconcileTasks(app);
      calls++;
      expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(calls);
    }
    expect(read().reviewPostPending).not.toBeNull();
  }, 60_000); // seven reconcile passes: ~17-22s against the 20s default; it timed out whenever the host was busy
});
