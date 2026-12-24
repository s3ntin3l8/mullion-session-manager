// #4218 — queues the prerequisites a human ticked, in run order, ahead of the
// claim of the task that waits for them (routes/tasks.ts claims that one).
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { listTaskPrerequisites } from "./task-prerequisites.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { enqueueTask } from "./task-claim.js";
import { recordTaskTransition } from "./task-state.js";
import { nextBoardOrder } from "./task-store.js";

export type QueuePrerequisitesOutcome =
  | { ok: true; queued: number }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "not-claimable" | "not-a-prerequisite" | "failed"; detail: string };

function moveToReady(app: FastifyInstance, taskId: number, projectId: number): void {
  const moved = app.db.transaction((tx) =>
    tx
      .update(tasks)
      .set({ status: "ready", boardOrder: nextBoardOrder(tx, "ready") })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, "backlog")))
      .run(),
  );
  if (moved.changes > 0) {
    recordTaskTransition(app, {
      taskId,
      projectId,
      from: "backlog",
      to: "ready",
      via: "claim-prerequisite",
    });
  }
}

export async function queuePrerequisites(
  app: FastifyInstance,
  taskId: number,
  prerequisiteTaskIds: readonly number[],
  opts: { beforeTaskId?: number | null },
): Promise<QueuePrerequisitesOutcome> {
  const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (!task) return { ok: false, reason: "not-found" };
  // The claim of the task itself would be refused: queue nothing for it.
  if (task.status !== "ready" || task.supersededAt !== null || proposalBlocksRun(task)) {
    return {
      ok: false,
      reason: "not-claimable",
      detail: `Task cannot be claimed (status: ${task.status})`,
    };
  }

  const list = await listTaskPrerequisites(app, taskId);
  if (!list) return { ok: false, reason: "not-found" };
  const wanted = new Set(prerequisiteTaskIds);
  for (const id of wanted) {
    const state = list.prerequisites.find((p) => p.taskId === id)?.state;
    if (state !== "queueable" && state !== "backlog" && state !== "underway") {
      return {
        ok: false,
        reason: "not-a-prerequisite",
        detail: `Task ${id} is not a prerequisite of this task that can be queued`,
      };
    }
  }

  let queued = 0;
  for (const entry of list.prerequisites) {
    if (entry.taskId === null || !wanted.has(entry.taskId) || entry.state === "underway") continue;
    const name = entry.issueNumber > 0 ? `#${entry.issueNumber}` : `task ${entry.taskId}`;
    let failure: string | null = null;
    try {
      if (entry.state === "backlog" && entry.projectId !== null) {
        moveToReady(app, entry.taskId, entry.projectId);
      }
      // The same `beforeTaskId` each time keeps the group in list order.
      const outcome = await enqueueTask(app, entry.taskId, {
        auto: false,
        beforeTaskId: opts.beforeTaskId,
      });
      if (!outcome.ok) failure = outcome.detail ?? outcome.reason;
    } catch (err) {
      app.log.error({ err, taskId: entry.taskId }, "[task-prerequisites] queueing threw");
      failure = err instanceof Error ? err.message : String(err);
    }
    if (failure !== null) {
      return {
        ok: false,
        reason: "failed",
        detail: `Could not queue ${name} "${entry.title}": ${failure}. ${queued} prerequisite(s) were queued and stay queued; this task was not claimed.`,
      };
    }
    queued++;
  }
  return { ok: true, queued };
}
