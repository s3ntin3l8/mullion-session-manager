import type { FastifyInstance } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import { tasks, type projects } from "../db/schema.js";
import { mergeRecordedSet } from "./task-merge-human.js";
import { broadcastTaskEvent } from "./task-events.js";
import { cleanupMergedTaskBranch } from "./task-approve.js";
import { closeIssueOnMerge } from "./task-github-sync.js";

// Task ids whose merge call is on its way to GitHub: a send back refuses them.
const mergeCalls = new Set<number>();
export const isMergeCallInFlight = (taskId: number): boolean => mergeCalls.has(taskId);
export const endMergeCall = (taskId: number): void => void mergeCalls.delete(taskId);

/**
 * The task's row as it is NOW, or null once its merge is no longer pending: a
 * person may have sent it back since the merge sweep selected it.
 */
export function readPendingMerge(
  app: FastifyInstance,
  taskId: number,
): typeof tasks.$inferSelect | null {
  const row = app.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
  if (row?.status === "done" && row.mergeRequestedAt !== null && row.mergedAt === null) return row;
  app.log.info({ taskId }, "task reconcile: the task's merge is no longer pending, leaving it");
  return null;
}

/**
 * Asked directly before each merge call of the sweep, with no `await` between.
 * False when the merge is no longer pending, or the override changed since
 * `task` was read.
 */
export function startMergeCall(app: FastifyInstance, task: typeof tasks.$inferSelect): boolean {
  const row = readPendingMerge(app, task.id);
  if (!row) return false;
  if (row.mergeOverrideHeadSha !== task.mergeOverrideHeadSha) {
    app.log.info({ taskId: task.id }, "task reconcile: the merge override changed, leaving it");
    return false;
  }
  mergeCalls.add(task.id);
  return true;
}

// #1015 (archive) — called only where the caller has already confirmed
// `pr.merged` is true (never on a PR closed WITHOUT merging — see this
// function's two call sites' own comments on why that distinction matters).
// Every task reaching attemptMerge came from processMergeRequests' own
// `status = "done"` sweep candidate query, so archivedAt is set
// unconditionally here — unlike the `pull_request` webhook handler
// (routes/webhooks.ts), which can observe a merge before the task has left
// "reviewing" and must check status itself. `isNull(tasks.mergedAt)` makes
// this idempotent against attemptMerge's own retry/backoff behavior. Returns
// whether this call won the write — and so now owns the task's worktree and
// branch cleanup (callers must not start a second worktree removal).
export function markTaskMerged(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  mergedAt: Date = new Date(),
): boolean {
  const { changes } = app.db
    .update(tasks)
    .set(mergeRecordedSet(mergedAt, { archivedAt: new Date() }))
    .where(and(eq(tasks.id, task.id), isNull(tasks.mergedAt)))
    .run();
  if (changes === 0) return false;
  // The board's "PR open — needs merge" badge clears off this write, so tell
  // it to refetch ("ingested" is the generic refetch kind).
  notifyTaskMerged(app, task.id);
  // Only the pass that won the write cleans up, so a webhook and a sweep
  // observing the same merge don't both run it.
  cleanupMergedTaskBranch(app, task, project);
  // The issue stays open from approval until here (task-github-sync.ts's
  // `done` case), so a `blocked_by` dependent only unblocks once the code is
  // on the default branch. `Closes #N` in the PR body normally closed it
  // already; this is the idempotent backstop. Fire-and-forget: it never throws.
  void closeIssueOnMerge(app, task, project);
  return true;
}

export function notifyTaskMerged(app: FastifyInstance, taskId: number): void {
  const row = app.db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  if (row)
    broadcastTaskEvent({ taskId, projectId: row.projectId, kind: "ingested", ts: Date.now() });
}
