// Settings stored before tiers and steps (#4948), converted to `models` when
// read. Nothing else reads the old keys.

import { AGENT_CLIS, modelSettingsKey, type AgentCliId } from "../shared/agent-clis.js";
import { isPlainObject } from "../shared/is-plain-object.js";
import {
  DEFAULT_CLAUDE_TIERS,
  DEFAULT_MODEL_SETTINGS,
  isClaudeModelAlias,
  isValidModel,
  resolveStepModel,
  type ModelSettings,
  type ModelTier,
} from "../shared/model-tiers.js";
import { claudeTaskModelAlias } from "./hook-adapters/delegation.js";

const logged = new Set<string>();

function dropped(what: string): void {
  if (logged.has(what)) return;
  logged.add(what);
  console.warn(`[settings] converting to model tiers dropped ${what}`);
}

const object = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});

/** The old delegation rule: was this delegate offered to a worker on this model?
 * Unranked names (and a worker on the CLI's own default) were offered. */
function wasOffered(cli: AgentCliId, worker: string | null, delegate: string): boolean {
  if (!worker) return true;
  if (worker.toLowerCase() === delegate.toLowerCase()) return false;
  const rank = (model: string): number => {
    if (cli === "claude-code") {
      const alias = claudeTaskModelAlias(model);
      return alias ? ["haiku", "sonnet", "opus", "fable"].indexOf(alias) : -1;
    }
    if (cli !== "codex") return -1;
    return ["luna", "terra", "sol", "astra"].findIndex((n) => model.toLowerCase().includes(n));
  };
  const [w, d] = [rank(worker), rank(delegate)];
  return w < 0 || d < 0 || d < w;
}

export function convertModelSettings(stored: unknown): ModelSettings {
  const root = object(stored);
  const taskMaster = object(root.taskMaster);
  const rounds = object(taskMaster.roundModels);
  const tiers: ModelSettings["tiers"] = {};
  const steps = { ...DEFAULT_MODEL_SETTINGS.steps };
  // What each review ran on, for the CLIs that say something about reviews.
  const reviews: { cli: AgentCliId; label: string; model: string; weight: number }[] = [];

  for (const { id, bin, label } of AGENT_CLIS) {
    const opencode = id === "opencode";
    const own = object(root[opencode ? id : modelSettingsKey(id)]);
    const read = (value: unknown, what: string): string | null => {
      if (typeof value !== "string" || value === "") return null;
      if (isValidModel(id, value)) return value;
      dropped(`${label}'s ${what} ${value} (not a model name)`);
      return null;
    };
    const implementer = read(
      own[opencode ? "implementerModel" : "defaultModel"],
      "Implementer model",
    );
    const reviewer = read(own.reviewerModel, "Reviewer model");
    const delegate = read(own.delegateModel, "Delegate model");
    let small = read(own[opencode ? "defaultSmallModel" : "smallModel"], "Small model");
    if (small && id === "claude-code") {
      // An alias was ignored as a small model; a full Claude id becomes its alias.
      if (isClaudeModelAlias(small)) {
        dropped(`${label}'s Small model ${small} (an alias, never used)`);
        small = null;
      } else {
        small = /^claude-(haiku|sonnet|opus|fable)/.exec(small)?.[1] ?? small;
      }
    }

    const cells: Partial<Record<ModelTier, string>> = {};
    if (implementer) cells.medium = implementer;
    for (const [reason, byBin] of Object.entries(rounds)) {
      const model = read(object(byBin)[bin], `${reason} round model`);
      if (!model) continue;
      if (reason === "feature") cells.high = model;
      else dropped(`${label}'s ${reason} round model ${model}`);
    }
    if (delegate) {
      // The step is install-wide: one CLI's offered Delegate turns it on for every
      // CLI, including one whose Low cell came from its Small model or the default.
      if (wasOffered(id, implementer, delegate)) {
        cells.low = delegate;
        steps.subagent = "low";
      } else {
        dropped(`${label}'s Delegate model ${delegate} (it was never offered to a worker)`);
      }
    }
    if (small) {
      if (!cells.low) cells.low = small;
      else if (cells.low !== small) dropped(`${label}'s Small model ${small}`);
    }
    if (reviewer && !Object.values(cells).includes(reviewer)) cells.high ??= reviewer;

    const isDefaultReviewer = taskMaster.defaultReviewAgent === bin;
    // opencode's reviewer never fell back to the implementer's model.
    const reviewed = reviewer ?? (isDefaultReviewer && !opencode ? implementer : null);
    if (reviewed) {
      const weight = isDefaultReviewer ? AGENT_CLIS.length : 1;
      reviews.push({ cli: id, label, model: reviewed, weight });
    }
    const all = id === "claude-code" ? { ...DEFAULT_CLAUDE_TIERS, ...cells } : cells;
    if (Object.keys(all).length > 0) tiers[bin] = all;
  }

  // One Reviews step for every CLI: the tier that keeps the most review models,
  // the default review agent's before all others.
  const kept = (tier: ModelTier, review: (typeof reviews)[number]) =>
    resolveStepModel({ tiers, steps: { ...steps, review: tier } }, review.cli, "review") ===
    review.model;
  const score = (tier: ModelTier) =>
    reviews.reduce((sum, review) => sum + (kept(tier, review) ? review.weight : 0), 0);
  steps.review = (["medium", "high", "low", "max"] as const).reduce<ModelTier>(
    (best, tier) => (score(tier) > score(best) ? tier : best),
    "medium",
  );
  for (const review of reviews) {
    if (!kept(steps.review, review)) dropped(`${review.label}'s Reviewer model ${review.model}`);
  }
  return { tiers, steps };
}
