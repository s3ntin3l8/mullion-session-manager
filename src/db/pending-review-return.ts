// The `tasks.pending_review_return` column (#4327, #4488): an auto-return whose
// worker could not be restarted, kept to space and count the next attempts.

import { customType } from "drizzle-orm/sqlite-core";

/** Why a task is sent back to its worker. */
export type AutoReturnReason = "review" | "ci" | "pr-comment" | "conflict";

export interface PendingReviewReturnData {
  /** The trigger of the kept return; absent on rows that predate #4488: "review". */
  reason?: AutoReturnReason;
  /** The review whose findings were open when the attempt failed. */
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

export const pendingReviewReturnColumn = customType<{
  data: PendingReviewReturnData;
  driverData: string;
}>({
  dataType: () => "text",
  toDriver: (value) => JSON.stringify(value),
  fromDriver: (value) => {
    // Older rows can contain a prompt. Only expose the retry metadata.
    const {
      reason,
      reviewSessionId,
      reviewRunId,
      hostId,
      firstFailedAt,
      nextAttemptAt,
      attempts,
      reachableFailures,
      hostUnreachable,
      awaitingHost,
      stopped,
    } = JSON.parse(value) as PendingReviewReturnData;
    return {
      reason,
      reviewSessionId,
      reviewRunId,
      hostId,
      firstFailedAt,
      nextAttemptAt,
      attempts,
      reachableFailures,
      hostUnreachable,
      awaitingHost,
      stopped,
    };
  },
});
