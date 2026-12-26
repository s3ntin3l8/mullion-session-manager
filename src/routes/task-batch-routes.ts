// The routes behind the board's batch actions. Only starting a feature build is
// gated on Task Master: it queues work. The rest read or only reorder.
import type { FastifyInstance, FastifyReply } from "fastify";
import { listPrerequisitesOfTasks } from "../services/task-prerequisites.js";
import { moveTasks } from "../services/task-queue-move.js";
import {
  markDoNext,
  placeTask,
  removeDoNext,
  type QueueActionOutcome,
} from "../services/task-queue-place.js";
import { clearDispatchBackoff } from "../services/task-dispatch.js";
import { markEpic, removeEpicMark } from "../services/task-epic-mark.js";
import { startFeatureBuild, stopFeatureBuild } from "../services/task-feature-mode.js";
import type { FeatureModeOutcome } from "../services/task-feature-mode.js";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import { applyUndo, undoTokenOf, type UndoQuery } from "../services/task-undo.js";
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

interface EpicRef {
  repo: string;
  number: number;
}

const epicRefSchema = {
  type: "object",
  required: ["repo", "number"],
  additionalProperties: false,
  properties: {
    repo: { type: "string", pattern: "^[^/#\\s]+/[^/#\\s]+$", maxLength: 200 },
    number: { type: "integer", minimum: 1 },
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

  app.post<{ Body: { taskIds: number[]; to: TaskMoveTarget }; Querystring: UndoQuery }>(
    "/api/tasks/move",
    { schema: moveSchema },
    async (request) => moveTasks(app, request.body.taskIds, undoTokenOf(request.query)),
  );

  const answer = (reply: FastifyReply, run: (taskId: number) => QueueActionOutcome, id: string) => {
    const taskId = Number(id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const outcome = run(taskId);
    if (outcome.ok) return { notice: outcome.notice };
    return outcome.reason === "not-found" ? reply.notFound() : reply.conflict(outcome.detail);
  };

  app.post<{ Params: { id: string }; Body: QueueDropTarget; Querystring: UndoQuery }>(
    "/api/tasks/:id/place",
    { schema: placeSchema },
    async (request, reply) =>
      answer(
        reply,
        (id) => placeTask(app, id, request.body, undoTokenOf(request.query)),
        request.params.id,
      ),
  );
  app.post<{ Params: { id: string }; Querystring: UndoQuery }>(
    "/api/tasks/:id/do-next",
    async (request, reply) =>
      answer(reply, (id) => markDoNext(app, id, undoTokenOf(request.query)), request.params.id),
  );
  app.delete<{ Params: { id: string } }>("/api/tasks/:id/do-next", async (request, reply) =>
    answer(reply, (id) => removeDoNext(app, id), request.params.id),
  );

  app.post<{ Body: EpicRef; Querystring: UndoQuery }>(
    "/api/epic-marks",
    { schema: { body: epicRefSchema } },
    async (request, reply) => {
      const { repo, number } = request.body;
      const outcome = markEpic(app, repo, number, undoTokenOf(request.query));
      if (outcome.ok) return { notice: outcome.notice };
      return outcome.reason === "not-found" ? reply.notFound() : reply.conflict(outcome.detail);
    },
  );
  app.delete<{ Querystring: EpicRef }>(
    "/api/epic-marks",
    { schema: { querystring: epicRefSchema } },
    async (request) => {
      removeEpicMark(app, request.query.repo, request.query.number);
      return { notice: null };
    },
  );

  // #4619 — people only: there is deliberately no control-socket op for this.
  const answerFeature = (reply: FastifyReply, outcome: FeatureModeOutcome) => {
    if (outcome.ok) return { notice: null, taskId: outcome.taskId };
    if (outcome.reason === "not-found") return reply.notFound(outcome.detail);
    if (outcome.reason === "github") return reply.badGateway(outcome.detail);
    return reply.conflict(outcome.detail);
  };
  app.post<{ Body: EpicRef }>(
    "/api/epics/feature-mode",
    { schema: { body: epicRefSchema } },
    async (request, reply) => {
      if (!resolveTaskMasterConfig(app).enabled) {
        return reply.forbidden("Task Master is disabled");
      }
      const { repo, number } = request.body;
      return answerFeature(reply, await startFeatureBuild(app, repo, number));
    },
  );
  app.delete<{ Querystring: EpicRef }>(
    "/api/epics/feature-mode",
    { schema: { querystring: epicRefSchema } },
    async (request, reply) => {
      const { repo, number } = request.query;
      return answerFeature(reply, stopFeatureBuild(app, repo, number));
    },
  );

  app.post<{ Params: { token: string } }>("/api/task-undo/:token", async (request, reply) => {
    const result = applyUndo(app, request.params.token, clearDispatchBackoff);
    return result ?? reply.notFound("This can no longer be undone");
  });
}
