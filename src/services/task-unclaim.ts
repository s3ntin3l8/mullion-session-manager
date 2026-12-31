// Issue #4217 — unclaim: taking the "started by a person" mark off a `ready` task.
import { and, eq, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { clearDispatchBackoff } from "./task-dispatch.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { broadcastTaskEvent } from "./task-events.js";
import { recordUndo } from "./task-undo.js";

export type UnclaimTaskOutcome =
  | { ok: true }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "not-queued"; detail: string };

const STARTED: readonly string[] = ["in_progress", "reviewing"];

/**
 * Removes the mark. The conditional update also requires `ready`, and a start
 * reserves by flipping the row out of `ready` after re-reading the mark, so
 * whichever commits first wins.
 *
 * Only the queue's own state is cleared: the branch, worktree and resume prompt
 * stay. A task that continues earlier work, or that auto-claim takes, is still
 * queued afterwards.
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
          queuedAt: null,
          failureReason: null,
          dispatchHeld: false,
          dispatchFailingSince: null,
          // A queued retry's wait for a host is queue state too.
          retryHostId: null,
          retryStrandedOnHost: false,
        })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "ready"), isNotNull(tasks.queuedAt)))
        .run(),
    ),
  );

  if (updated.changes === 0) {
    return {
      ok: false,
      reason: "not-queued",
      detail: STARTED.includes(task.status)
        ? "This task has already started"
        : `Task is not queued (status: ${task.status})`,
    };
  }

  clearDispatchBackoff(taskId);
  broadcastTaskEvent({ taskId, projectId: project.id, kind: "queue", ts: Date.now() });
  // Fire-and-forget: drops the label an earlier worker left.
  if (task.resumeQueued) void syncTaskTransition(app, task, project, "unclaimed");
  return { ok: true };
}
