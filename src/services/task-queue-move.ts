// Moves several tasks to the bottom of their queue at once (the board's batch
// action). The queue is one per status, over all projects.
import { asc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { queueOrder } from "../shared/task-queue-order.js";
import type { TaskMoveResult } from "../shared/types.js";
import { readOpenQueueTasks, sortByPlace } from "./task-claim-order.js";

const MOVABLE: readonly string[] = ["backlog", "ready", "claimed"];

/**
 * In one transaction: puts the movable tasks at the bottom of their own status,
 * keeping their relative order. They lose "placed by hand", and in Ready and
 * Claimed that means last within their group (shared/task-queue-order.ts).
 */
export function moveTasks(app: FastifyInstance, taskIds: readonly number[]): TaskMoveResult {
  return app.db.transaction((tx) => {
    const wanted = new Set(taskIds);
    const rows = tx
      .select({ id: tasks.id, status: tasks.status })
      .from(tasks)
      .where(inArray(tasks.id, [...wanted]))
      .all();
    const statusOf = new Map(rows.map((r) => [r.id, r.status]));
    const moved: number[] = [];
    const skipped: TaskMoveResult["skipped"] = [];
    for (const id of wanted) {
      const status = statusOf.get(id);
      if (status === undefined) skipped.push({ taskId: id, reason: "Task not found" });
      else if (!MOVABLE.includes(status)) {
        skipped.push({
          taskId: id,
          reason: `Only Backlog, Ready and Claimed tasks have a queue position (status: ${status})`,
        });
      } else moved.push(id);
    }

    for (const status of new Set(moved.map((id) => statusOf.get(id)!))) {
      const queue = tx
        .select({ id: tasks.id, boardOrder: tasks.boardOrder })
        .from(tasks)
        .where(eq(tasks.status, status))
        .orderBy(asc(tasks.boardOrder), asc(tasks.id))
        .all();
      // Ready and Claimed keep the order they are shown in; Backlog's is boardOrder.
      const shown =
        status === "backlog" ? queue : sortByPlace(queue, queueOrder(readOpenQueueTasks(tx)));
      const chosen = shown.filter((t) => wanted.has(t.id));
      const rest = shown.filter((t) => !wanted.has(t.id));
      [...rest, ...chosen].forEach((t, index) => {
        if (status === "backlog") {
          tx.update(tasks).set({ boardOrder: index }).where(eq(tasks.id, t.id)).run();
        } else if (wanted.has(t.id)) {
          tx.update(tasks)
            .set({ boardOrder: index, placedByHand: false })
            .where(eq(tasks.id, t.id))
            .run();
        }
      });
      if (status !== "backlog") keepChosenLast(tx, rest, wanted);
    }
    return { moved, skipped };
  });
}

/**
 * An automatic position still sorts by what a task unblocks. Where that leaves a
 * moved card above an unmoved one of its group, the unmoved ones are placed by
 * hand, in the order they were shown in.
 */
function keepChosenLast(
  tx: Pick<FastifyInstance["db"], "select" | "update">,
  rest: readonly { id: number }[],
  chosen: ReadonlySet<number>,
): void {
  const open = readOpenQueueTasks(tx);
  const places = queueOrder(open);
  const passed = new Set<string>();
  const behind = new Set<string>();
  for (const { id } of sortByPlace(open, places)) {
    const { priority, doNextFor } = places.get(id)!;
    if (doNextFor !== null) continue;
    if (chosen.has(id)) passed.add(priority);
    else if (passed.has(priority) && rest.some((t) => t.id === id)) behind.add(priority);
  }
  let index = 0;
  for (const { id } of rest) {
    const place = places.get(id);
    if (!place || place.doNextFor !== null || !behind.has(place.priority)) continue;
    tx.update(tasks).set({ boardOrder: index++, placedByHand: true }).where(eq(tasks.id, id)).run();
  }
}
