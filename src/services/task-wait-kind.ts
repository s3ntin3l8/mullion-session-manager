// #4224 — why a queued task has not started, as one value the Tasks board can
// filter on. Read from the stored row only, so it says what the last sweep said.

import {
  RATE_LIMIT_PARK_REASON,
  REVIEW_CAP_WAIT_PREFIX,
  WORKER_SLOT_WAIT_PREFIX,
} from "../shared/constants.js";
import type { TaskWaitKind } from "../shared/types.js";
import { isBlockedHoldDetail } from "./task-claim-dispatch.js";
import type { DependencyGate } from "./task-dependencies.js";
import { isQuotaHoldDetail } from "./task-runway-hold.js";

export interface WaitKindRow {
  status: string;
  blockedState: DependencyGate;
  failureReason: string | null;
  rateLimitUntil: Date | null;
}

/** Null = not waiting. A `claimed` task is always waiting for something. */
export function taskWaitKind(row: WaitKindRow, now = Date.now()): TaskWaitKind | null {
  if (row.status !== "ready" && row.status !== "claimed") return null;
  if (row.blockedState === "blocked") return "blocker";
  if (row.blockedState === "unresolved") return "blocker-check";
  if (row.rateLimitUntil !== null && row.rateLimitUntil.getTime() > now) return "limit";
  if (row.status === "ready") return null;

  const reason = row.failureReason;
  // No reason: the global cap, which writes nothing. A blocker hold text on a
  // task whose gate is clear is stale: the next sweep drops it and it queues.
  if (reason === null || reason.startsWith(WORKER_SLOT_WAIT_PREFIX)) return "slot";
  // The review limit (#4239) is capacity too: the task starts when a review ends.
  if (reason.startsWith(REVIEW_CAP_WAIT_PREFIX)) return "slot";
  if (isBlockedHoldDetail(reason)) return "slot";
  if (isQuotaHoldDetail(reason) || reason === RATE_LIMIT_PARK_REASON) return "limit";
  // Codex trust, a host or checkout wait, a waiting retry, a failed attempt.
  return "other";
}

export function withWaitKind<T extends WaitKindRow>(row: T): T & { waitKind: TaskWaitKind | null } {
  return { ...row, waitKind: taskWaitKind(row) };
}
