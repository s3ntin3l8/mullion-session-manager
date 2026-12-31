// #4559 — a task's time budget counts only the time in which its worker could
// work. `tasks.budgetUsedMs` grows on every successful live-status check of the
// worker's host, by the time since the previous one (`budgetCheckedAt`), capped
// at two reconcile intervals: time a host was asleep or unreachable, or Mullion
// was down, adds at most that much.

import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { TASK_WORKER_STATUSES } from "./task-replay-since.js";
import { resolveBackend } from "./session-backend.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { isFeaturePaused } from "./task-feature-turn.js";
import { DEFAULT_SETTINGS, getStoredSettings } from "./settings.js";

/** Written with every new `claimedAt`: the new spell has its full budget, and
 * its first check counts from here. */
export function freshBudget(now: Date = new Date()) {
  return { budgetUsedMs: 0, budgetCheckedAt: now };
}

/** Written where `claimedAt` is cleared: nothing is running to count. */
export const CLEARED_BUDGET = { budgetUsedMs: 0, budgetCheckedAt: null };

/** Whether the counted time is past the budget. `0` minutes means no limit. */
export function isBudgetSpent(task: { budgetUsedMs: number }, budgetMinutes: number): boolean {
  return budgetMinutes > 0 && task.budgetUsedMs > budgetMinutes * 60_000;
}

/** The most one check can add: two reconcile intervals. */
function maxCountedGapMs(app: FastifyInstance): number {
  const seconds = getStoredSettings(app.db).sessions.reconcileIntervalSeconds;
  // Same floor as the reconcile timer's (plugins/pty.ts).
  const usable = Number.isFinite(seconds) && seconds >= 1;
  return 2 * 1000 * (usable ? seconds : DEFAULT_SETTINGS.sessions.reconcileIntervalSeconds);
}

/**
 * Records one successful check of this task's host and returns the time used so
 * far. Call it only after the host answered. The row is read and written with no
 * await in between, so two overlapping passes cannot add the same time twice.
 * A row with no earlier check (a task already running at release) only gets its
 * first stamp.
 */
export function countBudgetTime(app: FastifyInstance, taskId: number, now: Date): number {
  const row = app.db
    .select({
      status: tasks.status,
      used: tasks.budgetUsedMs,
      checkedAt: tasks.budgetCheckedAt,
      featureMode: tasks.featureMode,
      featureStopAt: tasks.featureStopAt,
      featureLimitUntil: tasks.featureLimitUntil,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  if (!row) return 0;
  if (!TASK_WORKER_STATUSES.some((status) => status === row.status)) return row.used;
  const elapsed = row.checkedAt === null ? 0 : now.getTime() - row.checkedAt.getTime();
  // A pass that read its clock before the last one wrote adds nothing.
  if (row.checkedAt !== null && elapsed <= 0) return row.used;
  // #4620 — a feature build waiting for a person or a rate limit only moves the
  // stamp, so the wait is not counted once it ends.
  const used = isFeaturePaused(row) ? row.used : row.used + Math.min(elapsed, maxCountedGapMs(app));
  app.db
    .update(tasks)
    .set({ budgetUsedMs: used, budgetCheckedAt: now })
    .where(eq(tasks.id, taskId))
    .run();
  return used;
}

/**
 * The counting on its own, for a timer tick whose reconcile pass does not reach
 * its worker loop: an earlier pass still running, or a sweep before the loop
 * threw. Without it the cap would drop most of a slow pass's real time.
 */
export async function countTaskBudgetTime(app: FastifyInstance): Promise<void> {
  const rows = app.db
    .select()
    .from(tasks)
    .where(inArray(tasks.status, [...TASK_WORKER_STATUSES]))
    .all();
  const byHost = new Map<string, { taskId: number; sessionId: number }[]>();
  for (const task of rows) {
    if (task.sessionId === null) continue;
    const hostId = resolveTaskWorkerHost(app, task);
    const group = byHost.get(hostId) ?? [];
    group.push({ taskId: task.id, sessionId: task.sessionId });
    byHost.set(hostId, group);
  }
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  await Promise.all(
    [...byHost.entries()].map(async ([hostId, hostRows]) => {
      try {
        await resolveBackend(app, hostId).liveStatus(
          hostRows.map((r) => String(r.sessionId)),
          idleThresholdMs,
        );
      } catch (err) {
        app.log.debug({ hostId, err }, "task budget: host unreachable, counting nothing");
        return;
      }
      const now = new Date();
      for (const { taskId } of hostRows) countBudgetTime(app, taskId, now);
    }),
  );
}
