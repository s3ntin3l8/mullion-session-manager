// The record of an auto-return that failed (#4327, #4488): how it is written,
// when it still applies, when the next attempt is due, and what the board is
// told. The retry pass that consumes it is
// task-review-return.ts; this half is separate so the auto-return module can use
// it without importing that pass (which imports auto-return).

import { eq, isNull, type SQL } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { PendingReviewReturn, type AutoReturnReason } from "../db/pending-review-return.js";
import { tasks } from "../db/schema.js";
import type { PendingReviewReturnView } from "../shared/types.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { hasIngestedCurrentReview, type ReviewHandleRow } from "./task-review-handle.js";

export const MAX_REACHABLE_RETURN_FAILURES = 5;
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 15 * 60_000;

/** One minute after the first failure, doubling up to 15 minutes. */
export function reviewReturnDelayMs(attempts: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** (attempts - 1), MAX_RETRY_MS);
}

/** Is a remote host known to be down or faltering? The local host never is. */
export function isHostNotOnline(app: FastifyInstance, hostId: string): boolean {
  if (hostId === LOCAL_HOST_ID) return false;
  const status = app.hostHeartbeatTracker?.getHealth(hostId).status;
  return status === "offline" || status === "degraded";
}

/** Tasks a human's or the sweep's action is working on, counted per
 * database: a route plugin's `app` is not the instance the reconciler holds. */
const holds = new WeakMap<FastifyInstance["db"], Map<number, number>>();

/**
 * Runs an Approve or Reject step with the retry held off: it awaits before its
 * write, and a retry due meanwhile would take the task first. The record is
 * left in place, so a step that fails loses nothing.
 */
export async function withReviewReturnHeld<T>(
  app: FastifyInstance,
  taskId: number,
  action: () => Promise<T>,
): Promise<T> {
  const held = holds.get(app.db) ?? new Map<number, number>();
  holds.set(app.db, held);
  held.set(taskId, (held.get(taskId) ?? 0) + 1);
  try {
    return await action();
  } finally {
    const left = held.get(taskId)! - 1;
    if (left > 0) held.set(taskId, left);
    else held.delete(taskId);
  }
}

export function isReviewReturnHeld(app: FastifyInstance, taskId: number): boolean {
  return holds.get(app.db)?.has(taskId) ?? false;
}

type ReviewRef = Pick<ReviewHandleRow, "reviewSessionId" | "reviewRunId">;

function isSameReview(a: ReviewRef, b: ReviewRef): boolean {
  return a.reviewSessionId === b.reviewSessionId && a.reviewRunId === b.reviewRunId;
}

/** WHERE clauses requiring the task to still carry this review. */
export function sameReviewConditions(review: ReviewRef): SQL[] {
  return [
    review.reviewSessionId === null
      ? isNull(tasks.reviewSessionId)
      : eq(tasks.reviewSessionId, review.reviewSessionId),
    review.reviewRunId === null
      ? isNull(tasks.reviewRunId)
      : eq(tasks.reviewRunId, review.reviewRunId),
  ];
}

/**
 * Does the record still apply? A replayed one (see `replay`) also needs its
 * review to be the task's current, ingested one; the others only need the task
 * to be in review, so a newer review does not reset their count.
 */
export function isReturnCurrent(
  record: PendingReviewReturn,
  task: Omit<PendingReturnRow, "pendingReviewReturn">,
): boolean {
  // A merge is recorded before the status follows it.
  if (task.status !== "reviewing" || task.mergedAt || task.archivedAt) return false;
  if (record.replay === false) return true;
  return (
    task.lastReviewVerdict ===
      (record.reason === "suggestions" ? "approved-with-suggestions" : "changes-requested") &&
    hasIngestedCurrentReview(task) &&
    isSameReview(record, task)
  );
}

/** May the next attempt start now? */
export function isReturnDue(app: FastifyInstance, record: PendingReviewReturn): boolean {
  if (record.stopped) return false;
  if (record.awaitingHost && !isHostNotOnline(app, record.hostId)) return true;
  return Date.now() >= record.nextAttemptAt;
}

/** The return an attempt wants to make, as far as the record keeps it. */
export interface ReturnAttempt {
  reason: AutoReturnReason;
  seedPrompt: string;
  roundStartHeadSha: string | null;
  /** Nothing will raise this return again (see `replay`). */
  replay: boolean;
}

/** Which of two returns the record keeps the content of: a waiting replayed one
 * is not displaced by one its trigger can raise again. */
function recordContent(
  prior: PendingReviewReturn | null,
  review: typeof tasks.$inferSelect,
  attempt: ReturnAttempt,
) {
  // A conflict return has no retry of its own: it never takes over a record.
  if (prior && (attempt.reason === "conflict" || (!attempt.replay && prior.replay !== false))) {
    const { reason, replay, seedPrompt, roundStartHeadSha, reviewSessionId, reviewRunId } = prior;
    return { reason, replay, seedPrompt, roundStartHeadSha, reviewSessionId, reviewRunId };
  }
  return {
    ...attempt,
    reviewSessionId: review.reviewSessionId,
    reviewRunId: review.reviewRunId,
  };
}

/**
 * A replayed return that arrives while an earlier failure is still waiting: its
 * prompt is kept for the next attempt, the counts and the schedule unchanged.
 */
export function deferredReturnRecord(
  waiting: PendingReviewReturn,
  review: typeof tasks.$inferSelect,
  attempt: ReturnAttempt,
): PendingReviewReturn {
  return new PendingReviewReturn({ ...waiting, ...recordContent(waiting, review, attempt) });
}

/**
 * The columns the rollback of a failed return adds. `previous` is the row the
 * attempt started from (its record, if this was a retry); `review` is the row
 * read after ingest, which names the review the prompt came from.
 */
export function pendingReturnPatch(
  app: FastifyInstance,
  previous: typeof tasks.$inferSelect,
  review: typeof tasks.$inferSelect,
  failure: ReturnAttempt & { hostTransient: boolean },
): {
  pendingReviewReturn: PendingReviewReturn | null;
  needsHumanReason?: "review-return-failed";
} {
  const now = Date.now();
  const before =
    previous.pendingReviewReturn && isReturnCurrent(previous.pendingReviewReturn, previous)
      ? previous.pendingReviewReturn
      : null;
  // The conflict gate parks the task instead of retrying, so there is nothing
  // to record unless another trigger is already waiting.
  if (failure.reason === "conflict" && !before) return { pendingReviewReturn: null };
  const hostId = resolveTaskWorkerHost(app, previous);
  const notOnline = isHostNotOnline(app, hostId);
  const unreachable = failure.hostTransient || notOnline;
  const attempts = (before?.attempts ?? 0) + 1;
  const reachableFailures = (before?.reachableFailures ?? 0) + (unreachable ? 0 : 1);
  const stopped = reachableFailures >= MAX_REACHABLE_RETURN_FAILURES;
  const { hostTransient: _hostTransient, ...attempt } = failure;
  return {
    pendingReviewReturn: new PendingReviewReturn({
      ...recordContent(before, review, attempt),
      hostId,
      firstFailedAt: before?.firstFailedAt ?? now,
      nextAttemptAt: now + reviewReturnDelayMs(attempts),
      attempts,
      reachableFailures,
      hostUnreachable: unreachable,
      awaitingHost: notOnline,
      stopped,
    }),
    ...(stopped ? { needsHumanReason: "review-return-failed" as const } : {}),
  };
}

export type PendingReturnRow = ReviewHandleRow & {
  status: string;
  lastReviewVerdict: string | null;
  mergedAt: Date | null;
  archivedAt: Date | null;
  pendingReviewReturn: PendingReviewReturn | null;
};

/** Replaces the raw record with the facts the board shows; no prompt. */
export function withPendingReviewReturn<T extends PendingReturnRow>(
  app: FastifyInstance,
  row: T,
): Omit<T, "pendingReviewReturn"> & {
  pendingReviewReturn: PendingReviewReturnView | null;
  /** The host of a return whose attempts have stopped. */
  returnFailedHostId: string | null;
  /** Its trigger, when that was not a review's changes-requested. */
  returnFailedReason: AutoReturnReason | null;
} {
  const { pendingReviewReturn: record, ...rest } = row;
  if (!record || !isReturnCurrent(record, row)) {
    return {
      ...rest,
      pendingReviewReturn: null,
      returnFailedHostId: null,
      returnFailedReason: null,
    };
  }
  if (record.stopped) {
    return {
      ...rest,
      pendingReviewReturn: null,
      returnFailedHostId: record.hostId,
      returnFailedReason: record.reason && record.reason !== "review" ? record.reason : null,
    };
  }
  const status =
    record.hostId === LOCAL_HOST_ID
      ? "online"
      : app.hostHeartbeatTracker?.getHealth(record.hostId).status;
  return {
    ...rest,
    returnFailedHostId: null,
    returnFailedReason: null,
    pendingReviewReturn: {
      since: new Date(record.firstFailedAt).toISOString(),
      hostId: record.hostId,
      // Before the first ping after a restart, the last failure is all there is.
      hostUnreachable:
        status === undefined || status === "pending" ? record.hostUnreachable : status !== "online",
      ...(record.reason && record.reason !== "review" ? { reason: record.reason } : {}),
    },
  };
}
