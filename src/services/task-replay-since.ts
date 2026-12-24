import { eq, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";

/**
 * The earliest turn end a restart replay may apply to a session: the task's
 * claim time, or the review start for a reviewer session. `null` for a session
 * with no claimed, in-progress, or reviewing task.
 */
export function taskReplaySince(app: FastifyInstance, sessionId: string): number | null {
  const sessionNumericId = Number(sessionId);
  if (!Number.isInteger(sessionNumericId)) return null;

  const rows = app.db
    .select()
    .from(tasks)
    .where(or(eq(tasks.sessionId, sessionNumericId), eq(tasks.reviewSessionId, sessionNumericId)))
    .all();
  const task = rows.find(
    (row) => row.status === "claimed" || row.status === "in_progress" || row.status === "reviewing",
  );
  if (!task) return null;
  const since = task.sessionId === sessionNumericId ? task.claimedAt : task.reviewingAt;
  return since?.getTime() ?? null;
}
