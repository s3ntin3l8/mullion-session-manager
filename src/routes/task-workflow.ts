// The workflow-change approval gate's operator routes (task-workflow-gate.ts):
// reading the held patch, and approving it.
import type { FastifyInstance } from "fastify";
import {
  approveWorkflowChange,
  parseWorkflowChange,
  readWorkflowDiff,
} from "../services/task-workflow-gate.js";
import { getProjectById, getTaskById } from "../services/task-store.js";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import { resetAutoApproveBackoff, resetDraftPrRetryBackoff } from "../services/task-reconciler.js";
import { pushPart, resolveWorkflowHold } from "../services/task-part-push.js";
import { tellOrchestrator } from "../services/task-child-slots.js";
import { answerFeatureStop } from "../services/task-feature-worker.js";

export async function taskWorkflowRoute(app: FastifyInstance) {
  // The patch behind a held workflow change, so the operator can read what they
  // are approving: the held commit is not pushed, so GitHub cannot show it.
  // `sha` must be the held one, so what is shown is what Approve sends.
  app.get<{ Params: { id: string }; Querystring: { sha?: string } }>(
    "/api/tasks/:id/workflow-diff",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const existing = getTaskById(app, taskId);
      if (!existing) return reply.notFound();
      const project = getProjectById(app, existing.projectId);
      if (!project) return reply.notFound("Project not found");

      const { task, hostId } = resolveWorkflowHold(app, existing, project);
      const held = parseWorkflowChange(task.workflowChange);
      if (!held || !task.worktreePath) {
        return reply.conflict("No workflow change is waiting for approval on this task");
      }
      if (held.sha === "" || request.query.sha !== held.sha) {
        return reply.conflict("The branch changed since this view was loaded");
      }
      const diff = await readWorkflowDiff(app, task.worktreePath, hostId, held.sha);
      if (diff === null) {
        return reply.badGateway(
          "Could not read the diff from the task's worktree (for a remote host, check it is reachable and its agent is up to date)",
        );
      }
      return diff;
    },
  );

  // Operator approval for a held workflow-file change (task-workflow-gate.ts).
  // The body's `sha` is the head commit the operator was shown; the service
  // refuses a stale one, so an approval can never cover commits made after the
  // file list was displayed. Browser-authenticated REST only — there is no
  // control-socket op for this, so a hosted agent cannot approve its own
  // workflow edit.
  app.post<{ Params: { id: string }; Body: { sha?: unknown } }>(
    "/api/tasks/:id/approve-workflow-change",
    async (request, reply) => {
      if (!resolveTaskMasterConfig(app).enabled) {
        return reply.forbidden(
          "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
        );
      }
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const sha = request.body?.sha;
      if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
        return reply.badRequest("sha must be the 40-character head commit shown for approval");
      }
      const existing = getTaskById(app, taskId);
      if (!existing) return reply.notFound();
      const project = getProjectById(app, existing.projectId);
      if (!project) return reply.notFound("Project not found");

      const { task, hostId, store, part } = resolveWorkflowHold(app, existing, project);
      const result = await approveWorkflowChange(app, task, hostId, sha, store);
      if (!result.ok) {
        if (result.reason === "nothing-held") {
          return reply.conflict("No workflow change is waiting for approval on this task");
        }
        if (result.reason === "stale") {
          return reply.code(409).send({
            statusCode: 409,
            error: "Conflict",
            message: "The branch changed since this approval was requested — review it again",
            code: "workflow-change-stale",
            change: result.change,
          });
        }
        return reply.badGateway("Could not read the task's head commit on its host");
      }
      // Let the reconciler's retry push right away instead of waiting out its
      // backoff — the operator is watching for this to go through.
      resetAutoApproveBackoff(taskId);
      resetDraftPrRetryBackoff(taskId);
      // #4826 — an orchestrator waiting on this approval hears of it.
      const tell = (text: string) => {
        // Re-read: a stop may have been recorded while the part was pushed.
        const now = getTaskById(app, taskId);
        if (now?.featureMode && now.status === "in_progress" && now.sessionId !== null) {
          // A queued message is no submitted input, so the sweep would keep the stop.
          if (tellOrchestrator(app, now.sessionId, text)) answerFeatureStop(app, now, new Date());
        }
      };
      // #4621 — a part has no reconciler retry: push it for its child now. Not
      // awaited: the orchestrator is told how it went.
      if (part?.prTitle) {
        const approved = `The workflow change of part ${JSON.stringify(part.key)} was approved`;
        void pushPart(app, part.id, part.prTitle)
          .catch((err: unknown) => ({ ok: false as const, reason: String(err), detail: undefined }))
          .then((pushed) => {
            if (pushed.ok)
              return tell(`${approved} and pushed (pull request #${pushed.prNumber}).`);
            app.log.warn({ taskId, pushed }, "task parts: push after approval failed");
            const why = JSON.stringify((pushed.detail ?? pushed.reason).slice(0, 500));
            tell(`${approved}, but the push failed: ${why}`);
          });
      } else if (!part) {
        tell(
          `The workflow change on the feature branch ${JSON.stringify(existing.branchName)} ` +
            "was approved. Push it again with `mullion task push`.",
        );
      }
      return { ok: true, sha: result.sha };
    },
  );

  // Explicit operator dismissal of a held workflow-change card: clears
  // `tasks.workflowChange` without approving the commit or minting any
  // elevated token.
  app.post<{ Params: { id: string } }>(
    "/api/tasks/:id/dismiss-workflow-change",
    async (request, reply) => {
      if (!resolveTaskMasterConfig(app).enabled) {
        return reply.forbidden(
          "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
        );
      }
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const existing = getTaskById(app, taskId);
      if (!existing) return reply.notFound();
      const project = getProjectById(app, existing.projectId);
      if (!project) return reply.notFound("Project not found");
      const { task, store } = resolveWorkflowHold(app, existing, project);
      if (!parseWorkflowChange(task.workflowChange)) {
        return reply.conflict("No workflow change is waiting for approval on this task");
      }
      store.clear();
      return { ok: true };
    },
  );
}
