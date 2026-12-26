// Issue #4016 — the per-host cap on Task Master workers, the second gate on
// top of the global `maxConcurrent` one (task-config.ts).
//
// The global cap protects what the whole fleet shares (the agent account's
// rate limits, the human's review bandwidth). CPU, RAM, disk and build
// parallelism are per host, so this one is too: `hosts.max_concurrent_tasks`
// (null = no limit) against the `in_progress` tasks whose `worker_host_id` is
// that host. Only `in_progress` counts, exactly like the global cap.
//
// Two consumers share the count:
//   - the dispatch reservation (`hostSlotRefusal`, inside the same transaction
//     that flips claimed -> in_progress) — the AUTHORITY, because placement
//     reads outside any transaction;
//   - placement (`countWorkersByHost`) — advisory, so the policy steers a task
//     to a host with room instead of colliding with the reservation.
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { hosts, tasks } from "../db/schema.js";
import { WORKER_SLOT_WAIT_PREFIX } from "../shared/constants.js";
import { overloadedHost } from "./host-overload.js";
import { broadcastTaskEvent } from "./task-events.js";
import { CONCURRENCY_CAPPED_STATUSES } from "./task-state.js";

export { WORKER_SLOT_WAIT_PREFIX };

export function workerSlotWaitDetail(
  hostNames: readonly string[],
  /** Issue #4348 — why each overloaded one of them takes nothing. */
  overloaded: readonly string[] = [],
): string {
  const why = overloaded.length > 0 ? ` (${overloaded.join("; ")})` : "";
  return `${WORKER_SLOT_WAIT_PREFIX}${hostNames.join(", ")}${why}`;
}

/**
 * Issue #4348 — why a task placed on `hostId` waits after all, or null:
 * placement's fallback to the home host can name an overloaded one that another
 * rule had excluded first.
 */
export function overloadWaitDetail(app: FastifyInstance, hostId: string): string | null {
  const overload = overloadedHost(app, hostId);
  return overload ? workerSlotWaitDetail([overload.name], [overload.detail]) : null;
}

/** The `in_progress` workers each host holds a slot for, by `worker_host_id`. */
export function countWorkersByHost(app: Pick<FastifyInstance, "db">): Map<string, number> {
  const rows = app.db
    .select({ hostId: tasks.workerHostId, used: sql<number>`count(*)` })
    .from(tasks)
    .where(and(inArray(tasks.status, CONCURRENCY_CAPPED_STATUSES), isNotNull(tasks.workerHostId)))
    .groupBy(tasks.workerHostId)
    .all();
  return new Map(rows.map((row) => [row.hostId!, Number(row.used)] as const));
}

/** The reservation transaction's handle (a drizzle better-sqlite3 transaction). */
type Tx = Parameters<Parameters<FastifyInstance["db"]["transaction"]>[0]>[0];

/**
 * Inside the reservation transaction: is `hostId` at its per-host limit?
 * Null when there is room or the host has no limit — the common case, and the
 * only answer for a host that has no row (nothing can cap it).
 */
export function hostSlotRefusal(tx: Tx, hostId: string): { hostId: string; limit: number } | null {
  const [host] = tx
    .select({ limit: hosts.maxConcurrentTasks })
    .from(hosts)
    .where(eq(hosts.id, hostId))
    .all();
  const limit = host?.limit ?? null;
  if (limit === null) return null;
  const [row] = tx
    .select({ used: sql<number>`count(*)` })
    .from(tasks)
    .where(and(inArray(tasks.status, CONCURRENCY_CAPPED_STATUSES), eq(tasks.workerHostId, hostId)))
    .all();
  return Number(row?.used ?? 0) >= limit ? { hostId, limit } : null;
}

/**
 * Holds a still-`claimed` task for a worker slot: it waits in the queue with
 * the reason on the row, and the sweep looks again every tick.
 *
 * It is a CAPACITY wait, like the global cap — not an unreachable host — so it
 * must never count toward the 6-hour dispatch give-up
 * (task-dispatch.ts's giveUpIfOverdue reads `dispatchFailingSince`, which is
 * therefore cleared here), and it never fails a task pinned to the host. The
 * text is stable (no counts or times) so an unchanged wait writes and
 * broadcasts nothing on later ticks.
 */
export function holdForWorkerSlot(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  detail: string,
  extra: Partial<typeof tasks.$inferInsert> = {},
): void {
  if (task.failureReason === detail && task.dispatchHeld && task.dispatchFailingSince === null) {
    return;
  }
  const written = app.db
    .update(tasks)
    .set({ failureReason: detail, dispatchHeld: true, dispatchFailingSince: null, ...extra })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
    .run();
  if (written.changes === 0) return;
  app.log.info({ taskId: task.id }, `task dispatch: ${detail} — holding the task`);
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "dispatch",
    ts: Date.now(),
  });
}
