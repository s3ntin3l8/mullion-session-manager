import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { getStoredSettings } from "./settings.js";
import { commandIsOpencode, commandModelCli } from "./hook-adapters/index.js";
import type { AgentCliId } from "../shared/agent-clis.js";
import {
  directiveChoices,
  resolveStepModel,
  type ModelChoice,
  type ModelRole,
  type ModelTarget,
} from "../shared/model-tiers.js";
import {
  isClaudeModelAlias,
  validateCliModel,
  validateOpenCodeModel,
} from "./hook-adapters/shared.js";
import { stripFencedCode } from "./issue-body-directives.js";
import type { UsageRoundReason } from "../shared/api-types/tasks.js";

// Requires at least one "/" with non-whitespace content on both sides of
// the FIRST and LAST segment — not exactly one slash. `GET /api/opencode/models`
// (issue #957's catalog endpoint) returns real ids like
// "openrouter/anthropic/claude-sonnet-4-5" (a routing prefix in front of the
// underlying provider/model pair) — roughly 60% of the live catalog on this
// install has two slashes, not one. Before the settings-tier deepMerge fix
// (same PR), no stored model could ever persist, so this regex was
// dead code for that call site; fixing persistence is what made the
// too-strict pattern actually reachable, so it's fixed here too rather than
// shipping a Models dropdown whose majority of entries silently fail
// validation at spawn time and fall back to "no override".
//
// Issue #1423 (CodeQL, PR #1448) — this used to be the single regex
// `/^\S+\/\S+$/`. `\S` also matches "/", so that pattern has no unique split
// point between its two halves: for input like `"!/".repeat(n)`, the engine
// can divide the string between the two `\S+` groups at every "/" before
// backtracking to try the next one, which is polynomial in `n`. This PR
// (issue #1423) is what first calls `validateModel` directly on a raw,
// caller-supplied `model`/`smallModel` from an HTTP body (`explicitModelError`
// below) rather than only on a value already sourced from settings/task
// state, so CodeQL now flags a genuine attacker-reachable path. Rewritten as
// plain substring search — same semantics (a `/` strictly between the first
// and last character; a `/` immediately at either boundary, e.g. "/foo" or
// "foo/", doesn't count on its own), but linear and non-backtracking.
//
// Issue #1731 — the implementation now lives in hook-adapters/shared.ts as
// `validateOpenCodeModel`, beside its sibling `validateCliModel` (now in
// src/shared/model-tiers.ts). It has to be reachable from hook-adapters/mullion-bundle.ts (which validates a
// project's reviewer agent's `opencode-model:` key), and this module
// imports the adapter graph — so keeping the implementation here would make
// mullion-bundle.ts → task-model-resolve.ts → hook-adapters/index.ts →
// opencode.ts → mullion-bundle.ts a cycle. `validateModel` stays exported
// from here: this is the name the resolution chain and its tests use.
export function validateModel(value: string): boolean {
  return validateOpenCodeModel(value);
}

export { validateCliModel };

/** The model-capable CLI a command launches, or null (a shell, pi, …). */
export function modelCliOf(command: string): AgentCliId | null {
  return commandIsOpencode(command) ? "opencode" : commandModelCli(command);
}

/** `resolveStepModel` on the stored settings, logging what it skips. */
export function resolveModel(
  app: FastifyInstance,
  cli: AgentCliId,
  target: ModelTarget,
  choices: readonly ModelChoice[] = [],
): string | null {
  const { models } = getStoredSettings(app.db);
  return resolveStepModel(models, cli, target, choices, (source, model) => {
    const why =
      target === "background" && cli === "claude-code" && isClaudeModelAlias(model)
        ? "is a model alias, not a full model id (exporting it as ANTHROPIC_DEFAULT_HAIKU_MODEL breaks every haiku-backed feature)"
        : `is not a valid ${cli} model name`;
    app.log.warn({ model, cli }, `[task-model-resolve] ${source} ${why}, falling through`);
  });
}

/** A task's own choice, then its issue's lines for this role. */
export function taskChoices(
  own: string | null | undefined,
  body: string | null,
  role: ModelRole,
): ModelChoice[] {
  return [
    ["task's model", own],
    ...directiveChoices(body === null ? null : stripFencedCode(body), role),
  ];
}

/**
 * Validate an explicit, caller-supplied `model`/`smallModel` value against
 * `command` (issue #1423). Unlike resolveModel above, which warns and falls
 * through to the next choice on a bad value, an explicit value has
 * no "next tier" to fall through to — a session creation request that
 * supplies one is either honored or rejected outright, so this returns an
 * error message instead of `null`.
 *
 * - claude-code/codex/agy commands: `model` must pass `validateCliModel`
 *   (the same charset allowlist `resolveModel` uses). `smallModel` is
 *   meaningless for codex/agy — callers shouldn't be sending it, and there
 *   is nothing to validate it against, so it is always accepted here; the
 *   route drops it before it reaches the session row. For claude-code it
 *   is a real setting (`ANTHROPIC_DEFAULT_HAIKU_MODEL`) and gets the same
 *   `validateCliModel` check as `model`, plus a rejection of model ALIASES
 *   (a full model id is required there — issue #2032).
 * - opencode commands: both `model` and `smallModel` must pass
 *   `validateModel` (the `provider/model` shape) AND `validateCliModel` (the
 *   charset allowlist) — `validateModel` alone doesn't reject a value like
 *   `-x/$(y)`, which is still a shell/argv hazard once it lands in
 *   `OPENCODE_CONFIG_CONTENT`.
 * - Any other command (bash, npm scripts, unmatched custom launchers): no
 *   model concept applies, so this returns `null` — the route drops the
 *   field entirely rather than rejecting the request outright, since a
 *   value here is inert, not malicious.
 *
 * Returns `null` when `value` is acceptable, or a human-readable message
 * suitable for `reply.badRequest` when it isn't.
 */
export function explicitModelError(
  command: string,
  field: "model" | "smallModel",
  value: string,
): string | null {
  const cli = commandModelCli(command);
  if (cli !== null) {
    if (field === "smallModel" && cli !== "claude-code") return null;
    // claude-code's small model is exported as ANTHROPIC_DEFAULT_HAIKU_MODEL,
    // which an alias would point at itself (issue #2032) — reject it outright.
    if (field === "smallModel" && cli === "claude-code" && isClaudeModelAlias(value)) {
      return "smallModel must be a full model id (e.g. claude-haiku-5-5), not an alias like haiku, sonnet or opus";
    }
    return validateCliModel(value)
      ? null
      : `${field} must match the CLI model name format (letters, digits, and . _ : / @ [ ] - only, starting with a letter or digit)`;
  }
  if (commandIsOpencode(command)) {
    if (validateModel(value) && validateCliModel(value)) return null;
    return `${field} must be in "provider/model" format, using only letters, digits, and . _ : / @ [ ] -`;
  }
  return null;
}

/**
 * Why a worker is being spawned for a follow-up round: an auto-return reason,
 * or "rebase" for the auto-rebase worker. Absent for a claim, a human Retry
 * or a Reject.
 */
export type WorkerRoundReason = Exclude<UsageRoundReason, "claim" | "retry">;

/** The rounds that are repairs, not task work. */
const REPAIR_ROUNDS: readonly WorkerRoundReason[] = ["ci", "conflict", "rebase", "pr-comment"];

/**
 * The model a Task Master worker runs under, or `null` when the CLI picks its
 * own. A feature build's orchestrator keeps its step in every round.
 */
export function resolveWorkerModel(
  app: FastifyInstance,
  command: string,
  task: { modelOverride?: string | null; body: string | null; featureMode?: boolean | null },
  reason?: WorkerRoundReason | null,
): string | null {
  const cli = modelCliOf(command);
  if (cli === null) return null;
  const step = task.featureMode
    ? "orchestrator"
    : reason && REPAIR_ROUNDS.includes(reason)
      ? "repair"
      : "task";
  return resolveModel(app, cli, step, taskChoices(task.modelOverride, task.body, "implementer"));
}

/** The small (background) model: only Claude Code and opencode have one. */
export function resolveSmallModel(
  app: FastifyInstance,
  command: string,
  task: { smallModelOverride?: string | null; body: string | null },
): string | null {
  const cli = modelCliOf(command);
  if (cli !== "claude-code" && cli !== "opencode") return null;
  const choices = taskChoices(task.smallModelOverride, task.body, "small");
  return resolveModel(app, cli, "background", choices);
}

/**
 * The `model` / `smallModel` a Task Master worker spawn must carry.
 * `createSessionRecord` does NOT apply the settings itself (only
 * `POST /api/sessions` does), so every worker spawn site has to pass these or
 * the CLI silently falls back to its own default — agy picked "Gemini 4 Argon"
 * for a task configured for hydrogen once a review round re-seeded the worker
 * (the re-seed and rebase spawns passed no model).
 */
export function resolveWorkerSpawnModels(
  app: FastifyInstance,
  command: string,
  task: Pick<typeof tasks.$inferSelect, "modelOverride" | "smallModelOverride" | "body"> & {
    featureMode?: boolean | null;
  },
  reason?: WorkerRoundReason | null,
): { model: string | undefined; smallModel: string | undefined } {
  return {
    model: resolveWorkerModel(app, command, task, reason) ?? undefined,
    smallModel: resolveSmallModel(app, command, task) ?? undefined,
  };
}
