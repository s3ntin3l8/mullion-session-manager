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
import { isGitHubRateLimited } from "./github-fetch.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { isApprovingVerdict } from "./task-prompt.js";
import { hasIngestedCurrentReview } from "./task-review-handle.js";

/** The PR's head as the poller's cache has it, if known. It can lag GitHub. */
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

/** The PR's head as GitHub has it now, or null when it cannot be read. */
async function liveHeadSha(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<string | null> {
  if (task.prNumber === null) return null;
  try {
    const repoRef = await resolveRepoRef(app, project);
    if (!repoRef) return null;
    const token = await resolveGitHubToken(app, repoRef, "read");
    if (!token || isGitHubRateLimited(token)) return null;
    const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
    return pr.headSha || null;
  } catch (err) {
    app.log.debug({ err, taskId: task.id }, "task reconcile: PR head read failed, keeping hold");
    return null;
  }
}

/** Records why the sweep did not approve, with the head the reason belongs to:
 * `readHeadSha` is the one the visit read from GitHub. Without it the stored
 * head stays, and the poller's cache only fills an empty one, so a lagging
 * cache cannot move the baseline back. A no-op for a task that is not approved,
 * has left `reviewing`, or has a newer verdict than `task` shows. Writes only on
 * a change, so a held task's `updatedAt` stays put. */
export async function recordAutoApproveHold(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  reason: AutoApproveHoldReason,
  readHeadSha?: string,
): Promise<void> {
  if (!hasIngestedCurrentReview(task) || !isApprovingVerdict(task.lastReviewVerdict)) return;
  const fallback = readHeadSha ? null : await cachedHeadSha(app, task, project);
  app.db
    .update(tasks)
    .set({
      autoApproveHold: reason,
      autoApproveHoldHeadSha:
        readHeadSha || sql`coalesce(${tasks.autoApproveHoldHeadSha}, ${fallback})`,
    })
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
          readHeadSha ? sql`${tasks.autoApproveHoldHeadSha} IS NOT ${readHeadSha}` : undefined,
          fallback ? isNull(tasks.autoApproveHoldHeadSha) : undefined,
        ),
      ),
    )
    .run();
}

/**
 * Clears a hold whose PR has a new head, ahead of the retry backoff. The
 * poller's cache only raises the suspicion, so an unmoved PR costs no GitHub
 * request; a live read confirms it, because the cache can lag the head the
 * reason was recorded for. A hold recorded with no known head takes the live
 * one as its baseline.
 */
export async function clearHoldOnNewHead(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<void> {
  if (task.autoApproveHold === null) return;
  const cached = await cachedHeadSha(app, task, project);
  if (!cached || cached === task.autoApproveHoldHeadSha) return;
  const headSha = await liveHeadSha(app, task, project);
  if (!headSha || headSha === task.autoApproveHoldHeadSha) return;
  const moved = task.autoApproveHoldHeadSha !== null;
  const { changes } = app.db
    .update(tasks)
    .set(
      moved
        ? { autoApproveHold: null, autoApproveHoldHeadSha: null }
        : { autoApproveHoldHeadSha: headSha },
    )
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.autoApproveHold, task.autoApproveHold),
        // `task` may predate a hold recorded since, for the same reason.
        task.autoApproveHoldHeadSha
          ? eq(tasks.autoApproveHoldHeadSha, task.autoApproveHoldHeadSha)
          : isNull(tasks.autoApproveHoldHeadSha),
      ),
    )
    .run();
  if (moved && changes > 0) task.autoApproveHold = null;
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
