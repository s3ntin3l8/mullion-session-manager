import type { FastifyInstance } from "fastify";
import { getTaskRowById } from "../services/task-store.js";
import { getTaskUsage } from "../services/task-usage.js";

// Issue #4176 — GET /api/tasks/:id/usage: a task's token usage, per session and
// totalled by what spawned each one.
export function registerTaskUsageRoutes(app: FastifyInstance): void {
  app.get<{ Params: { id: string } }>("/api/tasks/:id/usage", async (request, reply) => {
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    if (!getTaskRowById(app, taskId)) return reply.notFound();
    return getTaskUsage(app, taskId);
  });
}
