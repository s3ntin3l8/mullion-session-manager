// Keeps failed repair starts current and releases the auto-approve sweep's
// backoff when a round can be tried again.

import { eq, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { resetAutoApproveBackoff } from "./task-reconciler-shared.js";
import { isHostNotOnline, isReturnCurrent, isReturnDue } from "./task-review-return-record.js";
import { runTaskStep } from "./task-slow-work.js";

/** The attempt time a task's sweep backoff was last cleared for, so a trigger
 * that has gone away is not visited on every tick from then on. */
const released = new WeakMap<FastifyInstance, Map<number, number>>();

export async function processPendingReviewReturns(app: FastifyInstance): Promise<void> {
  const ids = app.db
    .select({ id: tasks.id })
    .from(tasks)
    .where(isNotNull(tasks.pendingReviewReturn))
    .all();
  for (const { id } of ids) {
    await runTaskStep(app, id, "reviewReturns", async () => processOne(app, id));
  }
}

function processOne(app: FastifyInstance, taskId: number): void {
  const task = app.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
  const record = task?.pendingReviewReturn;
  if (!task || !record) return;

  if (!isReturnCurrent(record, task)) {
    app.db
      .update(tasks)
      .set({
        pendingReviewReturn: null,
        ...(task.needsHumanReason === "review-return-failed" ? { needsHumanReason: null } : {}),
      })
      .where(eq(tasks.id, taskId))
      .run();
    return;
  }
  if (record.stopped || !resolveTaskMasterConfig(app).enabled) return;

  const due = isReturnDue(app, record);
  // The heartbeat lags a dropped connection: remember seeing the host down.
  if (!due && !record.awaitingHost && isHostNotOnline(app, record.hostId)) {
    app.db
      .update(tasks)
      .set({ pendingReviewReturn: { ...record, awaitingHost: true } })
      .where(eq(tasks.id, taskId))
      .run();
  }

  if (!due) return;
  const done = released.get(app) ?? new Map<number, number>();
  released.set(app, done);
  if (done.get(taskId) !== record.nextAttemptAt) {
    done.set(taskId, record.nextAttemptAt);
    resetAutoApproveBackoff(taskId);
  }
}
