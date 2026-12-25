// The `tasks.pending_review_return` column (#4327, #4488): an auto-return whose
// worker could not be restarted, kept to space and count the next attempts.

import { customType } from "drizzle-orm/sqlite-core";

/** Why a task is sent back to its worker. */
export type AutoReturnReason = "review" | "ci" | "pr-comment" | "suggestions" | "conflict";

export interface PendingReviewReturnData {
  /** The trigger of the kept return; absent on rows that predate #4488: "review". */
  reason?: AutoReturnReason;
  /**
   * Nothing re-raises this return (it came from a review's one ingest), so the
   * reconciler sends `seedPrompt` again. False: the trigger is still true on a
   * later tick and builds its own. Absent means true.
   */
  replay?: boolean;
  /** The prompt the restarted worker is to receive. */
  seedPrompt: string;
  roundStartHeadSha: string | null;
  /** The ingested review the prompt came from: a session or an external run. */
  reviewSessionId: number | null;
  reviewRunId: string | null;
  /** The worker's host at the last failure. */
  hostId: string;
  /** Epoch ms. */
  firstFailedAt: number;
  nextAttemptAt: number;
  /** Every failed attempt; spaces the retries. */
  attempts: number;
  /** Only the failures with the host reachable; capped. */
  reachableFailures: number;
  /** The last failure was an unreachable host or an unknown outcome. */
  hostUnreachable: boolean;
  /** The host was seen not online since, so its return allows an immediate try. */
  awaitingHost: boolean;
  /** The reachable-failure cap was hit: no further attempts. */
  stopped: boolean;
}

/**
 * The value a row read returns. `toJSON` leaves the seed prompt out, so a route
 * that answers with a raw task row cannot put it on the wire.
 */
export class PendingReviewReturn implements PendingReviewReturnData {
  declare reason?: AutoReturnReason;
  declare replay?: boolean;
  /** The prompt the restarted worker is to receive. */
  declare seedPrompt: string;
  declare roundStartHeadSha: string | null;
  /** The ingested review the prompt came from: a session or an external run. */
  declare reviewSessionId: number | null;
  declare reviewRunId: string | null;
  /** The worker's host at the last failure. */
  declare hostId: string;
  /** Epoch ms. */
  declare firstFailedAt: number;
  declare nextAttemptAt: number;
  /** Every failed attempt; spaces the retries. */
  declare attempts: number;
  /** Only the failures with the host reachable; capped. */
  declare reachableFailures: number;
  /** The last failure was an unreachable host or an unknown outcome. */
  declare hostUnreachable: boolean;
  /** The host was seen not online since, so its return allows an immediate try. */
  declare awaitingHost: boolean;
  /** The reachable-failure cap was hit: no further attempts. */
  declare stopped: boolean;

  constructor(data: PendingReviewReturnData) {
    Object.assign(this, data);
  }

  toJSON(): Omit<PendingReviewReturnData, "seedPrompt"> {
    const { seedPrompt: _seedPrompt, ...rest } = { ...this };
    return rest;
  }
}

export const pendingReviewReturnColumn = customType<{
  data: PendingReviewReturn;
  driverData: string;
}>({
  dataType: () => "text",
  // The spread drops the prototype, and with it the `toJSON` that hides the prompt.
  toDriver: (value) => JSON.stringify({ ...value }),
  fromDriver: (value) => new PendingReviewReturn(JSON.parse(value) as PendingReviewReturnData),
});
