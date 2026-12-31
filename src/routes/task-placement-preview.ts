// `GET /api/tasks/:id/placement-preview` — where this task's worker would run
// if it were claimed right now: the Task Details panel's Host row, before the
// task starts. The same placement the claim runs
// (services/task-placement-preview.ts), as a read: it writes and announces
// nothing. Fetched by the Details panel only, never per board card, so the
// limit matches the project placement preview's.
import type { FastifyInstance } from "fastify";
import { getProjectById, getTaskById } from "../services/task-store.js";
import { previewTaskPlacement } from "../services/task-placement-preview.js";
import { chooseProvider } from "../services/task-provider.js";

export async function taskPlacementPreviewRoute(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>(
    "/api/tasks/:id/placement-preview",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const task = getTaskById(app, taskId);
      if (!task) return reply.notFound();
      const project = getProjectById(app, task.projectId);
      if (!project) return reply.notFound();
      const { command, switched } = chooseProvider(app, task, project);
      return previewTaskPlacement(app, switched ? { ...task, agent: command } : task, project);
    },
  );
}
