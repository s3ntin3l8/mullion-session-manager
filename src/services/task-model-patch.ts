import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import { KNOWN_AGENTS } from "./agent-detect.js";
import { commandIsOpencode, commandModelCli } from "./hook-adapters/index.js";
import {
  resolveAgentCommand,
  resolveReviewAgentCommand,
  workerAgentPinned,
} from "./task-agent-resolve.js";
import { tierOf } from "../shared/model-tiers.js";
import { explicitModelError } from "./task-model-resolve.js";

export interface TaskModelPatchBody {
  agent?: string | null;
  reviewAgent?: string | null;
  model?: string | null;
  reviewerModel?: string | null;
}

// Issue #2491 — GET/PATCH /api/tasks wire shape for the task-level choices.
// `model` in a PATCH is stored as `modelOverride`; the GET row carries the
// stored column name, because `model` there is the value RESOLVED at claim time.
export const TASK_MODEL_COLUMNS = {
  modelOverride: tasks.modelOverride,
  reviewerModel: tasks.reviewerModel,
};
export const TASK_MODEL_SCHEMA_PROPS = {
  model: { type: ["string", "null"], maxLength: 200 },
  reviewerModel: { type: ["string", "null"], maxLength: 200 },
};
export function hasModelFields(body: TaskModelPatchBody): boolean {
  return body.model !== undefined || body.reviewerModel !== undefined;
}

// Issue #2491 — the model "family" a task-level model choice is bound to: the
// CLI adapter (claude-code / codex / agy / mcode) or opencode; null for a
// command with no model concept (a shell, pi).
export function modelFamily(command: string): string | null {
  return commandModelCli(command) ?? (commandIsOpencode(command) ? "opencode" : null);
}

// Issue #2491 — validate the task-level model fields of a PATCH against the
// EFFECTIVE agents (the PATCHed value, else the stored one, then the usual
// resolution), and drop a stored choice the new agent can no longer take.
// A choice is bound to an agent FAMILY (claude-code / codex / agy / mcode /
// opencode): `validateCliModel` is only a charset check, so it cannot tell
// an opencode `provider/model` from a codex model name — a family change
// clears an exact name instead of revalidating it. A tier fits every CLI.
export function resolveTaskModelPatch(
  app: FastifyInstance,
  existing: typeof tasks.$inferSelect,
  project: { defaultAgent: string | null; defaultReviewAgent: string | null } | null,
  body: TaskModelPatchBody,
): { patch: Partial<typeof tasks.$inferInsert> } | { error: string } {
  const workerFor = (taskAgent: string | null) =>
    resolveAgentCommand(app, {
      taskAgent,
      issueBody: existing.body,
      projectDefaultAgent: project?.defaultAgent ?? null,
    });
  const reviewerFor = (taskReviewAgent: string | null) =>
    resolveReviewAgentCommand(app, {
      taskReviewAgent,
      issueBody: existing.body,
      projectDefaultReviewAgent: project?.defaultReviewAgent ?? null,
    });
  const oldWorker = workerFor(existing.agent);
  const effectiveAgent = body.agent !== undefined ? body.agent : existing.agent;
  const newWorker = workerFor(effectiveAgent);
  const oldReviewer = reviewerFor(existing.reviewAgent);
  const effectiveReviewAgent =
    body.reviewAgent !== undefined ? body.reviewAgent : existing.reviewAgent;
  const newReviewer = reviewerFor(effectiveReviewAgent);

  const patch: Partial<typeof tasks.$inferInsert> = {};
  const settle = (
    column: "modelOverride" | "reviewerModel",
    given: string | null | undefined,
    stored: string | null,
    oldCommand: string | null,
    newCommand: string | null,
    label: string,
  ): string | null => {
    if (given !== undefined) {
      if (given === null || given === "") {
        patch[column] = null;
        return null;
      }
      if (newCommand === null || modelFamily(newCommand) === null) {
        return `${label} cannot be set: the ${column === "reviewerModel" ? "review agent" : "agent"} has no model selection`;
      }
      const tier = tierOf(given);
      const error = tier ? null : explicitModelError(newCommand, "model", given);
      if (error) return error;
      patch[column] = tier ?? given;
      // A tier follows the agent, so it pins none.
      if (tier) return null;
      // The choice was validated against the agent that will run (body /
      // project / install tier when the column is unset). Pin that agent into
      // the column so a later drift of those tiers cannot silently drop the
      // choice on retry (`workerAgentPinned`). The reviewer model pins
      // `reviewAgent` the same way.
      if (column === "reviewerModel") {
        if (!(KNOWN_AGENTS as readonly string[]).includes(effectiveReviewAgent ?? "")) {
          patch.reviewAgent = newCommand;
        }
      } else if (!workerAgentPinned(effectiveAgent)) {
        patch.agent = newCommand;
      }
      return null;
    }
    if (stored === null || tierOf(stored)) return null;
    const family = newCommand === null ? null : modelFamily(newCommand);
    const sameFamily =
      oldCommand !== null &&
      newCommand !== null &&
      modelFamily(oldCommand) === family &&
      family !== null;
    if (!sameFamily) patch[column] = null;
    return null;
  };
  const error =
    settle("modelOverride", body.model, existing.modelOverride, oldWorker, newWorker, "model") ??
    settle(
      "reviewerModel",
      body.reviewerModel,
      existing.reviewerModel,
      oldReviewer,
      newReviewer,
      "reviewerModel",
    );
  return error ? { error } : { patch };
}

// Issue #2491 — the task-level model columns a claim/retry-time agent change
// must clear (an opencode `provider/model` does not fit a codex worker).
// Two triggers: an explicit agent/reviewAgent in `opts` (the PATCH route's
// family rule), and a worker family that no longer matches the one the task
// last ran under (`task.agentCommand`) — e.g. the project default agent
// changed between a failure and a bare retry. An unknown project fails open.
// Only agent fields are passed to the resolver, so its `{ error }` arm is
// unreachable here and is treated as "nothing to clear".
export function agentChangeModelClears(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  opts: { agent?: string | null; reviewAgent?: string | null },
): Partial<typeof tasks.$inferInsert> {
  const patch: Partial<typeof tasks.$inferInsert> = {};
  if (opts.agent !== undefined || opts.reviewAgent !== undefined) {
    const resolved = resolveTaskModelPatch(app, task, project, {
      agent: opts.agent,
      reviewAgent: opts.reviewAgent,
    });
    if ("patch" in resolved) Object.assign(patch, resolved.patch);
  }
  // Drift only happens when no explicit agent pins the worker: a pinned agent
  // means the stored override was validated against it (the PATCH route), so
  // `agentCommand` (the LAST run's worker) being stale must not wipe it.
  const effectiveAgent = opts.agent !== undefined ? opts.agent : task.agent;
  if (
    task.agentCommand !== null &&
    task.modelOverride &&
    !tierOf(task.modelOverride) &&
    !workerAgentPinned(effectiveAgent)
  ) {
    const next = resolveAgentCommand(app, {
      taskAgent: effectiveAgent,
      issueBody: task.body,
      projectDefaultAgent: project.defaultAgent,
    });
    if (modelFamily(next) !== modelFamily(task.agentCommand)) patch.modelOverride = null;
  }
  return patch;
}
