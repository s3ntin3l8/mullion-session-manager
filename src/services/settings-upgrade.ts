// One-time upgrade of a stored settings blob from its old shapes, run at start-up
// after the migrations and before anything reads the settings. Primary only.

import { eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { getDb } from "../db/client.js";
import { settings as settingsTable } from "../db/schema.js";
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
import { parseBareOrigin } from "../shared/pairing-link.js";
import { checkSettingValue } from "../shared/settings-rules.js";
import { cleanEmulatorGpu } from "./device-defaults.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { readHostSettings, writeHostSettings } from "./host-settings.js";
import { parseProjectsRootsEnv } from "./project-config.js";
import { claudeTaskModelAlias } from "./hook-adapters/delegation.js";
import { SETTINGS_ROW_ID } from "./settings-types.js";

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

function convertModelSettings(stored: unknown, dropped: (what: string) => void): ModelSettings {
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

/** The blob with every old shape converted and the keys only they used removed. */
function upgradeSettings(
  stored: Record<string, unknown>,
  dropped: (what: string) => void,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...stored };
  // Settings from before the tiers and steps (#4948).
  if (!isPlainObject(next.models)) next.models = convertModelSettings(stored, dropped);
  for (const { id } of AGENT_CLIS) delete next[id === "opencode" ? id : modelSettingsKey(id)];
  if (isPlainObject(next.taskMaster)) {
    // A `defaultAgent` (before #4952) becomes the only provider.
    const { defaultAgent, roundModels: _, ...taskMaster } = next.taskMaster;
    if (taskMaster.providers === undefined && typeof defaultAgent === "string") {
      taskMaster.providers = [defaultAgent];
    }
    next.taskMaster = taskMaster;
  }
  // Relay settings saved before `provider` existed were Hermes-only.
  const relay = next.reviewRelay;
  if (isPlainObject(relay) && relay.provider === undefined) {
    if (typeof relay.apiUrl === "string" && relay.apiUrl.trim()) {
      next.reviewRelay = { ...relay, provider: "hermes" };
    }
  }
  // Per host since #4988 (moveHostSettings).
  for (const key of ["browser", "devices", "projectRoots"]) delete next[key];
  return next;
}

/** This machine's row, filled where it has no value yet: with the old setting,
 * unless that said "use the server default", else with the variable. */
function moveHostSettings(
  db: ReturnType<typeof getDb>,
  stored: Record<string, unknown>,
  env: ImportedEnv,
): void {
  const local = readHostSettings({ db }, LOCAL_HOST_ID);
  const { enabled } = object(stored.browser);
  const roots: unknown[] = Array.isArray(stored.projectRoots) ? stored.projectRoots : [];
  const old = roots.filter((root): root is string => typeof root === "string");
  const next = {
    browserEnabled: enabled === "on" || (enabled !== "off" && env.BROWSER_ENABLED),
    emulatorGpu: cleanEmulatorGpu(object(stored.devices).emulatorGpu) ?? env.DEVICE_EMULATOR_GPU,
    projectsRoots: old.length > 0 ? old : parseProjectsRootsEnv(env.PROJECTS_ROOTS),
    ...local,
  };
  if (!isDeepStrictEqual(next, local)) writeHostSettings({ db }, LOCAL_HOST_ID, next);
}

// The settings that were also environment variables until #4986.
const ENV_SETTINGS = [
  ["server.logLevel", "LOG_LEVEL"],
  ["taskMaster.enabled", "MULLION_TASK_MASTER_ENABLED"],
  ["taskMaster.skipPermissions", "MULLION_TASK_SKIP_PERMISSIONS"],
  ["taskMaster.maxConcurrent", "MULLION_TASK_MAX_CONCURRENT"],
  ["taskMaster.budgetMinutes", "MULLION_TASK_BUDGET_MINUTES"],
  ["taskMaster.progressCommentMinutes", "MULLION_TASK_PROGRESS_COMMENT_MINUTES"],
  ["taskMaster.rateLimitGraceMinutes", "MULLION_TASK_RATE_LIMIT_GRACE_MINUTES"],
  ["taskMaster.rateLimitMaxParkHours", "MULLION_TASK_RATE_LIMIT_MAX_PARK_HOURS"],
] as const;

type ImportedEnv = Pick<
  FastifyInstance["config"],
  | (typeof ENV_SETTINGS)[number][1]
  | "MULLION_PUBLIC_URL"
  | "MULLION_TASK_TRUSTED_LOGINS"
  | "BROWSER_ENABLED"
  | "DEVICE_EMULATOR_GPU"
  | "PROJECTS_ROOTS"
>;

/** Fills each setting that says "use the server default" (absent, "inherit", -1
 * or unusable) with its variable. An unset variable has the env schema's default. */
function importEnv(
  settings: Record<string, unknown>,
  env: ImportedEnv,
  warn: (message: string) => void,
): void {
  const server = { ...object(settings.server) };
  const taskMaster = { ...object(settings.taskMaster) };
  const hosts = { ...object(settings.hosts) };
  for (const [path, variable] of ENV_SETTINGS) {
    const [group, key] = path.split(".") as [string, string];
    const target = group === "server" ? server : taskMaster;
    target[key] = checkSettingValue(path, target[key], undefined);
    if (target[key] !== undefined) continue;
    const raw = env[variable];
    const value = typeof raw === "boolean" ? (raw ? "on" : "off") : raw;
    target[key] = checkSettingValue(path, value, undefined);
    if (target[key] !== value) {
      warn(`${variable}=${value} is above the limit of ${path}; stored ${target[key]}`);
    }
  }
  const { publicUrl } = hosts;
  hosts.publicUrl =
    (typeof publicUrl === "string" && parseBareOrigin(publicUrl)) ||
    (parseBareOrigin(env.MULLION_PUBLIC_URL) ?? "");
  // Both lists counted, so both are kept.
  const logins = new Map<string, string>();
  const saved: unknown[] = Array.isArray(taskMaster.trustedLogins) ? taskMaster.trustedLogins : [];
  for (const entry of [...saved, ...env.MULLION_TASK_TRUSTED_LOGINS.split(",")]) {
    const login = typeof entry === "string" ? entry.trim() : "";
    if (login && !logins.has(login.toLowerCase())) logins.set(login.toLowerCase(), login);
  }
  taskMaster.trustedLogins = [...logins.values()];
  Object.assign(settings, { server, taskMaster, hosts });
}

/** Converts the stored row and, once per install, copies the environment into it,
 * in one transaction; on any failure both rows stay as they were. */
export function upgradeStoredSettings(
  db: ReturnType<typeof getDb>,
  log: Pick<FastifyBaseLogger, "warn" | "error">,
  env: ImportedEnv,
): void {
  try {
    const [row] = db
      .select()
      .from(settingsTable)
      .where(eq(settingsTable.id, SETTINGS_ROW_ID))
      .all();
    const stored = object(row ? JSON.parse(row.data) : {});
    const warnings: string[] = [];
    const next = upgradeSettings(stored, (what) =>
      warnings.push(`converting to model tiers dropped ${what}`),
    );
    if (!row?.envImportedAt) importEnv(next, env, (message) => warnings.push(message));
    db.transaction(() => {
      moveHostSettings(db, stored, env);
      if (row?.envImportedAt && isDeepStrictEqual(next, stored)) return;
      const values = {
        data: JSON.stringify(next),
        envImportedAt: row?.envImportedAt ?? new Date(),
        updatedAt: new Date(),
      };
      db.insert(settingsTable)
        .values({ id: SETTINGS_ROW_ID, ...values })
        .onConflictDoUpdate({ target: settingsTable.id, set: values })
        .run();
    });
    for (const message of warnings) log.warn(`[settings] ${message}`);
  } catch (err) {
    // The error's message can quote the stored JSON, so only its name is logged.
    log.error(
      `[settings] could not upgrade the stored settings (${(err as Error).name}); left unchanged`,
    );
  }
}
