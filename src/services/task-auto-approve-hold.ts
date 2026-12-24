// Why the auto-approve sweep is holding an approved task, kept on the task row
// for the board. A database trigger (drizzle/, `tasks_clear_auto_approve_hold`)
// clears it when the task's status or review verdict changes, so no transition
// site has to. A new PR head changes neither, so the sweep clears that one
// itself (`clearHoldOnNewHead`).

import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import type { AutoApproveHoldReason } from "../shared/types.js";
import { getPRsStatus } from "./github.js";
import { resolveRepoRef } from "./host-git.js";
import { isApprovingVerdict } from "./task-prompt.js";
import { hasIngestedCurrentReview } from "./task-review-handle.js";

/** The PR's head as the poller's cache has it, if known. Both functions below
 * read it from here, not from a visit's live fetch: a cache that lags would
 * otherwise read as a new head on every tick. */
async function cachedHeadSha(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<string | null> {
  if (task.prNumber === null) return null;
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return null;
  const pr = getPRsStatus(repoRef.owner, repoRef.repo)?.prs.find((p) => p.number === task.prNumber);
  return pr?.headSha || null;
}

/** Records why the sweep did not approve, with the head the reason belongs to.
 * A no-op for a task that is not approved, has left `reviewing`, or has a newer
 * verdict than `task` shows. Writes only on a change, so a held task's
 * `updatedAt` stays put. */
export async function recordAutoApproveHold(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  reason: AutoApproveHoldReason,
): Promise<void> {
  if (!hasIngestedCurrentReview(task) || !isApprovingVerdict(task.lastReviewVerdict)) return;
  const headSha = await cachedHeadSha(app, task, project);
  app.db
    .update(tasks)
    .set({ autoApproveHold: reason, autoApproveHoldHeadSha: headSha })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        task.lastReviewVerdictAt
          ? eq(tasks.lastReviewVerdictAt, task.lastReviewVerdictAt)
          : isNull(tasks.lastReviewVerdictAt),
        or(
          isNull(tasks.autoApproveHold),
          ne(tasks.autoApproveHold, reason),
          // `IS NOT`, so a null stored head counts as different too.
          headSha ? sql`${tasks.autoApproveHoldHeadSha} IS NOT ${headSha}` : undefined,
        ),
      ),
    )
    .run();
}

/**
 * Clears a hold whose PR has a new head. Reads only the PR poller's cache, so
 * it costs no GitHub request and can run every tick, ahead of the retry
 * backoff. A hold recorded while no head was cached takes the first one seen
 * here as its baseline.
 */
export async function clearHoldOnNewHead(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<void> {
  if (task.autoApproveHold === null) return;
  const headSha = await cachedHeadSha(app, task, project);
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
