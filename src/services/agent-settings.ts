// What an agent may do with the settings (issue #5062). A setting is refused
// unless it is listed here: signing in, secrets, trusted logins and what
// decides an agent's own permissions stay with the user.
// test/services/agent-settings.test.ts fails on a setting in neither list.

import { DEFAULT_SETTINGS } from "../shared/settings-defaults.js";
import { checkSettingValue, SETTING_RULES } from "../shared/settings-rules.js";
import { isPlainObject } from "../shared/is-plain-object.js";
import { MANAGED_CLIS } from "../shared/agent-clis.js";
import type { AppSettings } from "../shared/types.js";

export const AGENT_SETTABLE: ReadonlySet<string> = new Set(
  `theme sidebarDensity layoutMode balancePanesOnDrop
  terminal.fontFamily terminal.fontSize terminal.padding terminal.colorScheme terminal.cursorStyle
  terminal.cursorBlink terminal.scrollback terminal.copyOnSelect terminal.pasteOnRightClick
  terminal.reconnect.enabled terminal.reconnect.maxAttempts
  terminal.keyCapture.ctrlR terminal.keyCapture.ctrlL terminal.keyCapture.ctrlK
  terminal.clipboardKeys.ctrlV terminal.clipboardKeys.ctrlC
  terminal.voice.enabled terminal.voice.hotkeyEnabled terminal.voice.lang terminal.voice.hotkey
  diskCleanup.turboMaxAgeDays
  diskCleanup.worktreeArtifactIdleDays
  launchers.defaultAgent launchers.hiddenAgents hosts.staleAfterDays
  reviewRelay.provider reviewRelay.model reviewRelay.modelProvider
  reviewRelay.taskMasterReviewer
  runway.providerMap runway.pollSeconds runway.headroomPercent server.logLevel models
  notifications.channels.browser notifications.channels.sound notifications.channels.push
  notifications.soundName notifications.idleThresholdSeconds notifications.autoFocusOnAttention
  notifications.notificationMatrix
  dock.defaultWorktreeRefresh dock.autoDetectDevServer dock.dockerServices dock.autoAttachDockerLogs
  sessions.namePattern sessions.confirmBeforeKill sessions.hideEndedSessions
  sessions.showTaskSessions sessions.gitAutoFetchIntervalSeconds
  sessions.injectAgentGuide
  sessions.injectProjectBriefing sessions.injectMullionBundle
  sessions.fanOutQuotaWarnPercent sessions.autoOpenChildPanels
  sessions.notifyParentOnChildFinish sessions.gitIdentity.name sessions.gitIdentity.email
  taskBoard.savedViews taskMaster.pacing.maxLoadPerCore taskMaster.pacing.quotaSlowdownPercent
  taskMaster.pacing.rateLimitParkThreshold taskMaster.signCommits taskMaster.nitSweep.minItems
  taskMaster.nitSweep.maxAgeDays taskMaster.avoidFileOverlap taskMaster.fileOverlapIgnore
  taskMaster.workerStartTimeoutMinutes
  taskMaster.progressCommentMinutes taskMaster.rateLimitGraceMinutes
  taskMaster.rateLimitMaxParkHours taskMaster.reviewCiWaitMinutes taskMaster.reviewDuringCi
  taskMaster.reviewProviderAutoRetry taskMaster.maxInReview
  taskMaster.providers taskMaster.providerFallback`.split(/\s+/),
);

export function settingAt(settings: unknown, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (node, part) => (isPlainObject(node) && Object.hasOwn(node, part) ? node[part] : undefined),
      settings,
    );
}

/** The settings with every secret replaced by whether it is set. */
export function redactSettings(settings: AppSettings) {
  // A bare origin cannot hold a key; anything longer might.
  const hideLogin = (url: string) =>
    url === "" || (URL.canParse(url) && new URL(url).origin === url) ? url : "set";
  return {
    ...settings,
    // A server's command, arguments, URL, env and headers can all hold a token.
    mcpServers: Object.fromEntries(
      Object.entries(settings.mcpServers).map(([name, { enabled }]) => [
        name,
        { enabled, set: true },
      ]),
    ),
    reviewRelay: { ...settings.reviewRelay, apiUrl: hideLogin(settings.reviewRelay.apiUrl) },
    runway: { ...settings.runway, apiUrl: hideLogin(settings.runway.apiUrl) },
  };
}

/** Why `value` is not one the setting takes, or null. */
export function settingValueError(key: string, value: unknown): string | null {
  const fallback = settingAt(DEFAULT_SETTINGS, key);
  // It is launched as a command, so no free text.
  if (key === "launchers.defaultAgent" && !MANAGED_CLIS.some((cli) => cli.bin === value)) {
    return `${key} must be one of ${MANAGED_CLIS.map((cli) => cli.bin).join(", ")}`;
  }
  const rule = (SETTING_RULES as Record<string, object>)[key];
  if (rule && "values" in rule) {
    const values = rule.values as readonly string[];
    return values.includes(value as string) ? null : `${key} must be one of ${values.join(", ")}`;
  }
  if (rule && "min" in rule) {
    const ok = checkSettingValue(key as keyof typeof SETTING_RULES, value, null) === value;
    return ok
      ? null
      : `${key} must be a number from ${rule.min} to ${String(Reflect.get(rule, "max"))}`;
  }
  const kind = (v: unknown) =>
    Array.isArray(v) ? "array" : isPlainObject(v) ? "object" : typeof v;
  return kind(value) === kind(fallback) ? null : `${key} must be of type ${kind(fallback)}`;
}
