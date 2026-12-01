import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REVIEW_WAIT_TICK_MS,
  landedSignalFromCache,
  waitForReview,
  type LandedSignal,
  type ReviewWaitDeps,
  type ReviewWaitTarget,
} from "../../src/services/review-wait.js";
import type { GitHubPRsStatus, RelayReviewState } from "../../src/shared/types.js";

const target: ReviewWaitTarget = { runId: "run_1", owner: "o", repo: "r", prNumber: 7 };

function deps(over: Partial<ReviewWaitDeps> = {}) {
  const state = {
    run: { lastRunStatus: "running" } as { lastRunStatus?: string } | null,
    latest: "run_1" as string | null,
    landed: { signal: "pending" } as LandedSignal,
  };
  const release = vi.fn();
  const d: ReviewWaitDeps = {
    readRun: vi.fn(() => state.run),
    latestRunId: vi.fn(() => state.latest),
    readLanded: vi.fn(() => state.landed),
    register: vi.fn(() => release),
    ...over,
  };
  return { d, state, release };
}

const landedReview: RelayReviewState = {
  state: "landed",
  runId: "run_1",
  verdict: "CHANGES_REQUESTED",
  author: "bot[bot]",
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("waitForReview", () => {
  it("resolves landed with the full review text, read once", async () => {
    const fetchLanded = vi.fn(async () => ({
      ...landedReview,
      body: "fix the thing",
      htmlUrl: "https://example.test/r",
    }));
    const { d, state, release } = deps({ fetchLanded });
    const p = waitForReview(target, { timeoutMs: 60_000 }, d);
    await vi.advanceTimersByTimeAsync(REVIEW_WAIT_TICK_MS);
    expect(d.readLanded).toHaveBeenCalledTimes(2);
    state.landed = { signal: "landed", review: landedReview };
    await vi.advanceTimersByTimeAsync(REVIEW_WAIT_TICK_MS);
    await expect(p).resolves.toEqual({
      state: "landed",
      runId: "run_1",
      verdict: "CHANGES_REQUESTED",
      author: "bot[bot]",
      htmlUrl: "https://example.test/r",
      body: "fix the thing",
      runStatus: "running",
    });
    expect(fetchLanded).toHaveBeenCalledTimes(1);
    expect(d.register).toHaveBeenCalledWith("run_1");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("falls back to the cache's summary when the full read fails or names another run", async () => {
    const { d, state } = deps({ fetchLanded: vi.fn().mockRejectedValue(new Error("boom")) });
    state.landed = { signal: "landed", review: { ...landedReview, bodyTruncated: true } };
    await expect(waitForReview(target, { timeoutMs: 60_000 }, d)).resolves.toMatchObject({
      state: "landed",
      verdict: "CHANGES_REQUESTED",
      bodyTruncated: true,
    });
    const other = deps({ fetchLanded: async () => ({ ...landedReview, runId: "run_0" }) });
    other.state.landed = { signal: "landed", review: landedReview };
    await expect(waitForReview(target, { timeoutMs: 60_000 }, other.d)).resolves.toMatchObject({
      state: "landed",
      author: "bot[bot]",
    });
  });

  it("reports a newer run as superseded, before anything else", async () => {
    const { d, state } = deps();
    state.latest = "run_2";
    state.run = null;
    await expect(waitForReview(target, { timeoutMs: 60_000 }, d)).resolves.toEqual({
      state: "superseded",
      runId: "run_1",
      supersededBy: "run_2",
    });
  });

  it("reports a run the index does not know as not_found", async () => {
    const { d, state, release } = deps();
    state.latest = null;
    state.run = null;
    await expect(waitForReview(target, { timeoutMs: 60_000 }, d)).resolves.toEqual({
      state: "not_found",
      runId: "run_1",
    });
    expect(release).toHaveBeenCalled();
  });

  it("ends failed on a terminal non-success status, but not on completed", async () => {
    const { d, state } = deps();
    state.run = { lastRunStatus: "completed" };
    const p = waitForReview(target, { timeoutMs: 60_000 }, d);
    await vi.advanceTimersByTimeAsync(REVIEW_WAIT_TICK_MS);
    state.run = { lastRunStatus: "cancelled" };
    await vi.advanceTimersByTimeAsync(REVIEW_WAIT_TICK_MS);
    await expect(p).resolves.toEqual({ state: "failed", runId: "run_1", runStatus: "cancelled" });
  });

  it("prefers landed over failed when a run posted and then failed", async () => {
    const { d, state } = deps();
    state.run = { lastRunStatus: "failed" };
    state.landed = { signal: "landed", review: landedReview };
    await expect(waitForReview(target, { timeoutMs: 60_000 }, d)).resolves.toMatchObject({
      state: "landed",
      runStatus: "failed",
    });
  });

  it("times out pending with the last status and landed signal", async () => {
    const { d, state, release } = deps();
    state.run = { lastRunStatus: "completed" };
    const p = waitForReview(target, { timeoutMs: 12_000 }, d);
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(p).resolves.toEqual({
      state: "pending",
      timedOut: true,
      runId: "run_1",
      runStatus: "completed",
      landedSignal: "ok",
    });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["unconfirmed", "unconfirmed"],
    ["unavailable", "unavailable"],
  ] as const)("reports a %s cache at timeout", async (signal, expected) => {
    const { d, state } = deps();
    state.run = {};
    state.landed = { signal };
    const p = waitForReview(target, { timeoutMs: 1_000 }, d);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toEqual({
      state: "pending",
      timedOut: true,
      runId: "run_1",
      landedSignal: expected,
    });
  });

  it("resolves aborted on an abort, and at once when already aborted", async () => {
    const controller = new AbortController();
    const { d, release } = deps({ signal: controller.signal });
    const p = waitForReview(target, { timeoutMs: 60_000 }, d);
    controller.abort();
    await expect(p).resolves.toEqual({ aborted: true });
    expect(release).toHaveBeenCalledTimes(1);

    const pre = deps({ signal: AbortSignal.abort() });
    await expect(waitForReview(target, { timeoutMs: 60_000 }, pre.d)).resolves.toEqual({
      aborted: true,
    });
    expect(pre.d.readLanded).not.toHaveBeenCalled();
  });

  it("rejects when the waiter is no longer authorized, or a read throws", async () => {
    let allowed = true;
    const { d, release } = deps({ authorized: () => allowed });
    const p = waitForReview(target, { timeoutMs: 60_000 }, d);
    allowed = false;
    const assertion = expect(p).rejects.toThrow("not authorized");
    await vi.advanceTimersByTimeAsync(REVIEW_WAIT_TICK_MS);
    await assertion;
    expect(release).toHaveBeenCalledTimes(1);

    const broken = deps({
      readLanded: () => {
        throw new Error("cache exploded");
      },
    });
    await expect(waitForReview(target, { timeoutMs: 60_000 }, broken.d)).rejects.toThrow(
      "cache exploded",
    );
  });

  it("works without the optional deps", async () => {
    const p = waitForReview(
      target,
      { timeoutMs: 1_000 },
      { readRun: () => ({}), latestRunId: () => null, readLanded: () => ({ signal: "pending" }) },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toMatchObject({ state: "pending", landedSignal: "ok" });
  });
});

describe("landedSignalFromCache", () => {
  const cache = (relayReview?: RelayReviewState, number = 7): GitHubPRsStatus =>
    ({
      prs: [{ number, relayReview }],
      prSummary: { total: 1, pass: 0, fail: 0, pending: 0, unknown: 0 },
    }) as unknown as GitHubPRsStatus;

  it("is unavailable with no cache entry or no such PR", () => {
    expect(landedSignalFromCache(null, 7, "run_1")).toEqual({ signal: "unavailable" });
    expect(landedSignalFromCache(cache(undefined, 8), 7, "run_1")).toEqual({
      signal: "unavailable",
    });
  });

  it("is pending while the cache does not describe this run yet", () => {
    expect(landedSignalFromCache(cache(), 7, "run_1")).toEqual({ signal: "pending" });
    expect(landedSignalFromCache(cache({ ...landedReview, runId: "run_0" }), 7, "run_1")).toEqual({
      signal: "pending",
    });
  });

  it("reads landed, unconfirmed and pending for this run", () => {
    expect(landedSignalFromCache(cache(landedReview), 7, "run_1")).toEqual({
      signal: "landed",
      review: landedReview,
    });
    expect(
      landedSignalFromCache(
        cache({ state: "requested", runId: "run_1", landedChecked: false }),
        7,
        "run_1",
      ),
    ).toEqual({ signal: "unconfirmed" });
    expect(
      landedSignalFromCache(
        cache({ state: "requested", runId: "run_1", landedChecked: true }),
        7,
        "run_1",
      ),
    ).toEqual({ signal: "pending" });
  });
});
