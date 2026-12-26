// #4631 — an approval is for the head the reviewer saw. The push a worker makes
// through `mullion task push` moves that head, like the late-commits sweep.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { afterPush } from "./task-late-commits.js";
import { hasIngestedCurrentReview } from "./task-review-handle.js";

type TaskRow = typeof tasks.$inferSelect;

/**
 * Call right after a push is recorded, with the row read before it. A push that
 * did not move the recorded head keeps the verdict.
 */
export function clearSupersededVerdict(app: FastifyInstance, before: TaskRow): void {
  const [row] = app.db.select().from(tasks).where(eq(tasks.id, before.id)).all();
  if (row === undefined || row.status !== "reviewing" || !hasIngestedCurrentReview(row)) return;
  if (row.lastPushedHeadSha !== null && row.lastPushedHeadSha === before.lastPushedHeadSha) return;
  afterPush(app, row.id, row.lastPushedHeadSha);
}
