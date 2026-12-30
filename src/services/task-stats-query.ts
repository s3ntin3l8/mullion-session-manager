// Issue #4484 — loads the rows task-stats.ts adds up: a fixed number of
// queries, whatever the number of tasks.
import type { FastifyInstance } from "fastify";
import { and, eq, gte, isNull, type SQL } from "drizzle-orm";
import { sessions, sessionUsage, tasks } from "../db/schema.js";
import type { TaskStats } from "../shared/api-types/task-stats.js";
import {
  computeTaskStats,
  statsCutoff,
  type StatsSessionRow,
  type StatsTaskRow,
} from "./task-stats.js";

export function getTaskStats(
  app: FastifyInstance,
  opts: { days: number; timeZone: string; projectId?: number; now?: Date },
): TaskStats {
  const now = opts.now ?? new Date();
  const wanted: SQL[] = [gte(tasks.mergedAt, statsCutoff(now, opts.days))];
  if (opts.projectId !== undefined) wanted.push(eq(tasks.projectId, opts.projectId));

  const taskRows = app.db
    .select({
      id: tasks.id,
      queuedAt: tasks.queuedAt,
      reviewingAt: tasks.reviewingAt,
      mergedAt: tasks.mergedAt,
      autoReturnRounds: tasks.autoReturnRounds,
    })
    .from(tasks)
    .where(and(...wanted))
    // The `gte` above already leaves out every unmerged task.
    .all() as StatsTaskRow[];

  const columns = { taskId: tasks.id, startedAt: sessions.createdAt, usage: sessionUsage };
  const own = app.db
    .select(columns)
    .from(tasks)
    .innerJoin(sessions, eq(sessions.taskId, tasks.id))
    .leftJoin(sessionUsage, eq(sessionUsage.sessionId, sessions.id))
    .where(and(...wanted))
    .all();
  // A feature build's part children have no `sessions.taskId`: only their
  // usage row names the task (#4817).
  const partChildren = app.db
    .select(columns)
    .from(tasks)
    .innerJoin(sessionUsage, eq(sessionUsage.taskId, tasks.id))
    .innerJoin(sessions, and(eq(sessions.id, sessionUsage.sessionId), isNull(sessions.taskId)))
    .where(and(...wanted))
    .all();
  const sessionRows: StatsSessionRow[] = [...own, ...partChildren].map(
    ({ taskId, startedAt, usage }) => ({
      taskId,
      startedAt,
      // updatedAt is stamped only by a successful transcript read.
      usage: usage ? { ...usage, read: usage.updatedAt !== null } : null,
    }),
  );

  return computeTaskStats(taskRows, sessionRows, { ...opts, now });
}
