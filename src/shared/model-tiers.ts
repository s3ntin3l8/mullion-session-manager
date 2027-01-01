// A step has a tier, and a tier has a model per CLI (#4948). Shared by both
// workspaces, so Settings and the task panel name the model a spawn will use.

import { AGENT_CLIS, type AgentCliId } from "./agent-clis.js";
import { isPlainObject } from "./is-plain-object.js";
import { stripFencedCode } from "../services/issue-body-directives.js";

export const MODEL_TIERS = ["max", "high", "medium", "low"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export const TIER_LABELS: Record<ModelTier, string> = {
  max: "Max",
  high: "High",
  medium: "Medium",
  low: "Low",
};

export interface ModelSteps {
  task: ModelTier;
  orchestrator: ModelTier;
  review: ModelTier;
  repair: ModelTier | "task";
  subagent: ModelTier | "off";
}

/** CLI binary → tier → model name. A missing cell is an empty one. */
export type TierModels = Record<string, Partial<Record<ModelTier, string>>>;

export interface ModelSettings {
  tiers: TierModels;
  steps: ModelSteps;
}

export const DEFAULT_CLAUDE_TIERS = { max: "fable", high: "opus", low: "haiku" } as const;

export const DEFAULT_MODEL_SETTINGS: ModelSettings = {
  tiers: { claude: { ...DEFAULT_CLAUDE_TIERS } },
  steps: {
    task: "medium",
    orchestrator: "high",
    review: "medium",
    repair: "task",
    subagent: "off",
  },
};

export const cliBin = (cli: AgentCliId): string => AGENT_CLIS.find(({ id }) => id === cli)!.bin;

/** The tier a choice names, in any case, or null for an exact model name. */
export function tierOf(value: string | null | undefined): ModelTier | null {
  return MODEL_TIERS.find((t) => t === value?.toLowerCase()) ?? null;
}

// ---- Model names ----

/** The CLIs other than opencode take bare names (`sonnet`, `gpt-5`,
 * `claude-opus-4-5[1m]`). The value ends up in a shell command line, so this is
 * a strict allowlist: no whitespace, quotes, `$`, backticks or leading `-`. */
export const CLI_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;

export function validateCliModel(value: string): boolean {
  return CLI_MODEL_RE.test(value);
}

/** opencode's `provider/model` (possibly multi-slash, optionally `#variant`).
 * A substring search, not a regex: it runs on caller-supplied text (#1423). */
export function validateOpenCodeModel(value: string): boolean {
  if (value.length < 3 || /\s/.test(value)) return false;
  return value.slice(1, -1).includes("/");
}

/**
 * A Claude Code model ALIAS (`haiku`, `opusplan`, `sonnet[1m]`): a bare word.
 * Detected structurally, so a new letter-only alias is caught too; a real id
 * carries a digit or a separator. An alias is fine for `--model` but never for
 * `ANTHROPIC_DEFAULT_HAIKU_MODEL`, which is what the `haiku` alias itself
 * resolves to (#2032).
 */
export function isClaudeModelAlias(value: string): boolean {
  return /^[a-z]+(\[1m\])?$/i.test(value);
}

export function isValidModel(cli: AgentCliId, value: string): boolean {
  return cli === "opencode" ? validateOpenCodeModel(value) : validateCliModel(value);
}

// ---- Resolution ----

/** The tiers an empty cell falls through, towards Medium. */
const FALLBACK: Record<ModelTier, ModelTier[]> = {
  max: ["max", "high", "medium"],
  high: ["high", "medium"],
  medium: ["medium"],
  low: ["low", "medium"],
};

/** The filled tier a cell of `tier` uses, or null for the CLI's own default. */
export function usedTier(
  cells: Partial<Record<ModelTier, string>>,
  tier: ModelTier,
): ModelTier | null {
  return FALLBACK[tier].find((t) => cells[t]) ?? null;
}

/** `medium` is a session nobody chose a step for; `background` is the CLI's
 * small model, which uses the Low cell itself and nothing else. */
export type ModelTarget = keyof ModelSteps | "medium" | "background";

export type ModelChoice = readonly [source: string, value: string | null | undefined];

function targetTiers(steps: ModelSteps, target: ModelTarget): ModelTier[] {
  if (target === "background") return ["low"];
  if (target === "medium") return FALLBACK.medium;
  const tier = target === "repair" && steps.repair === "task" ? steps.task : steps[target];
  return tier === "off" || tier === "task" ? [] : FALLBACK[tier];
}

/**
 * The model for one start: the first valid of `choices` (a task's own choice,
 * then its issue line), else the step's tier. A choice that names a tier uses
 * that tier instead of the step's. `null` = pass nothing. An invalid value is
 * reported and skipped.
 */
export function resolveStepModel(
  models: ModelSettings,
  cli: AgentCliId,
  target: ModelTarget,
  choices: readonly ModelChoice[] = [],
  onInvalid?: (source: string, value: string) => void,
): string | null {
  const fullIdOnly = target === "background" && cli === "claude-code";
  // A tier name is never a model name, so none reaches a CLI.
  const accepts = (value: string) =>
    isValidModel(cli, value) &&
    tierOf(value) === null &&
    !(fullIdOnly && isClaudeModelAlias(value));
  let tiers = targetTiers(models.steps, target);
  for (const [source, value] of choices) {
    if (!value) continue;
    // Before the name check: opencode's wants a `provider/model`.
    const chosen = tierOf(value);
    if (chosen) {
      tiers = FALLBACK[chosen];
      break;
    }
    if (accepts(value)) return value;
    onInvalid?.(source, value);
  }
  const cells = models.tiers[cliBin(cli)] ?? {};
  for (const tier of tiers) {
    const value = cells[tier];
    if (!value) continue;
    if (accepts(value)) return value;
    // An alias in Low is normal; it is just not a small model for Claude Code.
    if (!(fullIdOnly && isClaudeModelAlias(value))) {
      onInvalid?.(`${TIER_LABELS[tier]} tier model`, value);
    }
  }
  return null;
}

/**
 * "High · opus" for a tier, the name alone for an exact model. `ran` is the
 * model a session was seen to run on; the tier is named only while it still
 * means that model. `null` = nothing to show.
 */
export function modelLabel(
  models: ModelSettings,
  cli: AgentCliId,
  target: ModelTarget,
  choices: readonly ModelChoice[] = [],
  ran?: string,
): string | null {
  const model = ran ?? resolveStepModel(models, cli, target, choices);
  const chosen = choices.find(([, value]) => value)?.[1];
  const picked = tierOf(chosen);
  const tier = picked ?? (chosen === model ? null : targetTiers(models.steps, target)[0]);
  if (!tier || resolveStepModel(models, cli, target, [["", tier]]) !== model) return model;
  if (model === null) return picked && TIER_LABELS[picked];
  return `${TIER_LABELS[tier]} · ${model}`;
}

/** The issue body's `Model:` line outside code fences. It counts for the worker only. */
export function modelLineChoice(body: string | null | undefined): ModelChoice {
  const value = !body ? null : /^\s*Model:\s*(\S+)\s*$/im.exec(stripFencedCode(body))?.[1];
  return ["issue body's Model: line", value];
}

// ---- Stored settings ----

export function sanitizeModelSettings(value: unknown): ModelSettings {
  const raw = isPlainObject(value) ? value : {};
  const rawTiers = isPlainObject(raw.tiers) ? raw.tiers : {};
  const rawSteps = isPlainObject(raw.steps) ? raw.steps : {};
  const tiers: TierModels = {};
  for (const { bin } of AGENT_CLIS) {
    const cells = rawTiers[bin];
    if (!isPlainObject(cells)) continue;
    for (const tier of MODEL_TIERS) {
      const model = cells[tier];
      if (typeof model === "string" && model.trim()) (tiers[bin] ??= {})[tier] = model.trim();
    }
  }
  const step = <K extends keyof ModelSteps>(key: K, extra?: ModelSteps[K]): ModelSteps[K] => {
    const stored = rawSteps[key] as ModelSteps[K];
    return (MODEL_TIERS as readonly unknown[]).includes(stored) || (extra && stored === extra)
      ? stored
      : DEFAULT_MODEL_SETTINGS.steps[key];
  };
  return {
    tiers,
    steps: {
      task: step("task"),
      orchestrator: step("orchestrator"),
      review: step("review"),
      repair: step("repair", "task"),
      subagent: step("subagent", "off"),
    },
  };
}

/**
 * The tier map's keys are data, so a merge that only carries the base object's
 * keys would drop entries: a patch carrying `models.tiers` replaces the WHOLE
 * map (the same rule as `mcpServers`), which is also how a cell is emptied.
 */
export function withWholeModelTiers<T>(merged: T, patch: unknown): T {
  const models = isPlainObject(patch) ? patch.models : undefined;
  const map = isPlainObject(models) ? models.tiers : undefined;
  if (!isPlainObject(map)) return merged;
  const current = (merged as { models?: unknown }).models;
  if (!isPlainObject(current)) return merged;
  return { ...merged, models: { ...current, tiers: { ...map } } };
}
