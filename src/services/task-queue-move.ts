// Moves several tasks to the top or bottom of their queue at once (the board's
// batch actions). The queue is one per status, over all projects.
import { asc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import type { TaskMoveResult, TaskMoveTarget } from "../shared/types.js";

const MOVABLE: readonly string[] = ["backlog", "ready", "claimed"];

/**
 * In one transaction: puts the movable tasks at the top or bottom of their own
 * status, keeping their relative order, and renumbers that status.
 */
export function moveTasks(
  app: FastifyInstance,
  taskIds: readonly number[],
  to: TaskMoveTarget,
): TaskMoveResult {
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
      const chosen = queue.filter((t) => wanted.has(t.id));
      const rest = queue.filter((t) => !wanted.has(t.id));
      const order = to === "top" ? [...chosen, ...rest] : [...rest, ...chosen];
      order.forEach((t, index) => {
        if (t.boardOrder === index) return;
        tx.update(tasks).set({ boardOrder: index }).where(eq(tasks.id, t.id)).run();
      });
    }
    return { moved, skipped };
  });
}
