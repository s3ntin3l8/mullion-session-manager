import type { FastifyInstance } from "fastify";
import { getProjectById, getTaskById } from "../services/task-store.js";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import { requestFailedJobsRerun } from "../services/task-ci-manual-rerun.js";

// "Re-run failed jobs" on a task parked for a timed-out or flaky CI check, or held
// from merging by a cancelled one. One
// request per head, never automatic (see requestFailedJobsRerun).
export async function taskCiRerunRoute(app: FastifyInstance) {
  app.post<{ Params: { id: string } }>(
    "/api/tasks/:id/rerun-failed-jobs",
    async (request, reply) => {
      if (!resolveTaskMasterConfig(app).enabled) {
        return reply.forbidden(
          "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
        );
      }
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const task = getTaskById(app, taskId);
      if (!task) return reply.notFound();
      const project = getProjectById(app, task.projectId);
      if (!project) return reply.notFound();
      const result = await requestFailedJobsRerun(app, task, project);
      if (result.ok) return { rerun: true, runs: result.runs };
      return result.status === 409
        ? reply.conflict(result.message)
        : reply.badGateway(result.message);
    },
  );
}
