// #4952 — `tasks.providerSwitch`: why a task runs on another provider than its
// own, and the usage limits its row moved on from. Read by both workspaces.

import { AGENT_CLIS } from "./agent-clis.js";
import { isPlainObject } from "./is-plain-object.js";
import { TIER_LABELS, type ModelTier } from "./model-tiers.js";

/** Why one start runs on another provider than the task's own. */
export interface ProviderChange {
  from: string;
  to: string;
  /** "limit": `from` is out. "tier": `from` has no model for the tier. */
  cause: "limit" | "tier";
  /** When `from` is back (ISO), null when unknown or for "tier". */
  until: string | null;
  tier: ModelTier;
}

export interface ProviderSwitch {
  change: ProviderChange | null;
  /** Per provider: a usage limit whose reset was still ahead when the row moved on. */
  outs: Record<string, { until: string; since: string | null }>;
}

export function parseProviderSwitch(raw: string | null | undefined): ProviderSwitch {
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  const value = isPlainObject(parsed) ? (parsed as Partial<ProviderSwitch>) : {};
  return { change: value.change ?? null, outs: value.outs ?? {} };
}

const providerName = (bin: string): string =>
  bin === "claude" ? "Claude" : (AGENT_CLIS.find((cli) => cli.bin === bin)?.label ?? bin);

/** "Codex, because Claude is out until 18:00". `time` formats the reset. */
export function providerChangeText(change: ProviderChange, time: (iso: string) => string): string {
  const from = providerName(change.from);
  const why =
    change.cause === "tier"
      ? `${from} has no ${TIER_LABELS[change.tier]} model`
      : `${from} is out${change.until ? ` until ${time(change.until)}` : ""}`;
  return `${providerName(change.to)}, because ${why}`;
}
