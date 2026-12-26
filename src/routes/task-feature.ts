// #4620 — what a feature build's orchestrator and the person it waits for can
// say. `task-stop` and `task-done` are reached from the orchestrator's own
// session (the `tasks.stop` / `tasks.done` control-socket ops); `feature-reply`
// is a person's. The reconciler reads what they store (task-feature-worker.ts).

import type { FastifyInstance, FastifyReply } from "fastify";
import { resolveCommitsPastBase } from "../services/commits-past-base.js";
import { resolveHostGitStatus } from "../services/host-git.js";
import { sanitizePromptText } from "../services/hook-adapters/shared.js";
import { resolveTaskWorkerHost } from "../services/session-live-info.js";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import {
  answerFeatureStop,
  hasBusyChildren,
  recordFeatureDone,
  recordFeatureStop,
} from "../services/task-feature-worker.js";
import { promptLiveTaskWorker } from "../services/task-reseed.js";
import { findPushableTaskBySession, getTaskById } from "../services/task-store.js";

const MAX_TEXT = 4_000;

/** The caller's own feature build, or the refusal already sent. */
function findFeatureTask(app: FastifyInstance, reply: FastifyReply, rawSessionId: string) {
  if (!resolveTaskMasterConfig(app).enabled) {
    reply.forbidden("Task Master is disabled");
    return null;
  }
  const sessionId = Number(rawSessionId);
  if (!Number.isInteger(sessionId)) {
    reply.badRequest("Invalid session id");
    return null;
  }
  const task = findPushableTaskBySession(app, sessionId, ["in_progress"]);
  if (!task?.featureMode) {
    reply.notFound(
      "This session is not the worker session of a feature build in progress. " +
        "An ordinary task is finished by ending your turn.",
    );
    return null;
  }
  return task;
}

export async function taskFeatureRoutes(app: FastifyInstance) {
  app.post<{
    Params: { id: string };
    Body: { kind: "plan" | "preview" | "question"; note: string };
  }>(
    "/api/sessions/:id/task-stop",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          required: ["kind", "note"],
          properties: {
            kind: { type: "string", enum: ["plan", "preview", "question"] },
            note: { type: "string", minLength: 1, maxLength: MAX_TEXT },
          },
        },
      },
    },
    async (request, reply) => {
      const task = findFeatureTask(app, reply, request.params.id);
      if (!task) return reply;
      const { kind, note } = request.body;
      await recordFeatureStop(app, task, kind, note);
      return { ok: true, taskId: task.id };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/sessions/:id/task-done",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const task = findFeatureTask(app, reply, request.params.id);
      if (!task) return reply;
      if (await hasBusyChildren(app, task.sessionId!, { countQueuedNews: false })) {
        return reply.conflict(
          "A child session is still in a turn. Wait for it to finish (or kill it), then call this again.",
        );
      }
      const hostId = resolveTaskWorkerHost(app, task);
      if (task.worktreePath) {
        const result = await resolveHostGitStatus(app, hostId, task.worktreePath);
        const status = result.ok ? result.value.status : null;
        if (status && (!status.isClean || status.hasConflicts)) {
          return reply.conflict(
            "The worktree has uncommitted changes. Commit them (or remove stray files), then call this again.",
          );
        }
      }
      // The handoff would fail a build with nothing on its branch.
      if ((await resolveCommitsPastBase(app, task, hostId)).state === "none") {
        return reply.conflict(
          "The feature branch has no commits in this worktree. Pull the merged parts, then call this again.",
        );
      }
      recordFeatureDone(app, task);
      return { ok: true, taskId: task.id };
    },
  );

  // A reply is being typed for these tasks: a second one must not be.
  const replying = new Set<number>();

  app.post<{ Params: { id: string }; Body: { text?: string } | undefined }>(
    "/api/tasks/:id/feature-reply",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: ["object", "null"],
          properties: { text: { type: "string", maxLength: MAX_TEXT } },
        },
      },
    },
    async (request, reply) => {
      if (!resolveTaskMasterConfig(app).enabled) {
        return reply.forbidden("Task Master is disabled");
      }
      const id = Number(request.params.id);
      if (!Number.isInteger(id)) return reply.badRequest("Invalid task id");
      const task = getTaskById(app, id);
      if (!task) return reply.notFound("Task not found");
      if (task.status !== "in_progress" || task.featureStopAt === null) {
        return reply.conflict("This task is not waiting for a reply");
      }
      if (replying.has(id)) return reply.conflict("A reply to this task is already being sent");
      replying.add(id);
      try {
        const text = sanitizePromptText(request.body?.text ?? "").trim() || "Continue";
        const outcome = await promptLiveTaskWorker(app, task, text, "feature reply");
        if (outcome !== "typed") {
          return reply.conflict(
            outcome === "unreachable"
              ? "The orchestrator's host does not answer. Try again once it is back."
              : "The orchestrator cannot be typed into right now. Answer it in its terminal.",
          );
        }
        answerFeatureStop(app, task, new Date());
        return { ok: true };
      } finally {
        replying.delete(id);
      }
    },
  );
}
