// #4619 — while an epic is built as one feature (tasks.featureMode on the
// epic's task), its direct sub-issues are never claimed or dispatched. Every
// claim path asks `featureBuildHold`.
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { broadcastTaskEvent } from "./task-events.js";

export const FEATURE_HOLD_PREFIX = "Part of the feature build of #";

type Db = Pick<FastifyInstance["db"], "select">;

export interface SubIssueRef {
  parentIssueRepo: string | null;
  parentIssueNumber: number | null;
}

/** Whether `htmlUrl` is the page of issue `repo#number`, on any GitHub host. */
export function isIssueUrl(htmlUrl: string | null, repo: string, number: number): boolean {
  return htmlUrl?.toLowerCase().endsWith(`/${repo.toLowerCase()}/issues/${number}`) === true;
}

// An approved build is not finished until its pull request has merged and the
// sub-issues of the merged parts are closed (task-feature-finish.ts): until
// then a worker could be given one that is already built.
function isFinished(task: typeof tasks.$inferSelect): boolean {
  if (task.status === "cancelled") return true;
  if (task.status !== "done") return false;
  if (task.prNumber === null || task.endedSupersededAt !== null) return true;
  return task.mergedAt !== null && task.featureFinishedAt !== null;
}

/** Why this task must not start, or null. */
export function featureBuildHold(db: Db, task: SubIssueRef): string | null {
  const { parentIssueRepo: repo, parentIssueNumber: number } = task;
  if (repo === null || number === null) return null;
  const held = db
    .select()
    .from(tasks)
    .where(
      and(eq(tasks.featureMode, true), eq(tasks.issueNumber, number), isNull(tasks.supersededAt)),
    )
    .all()
    .some((epic) => isIssueUrl(epic.htmlUrl, repo, number) && !isFinished(epic));
  return held ? `${FEATURE_HOLD_PREFIX}${number}` : null;
}

/** `featureBuildHold` for a caller that has only the task's id. */
export function isFeatureHeld(db: Db, taskId: number): boolean {
  const task = db
    .select({
      parentIssueRepo: tasks.parentIssueRepo,
      parentIssueNumber: tasks.parentIssueNumber,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  return task !== undefined && featureBuildHold(db, task) !== null;
}

/**
 * The dispatch half: writes the hold on a queued task (no slot, no give-up
 * clock), and drops the text once the build no longer holds it.
 */
export function holdQueuedForFeatureBuild(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
): string | null {
  const detail = featureBuildHold(app.db, task);
  const stale = task.failureReason?.startsWith(FEATURE_HOLD_PREFIX) === true;
  if (detail === null ? !stale : task.failureReason === detail) return detail;
  const written = app.db
    .update(tasks)
    .set({ failureReason: detail })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
    .run();
  if (written.changes > 0) {
    broadcastTaskEvent({
      taskId: task.id,
      projectId: task.projectId,
      kind: "dispatch",
      ts: Date.now(),
    });
  }
  return detail;
}
