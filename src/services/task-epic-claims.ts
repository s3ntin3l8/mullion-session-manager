// #4490 — what one claim sweep keeps about "Do next" marks: a marked epic may
// have as many tasks waiting in the queue as there are worker slots, so that it
// does not queue all of them at once, and a claim caused by a mark is part of
// the action that made it (task-undo.ts).
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import type { QueuePlace } from "../shared/task-queue-order.js";
import { isFeatureHeld } from "./task-feature-hold.js";
import { noteMarkedClaim, snapshotTask } from "./task-undo.js";

/** Queued tasks per epic mark they rank with. */
function queuedPerEpic(
  app: FastifyInstance,
  places: ReadonlyMap<number, QueuePlace>,
): Map<string, number> {
  const count = new Map<string, number>();
  if (![...places.values()].some((p) => p.doNextEpic !== null)) return count;
  for (const { id } of app.db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.status, "claimed"), isNull(tasks.archivedAt)))
    .all()) {
    const epic = places.get(id)?.doNextEpic;
    if (epic != null) count.set(epic, (count.get(epic) ?? 0) + 1);
  }
  return count;
}

export function startEpicClaims(
  app: FastifyInstance,
  places: ReadonlyMap<number, QueuePlace>,
  limit: number,
) {
  const waiting = queuedPerEpic(app, places);
  return {
    /**
     * True when the sweep must pass the task over because of its epic: it
     * already has as many tasks waiting as it may, or it is being built as one
     * feature (#4619; enqueueTask would refuse the task and warn).
     */
    full(taskId: number): boolean {
      if (isFeatureHeld(app.db, taskId)) return true;
      const epic = places.get(taskId)?.doNextEpic ?? null;
      return epic !== null && (waiting.get(epic) ?? 0) >= limit;
    },
    /** Call before claiming, and what it returns once the task is queued. */
    claiming(taskId: number): () => void {
      const place = places.get(taskId);
      if (!place || place.doNextFor === null) return () => {};
      const before = snapshotTask(app, taskId);
      return () => {
        const epic = place.doNextEpic;
        if (epic !== null) waiting.set(epic, (waiting.get(epic) ?? 0) + 1);
        if (before) noteMarkedClaim(app, before, place);
      };
    },
  };
}
