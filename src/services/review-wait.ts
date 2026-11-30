// Server-owned "wait until this review lands" — the engine behind the control
// socket's `reviews.wait` (and so the `wait_for_review` MCP tool and
// `mullion review wait`). An agent that asked for a review otherwise had to
// guess when to look; a client that backgrounds a long call (Claude Code) can
// now keep working and be told the verdict when it lands.
//
// Pure of Fastify on purpose, like session-wait.ts: everything environmental
// is injected via ReviewWaitDeps so the timing logic is unit-testable with
// fake timers. The deps it ticks on are all in-memory reads — the relay's run
// index (whose Hermes status the marker sweep refreshes for a waited run) and
// the PR poller's annotated cache — so a tick costs no GitHub or Hermes call
// however many clients wait. Only a landed review costs one more read, for its
// text, and that read is the relay state's own memoised one.
import type { GitHubPRsStatus, RelayReviewState } from "../shared/types.js";
import { markerConclusionForRunStatus } from "./hermes-review.js";

/** How often the wait re-reads its in-memory sources. */
export const REVIEW_WAIT_TICK_MS = 5_000;

/** The PR a wait is about, resolved once when it starts. */
export interface ReviewWaitTarget {
  runId: string;
  owner: string;
  repo: string;
  prNumber: number;
}

/**
 * What the poller's cache says about the review landing:
 * - `landed`: the annotation for THIS run says its review landed;
 * - `pending`: it was looked for and has not landed (or the cache does not
 *   describe this run yet — the poller is up to one tick behind the run index);
 * - `unconfirmed`: the lookup could not run (no token) or failed;
 * - `unavailable`: there is no cache entry for the repository or the PR (the
 *   poller has not polled it, the entry is too old, or the PR closed).
 */
export type LandedSignal =
  | { signal: "landed"; review: RelayReviewState }
  | { signal: "pending" | "unconfirmed" | "unavailable" };

export interface ReviewWaitDeps {
  /** The run index's record for a run, or null (never known, evicted, or a restart). */
  readRun: (runId: string) => { lastRunStatus?: string } | null;
  /** The latest run the index knows for the PR, or null. */
  latestRunId: (target: ReviewWaitTarget) => string | null;
  /** The poller cache's answer for the PR (see LandedSignal). */
  readLanded: (target: ReviewWaitTarget) => LandedSignal;
  /** The landed review in full (its text and link), read once when it lands. */
  fetchLanded?: (target: ReviewWaitTarget) => Promise<RelayReviewState | null>;
  /** Registers the wait on the run so its Hermes status is kept fresh; returns the release. */
  register?: (runId: string) => () => void;
  /** Re-checked every tick; returning false ends the wait with a rejection
   * ("not authorized") — e.g. the waiting session was killed meanwhile. */
  authorized?: () => boolean;
  signal?: AbortSignal;
  tickMs?: number;
}

export type ReviewWaitResult =
  | {
      state: "landed";
      runId: string;
      verdict?: string;
      author?: string;
      htmlUrl?: string;
      body?: string;
      bodyTruncated?: boolean;
      runStatus?: string;
    }
  /** A newer run is now the PR's latest: the waited one no longer speaks for it. */
  | { state: "superseded"; runId: string; supersededBy: string }
  /** The run index does not know the run (a restart, or it was never this Mullion's). */
  | { state: "not_found"; runId: string }
  /** Hermes reports the run finished without succeeding. */
  | { state: "failed"; runId: string; runStatus: string }
  | {
      state: "pending";
      timedOut: true;
      runId: string;
      runStatus?: string;
      /** `ok`: the review was looked for and has not landed yet. */
      landedSignal: "ok" | "unconfirmed" | "unavailable";
    }
  | { aborted: true };

/**
 * Reads the poller's annotated cache for one PR. Pure: the caller passes
 * `getPRsStatus(owner, repo)`'s answer.
 */
export function landedSignalFromCache(
  status: GitHubPRsStatus | null,
  prNumber: number,
  runId: string,
): LandedSignal {
  if (!status) return { signal: "unavailable" };
  const pr = status.prs.find((p) => p.number === prNumber);
  if (!pr) return { signal: "unavailable" };
  const relay = pr.relayReview;
  // A cache that does not describe this run yet is a poll behind, not a
  // failed lookup.
  if (!relay || relay.runId !== runId) return { signal: "pending" };
  if (relay.state === "landed") return { signal: "landed", review: relay };
  if (relay.landedChecked === false) return { signal: "unconfirmed" };
  return { signal: "pending" };
}

export function waitForReview(
  target: ReviewWaitTarget,
  opts: { timeoutMs: number },
  deps: ReviewWaitDeps,
): Promise<ReviewWaitResult> {
  return new Promise<ReviewWaitResult>((resolve, reject) => {
    const { runId } = target;
    let settled = false;
    let checking = false;
    let lastStatus: string | undefined;
    let lastSignal: LandedSignal["signal"] = "unavailable";
    const release = deps.register?.(runId) ?? (() => {});

    // Releases the timer, interval, abort listener and the run's waiter
    // registration — the wait must leave nothing behind however it ends.
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timeout);
      clearInterval(tick);
      deps.signal?.removeEventListener("abort", onAbort);
      release();
      return true;
    };
    const finish = (result: ReviewWaitResult) => {
      if (settle()) resolve(result);
    };
    const fail = (err: unknown) => {
      if (settle()) reject(err);
    };
    const onAbort = () => finish({ aborted: true });

    const landedResult = (
      review: RelayReviewState,
      full: RelayReviewState | null,
    ): ReviewWaitResult => {
      // The full read is the memoised relay state; it only replaces the
      // cache's summary when it still describes the same landed run.
      const r = full && full.state === "landed" && full.runId === runId ? full : review;
      return {
        state: "landed",
        runId,
        ...(r.verdict !== undefined ? { verdict: r.verdict } : {}),
        ...(r.author !== undefined ? { author: r.author } : {}),
        ...(r.htmlUrl !== undefined ? { htmlUrl: r.htmlUrl } : {}),
        ...(r.body !== undefined ? { body: r.body } : {}),
        ...(r.bodyTruncated ? { bodyTruncated: true } : {}),
        ...(lastStatus !== undefined ? { runStatus: lastStatus } : {}),
      };
    };

    const check = async () => {
      if (settled || checking) return;
      checking = true;
      try {
        if (deps.authorized && !deps.authorized()) {
          fail(new Error("not authorized"));
          return;
        }
        // Superseded first: an evicted record with a newer run in its place
        // is the newer run's business, not "unknown".
        const latest = deps.latestRunId(target);
        if (latest !== null && latest !== runId) {
          finish({ state: "superseded", runId, supersededBy: latest });
          return;
        }
        const run = deps.readRun(runId);
        if (!run) {
          finish({ state: "not_found", runId });
          return;
        }
        lastStatus = run.lastRunStatus ?? lastStatus;
        // Landed before failed: a run can post its review and then fail.
        const landed = deps.readLanded(target);
        lastSignal = landed.signal;
        if (landed.signal === "landed") {
          let full: RelayReviewState | null = null;
          try {
            full = (await deps.fetchLanded?.(target)) ?? null;
          } catch {
            // The cache's summary still answers the wait.
          }
          finish(landedResult(landed.review, full));
          return;
        }
        if (lastStatus !== undefined && markerConclusionForRunStatus(lastStatus) === "failure") {
          finish({ state: "failed", runId, runStatus: lastStatus });
        }
      } catch (err) {
        fail(err);
      } finally {
        checking = false;
      }
    };

    const timeout = setTimeout(() => {
      finish({
        state: "pending",
        timedOut: true,
        runId,
        ...(lastStatus !== undefined ? { runStatus: lastStatus } : {}),
        landedSignal:
          lastSignal === "unconfirmed" || lastSignal === "unavailable" ? lastSignal : "ok",
      });
    }, opts.timeoutMs);
    const tick = setInterval(() => void check(), deps.tickMs ?? REVIEW_WAIT_TICK_MS);

    if (deps.signal?.aborted) {
      onAbort();
      return;
    }
    deps.signal?.addEventListener("abort", onAbort, { once: true });
    void check();
  });
}
