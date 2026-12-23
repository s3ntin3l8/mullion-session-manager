// The in_progress sweep's rate-limit / grace branch (issue #3284, #3807).
//
// Side-effect order, preserved from the sweep:
//   1. recordRateLimitEvent, then stamp task.lastRateLimitAt, BEFORE any
//      grace check. `task` is a start-of-tick snapshot; the stamp is what
//      the check below reads.
//   2. parkRateLimitedTask BEFORE the reviewing-gate handoff. "continue"
//      means the sweep skips the gate this tick.
//
// #3807 — a turn that ends right after a stop_failure reads as `finished`
// (a following progress:done clears errorState and latches lastTurnEndedAt).
// Returning fallthrough for every finished status handed that turn to review
// even though the worker never had quota. A finished turn is held only when
// THIS round ended in a rate limit and the worktree has no commits since the
// round started. A stale lastRateLimitAt from an earlier round does not block
// a genuinely finished turn.

import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { resolveCommitsPastBase, type CommitsPastBase } from "./commits-past-base.js";
import type { SessionInfo } from "./pty-manager.js";
import type { SessionStatus } from "./session-status.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import {
  handedOffRoundEndedInRateLimit,
  isRateLimitGraceActive,
  isTaskInRateLimitGrace,
  recordRateLimitEvent,
  roundEndedInRateLimit,
} from "./task-rate-limit-grace.js";
import { PARKABLE_RATE_LIMIT_STATUSES, parkRateLimitedTask } from "./task-rate-limit-park.js";
import { turnEndedOnApiError } from "./session-status.js";

type TaskRow = typeof tasks.$inferSelect;

/** A re-seeded round (`lastAutoReturnReason` set) starts from a known head.
 * A human reject and a human Retry do not clear that reason, so each stays
 * a seeded round. Reject and a Retry that resumes a branch snapshot
 * `roundStartHeadSha`; a branchless Retry and Start fresh clear it. A first
 * attempt (`lastAutoReturnReason` null) does not snapshot. */
function isSeededRound(task: { lastAutoReturnReason: string | null }): boolean {
  return task.lastAutoReturnReason !== null;
}

/**
 * The commit "did this round add anything?" compares the worktree HEAD to.
 *
 * A recorded `roundStartHeadSha` is the head this spell started from,
 * frozen by `autoReturnTask`, by Reject, or by a human Retry's dispatch
 * (neither human path clears `lastAutoReturnReason`; a retried spell may
 * have committed past the previous baseline, so a Retry that resumes a
 * branch reads that worktree rather than inheriting the column). A
 * branchless Retry and Start fresh clear it: the checkout is gone, and a
 * fresh claim at `baseSha` must not inherit the abandoned head.
 * `lastReviewedHeadSha` is not
 * that baseline: ingest, the inconclusive flag and a human-push re-arm
 * rewrite it for the same head, so a committed round whose review was
 * first ingested as inconclusive would compare HEAD to itself and look
 * empty, and a human-push head written into that column would make an
 * empty round look ahead. Comparing a seeded round to `baseSha` treats
 * the previous round's commit as progress, which is what let a
 * rate-limited suggestions round complete on the approval it carried. A
 * seeded round with no recorded head returns null: guessing `baseSha`
 * would be that bug, and the caller fails open instead. A first attempt
 * with no recorded head compares to `baseSha`.
 *
 * The caller reads the worktree, never the pull request. A human push moves
 * the PR head and must not count as the worker's progress.
 */
export function roundStartCompareSha(task: {
  lastAutoReturnReason: string | null;
  roundStartHeadSha: string | null;
  baseSha: string | null;
}): string | null {
  // Prefer a recorded head even when this is not a seeded round: Reject of
  // a first attempt, and a Retry of one, snapshot the worktree, and
  // ignoring that column would compare the new spell to baseSha and treat
  // the previous commit as progress. A seeded round with nothing recorded
  // must not guess baseSha.
  if (task.roundStartHeadSha) return task.roundStartHeadSha;
  if (isSeededRound(task)) return null;
  return task.baseSha;
}

/**
 * What `checkReviewingGate` compares HEAD to. A round that ended in a rate
 * limit is measured from the commit it started from, so once grace elapses
 * the gate fails a fix-up that added nothing instead of advancing it on an
 * older commit. A missing round-start SHA falls back to `baseSha` — failing
 * open, not inventing a "no commits" answer. Every other round keeps baseSha.
 */
export function reviewingGateCompareSha(task: {
  lastAutoReturnReason: string | null;
  roundStartHeadSha: string | null;
  lastRateLimitAt: Date | null;
  claimedAt: Date | null;
  baseSha: string | null;
}): string {
  if (roundEndedInRateLimit(task)) {
    const start = roundStartCompareSha(task);
    if (start) return start;
  }
  return task.baseSha ?? "";
}

async function resolveSinceRoundStart(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
): Promise<CommitsPastBase> {
  const sha = roundStartCompareSha(task);
  // A seeded round whose head was never recorded cannot be answered.
  // "unknown", not "none": guessing baseSha would call the previous round's
  // commit progress, and "none" would fail a worker that may have committed.
  if (isSeededRound(task) && sha === null) {
    return { state: "unknown", detail: "no round-start sha" };
  }
  return resolveCommitsPastBase(app, task, hostId, sha ?? undefined);
}

/**
 * A worker round that reached reviewing after ending in a rate limit, and
 * that added no commits since the round started.
 *
 * Only this case suppresses an auto-return and a no-progress stall. A round
 * that committed — before the limit or after it — is reviewed exactly as
 * today; the stamp alone also matches that round and would leave it in
 * reviewing with findings, no auto-return and no reason for a human. An
 * unreadable worktree is not this case: failing open keeps a committed
 * round from being stranded. No worktree at all is a resolved "nothing was
 * committed", the same answer `resolveCommitsPastBase` gives.
 */
export async function rateLimitedEmptyHandoff(
  app: FastifyInstance,
  task: TaskRow,
): Promise<boolean> {
  if (!handedOffRoundEndedInRateLimit(task)) return false;
  if (!task.worktreePath) return true;
  try {
    const hostId = resolveTaskWorkerHost(app, task);
    const commits = await resolveSinceRoundStart(app, task, hostId);
    return commits.state === "none";
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: could not tell whether a rate-limited round committed — not suppressing its review",
    );
    return false;
  }
}

export async function decideInProgressRateLimit(args: {
  app: FastifyInstance;
  task: TaskRow;
  info: SessionInfo;
  sessionId: number;
  projectId: number;
  hostId: string;
  derivedStatus: SessionStatus;
  shellTail: boolean;
  graceMinutes: number;
}): Promise<"continue" | "fallthrough"> {
  const { app, task, info, derivedStatus, shellTail, graceMinutes, hostId } = args;
  // Capture first (Hermes review, round 2) — the rate_limit classification
  // lives on the task row (`lastRateLimitAt`) so it survives
  // `PtyManager.clearStaleErrorIfOlderThan` clearing the session's
  // in-memory `errorState`. Without capture, a long grace would silently
  // truncate the moment the session's error state TTLs. The function
  // returns the timestamp it just wrote (or null if no write) so the grace
  // check below can use it without re-reading the task row.
  const capturedAt = await recordRateLimitEvent(app, task.id, info);
  if (capturedAt !== null) {
    task.lastRateLimitAt = capturedAt;
  }
  // A finished turn (and a shell-tail handoff) is a real success signal —
  // unless THIS round ended in a rate limit. A stale stamp from an earlier
  // round must not block a genuinely finished turn. Live `api_error` cannot
  // also be `finished` (it outranks it), so the finished signal is the stamp.
  const thisRound =
    (info.errorState === "api_error" && info.errorDetail === "rate_limit") ||
    roundEndedInRateLimit(task);
  if ((derivedStatus === "finished" || shellTail) && !thisRound) return "fallthrough";

  // In-grace (round 2): the durable lastRateLimitAt is recent. Two
  // sub-cases — the session's `errorState` may still be `api_error` (live)
  // or have been TTL-cleared (post-30min). The live (api_error) grace
  // check has its own pre-checks (errorState, errorDetail); a non-rate_limit
  // api_error short-circuits to false and falls through to the reviewing
  // gate. An overloaded/auth/etc. error therefore fails via the no-commits
  // gate, as before. Live rate_limit holds even when the worker already
  // committed: the turn has not ended, and a commit made before the limit
  // advances once the turn reads as finished (the useful case, below).
  const liveGrace = isRateLimitGraceActive(
    { errorState: info.errorState, errorDetail: info.errorDetail },
    { lastRateLimitAt: task.lastRateLimitAt },
    { graceMinutes, hasCommitsPastBase: false },
  );
  if (liveGrace) {
    await parkRateLimitedTask(app, task, args.sessionId, args.projectId);
    return "continue";
  }
  // A live non-rate_limit api_error must not be held by a durable stamp,
  // even one from this round. The documented scope is exclusive to rate_limit.
  if (turnEndedOnApiError(derivedStatus)) return "fallthrough";

  // Hermes review (PR #1027, round 3) — only durable-continue when there's
  // NO live `api_error` on the session (already returned above). The
  // TTL-cleared case (`errorState` idle) and a finished turn that ended in
  // a rate limit this round are the ones that need the durable signal.
  // Progress is commits since the round started, not since the original
  // base: a previous round's commit must not read as this round's work,
  // including a suggestions round seeded from the approved head.
  const inGrace = isTaskInRateLimitGrace(task, graceMinutes);
  if (thisRound || inGrace) {
    const commits = await resolveSinceRoundStart(app, task, hostId);
    if (commits.state === "ahead") {
      // The worker committed before the limit, or after it. Advance.
      return "fallthrough";
    }
    if (inGrace) {
      // "none" (no commits since the round started) and "unknown" (the
      // worktree could not be read, or a fix-up has no recorded head) keep
      // the task inside the grace window alike. Unknown must not be used to
      // fail the task. Park until a parsed reset only when the turn is over.
      if (PARKABLE_RATE_LIMIT_STATUSES.has(derivedStatus)) {
        await parkRateLimitedTask(app, task, args.sessionId, args.projectId);
      }
      return "continue";
    }
    // Grace has elapsed. "none" falls through so the reviewing gate fails
    // with the rate-limit reason, comparing against the round-start SHA.
    // "unknown" falls through too: the gate fails open and does not fail
    // the task on a worktree it could not read.
  }
  return "fallthrough";
}
