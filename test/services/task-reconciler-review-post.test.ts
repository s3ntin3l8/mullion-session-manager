// #2749 — a review post lost to a transient GitHub failure is retried at the
// reconciler tick, and an approving verdict is not acted on until it lands.
// This file keeps what the reconciler decides around that post: the ingest
// that writes the marker, and auto-approve and merge standing down for it.
// The retry sweep itself (task-review-post.ts) is pinned in
// task-review-post.test.ts.
import { describe, it, expect, vi } from "vitest";
import { mockChildProcessFactory, mockNodePtyFactory } from "../helpers/task-reconciler-harness.js";
import * as rp from "../helpers/review-post-fixture.js";

vi.mock("../../src/services/host-git.js", (io) => rp.reviewPostMock("host-git", io));
vi.mock("../../src/services/github-integration.js", (io) =>
  rp.reviewPostMock("github-integration", io),
);
vi.mock("../../src/services/github-write.js", (io) => rp.reviewPostMock("github-write", io));
vi.mock("../../src/services/github.js", (io) => rp.reviewPostMock("github", io));
// These PRs' base changed none of their files (task-merge-stale-base.test.ts).
vi.mock("../../src/services/task-pr-base-changes.js", () => ({
  readBaseChangesSinceChecks: async () => ({ state: "current" }),
}));
vi.mock("../../src/services/task-promote.js", (io) => rp.reviewPostMock("task-promote", io));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { GitHubApiError } = await import("../../src/services/github.js");
const { holdsForReviewPost } = await import("../../src/services/task-review-post.js");
const { tasks } = await import("../../src/db/schema.js");
const { setup, rateLimit, pendingMarker } = rp;
const { mockCreatePullRequestReview, mockMergePullRequest, mockPromoteTaskToPR } = rp;

describe("a review post lost to a transient GitHub failure (#2749)", () => {
  rp.useReviewPostLifecycle();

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

  it("a new review round's ingest clears a standing review-post-failed reason", async () => {
    const { app, read, set } = await setup("p-post-ingest-clears");
    set({ needsHumanReason: "review-post-failed" });
    // Keep approveTask out of it: it also clears the reason, which would mask the ingest.
    mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "push-failed", detail: "nope" });

    await reconcileTasks(app);

    expect(read().lastReviewVerdict).toBe("approved");
    expect(read().needsHumanReason).toBeNull();
  });

  // An approved done task whose review post failed permanently is not merged;
  // once a human clears the hold (what approveTask / POST /merge do), it is.
  for (const humanClears of [false, true]) {
    it(
      humanClears
        ? "merges once a human has cleared the review-post-failed hold"
        : "does not merge an approved done task after its review post failed permanently",
      async () => {
        const { app, read, set } = await setup(`p-post-permanent-${humanClears}`);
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
        if (!humanClears) {
          expect(read().needsHumanReason).toBe("review-post-failed");
          return;
        }

        set({ needsHumanReason: null });
        vi.setSystemTime(Date.now() + 3_600_000);
        await reconcileTasks(app);
        expect(read().needsHumanReason).toBeNull();
        expect(mockMergePullRequest).toHaveBeenCalled();
      },
    );
  }

  it("POST /api/tasks/:id/merge clears the review-post-failed hold", async () => {
    const { app, task, read, set } = await setup("p-post-permanent-route");
    set({ status: "done", needsHumanReason: "review-post-failed", reviewPostPending: null });
    const res = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/merge` });
    expect(res.statusCode).toBe(200);
    expect(read().needsHumanReason).toBeNull();
    expect(read().mergeRequestedAt).not.toBeNull();
  });

  it("does not merge an approved done task while its review post is pending", async () => {
    const { app, read, set } = await setup("p-post-merge");
    set({
      status: "done",
      mergeRequestedAt: new Date(),
      lastReviewVerdict: "approved",
      reviewPostPending: pendingMarker({ body: "<!-- mullion-review-post:1-1 -->\nbody" }),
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

  it("holds a done, unmerged task whose approving review was dropped as stale: not merged", async () => {
    const { app, read, set } = await setup("p-post-stale-hold");
    set({
      reviewPostPending: pendingMarker({ reviewedHeadSha: "sha-old" }),
      reviewSessionId: null,
      status: "done",
      mergeRequestedAt: new Date(),
      lastReviewVerdict: "approved",
    });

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

  for (const reason of ["cap", "blocked-threads"] as const) {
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
});
