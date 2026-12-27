// #4224 — why a queued task has not started, as one value the Tasks board can
// filter on. Read from the stored row only, so it says what the last sweep said.

import {
  FILE_OVERLAP_HOLD_PREFIX,
  isSlotWaitDetail,
  RATE_LIMIT_PARK_REASON,
} from "../shared/constants.js";
import type { TaskWaitKind } from "../shared/types.js";
import { isBlockedHoldDetail } from "./task-blocked-hold.js";
import { FEATURE_HOLD_PREFIX } from "./task-feature-hold.js";
import type { DependencyGate } from "./task-dependencies.js";
import { isQuotaHoldDetail } from "./task-runway-hold.js";

export interface WaitKindRow {
  status: string;
  blockedState: DependencyGate;
  failureReason: string | null;
  rateLimitUntil: Date | null;
  /** #4327 — the derived view, set while a review's findings wait to be sent. */
  pendingReviewReturn?: object | null;
}

/** Null = not waiting. A `claimed` task is always waiting for something. */
export function taskWaitKind(row: WaitKindRow, now = Date.now()): TaskWaitKind | null {
  // #4327 — a reviewing task that waits for its worker's host.
  if (row.status === "reviewing") return row.pendingReviewReturn ? "other" : null;
  if (row.status !== "ready" && row.status !== "claimed") return null;
  if (row.blockedState === "blocked") return "blocker";
  if (row.blockedState === "unresolved") return "blocker-check";
  if (row.rateLimitUntil !== null && row.rateLimitUntil.getTime() > now) return "limit";
  // #4158 — the one ready-task hold that leaves a reason of its own. The same
  // reason on a claimed task (#4354) is `other` through the checks below.
  if (row.status === "ready") {
    return row.failureReason?.startsWith(FILE_OVERLAP_HOLD_PREFIX) ? "other" : null;
  }

  const reason = row.failureReason;
  // No reason: the global cap, which writes nothing. A blocker hold text on a
  // task whose gate is clear is stale: the next sweep drops it and it queues.
  // A full host or project, and the review limit (#4239): the task starts when
  // a slot or a review frees up.
  if (reason === null || isSlotWaitDetail(reason)) return "slot";
  // Held for its epic's feature build (#4621): no free slot would start it.
  if (reason.startsWith(FEATURE_HOLD_PREFIX)) return "other";
  if (isBlockedHoldDetail(reason)) return "slot";
  if (isQuotaHoldDetail(reason) || reason === RATE_LIMIT_PARK_REASON) return "limit";
  // Codex trust, a host or checkout wait, a waiting retry, a failed attempt.
  return "other";
}

export function withWaitKind<T extends WaitKindRow>(row: T): T & { waitKind: TaskWaitKind | null } {
  return { ...row, waitKind: taskWaitKind(row) };
}
