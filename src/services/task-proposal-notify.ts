// #4490 — a proposal with `Priority: high` would go ahead of every project once
// approved, so the operator is told about it rather than left to find it.
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { resolveTaskPriority } from "../shared/task-priority.js";
import { notifyTaskNeedsAttention } from "./push-delivery.js";

/** Once per proposal: when it first appears as high, not on every sighting.
 * `previousBody` is undefined for a new task. */
export function announceHighProposal(
  app: FastifyInstance,
  projectId: number,
  issue: { number: number; body: string | null },
  previousBody: string | null | undefined,
): void {
  if (resolveTaskPriority(issue.body) !== "high") return;
  if (previousBody !== undefined && resolveTaskPriority(previousBody) === "high") return;
  const row = app.db
    .select({ id: tasks.id, proposalState: tasks.proposalState })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issue.number)))
    .get();
  if (row?.proposalState !== "proposed") return;
  void notifyTaskNeedsAttention(
    app,
    row.id,
    `Task #${row.id}: a high priority proposal needs your approval`,
  ).catch((err: unknown) =>
    app.log.warn({ err, taskId: row.id }, "[task-proposal] high priority notification failed"),
  );
}
