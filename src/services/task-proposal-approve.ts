// The one way a proposal becomes approved: the approve-proposal route and the
// nit sweep's `nitSweep.autoApprove` both go through it.
import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { hasManualDirective } from "./issue-body-directives.js";
import { proposalContentSha } from "./task-proposal.js";
import { recordTaskTransition, type TaskStatus } from "./task-state.js";
import { updateTask } from "./task-store.js";

/** Approves a `proposed` backlog task, pinning its current title and body.
 * Null when the task moved under us. The caller checks it is a proposal. */
export function approveProposal(app: FastifyInstance, task: typeof tasks.$inferSelect) {
  const openChildren = (task.subIssueTotal ?? 0) - (task.subIssueCompleted ?? 0) > 0;
  const target: TaskStatus = openChildren || hasManualDirective(task.body) ? "backlog" : "ready";
  const updated = updateTask(
    app,
    task.id,
    {
      proposalState: "approved",
      approvedBodySha: proposalContentSha(task.title, task.body),
      status: target,
    },
    { whenStatus: "backlog" },
  );
  if (!updated) return null;
  if (target !== task.status) {
    recordTaskTransition(app, {
      taskId: task.id,
      projectId: updated.projectId,
      from: "backlog",
      to: target,
      via: "proposal-approved",
    });
  }
  return updated;
}
