// The routes behind the board's batch actions. Neither is gated on Task Master:
// one reads, the others only reorder (like PATCH boardOrder).
import type { FastifyInstance, FastifyReply } from "fastify";
import { listPrerequisitesOfTasks } from "../services/task-prerequisites.js";
import { moveTasks } from "../services/task-queue-move.js";
import {
  markDoNext,
  placeTask,
  removeDoNext,
  type QueueActionOutcome,
} from "../services/task-queue-place.js";
import type { QueueDropTarget } from "../shared/task-queue-order.js";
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
      to: { type: "string", enum: ["bottom"] },
    },
  },
};

const placeSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    maxProperties: 1,
    properties: {
      beforeTaskId: { type: ["integer", "null"] },
      afterTaskId: { type: ["integer", "null"] },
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
    async (request) => moveTasks(app, request.body.taskIds),
  );

  const answer = (reply: FastifyReply, run: (taskId: number) => QueueActionOutcome, id: string) => {
    const taskId = Number(id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const outcome = run(taskId);
    if (outcome.ok) return { notice: outcome.notice };
    return outcome.reason === "not-found" ? reply.notFound() : reply.conflict(outcome.detail);
  };

  app.post<{ Params: { id: string }; Body: QueueDropTarget }>(
    "/api/tasks/:id/place",
    { schema: placeSchema },
    async (request, reply) =>
      answer(reply, (id) => placeTask(app, id, request.body), request.params.id),
  );
  app.post<{ Params: { id: string } }>("/api/tasks/:id/do-next", async (request, reply) =>
    answer(reply, (id) => markDoNext(app, id), request.params.id),
  );
  app.delete<{ Params: { id: string } }>("/api/tasks/:id/do-next", async (request, reply) =>
    answer(reply, (id) => removeDoNext(app, id), request.params.id),
  );
}
