// Why the auto-approve sweep is holding an approved task, kept on the task row
// for the board. A database trigger (drizzle/, `tasks_clear_auto_approve_hold`)
// clears it when the task's status or review verdict changes, so no transition
// site has to. A new PR head changes neither, so the sweep clears that one
// itself (`clearHoldOnNewHead`).

import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import type { AutoApproveHoldReason } from "../shared/types.js";
import { getPRsStatus } from "./github.js";
import { resolveRepoRef } from "./host-git.js";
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
    .set({ autoApproveHold: reason, autoApproveHoldHeadSha: null })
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

/**
 * Clears a hold whose PR has a new head. Reads only the PR poller's cache, so
 * it costs no GitHub request and can run every tick, ahead of the retry
 * backoff. The baseline is taken from that same cache, not from the head a
 * visit fetched live: a cache that lags would otherwise read as a new head on
 * every tick.
 */
export async function clearHoldOnNewHead(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<void> {
  if (task.autoApproveHold === null || task.prNumber === null) return;
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return;
  const headSha = getPRsStatus(repoRef.owner, repoRef.repo)?.prs.find(
    (pr) => pr.number === task.prNumber,
  )?.headSha;
  if (!headSha || headSha === task.autoApproveHoldHeadSha) return;
  const moved = task.autoApproveHoldHeadSha !== null;
  app.db
    .update(tasks)
    .set(
      moved
        ? { autoApproveHold: null, autoApproveHoldHeadSha: null }
        : { autoApproveHoldHeadSha: headSha },
    )
    .where(and(eq(tasks.id, task.id), eq(tasks.autoApproveHold, task.autoApproveHold)))
    .run();
  if (moved) task.autoApproveHold = null;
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
