// The routes behind the board's batch actions. Neither is gated on Task Master:
// one reads, the other only reorders (like PATCH boardOrder).
import type { FastifyInstance } from "fastify";
import { listPrerequisitesOfTasks } from "../services/task-prerequisites.js";
import { moveTasks } from "../services/task-queue-move.js";
import type { TaskMoveTarget } from "../shared/types.js";

const MAX_PREREQUISITE_IDS = 100;
const MAX_MOVE_IDS = 500;

const prerequisitesSchema = {
  querystring: {
    type: "object",
    required: ["taskIds"],
    additionalProperties: false,
    properties: {
      taskIds: { type: "string", pattern: `^\\d+(,\\d+){0,${MAX_PREREQUISITE_IDS - 1}}$` },
    },
  },
};

const moveSchema = {
  body: {
    type: "object",
    required: ["taskIds", "to"],
    additionalProperties: false,
    properties: {
      taskIds: {
        type: "array",
        minItems: 1,
        maxItems: MAX_MOVE_IDS,
        items: { type: "integer", minimum: 1 },
      },
      to: { type: "string", enum: ["top", "bottom"] },
    },
  },
};

export function registerTaskBatchRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { taskIds: string } }>(
    "/api/tasks/prerequisites",
    { schema: prerequisitesSchema },
    async (request) =>
      listPrerequisitesOfTasks(app, [...new Set(request.query.taskIds.split(",").map(Number))]),
  );

  app.post<{ Body: { taskIds: number[]; to: TaskMoveTarget } }>(
    "/api/tasks/move",
    { schema: moveSchema },
    async (request) => moveTasks(app, request.body.taskIds, request.body.to),
  );
}
