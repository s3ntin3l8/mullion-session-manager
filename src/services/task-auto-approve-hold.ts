// Why the auto-approve sweep is holding an approved task, kept on the task row
// for the board. A database trigger (drizzle/, `tasks_clear_auto_approve_hold`)
// clears it when the task's status or review verdict changes, so no transition
// site has to; each sweep attempt overwrites it, which covers a new head.

import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import type { AutoApproveHoldReason } from "../shared/types.js";
import { isApprovingVerdict } from "./task-prompt.js";
import { hasIngestedCurrentReview } from "./task-review-handle.js";

/** Records why the sweep did not approve. A no-op for a task that is not
 * approved, has left `reviewing`, or has a newer verdict than `task` shows.
 * Writes only on a change, so a held task's `updatedAt` stays put. */
export function recordAutoApproveHold(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  reason: AutoApproveHoldReason,
): void {
  if (!hasIngestedCurrentReview(task) || !isApprovingVerdict(task.lastReviewVerdict)) return;
  app.db
    .update(tasks)
    .set({ autoApproveHold: reason })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        task.lastReviewVerdictAt
          ? eq(tasks.lastReviewVerdictAt, task.lastReviewVerdictAt)
          : isNull(tasks.lastReviewVerdictAt),
        or(isNull(tasks.autoApproveHold), ne(tasks.autoApproveHold, reason)),
      ),
    )
    .run();
}

/** The CI gate's refusal (task-ci-approval-gate.ts) as a hold reason. */
export function ciHoldReason(gateReason: string): AutoApproveHoldReason {
  switch (gateReason) {
    case "workflow-runs-in-progress":
    case "check-run-still-running":
      return "ci-pending";
    case "workflow-runs-lookup-failed":
      return "ci-runs-unreadable";
    case "no-workflow-runs":
    case "no-check-runs":
      return "ci-missing";
    case "no-token-to-read-check-runs":
    case "check-runs-unreadable":
      return "check-runs-unreadable";
    case "check-run-cancelled":
      return "ci-cancelled";
    default:
      return "ci-failing";
  }
}
