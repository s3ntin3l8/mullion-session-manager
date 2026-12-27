// `taskMaster.roundModels` (#4165): the model a worker runs on for one kind of
// follow-up round, per agent. Shared by both workspaces, so the backend merge
// and the frontend's optimistic one cannot drift apart.

import { isPlainObject } from "./is-plain-object.js";

/** The rounds that can have their own model. A review-feedback round cannot.
 * `feature` is every round of a feature build's orchestrator. */
export const ROUND_MODEL_REASONS = [
  "feature",
  "suggestions",
  "ci",
  "conflict",
  "rebase",
  "pr-comment",
] as const;
export type RoundModelReason = (typeof ROUND_MODEL_REASONS)[number];

/** `{ suggestions: { claude: "sonnet" } }` — agent names, not CLI ids. */
export type RoundModels = Partial<Record<RoundModelReason, Record<string, string>>>;

const AGENTS = ["claude", "codex", "opencode", "agy", "mcode"];

/** Keeps known reasons and agents with a non-blank value; drops everything else. */
export function sanitizeRoundModels(value: unknown): RoundModels {
  const out: RoundModels = {};
  if (!isPlainObject(value)) return out;
  for (const reason of ROUND_MODEL_REASONS) {
    const byAgent = value[reason];
    if (!isPlainObject(byAgent)) continue;
    const clean: Record<string, string> = {};
    for (const agent of AGENTS) {
      const model = byAgent[agent];
      if (typeof model === "string" && model.trim() !== "") clean[agent] = model.trim();
    }
    if (Object.keys(clean).length > 0) out[reason] = clean;
  }
  return out;
}

/** How many rounds have their own model for `agent`. */
export function countRoundModels(roundModels: RoundModels, agent: string): number {
  return ROUND_MODEL_REASONS.filter((reason) => Boolean(roundModels[reason]?.[agent])).length;
}

/**
 * The map's keys are data, so a merge that only carries the base object's keys
 * would drop every entry: a patch carrying `taskMaster.roundModels` replaces
 * the WHOLE map (the same rule as `mcpServers`).
 */
export function withWholeRoundModels<T>(merged: T, patch: unknown): T {
  const taskMaster = isPlainObject(patch) ? patch.taskMaster : undefined;
  const map = isPlainObject(taskMaster) ? taskMaster.roundModels : undefined;
  if (!isPlainObject(map)) return merged;
  const current = (merged as { taskMaster?: unknown }).taskMaster;
  if (!isPlainObject(current)) return merged;
  return { ...merged, taskMaster: { ...current, roundModels: { ...map } } };
}
