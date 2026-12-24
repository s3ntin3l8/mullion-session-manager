// The one write that takes a task out of "proposed": shared by the human
// Approve route (routes/task-proposals.ts), the follow-up rule
// (task-follow-up.ts) and the nit sweep's `nitSweep.autoApprove`
// (task-nit-sweep.ts). Deliberately not reachable from any agent surface.
import type { FastifyInstance } from "fastify";
import { getTaskById, updateTask } from "./task-store.js";
import { recordTaskTransition, type TaskStatus } from "./task-state.js";
import { proposalContentSha } from "./task-proposal.js";
import { hasManualDirective } from "./issue-body-directives.js";

/** `tasks.approvedVia` / the transition's `via` for the follow-up rule. */
export const AUTO_APPROVED_FOLLOW_UP = "auto-approved-follow-up";
/** The same for the nit sweep's own approval, which no human made either. */
export const AUTO_APPROVED_NIT_SWEEP = "auto-approved-nit-sweep";

/** Returns the updated task row, or null when the task was not (or no longer
 * is) a proposal awaiting approval. */
export function approveProposal(app: FastifyInstance, taskId: number, { via }: { via: string }) {
  const existing = getTaskById(app, taskId);
  if (!existing || existing.proposalState !== "proposed" || existing.status !== "backlog") {
    return null;
  }
  const openChildren = (existing.subIssueTotal ?? 0) - (existing.subIssueCompleted ?? 0) > 0;
  const target: TaskStatus =
    openChildren || hasManualDirective(existing.body) ? "backlog" : "ready";
  const updated = updateTask(
    app,
    taskId,
    {
      proposalState: "approved",
      approvedBodySha: proposalContentSha(existing.title, existing.body),
      approvedVia: via,
      proposalLintFindings: null,
      status: target,
    },
    { whenStatus: "backlog" },
  );
  if (!updated) return null;
  if (target !== existing.status) {
    recordTaskTransition(app, {
      taskId,
      projectId: updated.projectId,
      from: "backlog",
      to: target,
      via,
    });
  }
  return updated;
}
