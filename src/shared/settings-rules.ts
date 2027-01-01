// What each plain setting accepts, beyond the JS type of its default in
// settings-defaults.ts (#4982). The server checks stored and patched values
// against this table and the settings screens read their limits from it. A
// setting with no entry takes any value of its default's type. Values with a
// parser of their own (models, MCP servers, saved task views, origins, path
// lists) are checked by hand in src/services/settings.ts. No Node-only
// imports: the frontend bundles this file.

import { LOG_LEVELS } from "./constants.js";

// A value outside [min, max] falls back to the default, unless `clamp`. A
// default of -1 means "inherit from the environment" and passes as it is.
interface Range {
  min: number;
  max: number;
  /** Out of range goes to the nearest bound: a big number means "a lot". */
  clamp?: true;
  /** With `clamp`: below this is a mistake, not "a little", and falls back. */
  dangerousBelow?: number;
  /** A fraction falls back to the default. */
  integer?: true;
  /** A fraction is rounded down. */
  floor?: true;
  /** The screen's lower bound, where it is stricter than the server's. */
  uiMin?: number;
}

const ON_OFF = { values: ["inherit", "on", "off"] } as const;
const TRIMMED = { trim: true } as const;

export const SETTING_RULES = {
  layoutMode: { values: ["auto", "phone", "tablet", "desktop"] },
  "terminal.fontSize": { min: 10, max: 20 },
  "terminal.padding": { min: 0, max: 16 },
  "terminal.scrollback": { min: 100, max: 100000 },
  "terminal.reconnect.maxAttempts": { min: 1, max: 20 },
  "notifications.idleThresholdSeconds": { min: 5, max: 120 },
  "diskCleanup.turboMaxAgeDays": { min: 0, max: 365, floor: true },
  "diskCleanup.worktreeArtifactIdleDays": { min: 1, max: 365 },
  // Feeds setInterval, so 0 or a negative must never get through.
  "sessions.reconcileIntervalSeconds": { min: 5, max: 3600 },
  "sessions.staleErrorSeconds": { min: 30, max: 86400 },
  "sessions.staleBusySeconds": { min: 30, max: 86400 },
  "sessions.gitAutoFetchIntervalSeconds": { min: 0, max: 3600 },
  // 0 keeps events for ever; both feed a SQL DELETE.
  "sessions.eventRetentionDays": { min: 0, max: 3650 },
  // Clamped: the default is "no cap", which a too-large number must not mean.
  "sessions.eventRetentionPerSession": { min: 0, max: 100_000, clamp: true },
  // A security backstop with no "0 disables" reading.
  "sessions.maxChildSessionsPerParent": { min: 1, max: 50 },
  "sessions.fanOutQuotaWarnPercent": { min: 0, max: 100 },
  // The floors keep a small value from hammering the GitHub API.
  "github.pollActiveSeconds": { min: 5, max: 3600, clamp: true },
  "github.pollQuietSeconds": { min: 5, max: 3600, clamp: true },
  "github.pollQuietWebhookSeconds": { min: 5, max: 3600, clamp: true },
  "github.pollStaleThresholdSeconds": { min: 30, max: 86400, clamp: true },
  "hosts.staleAfterDays": { min: 0, max: 36500, integer: true },
  "hosts.heartbeatSeconds": { min: 0, max: 3600, clamp: true },
  "browser.enabled": ON_OFF,
  "browser.framerate": { min: 1, max: 30, clamp: true },
  "browser.maxInstances": { min: 1, max: 32, clamp: true },
  "devices.discoveryEnabled": ON_OFF,
  "devices.emulatorHeadless": ON_OFF,
  "server.logLevel": { values: ["inherit", ...LOG_LEVELS] },
  "taskMaster.pacing.maxLoadPerCore": { min: 0.1, max: 100 },
  "taskMaster.pacing.quotaSlowdownPercent": { min: 1, max: 100 },
  "taskMaster.pacing.rateLimitParkThreshold": { min: 1, max: 100 },
  "taskMaster.nitSweep.minItems": { min: 1, max: 100, integer: true },
  "taskMaster.nitSweep.maxAgeDays": { min: 1, max: 365, integer: true },
  "taskMaster.enabled": ON_OFF,
  "taskMaster.skipPermissions": ON_OFF,
  // A stored 0 would refuse every claim for ever, so it inherits instead.
  "taskMaster.maxConcurrent": { min: 1, max: 20, clamp: true, dangerousBelow: 1 },
  "taskMaster.workerStartTimeoutMinutes": { min: 0, max: 10080 },
  "taskMaster.budgetMinutes": { min: 0, max: 10080, clamp: true },
  "taskMaster.progressCommentMinutes": { min: 0, max: 1440, clamp: true },
  "taskMaster.rateLimitGraceMinutes": { min: 0, max: 1440, clamp: true },
  "taskMaster.rateLimitMaxParkHours": { min: 0, max: 168, clamp: true },
  "taskMaster.reviewCiWaitMinutes": { min: 0, max: 240 },
  "taskMaster.maxAutoReturnRounds": { min: 0, max: 100 },
  "taskMaster.maxInReview": { min: 0, max: 100, integer: true },
  "taskMaster.featureBudgetHours": { min: 0, max: 720 },
  "reviewRelay.provider": { values: ["none", "hermes"] },
  "reviewRelay.apiUrl": TRIMMED,
  "reviewRelay.model": TRIMMED,
  "reviewRelay.modelProvider": TRIMMED,
  "reviewRelay.promptRepo": TRIMMED,
  "reviewRelay.promptPath": TRIMMED,
  "reviewRelay.triagePromptRepo": TRIMMED,
  "reviewRelay.triagePromptPath": TRIMMED,
  "reviewRelay.cooldownMinutes": { min: 0, max: 1440 },
  "reviewRelay.reviewerBotLogin": TRIMMED,
  // A check run's name is at most 100 characters.
  "reviewRelay.ledgerName": { trim: true, maxLength: 100 },
  "reviewRelay.reReviewAfterApproval": { values: ["refuse", "allow"] },
  "runway.apiUrl": TRIMMED,
  "runway.pollSeconds": { min: 0, max: 3600, uiMin: 5 },
  "runway.headroomPercent": { min: 0, max: 50, clamp: true },
} as const;

type Rules = typeof SETTING_RULES;
export type RangeSetting = {
  [K in keyof Rules]: Rules[K] extends { min: number } ? K : never;
}[keyof Rules];
type ChoiceSetting = {
  [K in keyof Rules]: Rules[K] extends { values: readonly string[] } ? K : never;
}[keyof Rules];
type Choice<K extends ChoiceSetting> = Rules[K] extends { values: readonly (infer V)[] }
  ? V & string
  : never;

/** One setting's stored value, or `fallback` (its default) when it is unusable. */
export function checkSettingValue(path: keyof Rules, value: unknown, fallback: unknown): unknown {
  const rule: Partial<Range> & { values?: readonly string[]; trim?: true; maxLength?: number } =
    SETTING_RULES[path];
  if (rule.values) return rule.values.includes(value as string) ? value : fallback;
  if (rule.trim) {
    return typeof value === "string" ? value.trim().slice(0, rule.maxLength) : fallback;
  }
  const { min, max } = rule as Range;
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value === fallback) return value;
  if (rule.integer && !Number.isInteger(value)) return fallback;
  if (!rule.clamp && (value < min || value > max)) return fallback;
  if (rule.dangerousBelow !== undefined && value < rule.dangerousBelow) return fallback;
  const bounded = Math.min(max, Math.max(min, value));
  return rule.floor ? Math.floor(bounded) : bounded;
}

/** The `min` and `max` of a number field. */
export function settingRange(path: RangeSetting): { min: number; max: number } {
  const rule: Range = SETTING_RULES[path];
  return { min: rule.uiMin ?? rule.min, max: rule.max };
}

// For a number field's commit: NumberField's min/max are only HTML attributes,
// and an out-of-range value would be repaired by the server to something the
// input does not show. Not for each keystroke: clearing a field reads as 0,
// and snapping that to a lower bound of 1 corrupts what is typed next.
export function clampSetting(path: RangeSetting, value: number): number {
  const { min, max } = settingRange(path);
  const bounded = Math.min(max, Math.max(min, value));
  return "integer" in SETTING_RULES[path] ? Math.round(bounded) : bounded;
}

/** A choice field's options: the allowed values, in order, with their labels. */
export function choiceOptions<K extends ChoiceSetting>(
  path: K,
  labels: Record<Choice<K>, string>,
): { value: Choice<K>; label: string }[] {
  const values = SETTING_RULES[path].values as unknown as readonly Choice<K>[];
  return values.map((value) => ({ value, label: labels[value] }));
}
