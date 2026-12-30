// #4619 — while an epic is built as one feature (tasks.featureMode on the
// epic's task), or is planned as one (#4827: an epic with the task label and
// open sub-issues that nobody has started), its direct sub-issues are never
// claimed or dispatched. Every claim path asks `featureBuildHold`, and the
// board's list reads the same rule through `featureHolds`.
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { broadcastTaskEvent } from "./task-events.js";

export const FEATURE_HOLD_PREFIX = "Part of the feature build of #";
const PLANNED_PREFIX = "Planned feature build";

/** Is `reason` either of this hold's two texts? */
export const isFeatureHoldDetail = (reason: string) =>
  reason.startsWith(FEATURE_HOLD_PREFIX) || reason.startsWith(PLANNED_PREFIX);

type Db = Pick<FastifyInstance["db"], "select">;
type Task = typeof tasks.$inferSelect;

export interface SubIssueRef {
  parentIssueRepo: string | null;
  parentIssueNumber: number | null;
}

type HeldTask = SubIssueRef &
  Pick<
    Task,
    | "issueNumber"
    | "status"
    | "featureMode"
    | "resumeQueued"
    | "subIssueTotal"
    | "subIssueCompleted"
  >;

/** Whether `htmlUrl` is the page of issue `repo#number`, on any GitHub host. */
export function isIssueUrl(htmlUrl: string | null, repo: string, number: number): boolean {
  return htmlUrl?.toLowerCase().endsWith(`/${repo.toLowerCase()}/issues/${number}`) === true;
}

const hasOpenSubIssues = (t: Pick<Task, "subIssueTotal" | "subIssueCompleted">) =>
  (t.subIssueTotal ?? 0) > (t.subIssueCompleted ?? 0);

/**
 * A branch a worker has been on, queued again (an auto-return, or a rate-limit
 * park, which waits in `ready`). `resumeQueued` is stale on a finished task.
 */
const isQueuedResume = (t: Pick<Task, "status" | "resumeQueued">) =>
  t.resumeQueued && (t.status === "ready" || t.status === "claimed");

/** Not started yet: in Backlog or Ready, or queued with no worker so far. */
export function isUnstarted(t: Pick<Task, "status" | "sessionId" | "resumeQueued">): boolean {
  if (isQueuedResume(t)) return false;
  if (t.status === "claimed") return t.sessionId === null;
  return t.status === "backlog" || t.status === "ready";
}

// An approved build is not finished until its pull request has merged and the
// sub-issues of the merged parts are closed (task-feature-finish.ts): until
// then a worker could be given one that is already built.
function isFinished(task: Task): boolean {
  if (task.status === "cancelled") return true;
  if (task.status !== "done") return false;
  if (task.prNumber === null || task.endedSupersededAt !== null) return true;
  return task.mergedAt !== null && task.featureFinishedAt !== null;
}

function holds(epic: Task): boolean {
  if (epic.featureMode) return !isFinished(epic);
  return epic.archivedAt === null && isUnstarted(epic) && hasOpenSubIssues(epic);
}

/**
 * The epic number that holds a sub-issue, or null. One query however many
 * sub-issues are asked about. The epic may be in any project.
 */
export function featureHolds(db: Db, number?: number): (task: SubIssueRef) => number | null {
  const epics = db
    .select()
    .from(tasks)
    .where(
      and(
        isNull(tasks.supersededAt),
        number === undefined ? undefined : eq(tasks.issueNumber, number),
        or(
          eq(tasks.featureMode, true),
          sql`${tasks.subIssueTotal} > coalesce(${tasks.subIssueCompleted}, 0)`,
        ),
      ),
    )
    .all()
    .filter(holds);
  return ({ parentIssueRepo: repo, parentIssueNumber: parent }) => {
    if (repo === null || parent === null) return null;
    const held = epics.some((e) => e.issueNumber === parent && isIssueUrl(e.htmlUrl, repo, parent));
    return held ? parent : null;
  };
}

/** Why this task must not start, or null. */
export function featureBuildHold(db: Db, task: HeldTask): string | null {
  // An epic is never started as one ordinary task; one already running resumes.
  if (!task.featureMode && !isQueuedResume(task) && hasOpenSubIssues(task)) {
    return `${PLANNED_PREFIX}: use Build as one feature (#${task.issueNumber} has open sub-issues)`;
  }
  const number = task.parentIssueNumber;
  if (number === null || featureHolds(db, number)(task) === null) return null;
  return `${FEATURE_HOLD_PREFIX}${number}`;
}

/** `featureBuildHold` for a caller that has only the task's id. */
export function isFeatureHeld(db: Db, taskId: number): boolean {
  const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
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
  const stale = isFeatureHoldDetail(task.failureReason ?? "");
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
