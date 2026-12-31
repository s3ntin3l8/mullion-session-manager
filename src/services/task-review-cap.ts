// Issue #4239 — `settings.taskMaster.maxInReview`: fresh tasks wait while this
// many are in review or running their first worker round, so finished work is not slowed down by new work (CI runs,
// conflicts, review rounds). Only `in_progress` counts toward the worker caps,
// so without it every finished worker frees a slot for yet another task.
//
// Only a FRESH start is held (dispatchClaimedTask's reservation, and
// auto-claim). Queued retries, fix rounds, resumes and rebases finish existing
// work and never come through here.
import { and, eq, isNull, like } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { REVIEW_CAP_WAIT_PREFIX } from "../shared/constants.js";
import { isReviewProviderLimited } from "./review-provider-limit.js";
import { resolveReviewer } from "./task-agent-resolve.js";
import { deriveApprovalState, deriveReviewPhase } from "./task-approval-state.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { broadcastTaskEvent } from "./task-events.js";
import { REVIEW_POST_FAILED_MARKER } from "./task-merge-human.js";

export function reviewCapDetail(inReview: number, limit: number): string {
  return `${REVIEW_CAP_WAIT_PREFIX}${inReview} of ${limit})`;
}

/**
 * The tasks in review: `reviewing`, not archived, and not waiting only for a
 * human. "Waiting for a human" reads the same state the tasks API reports
 * (`approvalState`, `needsHumanReason`, `autoReturnCapped`, `reviewPhase`), so
 * the board and the limit agree. A task that waits on the user must never count:
 * the queue would stop until they acted.
 *
 * Synchronous, so the dispatch reservation can call it inside its transaction.
 */
export function countTasksInReview(app: FastifyInstance): number {
  const taskMaster = resolveTaskMasterConfig(app);
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(tasks.status, "reviewing"), isNull(tasks.archivedAt)))
    .all();

  return rows.filter(({ task, project }) => {
    // Every reason means the automatic loop has stopped on this task. That
    // includes `ci-unfixable` waiting on a root-cause issue: counting it could
    // hold the very fix task it waits for.
    if (task.needsHumanReason !== null) return false;
    if (task.reviewPostPending === REVIEW_POST_FAILED_MARKER) return false;
    // `autoReturnCapped` alone can still have its last review or worker in
    // flight; the announce stamp is what says the machine stopped.
    if (
      task.autoReturnCapAnnouncedAt !== null &&
      task.autoReturnRounds >= resolveMaxAutoReturnRounds(project, taskMaster.maxAutoReturnRounds)
    ) {
      return false;
    }
    const approvalState = deriveApprovalState(
      { ...task, projectAutoApprove: project.autoApprove },
      taskMaster.enabled,
    );
    if (approvalState === "awaiting-human") return false;
    // A rate-limited external review that nothing will retry.
    if (
      isReviewProviderLimited(task) &&
      // A task waiting on another's limit starts by itself after the reset.
      (task.reviewSessionId !== null || task.reviewRunId !== null) &&
      (!taskMaster.reviewProviderAutoRetry || task.reviewProviderResetAt === null)
    ) {
      return false;
    }
    const { reviewPhase } = deriveReviewPhase(task, 0, {
      taskMasterEnabled: taskMaster.enabled,
      // Only read for a task with no live review, like the board's own read.
      reviewerConfigured:
        task.reviewSessionId === null &&
        task.reviewRunId === null &&
        resolveReviewer(app, {
          taskReviewAgent: task.reviewAgent,
          issueBody: task.body,
          projectDefaultReviewAgent: project.defaultReviewAgent,
        }) !== null,
    });
    // Nothing will start a review for these until a human acts.
    return (
      reviewPhase !== "no-reviewer" &&
      reviewPhase !== "push-failed" &&
      reviewPhase !== "head-diverged"
    );
  }).length;
}

/**
 * Running workers that have not been to review yet: each will take a review
 * slot. Without them a freed slot would start every held task at once (#4262).
 */
function countFreshWorkers(app: FastifyInstance): number {
  return app.db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(eq(tasks.status, "in_progress"), eq(tasks.autoReturnRounds, 0), isNull(tasks.archivedAt)),
    )
    .all().length;
}

/** What counts against the review limit now; 0 while there is no limit. */
export function countReviewLoad(app: FastifyInstance): number {
  if (!(resolveTaskMasterConfig(app).maxInReview > 0)) return 0;
  return countTasksInReview(app) + countFreshWorkers(app);
}

/** The count and the limit while fresh starts are held, else null. */
export function reviewCapReached(
  app: FastifyInstance,
  load?: number,
): { inReview: number; limit: number } | null {
  const limit = resolveTaskMasterConfig(app).maxInReview;
  // A positive limit only: 0 (or a settings object without the field) is off.
  if (!(limit > 0)) return null;
  const inReview = load ?? countReviewLoad(app);
  return inReview >= limit ? { inReview, limit } : null;
}

/**
 * Brings the tasks held for the review limit up to date. Returns true when the
 * holds were dropped, so the caller owes a dispatch sweep.
 *
 * Many places move a task into "waiting for a human" without a status
 * transition, so this is asked after every reconcile tick and settings change
 * instead of at each of those writes. Only rows carrying this hold's own text
 * are touched.
 */
export function refreshReviewCapHolds(app: FastifyInstance): boolean {
  const held = app.db
    .select({ id: tasks.id, projectId: tasks.projectId, failureReason: tasks.failureReason })
    .from(tasks)
    .where(
      and(eq(tasks.status, "claimed"), like(tasks.failureReason, `${REVIEW_CAP_WAIT_PREFIX}%`)),
    )
    .all();
  if (held.length === 0) return false;
  const reached = reviewCapReached(app);
  const detail = reached ? reviewCapDetail(reached.inReview, reached.limit) : null;
  for (const row of held) {
    if (row.failureReason === detail) continue;
    app.db
      .update(tasks)
      .set({ failureReason: detail, dispatchHeld: detail !== null })
      .where(and(eq(tasks.id, row.id), eq(tasks.status, "claimed")))
      .run();
    broadcastTaskEvent({
      taskId: row.id,
      projectId: row.projectId,
      kind: "dispatch",
      ts: Date.now(),
    });
  }
  return detail === null;
}
