// Issue #4408 — a dispatch commits its `claimed -> in_progress` reservation
// before the slow worktree and spawn work, and only the in-process `release()`
// undoes it. A server that stops in between leaves an `in_progress` row with no
// `sessionId`, which no sweep or operator action reaches. This re-queues it.
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, sessions, tasks } from "../db/schema.js";
import { resolveHostBranches } from "./host-git.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { killSession } from "./session-lifecycle.js";
import { CLEARED_BUDGET } from "./task-budget.js";
import {
  effectivePlacementRequirement,
  serializePlacementRequirement,
} from "./task-placement-resolve.js";
import { recordTaskTransition } from "./task-state.js";
import { runTaskStep } from "./task-slow-work.js";

const STRANDED_DISPATCH_REASON = "the server stopped while this task was starting";

/** Task id -> the `claimedAt` of the reservation found stranded at startup.
 * Only these are ever touched: a later sessionless `in_progress` row is a
 * dispatch running in this process. */
type Stranded = Map<number, number | null>;

// Keyed by the server: every encapsulated plugin scope has its own instance.
const strandedByServer = new WeakMap<FastifyInstance["server"], Stranded>();

/**
 * Run once at startup, before the first dispatch sweep, while no dispatch can be
 * in flight. A row whose worker may still be running stays listed, and
 * `retryStrandedDispatches` asks again on each reconcile tick.
 */
export async function recoverStrandedDispatches(app: FastifyInstance): Promise<void> {
  const found = app.db
    .select({ id: tasks.id, claimedAt: tasks.claimedAt })
    .from(tasks)
    .where(and(eq(tasks.status, "in_progress"), isNull(tasks.sessionId), isNull(tasks.archivedAt)))
    .all();
  strandedByServer.set(
    app.server,
    new Map(found.map((t) => [t.id, t.claimedAt?.getTime() ?? null])),
  );
  return retryStrandedDispatches(app);
}

export async function retryStrandedDispatches(app: FastifyInstance): Promise<void> {
  const stranded = strandedByServer.get(app.server);
  if (!stranded) return;
  for (const taskId of [...stranded.keys()]) {
    try {
      // Skips a task whose earlier kill is still unanswered.
      await runTaskStep(app, taskId, () => recoverOne(app, stranded, taskId));
    } catch (err) {
      app.log.warn({ err, taskId }, "stranded dispatch recovery failed, retrying next tick");
    }
  }
}

/** The row, while it is still the reservation found at startup. */
function strandedRow(app: FastifyInstance, stranded: Stranded, taskId: number) {
  const task = app.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
  const still =
    task !== undefined &&
    task.status === "in_progress" &&
    task.sessionId === null &&
    task.archivedAt === null &&
    (task.claimedAt?.getTime() ?? null) === stranded.get(taskId);
  return still ? task : null;
}

/** This task's sessions that are linked to no task and may still be running:
 * `active`, or killed with the host yet to confirm the stop (#4487). */
function unlinkedWorkers(app: FastifyInstance, taskId: number) {
  return app.db
    .select({ id: sessions.id, status: sessions.status })
    .from(sessions)
    .where(
      and(
        eq(sessions.taskId, taskId),
        eq(sessions.kind, "terminal"),
        or(
          eq(sessions.status, "active"),
          and(eq(sessions.status, "killed"), isNotNull(sessions.stopPendingSince)),
        ),
        sql`${sessions.id} NOT IN (SELECT ${tasks.sessionId} FROM ${tasks} WHERE ${tasks.sessionId} IS NOT NULL)`,
        sql`${sessions.id} NOT IN (SELECT ${tasks.reviewSessionId} FROM ${tasks} WHERE ${tasks.reviewSessionId} IS NOT NULL)`,
      ),
    )
    .all();
}

/**
 * For a row reserved before `dispatchReservation` existed. No column tells its
 * fresh claim from its retry (a claim leaves an earlier spell's `baseSha` and
 * `seedDelivered` in place), so the task's host is asked: an existing branch is
 * resumed, never cut again. `null` while the host cannot answer.
 *
 * The host asked is the one the retry dispatcher will resume on, never
 * `tasks.workerHostId`, which it does not read. The two differ without a
 * worker session row only where no worker ran, so the branch left there holds
 * no work and the task is claimed afresh.
 */
async function branchSurvives(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
): Promise<boolean | null> {
  if (task.branchName === null) return false;
  const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get();
  if (!project) return false;
  const hostId = resolveTaskWorkerHost(app, task, { hostId: project.hostId });
  const cwd = projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds));
  if (cwd === null) return false;
  const branches = await resolveHostBranches(app, hostId, cwd);
  return branches.ok ? branches.value.some((b) => b.name === task.branchName) : null;
}

async function recoverOne(app: FastifyInstance, stranded: Stranded, taskId: number): Promise<void> {
  if (!strandedRow(app, stranded, taskId)) {
    stranded.delete(taskId);
    return;
  }
  for (const worker of unlinkedWorkers(app, taskId)) {
    if (worker.status !== "active") continue;
    // The task owns this worktree: the kill must not reclaim it in the
    // background while the next dispatch cuts or resumes the same path.
    app.db
      .update(sessions)
      .set({ worktreeBranch: null, worktreeRepoCwd: null })
      .where(eq(sessions.id, worker.id))
      .run();
    app.log.warn(
      { taskId, sessionId: worker.id },
      "stranded dispatch recovery: ending the worker the interrupted dispatch left behind",
    );
    await killSession(app, worker.id);
  }
  // A host that could not be reached still owes the stop: two workers must
  // never share a worktree.
  if (unlinkedWorkers(app, taskId).length > 0) return;

  const found = strandedRow(app, stranded, taskId);
  if (!found) {
    stranded.delete(taskId);
    return;
  }
  const resume =
    found.dispatchReservation === null
      ? await branchSurvives(app, found)
      : found.dispatchReservation === "retry";
  if (resume === null) return;
  // Read again: the host was asked in between.
  const task = strandedRow(app, stranded, taskId);
  if (!task) {
    stranded.delete(taskId);
    return;
  }
  const updated = app.db
    .update(tasks)
    .set({
      status: "claimed",
      claimedAt: null,
      ...CLEARED_BUDGET,
      startedAt: null,
      failureDiagnostics: null,
      dispatchHeld: false,
      dispatchReservation: null,
      // A resume's success write clears no failure text, so it gets none.
      ...(resume
        ? { resumeQueued: true, failureReason: null, dispatchFailingSince: null }
        : {
            failureReason: STRANDED_DISPATCH_REASON,
            dispatchFailingSince: task.dispatchFailingSince ?? new Date(),
            placementRequirement: serializePlacementRequirement(
              effectivePlacementRequirement(task),
            ),
            baseSha: null,
            seedDelivered: null,
          }),
    })
    .where(and(eq(tasks.id, taskId), eq(tasks.status, "in_progress"), isNull(tasks.sessionId)))
    .run();
  // Only once the write has returned: one that threw is tried again.
  stranded.delete(taskId);
  if (updated.changes === 0) return;
  app.log.warn({ taskId, resume }, "stranded dispatch recovery: task queued again");
  recordTaskTransition(app, {
    taskId,
    projectId: task.projectId,
    from: "in_progress",
    to: "claimed",
    via: "stranded-dispatch",
    context: { reason: STRANDED_DISPATCH_REASON },
  });
}
