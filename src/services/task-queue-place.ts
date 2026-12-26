// A card's place in its queue, and the "Do next" mark: the board's drop, its
// claim at a position, and the mark's two routes.
import { featureBuildHold } from "./task-feature-hold.js";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { planPlacement, queueOrder, type QueueDropTarget } from "../shared/task-queue-order.js";
import { readOpenQueueTasks, sortByPlace } from "./task-claim-order.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { requestDoNextClaim } from "./task-claim-request.js";
import { broadcastTaskEvent } from "./task-events.js";
import { recordTaskTransition } from "./task-state.js";
import { nextBoardOrder } from "./task-store.js";
import { noteUndoMark, recordUndo } from "./task-undo.js";

type Tx = Pick<FastifyInstance["db"], "select" | "update">;

/**
 * Puts `taskId` next to its neighbour within its status, and marks what that
 * takes as placed by hand. Call inside a transaction. Null when the neighbour
 * has left the column: nothing is written.
 */
export function placeInColumn(
  tx: Tx,
  taskId: number,
  status: string,
  target: QueueDropTarget,
): { notice: string | null } | null {
  const open = readOpenQueueTasks(tx);
  const places = queueOrder(open);
  const column = sortByPlace(
    open.filter((t) => t.status === status),
    places,
  );
  const plan = planPlacement(column, places, taskId, target);
  if (!plan) return null;
  for (const { id, boardOrder } of plan.writes) {
    tx.update(tasks).set({ boardOrder, placedByHand: true }).where(eq(tasks.id, id)).run();
  }
  return { notice: plan.notice };
}

export type QueueActionOutcome =
  | { ok: true; notice: string | null }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "refused"; detail: string };

const refused = (detail: string): QueueActionOutcome => ({ ok: false, reason: "refused", detail });

function broadcastUpdated(taskId: number, projectId: number): void {
  broadcastTaskEvent({ taskId, projectId, kind: "queue", ts: Date.now() });
}

/**
 * A drop on the board: in Ready or among the queued cards. A Backlog task that
 * may move to Ready does so in the same transaction.
 */
export function placeTask(
  app: FastifyInstance,
  taskId: number,
  target: QueueDropTarget,
  undo?: string,
): QueueActionOutcome {
  let moved = false;
  let projectId = 0;
  const run = (tx: Tx): QueueActionOutcome => {
    const [task] = tx.select().from(tasks).where(eq(tasks.id, taskId)).all();
    if (!task) return { ok: false, reason: "not-found" };
    projectId = task.projectId;
    if (task.archivedAt) return refused("Task is archived");
    const fromBacklog = task.status === "backlog";
    if (fromBacklog && (task.proposalState === "proposed" || proposalBlocksRun(task))) {
      return refused("Task was filed by Mullion and needs a human Approve first");
    }
    if (!fromBacklog && task.status !== "ready" && task.status !== "claimed") {
      return refused(`Only Ready and queued tasks have a queue position (status: ${task.status})`);
    }
    const status = fromBacklog ? "ready" : task.status;
    // Asked before anything is written: a refusal must leave no trace.
    const neighbour = target.beforeTaskId ?? target.afterTaskId;
    if (neighbour != null && neighbour !== taskId) {
      const [other] = tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, neighbour), eq(tasks.status, status)))
        .all();
      if (!other) return refused("The card it was dropped next to has left the column");
    }
    if (fromBacklog) {
      tx.update(tasks)
        .set({ status: "ready", boardOrder: nextBoardOrder(tx, "ready") })
        .where(eq(tasks.id, taskId))
        .run();
      moved = true;
    }
    const placed = placeInColumn(tx, taskId, status, target);
    if (!placed) return refused("The card it was dropped next to has left the column");
    return { ok: true, notice: placed.notice };
  };
  const outcome = app.db.transaction((tx) => recordUndo(app, tx, undo, "open", () => run(tx)));
  if (!outcome.ok) return outcome;
  if (moved) {
    recordTaskTransition(app, { taskId, projectId, from: "backlog", to: "ready", via: "place" });
  } else {
    broadcastUpdated(taskId, projectId);
  }
  return outcome;
}

/**
 * Marks a task "Do next". Marking again keeps the first time. A Backlog task
 * that may move to Ready does so.
 */
export function markDoNext(
  app: FastifyInstance,
  taskId: number,
  undo?: string,
): QueueActionOutcome {
  let moved = false;
  let projectId = 0;
  const run = (tx: Tx): QueueActionOutcome => {
    const [task] = tx.select().from(tasks).where(eq(tasks.id, taskId)).all();
    if (!task) return { ok: false, reason: "not-found" };
    projectId = task.projectId;
    if (task.archivedAt) return refused("Task is archived");
    if (task.proposalState === "proposed" || proposalBlocksRun(task)) {
      return refused("Task was filed by Mullion and needs a human Approve first");
    }
    if (task.status !== "backlog" && task.status !== "ready" && task.status !== "claimed") {
      return refused(`Only Backlog, Ready and queued tasks can be next (status: ${task.status})`);
    }
    const featureHeld = featureBuildHold(tx, task);
    if (featureHeld !== null) return refused(featureHeld);
    moved = task.status === "backlog";
    tx.update(tasks)
      .set({
        doNextAt: task.doNextAt ?? new Date(),
        ...(moved ? { status: "ready", boardOrder: nextBoardOrder(tx, "ready") } : {}),
      })
      .where(eq(tasks.id, taskId))
      .run();
    return { ok: true, notice: null };
  };
  const outcome = app.db.transaction((tx) => recordUndo(app, tx, undo, [taskId], () => run(tx)));
  if (!outcome.ok) return outcome;
  noteUndoMark(app, undo, taskId);
  if (moved) {
    recordTaskTransition(app, { taskId, projectId, from: "backlog", to: "ready", via: "do-next" });
  } else {
    broadcastUpdated(taskId, projectId);
  }
  requestDoNextClaim(app);
  return outcome;
}

export function removeDoNext(app: FastifyInstance, taskId: number): QueueActionOutcome {
  const [updated] = app.db
    .update(tasks)
    .set({ doNextAt: null })
    .where(eq(tasks.id, taskId))
    .returning()
    .all();
  if (!updated) return { ok: false, reason: "not-found" };
  broadcastUpdated(taskId, updated.projectId);
  return { ok: true, notice: null };
}
