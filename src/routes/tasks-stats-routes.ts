import type { FastifyInstance } from "fastify";
import { getTaskStats } from "../services/task-stats-query.js";
import { isTimeZone } from "../services/task-stats.js";

const statsSchema = {
  querystring: {
    type: "object",
    required: ["days"],
    additionalProperties: false,
    properties: {
      days: { type: "integer", enum: [7, 30] },
      projectId: { type: "integer", minimum: 1 },
      timeZone: { type: "string", minLength: 1, maxLength: 64 },
    },
  },
};

// Issue #4484 — GET /api/tasks/stats: throughput, waiting time and tokens over
// the tasks merged in a period, next to the period before.
export function registerTaskStatsRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: { days: number; projectId?: number; timeZone?: string } }>(
    "/api/tasks/stats",
    { schema: statsSchema },
    async (request, reply) => {
      const { days, projectId, timeZone = "UTC" } = request.query;
      if (!isTimeZone(timeZone)) return reply.badRequest("Unknown time zone");
      return getTaskStats(app, { days, projectId, timeZone });
    },
  );
}
