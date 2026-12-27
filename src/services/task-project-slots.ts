// Issue #4215 — the per-project gates on Task Master workers: auto-claim on or
// off (`projects.auto_claim`, null = on) and the task limit
// (`projects.max_concurrent_tasks`, null = no limit). The limit sits between the
// global `maxConcurrent` and the per-host one (task-worker-slots.ts): who counts
// is task-slot-usage.ts's rule, and the dispatch reservation is the authority.
import { and, eq, like, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { REVIEW_CAP_WAIT_PREFIX } from "../shared/constants.js";
import { countSlots } from "./task-slot-usage.js";

/** The reservation transaction's handle (a drizzle better-sqlite3 transaction). */
type Tx = Parameters<Parameters<FastifyInstance["db"]["transaction"]>[0]>[0];

/**
 * A queued task auto-claim pacing treats as holding a slot: one that is not held
 * (see countOccupiedSlots below for why a held one is free). A
 * review-limit hold (#4239) is global, not one host or project being full, so it
 * does use up the pacing budget. Running work is counted by `countSlots`.
 */
export function queuedForSlot() {
  return and(
    eq(tasks.status, "claimed"),
    or(eq(tasks.dispatchHeld, false), like(tasks.failureReason, `${REVIEW_CAP_WAIT_PREFIX}%`)),
  );
}

/**
 * How many slots auto-claim pacing treats as taken: running tasks plus queued
 * ones that are genuinely waiting for a worker slot.
 *
 * A task held for a required host (issue #2006, `tasks.dispatchHeld`) is not
 * waiting for a slot — it cannot run
 * until its host returns — so it must not use up the pacing budget, or one
 * sleeping Mac would stall every unrelated ready task.
 */
export function countOccupiedSlots(app: Pick<FastifyInstance, "db">): number {
  const queued = app.db.select({ id: tasks.id }).from(tasks).where(queuedForSlot()).all().length;
  return queued + countSlots(app.db).total;
}

/** Inside the reservation transaction: the project's limit if it is reached, else null. */
export function projectSlotRefusal(tx: Tx, projectId: number): { limit: number } | null {
  const [project] = tx
    .select({ limit: projects.maxConcurrentTasks })
    .from(projects)
    .where(eq(projects.id, projectId))
    .all();
  const limit = project?.limit ?? null;
  if (limit === null) return null;
  return (countSlots(tx).byProject.get(projectId) ?? 0) >= limit ? { limit } : null;
}

/**
 * What one auto-claim sweep may still take from each project: nothing when the
 * project's auto-claim is off, its free slots when it has a limit. Read fresh
 * every sweep, so a changed setting applies on the next one.
 */
export function projectClaimBudgets(app: Pick<FastifyInstance, "db">) {
  const rows = app.db
    .select({
      id: projects.id,
      autoClaim: projects.autoClaim,
      limit: projects.maxConcurrentTasks,
    })
    .from(projects)
    .all();
  const free = new Map<number, number>();
  // Usage is only read when some project has a limit.
  let used = new Map<number, number>();
  if (rows.some((p) => p.limit != null)) {
    used = countSlots(app.db).byProject;
    for (const t of app.db
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(queuedForSlot())
      .all()) {
      used.set(t.projectId, (used.get(t.projectId) ?? 0) + 1);
    }
  }
  for (const p of rows) {
    if (p.autoClaim === false) free.set(p.id, 0);
    else if (p.limit != null) free.set(p.id, p.limit - (used.get(p.id) ?? 0));
  }
  return {
    hasRoom: (projectId: number): boolean => (free.get(projectId) ?? 1) > 0,
    take: (projectId: number): void => {
      const left = free.get(projectId);
      if (left !== undefined) free.set(projectId, left - 1);
    },
  };
}
