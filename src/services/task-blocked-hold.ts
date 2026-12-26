// The text of the blocker hold on a `claimed` task (#2364): dispatch writes it
// (task-claim-dispatch.ts), the board and the file-overlap hold read it.

import { isSlotWaitDetail } from "../shared/constants.js";
import { FEATURE_HOLD_PREFIX } from "./task-feature-hold.js";
import { isQuotaHoldDetail } from "./task-runway-hold.js";

// Issue #2364 — a hold's reason starts with this, so the card and the clear
// in dispatch can tell it from a failed attempt's reason.
export const BLOCKED_HOLD_PREFIX = "Waiting for ";

export const UNKNOWN_BLOCKERS_DETAIL = "Waiting to check this task's blockers on GitHub";

/** Is `reason` the blocker hold's own text? Capacity and quota waits share the
 * "Waiting for " prefix and are not it. */
export function isBlockedHoldDetail(reason: string): boolean {
  return (
    reason === UNKNOWN_BLOCKERS_DETAIL ||
    reason.startsWith(FEATURE_HOLD_PREFIX) ||
    (reason.startsWith(BLOCKED_HOLD_PREFIX) &&
      !isSlotWaitDetail(reason) &&
      !isQuotaHoldDetail(reason))
  );
}
