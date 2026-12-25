// The order ready tasks are auto-claimed, and queued ones dispatched, in. The
// comparison itself is shared/task-queue-order.ts, which the board uses too.

import { and, isNull, notInArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { epicDoNextAtColumn, projectPriorityColumn } from "./task-queue-columns.js";
import { parseBlockedBy } from "./task-dependencies.js";
import { queueOrder, type QueuePlace, type QueueTask } from "../shared/task-queue-order.js";

// Both sweeps run every tick, so each bad value is logged once per process,
// up to a cap on how many are remembered. Reaching the cap is logged once too.
const MAX_WARNED_PRIORITIES = 1000;
const warnedPriorities = new Set<string>();
let suppressionLogged = false;

function warnInvalidPriority(app: FastifyInstance, taskId: number, value: string): void {
  const key = `${taskId}:${value}`;
  if (warnedPriorities.has(key)) return;
  if (warnedPriorities.size >= MAX_WARNED_PRIORITIES) {
    if (suppressionLogged) return;
    suppressionLogged = true;
    app.log.warn("[task-claim-order] further unknown Priority: warnings suppressed");
    return;
  }
  warnedPriorities.add(key);
  app.log.warn(
    { taskId, priority: value },
    "[task-claim-order] unknown Priority: value in the issue body — treating as normal",
  );
}

/** Every open task, as the queue order reads it. `db` may be a transaction. */
export function readOpenQueueTasks(db: Pick<FastifyInstance["db"], "select">): QueueTask[] {
  return db
    .select({
      id: tasks.id,
      status: tasks.status,
      boardOrder: tasks.boardOrder,
      body: tasks.body,
      issueNumber: tasks.issueNumber,
      htmlUrl: tasks.htmlUrl,
      dependencyCount: tasks.dependencyCount,
      blockedBy: tasks.blockedBy,
      doNextAt: tasks.doNextAt,
      placedByHand: tasks.placedByHand,
      parentIssueNumber: tasks.parentIssueNumber,
      parentIssueRepo: tasks.parentIssueRepo,
      projectPriority: projectPriorityColumn,
      epicDoNextAt: epicDoNextAtColumn,
    })
    .from(tasks)
    .where(and(notInArray(tasks.status, ["done", "failed", "cancelled"]), isNull(tasks.archivedAt)))
    .all()
    .map(({ blockedBy, doNextAt, ...row }) => ({
      ...row,
      blockers: parseBlockedBy(blockedBy) ?? [],
      doNextAt: doNextAt?.getTime() ?? null,
    }));
}

export function readQueuePlaces(app: FastifyInstance): Map<number, QueuePlace> {
  return queueOrder(readOpenQueueTasks(app.db), (taskId, value) =>
    warnInvalidPriority(app, taskId, value),
  );
}

/** `rows` sorted by their places, as a new array. */
export function sortByPlace<T extends { id: number }>(
  rows: readonly T[],
  places: ReadonlyMap<number, QueuePlace>,
): T[] {
  const rank = (row: T) => places.get(row.id)?.rank ?? Number.MAX_SAFE_INTEGER;
  return [...rows].sort((a, b) => rank(a) - rank(b) || a.id - b.id);
}

/** `rows` in claim order, with the database read skipped when there is nothing
 * to sort: both sweeps run every tick. */
export function claimOrderFromDb<T extends { id: number }>(
  app: FastifyInstance,
  rows: readonly T[],
): T[] {
  return rows.length === 0 ? [] : sortByPlace(rows, readQueuePlaces(app));
}
