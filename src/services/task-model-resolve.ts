import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { getStoredSettings } from "./settings.js";
import { commandIsOpencode, commandModelCli } from "./hook-adapters/index.js";
import {
  isClaudeModelAlias,
  validateClaudeSmallModel,
  validateCliModel,
  validateOpenCodeModel,
} from "./hook-adapters/shared.js";
import { stripFencedCode } from "./issue-body-directives.js";
import type { RoundModels } from "../shared/round-models.js";
import type { UsageRoundReason } from "../shared/api-types/tasks.js";

export type OpenCodeModelRole = "implementer" | "reviewer";

const MODEL_LINE_RE = /^\s*Model:\s*(\S+)\s*$/im;
const REVIEWER_MODEL_LINE_RE = /^\s*Reviewer-Model:\s*(\S+)\s*$/im;
const SMALL_MODEL_LINE_RE = /^\s*SmallModel:\s*(\S+)\s*$/im;

// Requires at least one "/" with non-whitespace content on both sides of
// the FIRST and LAST segment — not exactly one slash. `GET /api/opencode/models`
// (issue #957's catalog endpoint) returns real ids like
// "openrouter/anthropic/claude-sonnet-4-5" (a routing prefix in front of the
// underlying provider/model pair) — roughly 60% of the live catalog on this
// install has two slashes, not one. Before the settings-tier deepMerge fix
// (same PR), no install-wide default could ever persist, so this regex was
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
// `validateOpenCodeModel`, beside its sibling `validateCliModel`. It has to
// be reachable from hook-adapters/mullion-bundle.ts (which validates a
// project's reviewer agent's `opencode-model:` key), and this module
// imports the adapter graph — so keeping the implementation here would make
// mullion-bundle.ts → task-model-resolve.ts → hook-adapters/index.ts →
// opencode.ts → mullion-bundle.ts a cycle. `validateModel` stays exported
// from here: this is the name the resolution chain and its tests use.
export function validateModel(value: string): boolean {
  return validateOpenCodeModel(value);
}

function parseModelDirective(body: string | null): string | null {
  if (body === null) return null;
  const match = MODEL_LINE_RE.exec(stripFencedCode(body));
  return match ? match[1] : null;
}

function parseReviewerModelDirective(body: string | null): string | null {
  if (body === null) return null;
  const match = REVIEWER_MODEL_LINE_RE.exec(stripFencedCode(body));
  return match ? match[1] : null;
}

function parseSmallModelDirective(body: string | null): string | null {
  if (body === null) return null;
  const match = SMALL_MODEL_LINE_RE.exec(stripFencedCode(body));
  return match ? match[1] : null;
}

/**
 * Resolve the opencode model for a session, given its role (implementer or
 * reviewer). Precedence chain (highest to lowest):
 *
 *   1. `taskModel` — explicit model from the task's DB row
 *   2. Issue-body directive — `Model:` for implementers, `Reviewer-Model:`
 *      for reviewers (falls back to `Model:` when no role-specific directive
 *      is present)
 *   3. `roundModel` — this round's `taskMaster.roundModels` entry, if any
 *   4. Install-wide default — `settings.opencode.implementerModel` or
 *      `settings.opencode.reviewerModel` depending on role
 *   5. `null` — no override; let opencode pick via its own priority chain
 */
export function resolveOpenCodeModel(
  app: FastifyInstance,
  opts: {
    taskModel?: string | null;
    issueBody: string | null;
    role?: OpenCodeModelRole;
    roundModel?: string | null;
  },
): string | null {
  const role = opts.role ?? "implementer";

  if (opts.taskModel) {
    if (validateModel(opts.taskModel)) return opts.taskModel;
    app.log.warn(
      { model: opts.taskModel },
      "[task-model-resolve] task's model is malformed (expected provider/model), falling through",
    );
  }

  // Role-specific directive first, then fall back to the generic `Model:`
  const fromIssue =
    role === "reviewer"
      ? (parseReviewerModelDirective(opts.issueBody) ?? parseModelDirective(opts.issueBody))
      : parseModelDirective(opts.issueBody);
  if (fromIssue !== null) {
    if (validateModel(fromIssue)) return fromIssue;
    app.log.warn(
      { model: fromIssue },
      "[task-model-resolve] issue body's Model: line is malformed (expected provider/model), falling through",
    );
  }

  if (opts.roundModel) {
    if (validateModel(opts.roundModel)) return opts.roundModel;
    app.log.warn(
      { model: opts.roundModel },
      "[task-model-resolve] taskMaster.roundModels entry is malformed (expected provider/model), falling through",
    );
  }

  const settings = getStoredSettings(app.db).opencode;
  const globalDefault = role === "reviewer" ? settings.reviewerModel : settings.implementerModel;
  if (globalDefault !== null) {
    if (validateModel(globalDefault)) return globalDefault;
    app.log.warn(
      { model: globalDefault },
      "[task-model-resolve] install-wide default model is malformed, returning null",
    );
  }
  return null;
}

/**
 * Resolve opencode's `small_model` config key (used for lightweight tasks
 * like title generation). Same precedence chain as resolveOpenCodeModel
 * but with `SmallModel:` as the issue-body directive and
 * `settings.opencode.defaultSmallModel` as the install-wide default.
 * Not role-split — small_model is a property of the model itself.
 */
export function resolveOpenCodeSmallModel(
  app: FastifyInstance,
  opts: { taskSmallModel?: string | null; issueBody: string | null },
): string | null {
  if (opts.taskSmallModel) {
    if (validateModel(opts.taskSmallModel)) return opts.taskSmallModel;
    app.log.warn(
      { model: opts.taskSmallModel },
      "[task-model-resolve] task's small_model is malformed (expected provider/model), falling through",
    );
  }

  const fromIssue = parseSmallModelDirective(opts.issueBody);
  if (fromIssue !== null) {
    if (validateModel(fromIssue)) return fromIssue;
    app.log.warn(
      { model: fromIssue },
      "[task-model-resolve] issue body's SmallModel: line is malformed (expected provider/model), falling through",
    );
  }

  const globalDefault = getStoredSettings(app.db).opencode.defaultSmallModel;
  if (globalDefault !== null) {
    if (validateModel(globalDefault)) return globalDefault;
    app.log.warn(
      { model: globalDefault },
      "[task-model-resolve] install-wide defaultSmallModel is malformed, returning null",
    );
  }
  return null;
}

export type CliModelAgent = "claude-code" | "codex" | "agy" | "mcode" | "grok";

export { validateCliModel };

const SETTINGS_KEY = {
  "claude-code": "claudeCode",
  codex: "codex",
  agy: "agy",
  // Issue: mcode support — mcode's model flag is `-m <provider/model>`
  // (verified against mcode 0.6.12's own `--help`), the same shape the
  // other CLI-model agents use, so it takes the same resolver chain.
  mcode: "mcode",
  grok: "grok",
} as const;

/**
 * Resolve the `--model` value for a Claude Code, Codex, or agy session. Same
 * precedence chain as resolveOpenCodeModel: task DB row > issue-body
 * directive (`Model:`; reviewers try `Reviewer-Model:` first) > the round's
 * `taskMaster.roundModels` entry (`roundModel`) > install-wide
 * default (`settings.<cli>.defaultModel`; reviewers try `reviewerModel`
 * first) > `null` (no flag; the CLI picks). An invalid value at any tier is
 * logged and falls through rather than reaching the command line.
 */
export function resolveCliModel(
  app: FastifyInstance,
  agent: CliModelAgent,
  opts: {
    taskModel?: string | null;
    issueBody: string | null;
    role?: OpenCodeModelRole;
    roundModel?: string | null;
  },
): string | null {
  const reviewer = opts.role === "reviewer";
  const stored = getStoredSettings(app.db)[SETTINGS_KEY[agent]];
  const candidates: Array<[string, string | null | undefined]> = [["task's model", opts.taskModel]];
  if (reviewer) {
    candidates.push([
      "issue body's Reviewer-Model: line",
      parseReviewerModelDirective(opts.issueBody),
    ]);
  }
  candidates.push(["issue body's Model: line", parseModelDirective(opts.issueBody)]);
  candidates.push(["taskMaster.roundModels entry", opts.roundModel]);
  if (reviewer) candidates.push(["install-wide reviewer model", stored.reviewerModel]);
  candidates.push(["install-wide default model", stored.defaultModel]);
  for (const [source, value] of candidates) {
    if (!value) continue;
    if (validateCliModel(value)) return value;
    app.log.warn(
      { model: value, agent },
      `[task-model-resolve] ${source} is not a valid ${agent} model name, falling through`,
    );
  }
  return null;
}

/**
 * Resolve the small/fast model for a Claude Code session, which Claude Code
 * reads from `ANTHROPIC_DEFAULT_HAIKU_MODEL` (see the claude-code adapter).
 * Same precedence chain as resolveOpenCodeSmallModel — task row > issue-body
 * `SmallModel:` > `settings.claudeCode.smallModel` > `null` — but values are
 * bare model names checked with `validateCliModel`, not `provider/model`.
 * Codex and agy have no small-model concept wired up, so they get no resolver.
 */
export function resolveClaudeSmallModel(
  app: FastifyInstance,
  opts: { taskSmallModel?: string | null; issueBody: string | null },
): string | null {
  const candidates: Array<[string, string | null | undefined]> = [
    ["task's small_model", opts.taskSmallModel],
    ["issue body's SmallModel: line", parseSmallModelDirective(opts.issueBody)],
    ["install-wide small model", getStoredSettings(app.db).claudeCode.smallModel],
  ];
  for (const [source, value] of candidates) {
    if (!value) continue;
    if (validateClaudeSmallModel(value)) return value;
    // An alias ("haiku") is a valid --model but not a valid small model: the
    // value becomes ANTHROPIC_DEFAULT_HAIKU_MODEL, which the `haiku` alias
    // itself resolves to, so it needs a full model id (issue #2032). A stored
    // alias (the Settings picker used to offer them) is treated as unset.
    app.log.warn(
      { model: value },
      isClaudeModelAlias(value)
        ? `[task-model-resolve] ${source} is a model alias, not a full model id — ignoring it (exporting an alias as ANTHROPIC_DEFAULT_HAIKU_MODEL breaks every haiku-backed feature), falling through`
        : `[task-model-resolve] ${source} is not a valid claude-code model name, falling through`,
    );
  }
  return null;
}

/**
 * Validate an explicit, caller-supplied `model`/`smallModel` value against
 * `command` (issue #1423). Unlike the resolvers above, which warn and fall
 * through to the next precedence tier on a bad value, an explicit value has
 * no "next tier" to fall through to — a session creation request that
 * supplies one is either honored or rejected outright, so this returns an
 * error message instead of `null`.
 *
 * - claude-code/codex/agy commands: `model` must pass `validateCliModel`
 *   (the same charset allowlist `resolveCliModel` uses). `smallModel` is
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

/** The configured `taskMaster.roundModels` entry for this round and command.
 * For a feature build's orchestrator the `feature` entry wins over the round's
 * own, on its first round too. */
export function resolveRoundModel(
  app: FastifyInstance,
  command: string,
  reason: WorkerRoundReason | null | undefined,
  featureMode?: boolean | null,
): string | null {
  const cli = commandModelCli(command);
  const agent = commandIsOpencode(command) ? "opencode" : cli === "claude-code" ? "claude" : cli;
  if (agent === null || (!featureMode && (!reason || reason === "review"))) return null;
  const { roundModels } = getStoredSettings(app.db).taskMaster;
  const feature = featureMode ? roundModels.feature?.[agent] : undefined;
  if (feature) return feature;
  if (!reason || reason === "review") return null;
  // A reason an old row still carries has no entry here.
  return roundModels[reason as keyof RoundModels]?.[agent] ?? null;
}

/**
 * The `model` / `smallModel` a Task Master worker spawn must carry, resolved
 * the way the claim and retry spawns resolve them: task row > issue body >
 * the round's `roundModels` entry (`reason`; model only) > install-wide
 * default. `createSessionRecord` does NOT apply the settings default itself
 * (only `POST /api/sessions` does), so every worker spawn site has to pass
 * these or the CLI silently falls back to its own default — agy picked
 * "Gemini 4 Argon" for a task configured for hydrogen once a review
 * round re-seeded the worker (the re-seed and rebase spawns passed no model).
 */
export function resolveWorkerSpawnModels(
  app: FastifyInstance,
  command: string,
  task: Pick<typeof tasks.$inferSelect, "modelOverride" | "smallModelOverride" | "body"> & {
    featureMode?: boolean | null;
  },
  reason?: WorkerRoundReason | null,
): { model: string | undefined; smallModel: string | undefined } {
  const cli = commandModelCli(command);
  const roundModel = resolveRoundModel(app, command, reason, task.featureMode);
  const model = commandIsOpencode(command)
    ? resolveOpenCodeModel(app, {
        taskModel: task.modelOverride ?? null,
        issueBody: task.body,
        role: "implementer",
        roundModel,
      })
    : cli !== null
      ? resolveCliModel(app, cli, {
          taskModel: task.modelOverride,
          issueBody: task.body,
          roundModel,
        })
      : null;
  const smallModel = commandIsOpencode(command)
    ? resolveOpenCodeSmallModel(app, {
        taskSmallModel: task.smallModelOverride ?? null,
        issueBody: task.body,
      })
    : cli === "claude-code"
      ? resolveClaudeSmallModel(app, {
          taskSmallModel: task.smallModelOverride ?? null,
          issueBody: task.body,
        })
      : null;
  return { model: model ?? undefined, smallModel: smallModel ?? undefined };
}
