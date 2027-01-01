// What every plain setting does with an unusable stored value. The rows were
// recorded from the hand-written checks this table replaced (#4982), so they
// state the limits themselves rather than reading src/shared/settings-rules.ts:
// a changed limit must be changed here on purpose.

import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, mergeSettings } from "../../src/services/settings.js";
import { SETTING_RULES } from "../../src/shared/settings-rules.js";

// [setting, min, max, result for each of: min - 1, min, min + 0.5, max - 0.5,
// max, max + 1, 0, -1, -2]
const NUMBERS: [string, number, number, number[]][] = [
  ["terminal.fontSize", 10, 20, [14, 10, 10.5, 19.5, 20, 14, 14, 14, 14]],
  ["terminal.padding", 0, 16, [4, 0, 0.5, 15.5, 16, 4, 0, 4, 4]],
  ["terminal.scrollback", 100, 100000, [5000, 100, 100.5, 99999.5, 100000, 5000, 5000, 5000, 5000]],
  ["terminal.reconnect.maxAttempts", 1, 20, [8, 1, 1.5, 19.5, 20, 8, 8, 8, 8]],
  ["notifications.idleThresholdSeconds", 5, 120, [30, 5, 5.5, 119.5, 120, 30, 30, 30, 30]],
  ["diskCleanup.turboMaxAgeDays", 0, 365, [7, 0, 0, 364, 365, 7, 0, 7, 7]],
  ["diskCleanup.worktreeArtifactIdleDays", 1, 365, [7, 1, 1.5, 364.5, 365, 7, 7, 7, 7]],
  ["sessions.reconcileIntervalSeconds", 5, 3600, [30, 5, 5.5, 3599.5, 3600, 30, 30, 30, 30]],
  [
    "sessions.staleErrorSeconds",
    30,
    86400,
    [1800, 30, 30.5, 86399.5, 86400, 1800, 1800, 1800, 1800],
  ],
  [
    "sessions.staleBusySeconds",
    30,
    86400,
    [7200, 30, 30.5, 86399.5, 86400, 7200, 7200, 7200, 7200],
  ],
  ["sessions.gitAutoFetchIntervalSeconds", 0, 3600, [300, 0, 0.5, 3599.5, 3600, 300, 0, 300, 300]],
  ["sessions.eventRetentionDays", 0, 3650, [30, 0, 0.5, 3649.5, 3650, 30, 0, 30, 30]],
  ["sessions.eventRetentionPerSession", 0, 100000, [0, 0, 0.5, 99999.5, 100000, 100000, 0, 0, 0]],
  ["sessions.maxChildSessionsPerParent", 1, 50, [5, 1, 1.5, 49.5, 50, 5, 5, 5, 5]],
  ["sessions.fanOutQuotaWarnPercent", 0, 100, [70, 0, 0.5, 99.5, 100, 70, 0, 70, 70]],
  ["github.pollActiveSeconds", 5, 3600, [5, 5, 5.5, 3599.5, 3600, 3600, 5, -1, 5]],
  ["github.pollQuietSeconds", 5, 3600, [5, 5, 5.5, 3599.5, 3600, 3600, 5, -1, 5]],
  ["github.pollQuietWebhookSeconds", 5, 3600, [5, 5, 5.5, 3599.5, 3600, 3600, 5, -1, 5]],
  [
    "github.pollStaleThresholdSeconds",
    30,
    86400,
    [30, 30, 30.5, 86399.5, 86400, 86400, 30, -1, 30],
  ],
  ["hosts.staleAfterDays", 0, 36500, [30, 0, 30, 30, 36500, 30, 0, 30, 30]],
  ["hosts.heartbeatSeconds", 0, 3600, [-1, 0, 0.5, 3599.5, 3600, 3600, 0, -1, 0]],
  ["browser.framerate", 1, 30, [1, 1, 1.5, 29.5, 30, 30, 1, -1, 1]],
  ["browser.maxInstances", 1, 32, [1, 1, 1.5, 31.5, 32, 32, 1, -1, 1]],
  ["taskMaster.pacing.maxLoadPerCore", 0.1, 100, [1, 0.1, 0.6, 99.5, 100, 1, 1, 1, 1]],
  ["taskMaster.pacing.quotaSlowdownPercent", 1, 100, [80, 1, 1.5, 99.5, 100, 80, 80, 80, 80]],
  ["taskMaster.pacing.rateLimitParkThreshold", 1, 100, [2, 1, 1.5, 99.5, 100, 2, 2, 2, 2]],
  ["taskMaster.nitSweep.minItems", 1, 100, [10, 1, 10, 10, 100, 10, 10, 10, 10]],
  ["taskMaster.nitSweep.maxAgeDays", 1, 365, [7, 1, 7, 7, 365, 7, 7, 7, 7]],
  ["taskMaster.maxConcurrent", 1, 20, [-1, 1, 1.5, 19.5, 20, 20, -1, -1, -1]],
  ["taskMaster.workerStartTimeoutMinutes", 0, 10080, [10, 0, 0.5, 10079.5, 10080, 10, 0, 10, 10]],
  ["taskMaster.budgetMinutes", 0, 10080, [-1, 0, 0.5, 10079.5, 10080, 10080, 0, -1, 0]],
  ["taskMaster.progressCommentMinutes", 0, 1440, [-1, 0, 0.5, 1439.5, 1440, 1440, 0, -1, 0]],
  ["taskMaster.rateLimitGraceMinutes", 0, 1440, [-1, 0, 0.5, 1439.5, 1440, 1440, 0, -1, 0]],
  ["taskMaster.rateLimitMaxParkHours", 0, 168, [-1, 0, 0.5, 167.5, 168, 168, 0, -1, 0]],
  ["taskMaster.reviewCiWaitMinutes", 0, 240, [15, 0, 0.5, 239.5, 240, 15, 0, 15, 15]],
  ["taskMaster.maxAutoReturnRounds", 0, 100, [10, 0, 0.5, 99.5, 100, 10, 0, 10, 10]],
  ["taskMaster.maxInReview", 0, 100, [0, 0, 0, 0, 100, 0, 0, 0, 0]],
  ["taskMaster.featureBudgetHours", 0, 720, [24, 0, 0.5, 719.5, 720, 24, 0, 24, 24]],
  ["reviewRelay.cooldownMinutes", 0, 1440, [10, 0, 0.5, 1439.5, 1440, 10, 0, 10, 10]],
  ["runway.pollSeconds", 0, 3600, [60, 0, 0.5, 3599.5, 3600, 60, 0, 60, 60]],
  ["runway.headroomPercent", 0, 50, [0, 0, 0.5, 49.5, 50, 50, 0, 0, 0]],
];

// [setting, accepted values], the default first; anything else gives it.
const CHOICES: [string, string[]][] = [
  ["layoutMode", ["auto", "phone", "tablet", "desktop"]],
  ["browser.enabled", ["inherit", "on", "off"]],
  ["devices.discoveryEnabled", ["inherit", "on", "off"]],
  ["devices.emulatorHeadless", ["inherit", "on", "off"]],
  ["server.logLevel", ["inherit", "fatal", "error", "warn", "info", "debug", "trace"]],
  ["taskMaster.enabled", ["inherit", "on", "off"]],
  ["taskMaster.skipPermissions", ["inherit", "on", "off"]],
  ["reviewRelay.provider", ["none", "hermes"]],
  ["reviewRelay.reReviewAfterApproval", ["refuse", "allow"]],
];

// [setting, what "  zz  " is stored as]. Any string at all was accepted before,
// also for the settings a screen offers as a choice.
const STRINGS: [string, string][] = [
  ...[
    "theme",
    "sidebarDensity",
    "terminal.fontFamily",
    "terminal.colorScheme",
    "terminal.cursorStyle",
    "terminal.voice.lang",
    "terminal.voice.hotkey",
    "launchers.defaultShell",
    "launchers.defaultAgent",
    "notifications.soundName",
    "dock.autoDetectDevServer",
    "sessions.namePattern",
    "taskMaster.defaultReviewAgent",
  ].map((path): [string, string] => [path, "  zz  "]),
  ...[
    "reviewRelay.apiUrl",
    "reviewRelay.model",
    "reviewRelay.modelProvider",
    "reviewRelay.promptRepo",
    "reviewRelay.promptPath",
    "reviewRelay.triagePromptRepo",
    "reviewRelay.triagePromptPath",
    "reviewRelay.ledgerName",
    "runway.apiUrl",
  ].map((path): [string, string] => [path, "zz"]),
  ["reviewRelay.reviewerBotLogin", "zz[bot]"],
];

// The booleans that default to true; every other one defaults to false. The
// notification matrix has tests of its own.
const ON_BY_DEFAULT = [
  "terminal.cursorBlink",
  "terminal.copyOnSelect",
  "terminal.clipboardWrite",
  "terminal.reconnect.enabled",
  "terminal.keyCapture.ctrlR",
  "terminal.keyCapture.ctrlL",
  "terminal.voice.enabled",
  "terminal.voice.hotkeyEnabled",
  "balancePanesOnDrop",
  "notifications.channels.browser",
  "dock.dockerServices",
  "sessions.confirmBeforeKill",
  "sessions.injectAgentGuide",
  "sessions.injectProjectBriefing",
  "sessions.injectMullionBundle",
  "sessions.notifyParentOnChildFinish",
  "sessions.confirmDestructiveMcpTools",
  "taskMaster.leanLaunch",
  "taskMaster.avoidFileOverlap",
  "taskMaster.reviewDuringCi",
];

const at = (object: unknown, path: string): unknown =>
  path.split(".").reduce((node, key) => (node as Record<string, unknown>)[key], object);
const stored = (path: string, value: unknown): unknown =>
  at(
    mergeSettings(path.split(".").reduceRight<unknown>((child, key) => ({ [key]: child }), value)),
    path,
  );
const leaves = (node: object, prefix = ""): [string, unknown][] =>
  Object.entries(node).flatMap(([key, value]): [string, unknown][] =>
    value && typeof value === "object" && !Array.isArray(value)
      ? leaves(value, `${prefix}${key}.`)
      : [[prefix + key, value]],
  );
const ofType = (type: string) =>
  leaves(DEFAULT_SETTINGS).filter(([, value]) => typeof value === type);

describe("plain settings with an unusable stored value", () => {
  it("has a row for every number setting and every rule", () => {
    const rows = [...NUMBERS, ...CHOICES, ...STRINGS].map(([path]) => path);
    const required = [...ofType("number").map(([path]) => path), ...Object.keys(SETTING_RULES)];
    expect(required.filter((path) => !rows.includes(path))).toEqual([]);
  });

  it.each(NUMBERS)("%s, %d to %d", (path, min, max, results) => {
    const fallback = at(DEFAULT_SETTINGS, path);
    const probes = [min - 1, min, min + 0.5, max - 0.5, max, max + 1, 0, -1, -2];
    expect(probes.map((value) => stored(path, value))).toEqual(results);
    for (const wrong of [undefined, null, "12", true, [], {}, Number.NaN, Infinity]) {
      expect(stored(path, wrong)).toBe(fallback);
    }
  });

  it.each(CHOICES)("%s takes only its own values", (path, values) => {
    expect(at(DEFAULT_SETTINGS, path)).toBe(values[0]);
    expect(values.map((value) => stored(path, value))).toEqual(values);
    for (const wrong of [undefined, null, "bogus", 1]) {
      expect(stored(path, wrong)).toBe(at(DEFAULT_SETTINGS, path));
    }
  });

  it.each(STRINGS)("%s takes any string", (path, result) => {
    expect(stored(path, "  zz  ")).toBe(result);
    for (const wrong of [undefined, null, 1, true]) {
      expect(stored(path, wrong)).toBe(at(DEFAULT_SETTINGS, path));
    }
  });

  // providerFallback also depends on the provider list.
  it.each(ofType("boolean").filter(([path]) => path !== "taskMaster.providerFallback"))(
    "%s takes only a boolean",
    (path, fallback) => {
      if (!path.startsWith("notifications.notificationMatrix.")) {
        expect(fallback).toBe(ON_BY_DEFAULT.includes(path));
      }
      expect([true, false].map((value) => stored(path, value))).toEqual([true, false]);
      for (const wrong of [undefined, null, "yes", 1]) expect(stored(path, wrong)).toBe(fallback);
    },
  );

  it("cuts a check run name to 100 characters and keeps an empty one", () => {
    expect(stored("reviewRelay.ledgerName", "x".repeat(101))).toBe("x".repeat(100));
    expect(stored("reviewRelay.ledgerName", "")).toBe("");
  });
});
