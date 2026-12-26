// What Mullion last pushed for a task. A leaf module: task-promote.ts and the
// merge sweep write it, task-late-commits.ts reads it.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";

/**
 * Records a push that went through. A null `headSha` (an agent too old to report
 * it) clears the record: an older commit must not be taken for the pushed one.
 */
export function recordTaskPush(app: FastifyInstance, taskId: number, headSha: string | null): void {
  app.db
    .update(tasks)
    .set({ lastPushedHeadSha: headSha, lastPushedAt: headSha === null ? null : new Date() })
    .where(eq(tasks.id, taskId))
    .run();
}
