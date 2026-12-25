// Issue #4217 — taking a queued task back out of the queue (claimed -> ready).
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { clearDispatchBackoff } from "./task-dispatch.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { recordTaskTransition } from "./task-state.js";
import { nextBoardOrder } from "./task-store.js";
import { recordUndo } from "./task-undo.js";

export type UnclaimTaskOutcome =
  | { ok: true }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "not-queued"; detail: string };

const STARTED: readonly string[] = ["in_progress", "reviewing"];

/**
 * Moves a `claimed` task back to `ready`. The one conditional update also
 * requires `sessionId IS NULL`, and dispatch reserves a task by flipping it out
 * of `claimed` under the same condition, so whichever commits first wins and an
 * unclaim can never leave a `ready` task with a live worker.
 *
 * Only the queue's own state is cleared. A queued retry keeps `resumeQueued`,
 * its branch, its worktree and its resume prompt, so the next claim
 * (enqueueTask) resumes the same work.
 */
export function unclaimTask(
  app: FastifyInstance,
  taskId: number,
  undo?: string,
): UnclaimTaskOutcome {
  const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (!task) return { ok: false, reason: "not-found" };
  const [project] = app.db.select().from(projects).where(eq(projects.id, task.projectId)).all();
  if (!project) return { ok: false, reason: "not-found" };

  const updated = app.db.transaction((tx) =>
    recordUndo(app, tx, undo, [taskId], () =>
      tx
        .update(tasks)
        .set({
          status: "ready",
          // The back of Ready; the board then moves it to where it was dropped.
          boardOrder: nextBoardOrder(tx, "ready"),
          queuedAt: null,
          failureReason: null,
          dispatchHeld: false,
          dispatchFailingSince: null,
          // A queued retry's wait for a host is queue state too; the next claim
          // decides the host again.
          retryHostId: null,
          retryStrandedOnHost: false,
        })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "claimed"), isNull(tasks.sessionId)))
        .run(),
    ),
  );

  if (updated.changes === 0) {
    const [current] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    if (!current) return { ok: false, reason: "not-found" };
    const started =
      STARTED.includes(current.status) ||
      (current.status === "claimed" && current.sessionId !== null);
    return {
      ok: false,
      reason: "not-queued",
      detail: started
        ? "This task has already started"
        : `Task is not queued (status: ${current.status})`,
    };
  }

  clearDispatchBackoff(taskId);
  recordTaskTransition(app, {
    taskId,
    projectId: project.id,
    from: "claimed",
    to: "ready",
    via: "unclaim",
  });
  // Fire-and-forget, like the claim's own sync.
  void syncTaskTransition(app, { ...task, status: "ready" }, project, "unclaimed");
  return { ok: true };
}
