// Issue #4215 — the per-project gates on Task Master workers: auto-claim on or
// off (`projects.auto_claim`, null = on) and the task limit
// (`projects.max_concurrent_tasks`, null = no limit). The limit sits between the
// global `maxConcurrent` and the per-host one (task-worker-slots.ts): only
// `in_progress` tasks count, and the dispatch reservation is the authority.
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { REVIEW_CAP_WAIT_PREFIX } from "../shared/constants.js";
import { CONCURRENCY_CAPPED_STATUSES } from "./task-state.js";

/** The reservation transaction's handle (a drizzle better-sqlite3 transaction). */
type Tx = Parameters<Parameters<FastifyInstance["db"]["transaction"]>[0]>[0];

/**
 * A task auto-claim pacing treats as holding a slot: running, or queued and not
 * held (see countOccupiedSlots in task-watcher.ts for why a held one is free).
 * A review-limit hold (#4239) is global, not one host or project being full, so
 * it does use up the pacing budget.
 */
export function occupiesSlot() {
  return or(
    eq(tasks.status, "in_progress"),
    and(
      eq(tasks.status, "claimed"),
      or(eq(tasks.dispatchHeld, false), like(tasks.failureReason, `${REVIEW_CAP_WAIT_PREFIX}%`)),
    ),
  );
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
  const [row] = tx
    .select({ used: sql<number>`count(*)` })
    .from(tasks)
    .where(and(inArray(tasks.status, CONCURRENCY_CAPPED_STATUSES), eq(tasks.projectId, projectId)))
    .all();
  return Number(row?.used ?? 0) >= limit ? { limit } : null;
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
  const used = new Map<number, number>();
  if (rows.some((p) => p.limit != null)) {
    for (const t of app.db
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(occupiesSlot())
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
