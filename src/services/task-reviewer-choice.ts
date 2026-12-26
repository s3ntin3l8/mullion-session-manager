// #4624 — the reviewer of a claimed task may still be changed (the reviewer is
// resolved again at every review start), as long as no review is in flight.
import { and, eq, isNull } from "drizzle-orm";
import { tasks } from "../db/schema.js";
import { isReviewProviderLimited } from "./review-provider-limit.js";
import { hasIngestedCurrentReview, hasReviewHandle } from "./task-review-handle.js";

type TaskRow = typeof tasks.$inferSelect;

// A claim survives only as long as the in-process work between claiming it
// and either spawning or clearing it (clearReviewSpawnClaim's own catch
// paths) — a process crash/redeploy mid-claim leaves it stuck non-null
// forever with no other code path that ever clears it (unlike
// reviewSessionId, nothing outside this pass's own CAS reads it). 10 minutes
// is generous relative to what's actually in that window (one CI lookup,
// one spawn), so a claim still standing past it is treated as abandoned and
// reclaimed on the next tick rather than the task quietly losing its
// reviewer forever to a redeploy that happened at the wrong instant.
export const REVIEW_SPAWN_CLAIM_STALE_MS = 10 * 60_000;

/**
 * Whether a review is running or starting: a session or run is attached and its
 * result is not ingested, or a review start is claimed. A review held for its
 * provider's limit is not in flight.
 */
export function isReviewInFlight(
  task: Parameters<typeof isReviewProviderLimited>[0] &
    Parameters<typeof hasIngestedCurrentReview>[0] & { reviewSpawnClaimedAt: Date | null },
  now = Date.now(),
): boolean {
  if (task.status !== "reviewing") return false;
  if (hasReviewHandle(task)) {
    return !hasIngestedCurrentReview(task) && !isReviewProviderLimited(task);
  }
  // Only without a handle: a spawned session leaves its claim behind. A stale
  // claim was abandoned and the next tick takes it over.
  const claimedAt = task.reviewSpawnClaimedAt;
  return claimedAt !== null && now - claimedAt.getTime() < REVIEW_SPAWN_CLAIM_STALE_MS;
}

/**
 * For a review start's claim: the task still names the reviewer and reviewer
 * model the start was prepared with. A change saved while it waited (for CI)
 * loses the claim, and the next tick starts the new one.
 */
export function reviewerChoiceUnchanged(task: Pick<TaskRow, "reviewAgent" | "reviewerModel">) {
  return and(
    task.reviewAgent === null ? isNull(tasks.reviewAgent) : eq(tasks.reviewAgent, task.reviewAgent),
    task.reviewerModel === null
      ? isNull(tasks.reviewerModel)
      : eq(tasks.reviewerModel, task.reviewerModel),
  );
}
