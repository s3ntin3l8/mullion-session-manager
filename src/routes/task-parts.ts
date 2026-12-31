// #4621 — the parts of a feature build, over REST. Reached from a session through
// the `tasks.parts*` / `tasks.part_push` control-socket ops, which pin the id to
// the caller's own session: its orchestrator reads and writes the plan, and a
// child pushes the one part it was spawned with. No request names a branch.
import type { FastifyInstance, FastifyReply } from "fastify";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import { pushPart, settleMergedParts } from "../services/task-part-push.js";
import {
  announceParts,
  describePart,
  findFeatureBuild,
  findPartOfChild,
  listTaskParts,
  MAX_TASK_PARTS,
  setTaskParts,
  type PlannedPart,
} from "../services/task-parts.js";
import { noteBuiltSubIssues } from "../services/task-feature-sub-issues.js";
import { resolvePlanModels } from "../services/task-feature-context.js";

/** A list right after a merge should show it; one in a loop must not poll. */
const LIST_CHECK_MS = 15_000;

/** What a child does about a failed push. */
const GUIDANCE: Record<string, string> = {
  "dirty-tree": "Commit your changes (or remove stray files), then call this again.",
  "push-failed":
    "Read the detail. If the remote moved, fetch and merge your branch from origin, then call this again. Otherwise end your turn and report it.",
  "no-worktree": "If you cannot put your worktree back on its branch, end your turn and report it.",
  "workflow-approval-required":
    "Only the operator can approve a change to .github/workflows/, and Mullion pushes once they do. End your turn and report it.",
  "rebase-needed":
    "The default branch changed .github/workflows/. The orchestrator has to merge it into the feature branch; then merge the feature branch into yours and call this again. End your turn and report it.",
  "pr-create-failed": "Call this again once. If it fails again, end your turn and report it.",
};

function checkCaller(app: FastifyInstance, reply: FastifyReply, rawId: string): number | null {
  if (!resolveTaskMasterConfig(app).enabled) {
    reply.forbidden("Task Master is disabled");
    return null;
  }
  const id = Number(rawId);
  if (Number.isInteger(id)) return id;
  reply.badRequest("Invalid session id");
  return null;
}

export async function taskPartsRoutes(app: FastifyInstance) {
  const config = { rateLimit: { max: 60, timeWindow: "1 minute" } };

  function findBuild(reply: FastifyReply, rawId: string) {
    const id = checkCaller(app, reply, rawId);
    if (id === null) return null;
    const task = findFeatureBuild(app.db, id);
    if (task) return task;
    reply.notFound("This session is not the worker session of a feature build in progress.");
    return null;
  }

  app.get<{ Params: { id: string } }>(
    "/api/sessions/:id/task-parts",
    { config },
    async (request, reply) => {
      const task = findBuild(reply, request.params.id);
      if (!task) return reply;
      await settleMergedParts(app, { taskId: task.id, minAgeMs: LIST_CHECK_MS });
      return { taskId: task.id, parts: listTaskParts(app.db, task.id).map(describePart) };
    },
  );

  app.put<{ Params: { id: string }; Body: { parts: PlannedPart[] } }>(
    "/api/sessions/:id/task-parts",
    {
      config,
      schema: {
        body: {
          type: "object",
          required: ["parts"],
          properties: {
            parts: {
              type: "array",
              maxItems: MAX_TASK_PARTS,
              items: {
                type: "object",
                required: ["key", "title"],
                properties: {
                  key: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
                  title: { type: "string", minLength: 1, maxLength: 256 },
                  issueNumber: { type: ["integer", "null"], minimum: 1 },
                  model: { type: ["string", "null"], maxLength: 128 },
                  dropped: { type: "boolean" },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const task = findBuild(reply, request.params.id);
      if (!task) return reply;
      const models = await resolvePlanModels(app, task, request.body.parts);
      if (!models.ok) {
        return models.unread ? reply.badGateway(models.detail) : reply.badRequest(models.detail);
      }
      const before = listTaskParts(app.db, task.id);
      const result = setTaskParts(app, task.id, models.plan);
      if (!result.ok) return reply.conflict(result.detail);
      announceParts(task);
      // Dropping the last unmerged part of a sub-issue can complete it.
      noteBuiltSubIssues(app, task, before);
      return { taskId: task.id, parts: result.parts.map(describePart) };
    },
  );

  app.post<{ Params: { id: string }; Body: { title: string } }>(
    "/api/sessions/:id/task-part-push",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          required: ["title"],
          properties: { title: { type: "string", pattern: "\\S", maxLength: 256 } },
        },
      },
    },
    async (request, reply) => {
      const id = checkCaller(app, reply, request.params.id);
      if (id === null) return reply;
      const found = findPartOfChild(app, id);
      if (!found) {
        return reply.notFound("This session does not build a part of a feature build in progress.");
      }
      const title = request.body.title.replace(/\s+/g, " ").trim();
      const outcome = await pushPart(app, found.part.id, title);
      if (outcome.ok) return outcome;
      const guidance = GUIDANCE[outcome.reason] ?? "End your turn and report the detail.";
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message: outcome.detail ? `${outcome.detail}. ${guidance}` : guidance,
        ok: false,
        reason: outcome.reason,
        guidance,
      });
    },
  );
}
