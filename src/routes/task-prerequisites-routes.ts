import type { FastifyInstance } from "fastify";
import { listTaskPrerequisites } from "../services/task-prerequisites.js";

// #4218 — read by the claim dialog. Not gated on Task Master: it claims nothing.
export function registerTaskPrerequisiteRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/tasks/:id/prerequisites", async (request, reply) => {
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const list = await listTaskPrerequisites(app, taskId);
    return list ?? reply.notFound();
  });
}
