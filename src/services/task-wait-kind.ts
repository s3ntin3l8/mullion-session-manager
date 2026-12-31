// #4224 — why a queued task has not started, as one value the Tasks board can
// filter on. Read from the stored row only, so it says what the last sweep said.

import { isSlotWaitDetail, RATE_LIMIT_PARK_REASON } from "../shared/constants.js";
import type { TaskWaitKind } from "../shared/types.js";
import { isBlockedHoldDetail } from "./task-blocked-hold.js";
import { isFeatureHoldDetail } from "./task-feature-hold.js";
import type { DependencyGate } from "./task-dependencies.js";
import { isQuotaHoldDetail } from "./task-runway-hold.js";

export interface WaitKindRow {
  status: string;
  blockedState: DependencyGate;
  failureReason: string | null;
  rateLimitUntil: Date | null;
  queuedAt: Date | null;
  resumeQueued: boolean;
  /** #4327 — the derived view, set while a review's findings wait to be sent. */
  pendingReviewReturn?: object | null;
}

/** Null = not waiting. A task a person started, or that continues, is waiting. */
export function taskWaitKind(row: WaitKindRow, now = Date.now()): TaskWaitKind | null {
  // #4327 — a reviewing task that waits for its worker's host.
  if (row.status === "reviewing") return row.pendingReviewReturn ? "other" : null;
  if (row.status !== "ready" && row.status !== "claimed") return null;
  if (row.blockedState === "blocked") return "blocker";
  if (row.blockedState === "unresolved") return "blocker-check";
  if (row.rateLimitUntil !== null && row.rateLimitUntil.getTime() > now) return "limit";
  const reason = row.failureReason;
  if (row.status === "ready" && reason === null && !row.queuedAt && !row.resumeQueued) return null;
  // No reason: the global cap, which writes nothing. A blocker hold text on a
  // task whose gate is clear is stale: the next sweep drops it and it queues.
  // A full host or project, and the review limit (#4239): the task starts when
  // a slot or a review frees up.
  // A usage-limit park whose reset passed waits for a slot.
  if (reason === null || reason === RATE_LIMIT_PARK_REASON || isSlotWaitDetail(reason))
    return "slot";
  // Held for its epic's feature build (#4621): no free slot would start it.
  if (isFeatureHoldDetail(reason)) return "other";
  if (isBlockedHoldDetail(reason)) return "slot";
  if (isQuotaHoldDetail(reason)) return "limit";
  // Codex trust, a host or checkout wait, a waiting retry, a failed attempt.
  return "other";
}

export function withWaitKind<T extends WaitKindRow>(row: T): T & { waitKind: TaskWaitKind | null } {
  return { ...row, waitKind: taskWaitKind(row) };
}
