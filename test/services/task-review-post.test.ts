// #2749 — the retry sweep for a round's review post lost to a transient
// GitHub failure (task-review-post.ts's retryPendingReviewPosts and
// attemptPendingReviewPost): backoff, dedupe on retry, expiry and when a
// marker is dropped or kept. Driven through reconcileTasks, whose tick only
// calls the sweep (task-reconciler.ts); moved out of
// task-reconciler-review-post.test.ts (#3734), which keeps the ingest,
// auto-approve and merge cases.
import { describe, it, expect, vi, onTestFinished } from "vitest";
import {
  closeOpenApps,
  mockChildProcessFactory,
  mockNodePtyFactory,
} from "../helpers/task-reconciler-harness.js";
import * as rp from "../helpers/review-post-fixture.js";

vi.mock("../../src/services/host-git.js", (io) => rp.reviewPostMock("host-git", io));
vi.mock("../../src/services/github-integration.js", (io) =>
  rp.reviewPostMock("github-integration", io),
);
vi.mock("../../src/services/github-write.js", (io) => rp.reviewPostMock("github-write", io));
vi.mock("../../src/services/github.js", (io) => rp.reviewPostMock("github", io));
vi.mock("../../src/services/task-promote.js", (io) => rp.reviewPostMock("task-promote", io));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { GitHubApiError } = await import("../../src/services/github.js");
const { githubGraphQL } = await import("../../src/services/github-graphql.js");
const { resetGitHubRateLimitForTests } = await import("../../src/services/github-fetch.js");
const { holdsForReviewPost } = await import("../../src/services/task-review-post.js");
const { setup, rateLimit, pendingMarker } = rp;
const { mockCreatePullRequestReview, mockListPullRequestReviews } = rp;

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

describe("a review post lost to a transient GitHub failure (#2749)", () => {
  rp.useReviewPostLifecycle();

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

  it("a permanent failure on a non-approving verdict clears the marker and holds nothing", async () => {
    const { app, read, set } = await setup("p-post-permanent-nonapproving");
    set({
      lastReviewVerdict: "changes-requested",
      reviewPostPending: pendingMarker({
        body: "<!-- mullion-review-post:1-1 -->\nbody",
        verdict: "changes-requested",
      }),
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

  it("retries a rate-limited own-thread resolution without re-posting the review", async () => {
    const { app, read } = await setup("p-post-threads");
    rp.mockFetchPullRequestReviewThreads
      .mockRejectedValueOnce(rateLimit())
      .mockResolvedValue(OWN_THREAD);

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);

    // The review landed; the thread resolution did not — the round is not finished.
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(rp.mockResolveReviewThread).not.toHaveBeenCalled();
    expect(JSON.parse(read().reviewPostPending!).posted).toBe(true);

    vi.setSystemTime(Date.now() + 61_000);
    await reconcileTasks(app);

    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(rp.mockResolveReviewThread).toHaveBeenCalledWith("tok", "thread-own");
    expect(read().reviewPostPending).toBeNull();
  });

  it("keeps the marker when the thread read is rate limited on HTTP 200, then resolves (#4418)", async () => {
    const { app, read } = await setup("p-post-graphql-limit");
    onTestFinished(() => {
      resetGitHubRateLimitForTests();
      vi.unstubAllGlobals();
    });
    const reset = Math.floor(Date.now() / 1000) + 30;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "limit" }] }), {
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
        }),
      ),
    );
    rp.mockFetchPullRequestReviewThreads
      .mockImplementationOnce(() => githubGraphQL("tok", "query { viewer { login } }", {}))
      .mockResolvedValue(OWN_THREAD);

    vi.useFakeTimers({ toFake: ["Date"] });
    await reconcileTasks(app);
    expect(JSON.parse(read().reviewPostPending!).posted).toBe(true);

    vi.setSystemTime(Date.now() + 61_000);
    await reconcileTasks(app);
    expect(rp.mockResolveReviewThread).toHaveBeenCalledWith("tok", "thread-own");
    expect(read().reviewPostPending).toBeNull();
  });

  it("retries when the repo ref cannot be resolved because the host is unreachable", async () => {
    const { app, read } = await setup("p-post-host");
    rp.mockResolveRepoRefResult.mockResolvedValueOnce({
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

  // An aged marker, a day past its creation: dropped without a hold, nothing posted.
  const agedCases = [
    {
      title:
        "clears, not holds, a posted marker aged past a day whose thread resolution kept failing",
      patch: { lastReviewVerdict: "approved" },
      posted: true,
    },
    ...(["reviewing", "claimed", "in_progress"] as const).map((status) => ({
      title: `drops an aged unposted marker on a ${status} task whose PR already merged, holding nothing`,
      patch: { status, mergedAt: new Date(), lastReviewVerdict: "approved" },
      posted: false,
    })),
  ] as const;
  for (const { title, patch, posted } of agedCases) {
    it(title, async () => {
      const { app, read, set } = await setup("p-post-aged");
      set({
        reviewPostPending: pendingMarker({ reviewedHeadSha: "sha-reviewed", posted }),
        reviewSessionId: null,
        ...patch,
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 25 * 3_600_000);

      await reconcileTasks(app);

      const row = read();
      expect(row.reviewPostPending).toBeNull();
      expect(row.needsHumanReason).not.toBe("review-post-failed");
      expect(holdsForReviewPost(row)).toBe(false);
      if (posted) expect(row.githubSyncError).toContain("review itself posted");
      expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    });
  }

  // The terminal failed marker, swept: kept while a human can still act on it.
  // Reject, retry and claim clear needsHumanReason but not the marker; the
  // sweep drops it once the status is no longer one a human can still act on.
  const failedMarkerCases = [
    ...(["reviewing", "done"] as const).map((status) => ({
      title: `drops the terminal failed marker on a ${status} task whose PR already merged`,
      patches: [{ status, mergedAt: new Date(), needsHumanReason: null }],
      kept: false,
    })),
    ...(["in_progress", "claimed", "failed"] as const).map((status) => ({
      title: `a task a human sent to ${status} has the failed marker dropped by the next sweep`,
      patches: [{ status, needsHumanReason: null }],
      kept: false,
    })),
    {
      title: "keeps the failed marker while the task is still in review or approved and unmerged",
      patches: (["reviewing", "done"] as const).map((status) => ({
        status,
        needsHumanReason: "review-post-failed" as const,
        lastReviewVerdict: "approved",
      })),
      kept: true,
    },
  ];
  for (const { title, patches, kept } of failedMarkerCases) {
    it(title, async () => {
      for (const patch of patches) {
        const { app, read, set } = await setup("p-post-failed-marker");
        set({ reviewPostPending: "review-post-failed", reviewSessionId: null, ...patch });

        await reconcileTasks(app);

        expect(read().reviewPostPending).toBe(kept ? "review-post-failed" : null);
        await closeOpenApps(); // the next app binds the same hook socket
      }
    });
  }

  it("posts a retried review with the stored reviewed head, even though the PR head moved", async () => {
    const { app, read, set } = await setup("p-post-stored-sha");
    set({
      reviewPostPending: pendingMarker({ reviewedHeadSha: "sha-reviewed" }),
      reviewSessionId: null,
      lastReviewVerdict: "approved",
    });

    await reconcileTasks(app);

    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    const sent = mockCreatePullRequestReview.mock.calls[0]?.[4] as { commitId: string };
    expect(sent.commitId).toBe("sha-reviewed");
    expect(read().reviewPostPending).toBeNull();
  });

  it("drops a retried review whose task left review and whose PR head moved, posting nothing", async () => {
    const { app, read, set } = await setup("p-post-stale-head");
    set({
      reviewPostPending: pendingMarker({ reviewedHeadSha: "sha-old" }),
      reviewSessionId: null,
      status: "in_progress",
      lastReviewVerdict: "approved",
    });

    await reconcileTasks(app);

    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    const row = read();
    expect(row.reviewPostPending).toBe("review-post-failed");
    expect(row.githubSyncError).toContain("head moved");
  });

  it("still posts for a task that left review when the PR head is the reviewed one", async () => {
    const { app, read, set } = await setup("p-post-same-head");
    set({
      reviewPostPending: pendingMarker({ reviewedHeadSha: "sha-head" }),
      reviewSessionId: null,
      status: "in_progress",
    });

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
