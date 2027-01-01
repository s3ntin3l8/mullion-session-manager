// The one definition of the settings defaults and of how a stored blob or a
// PATCH merges over them, imported by src/services/settings.ts and by the
// frontend (#4980). No Node-only imports: the frontend bundles this file.
//
// A new setting goes here (and into AppSettings) with no schema migration: the
// stored blob is re-merged over DEFAULT_SETTINGS on every read, so a key an
// older blob is missing always resolves.
// A number or a fixed choice also gets its limits in settings-rules.ts.

import { DEFAULT_WORKTREE_ARTIFACT_IDLE_DAYS } from "./constants.js";
import { isPlainObject } from "./is-plain-object.js";
import { DEFAULT_MODEL_SETTINGS } from "./model-tiers.js";
import type { AppSettings, SessionStatus } from "./types.js";

/**
 * The wizard's question ids. WORKFLOW_CONVENTION_QUESTIONS
 * (services/workflow-conventions.ts, which needs Node) is typed against this
 * list, so a question cannot be added there without being added here.
 */
export const WORKFLOW_CONVENTION_QUESTION_IDS = [
  "branching",
  "branchBase",
  "worktrees",
  "titleConvention",
  "mergeStrategy",
  "preMergeRequirements",
  "codeReview",
  "reviewFeedback",
  "deferredWork",
  "issueFiling",
  "postMergeCleanup",
  "prePushChecks",
] as const;

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  terminal: {
    fontFamily: "Geist Mono",
    fontSize: 14,
    padding: 4,
    colorScheme: "default",
    cursorStyle: "block",
    cursorBlink: true,
    // Raised from 1000 (issue #83) — at typical line widths 1000 lines was
    // already roughly as tight a limit as the old 256KiB server-side ring
    // buffer, so the two were both starving real scrollback history. Keep
    // this roughly proportionate to SCROLLBACK_MAX_BYTES in
    // scrollback-buffer.ts if either changes.
    scrollback: 5000,
    copyOnSelect: true,
    pasteOnRightClick: false,
    clipboardWrite: true,
    reconnect: {
      enabled: true,
      maxAttempts: 8,
    },
    keyCapture: {
      ctrlR: true,
      ctrlL: true,
      ctrlK: false,
    },
    clipboardKeys: {
      ctrlV: false,
      ctrlC: false,
    },
    voice: {
      enabled: true,
      hotkeyEnabled: true,
      lang: "",
      // Kept despite colliding with 1Password's Quick Access default on
      // Windows/Linux (#1119): free in every browser, shell and TUI, and on
      // macOS. Rebindable in Settings -> Terminal.
      hotkey: "Ctrl+Shift+Space",
      hostMicrophone: false,
    },
  },
  sidebarDensity: "comfortable",
  layoutMode: "auto",
  balancePanesOnDrop: true,
  projectRoots: [],
  autoDetectHostCheckouts: false,
  externalReadRoots: ["~/.claude/plans", "~/.minimax/v2/sessions"],
  diskCleanup: {
    cacheDirs: [],
    optIns: [],
    turboMaxAgeDays: 7,
    worktreeArtifactIdleDays: DEFAULT_WORKTREE_ARTIFACT_IDLE_DAYS,
  },
  launchers: {
    defaultShell: "zsh",
    defaultAgent: "claude",
    hiddenAgents: [],
    skipPermissionsAgents: [],
  },
  github: {
    pollActiveSeconds: -1,
    pollQuietSeconds: -1,
    pollQuietWebhookSeconds: -1,
    pollStaleThresholdSeconds: -1,
  },
  hosts: {
    heartbeatSeconds: -1,
    staleAfterDays: 30,
    publicUrl: "",
    agentUrl: "",
  },
  reviewRelay: {
    provider: "none",
    apiUrl: "",
    model: "hermes-agent",
    modelProvider: "",
    promptRepo: "",
    promptPath: "hermes-review-prompt.md",
    triagePromptRepo: "",
    triagePromptPath: "hermes-triage-prompt.md",
    cooldownMinutes: 10,
    reviewerBotLogin: "s3ntin3l8-hermes[bot]",
    ledgerName: "Hermes review",
    reReviewAfterApproval: "refuse",
    taskMasterReviewer: false,
  },
  runway: {
    apiUrl: "",
    // The default maps the providers whose quota IS the CLI's own quota.
    // Runway's provider ids are PROVIDER names and Mullion's agents are CLI
    // names, so the correspondence is configured, not derived.
    //
    // Verified (issue #1841) against the `latest_usage` table of a live
    // Runway on 2026-10-26, read-only and without the admin key. That
    // install reported: anthropic, anthropic_console, antigravity, chatgpt,
    // deepseek, gemini, github, kimi_coding, minimax, ollama, opencode,
    // openrouter, xai. kimi_api, kimi_k2 and zai had no card there, so they
    // are known only from the collectors' source. One install's snapshot,
    // not the full set.
    //
    // Mapped, and why each one is the CLI's own quota:
    //   anthropic   -> claude    the Claude plan's session/weekly windows.
    //   chatgpt     -> codex     Runway's chatgpt collector reads
    //                            chatgpt.com/backend-api/wham/usage, which is
    //                            Codex's own rate-limit endpoint.
    //   antigravity -> agy       read with agy's OAuth token. agy is
    //                            quarantined when ANY of its pools is
    //                            exhausted, even if another still has room.
    //   minimax     -> mcode     the MiniMax Code plan (coding_plan/remains).
    //   opencode    -> opencode/opencode-go
    //                            the OpenCode Go usage API. opencode is a
    //                            multi-provider CLI, so the target names the
    //                            opencode provider: a task whose model is
    //                            `opencode-go/…` is held when Go is out. A task
    //                            with NO resolved model (the stock install)
    //                            could run on any provider, so it is held when
    //                            any mapped opencode provider is out. A
    //                            provider's quota
    //                            that opencode spends too (xai, openrouter,
    //                            minimax-coding-plan, …) is added per install
    //                            as e.g. `xai: "opencode/xai"`, or a list
    //                            (`minimax: ["mcode", "opencode/minimax-coding-plan"]`).
    //                            A bare `opencode` target still holds every
    //                            opencode task.
    //
    // Left unmapped on purpose: gemini (stale cards, API-strategy collector),
    // anthropic_console, deepseek, github, kimi_*, ollama, openrouter, xai,
    // zai — none is a quota a Mullion agent CLI spends by itself. An
    // operator who disagrees adds the entry in Settings; the Runway section
    // lists the providers Runway reports that have no entry.
    providerMap: {
      anthropic: "claude",
      opencode: "opencode/opencode-go",
      chatgpt: "codex",
      antigravity: "agy",
      minimax: "mcode",
    },
    pollSeconds: 60,
    headroomPercent: 0,
  },
  browser: {
    enabled: "inherit",
    framerate: -1,
    maxInstances: -1,
  },
  devices: {
    discoveryEnabled: "inherit",
    emulatorHeadless: "inherit",
    emulatorGpu: null,
  },
  server: {
    logLevel: "inherit",
  },
  models: DEFAULT_MODEL_SETTINGS,
  notifications: {
    channels: {
      browser: true,
      sound: false,
      push: false,
    },
    soundName: "ping",
    idleThresholdSeconds: 30,
    autoFocusOnAttention: false,
    // `satisfies` makes a SessionStatus with no entry here a compile error;
    // AppSettings itself types the matrix `Record<string, ...>` because the
    // stored blob may be stale (#2412).
    notificationMatrix: {
      // "suspended" (#1727) is off on purpose: a laptop that fell asleep is
      // not worth a notification.
      exited: { notify: false, sound: false, autoFocus: false },
      suspended: { notify: false, sound: false, autoFocus: false },
      rate_limited: { notify: true, sound: false, autoFocus: false },
      api_error: { notify: true, sound: false, autoFocus: false },
      tool_failure: { notify: true, sound: false, autoFocus: false },
      awaiting_permission: { notify: true, sound: false, autoFocus: false },
      awaiting_plan: { notify: true, sound: false, autoFocus: false },
      awaiting_review_gate: { notify: true, sound: false, autoFocus: false },
      awaiting_promote: { notify: true, sound: false, autoFocus: false },
      awaiting_elicitation: { notify: true, sound: false, autoFocus: false },
      awaiting_question: { notify: true, sound: false, autoFocus: false },
      finished: { notify: false, sound: false, autoFocus: false },
      needs_input: { notify: true, sound: false, autoFocus: false },
      compacting: { notify: false, sound: false, autoFocus: false },
      subagent: { notify: false, sound: false, autoFocus: false },
      background: { notify: false, sound: false, autoFocus: false },
      working: { notify: false, sound: false, autoFocus: false },
      idle: { notify: false, sound: false, autoFocus: false },
    } satisfies Record<SessionStatus, { notify: boolean; sound: boolean; autoFocus: boolean }>,
  },
  dock: {
    defaultWorktreeRefresh: false,
    autoDetectDevServer: "ask",
    dockerServices: true,
    autoAttachDockerLogs: false,
  },
  sessions: {
    namePattern: "{agent} · {project}",
    confirmBeforeKill: true,
    hideEndedSessions: false,
    showTaskSessions: false,
    reconcileIntervalSeconds: 30,
    // Raised from 600 (fix: status-clearing-semantics) — now that a mere
    // glance/tab-switch no longer clears a stale error (that was this TTL's
    // only companion release path; see write()'s genuine-input clear in
    // pty-manager.ts for the replacement), 10 minutes was short enough to
    // erase an error the user had simply stepped away from for a bit.
    staleErrorSeconds: 1800,
    // 4x staleErrorSeconds — a compaction, subagent run or tool call can
    // legitimately take much longer than an unresolved error should ever sit unnoticed.
    staleBusySeconds: 7200,
    gitAutoFetchIntervalSeconds: 300,
    eventPersistence: false,
    // 30 days — a generous but bounded default once persistence is turned
    // on at all; sanitizeSettings clamps this to [0, 3650] (0 = unlimited).
    eventRetentionDays: 30,
    // 0 = unlimited by default, matching eventRetentionDays — an operator
    // opts into a count cap explicitly rather than getting a surprise
    // truncation the first time this ships.
    eventRetentionPerSession: 0,
    injectAgentGuide: true,
    injectProjectBriefing: true,
    injectMullionBundle: true,
    // Empty by design — a fresh install has no opinion yet; Settings ->
    // Sessions surfaces the wizard specifically so nobody has to hand-type
    // this from a blank starter template. See this field's doc comment in
    // AppSettings for why "" is itself the gate, not just an uninteresting
    // default.
    workflowConventionsText: "",
    // Every current question id mapped to "" (not yet answered), not `{}`:
    // deepMerge only touches keys the base already has, so a wizard PATCH
    // would otherwise merge to nothing.
    workflowConventionAnswers: Object.fromEntries(
      WORKFLOW_CONVENTION_QUESTION_IDS.map((id) => [id, ""]),
    ),
    workflowConventionsAppliedText: "",
    maxChildSessionsPerParent: 5,
    fanOutQuotaWarnPercent: 70,
    autoOpenChildPanels: false,
    autoResumeAfterRateLimit: false,
    notifyParentOnChildFinish: true,
    confirmDestructiveMcpTools: true,
    claudeNoChrome: false,
    gitIdentity: { name: "", email: "" },
  },
  mcpServers: {},
  taskBoard: { savedViews: [] },
  taskMaster: {
    autoClaimPaused: false,
    pacing: { maxLoadPerCore: 1, quotaSlowdownPercent: 80, rateLimitParkThreshold: 2 },
    autoAdoptRebasedRemote: false,
    leanLaunch: true,
    signCommits: false,
    nitSweep: { minItems: 10, maxAgeDays: 7, autoApprove: false },
    autoApproveFollowUps: false,
    avoidFileOverlap: true,
    fileOverlapIgnore: ["**/*.md", "visual/scenes.json", "visual/covers.json"],
    enabled: "inherit",
    maxConcurrent: -1,
    budgetMinutes: -1,
    workerStartTimeoutMinutes: 10,
    progressCommentMinutes: -1,
    rateLimitGraceMinutes: -1,
    rateLimitMaxParkHours: -1,
    skipPermissions: "inherit",
    trustedLogins: [],
    reviewCiWaitMinutes: 15,
    reviewDuringCi: true,
    reviewProviderAutoRetry: false,
    // The review loop now ends on an approval, not on exhausting a budget, so
    // the cap is only a backstop against a loop that never converges.
    maxAutoReturnRounds: 10,
    maxInReview: 0,
    featureBudgetHours: 24,
    providers: ["claude"],
    providerFallback: false,
    defaultReviewAgent: "none",
  },
};

// A patch leaf only replaces a base leaf of the same JS type, or a wrong-shape
// value, once written, would be re-merged on every read and never self-heal.
// An object against a non-object is therefore always rejected (deepMerge
// recurses when both are objects).
//
// `defaultValue` is the field's value in DEFAULT_SETTINGS, the only reliable
// sign that it is nullable: `base` moves away from null once the field is set.
// A null-defaulted field accepts `string | null` only, since nothing at run
// time says what its non-null type is; a nullable number or boolean field
// would need this check revisited.
function sameType(base: unknown, value: unknown, defaultValue: unknown): boolean {
  if (isPlainObject(base) || isPlainObject(value)) return false;
  if (Array.isArray(base)) return Array.isArray(value);
  if (Array.isArray(value)) return false;
  if (defaultValue === null) {
    return value === null || typeof value === "string";
  }
  if (base === null || value === null) return false;
  return typeof base === typeof value;
}

// Arrays and any non-plain value replace outright (`projectRoots: []` empties
// the list). Iterates `base`'s own keys, never the patch's: a property name
// written to `result` must not come from a request body, where JSON.parse makes
// "__proto__" an ordinary own key (prototype pollution). Keys absent from
// `base` are dropped.
//
// A caller merging onto a value that has drifted from the defaults must pass
// DEFAULT_SETTINGS as `defaults` (see sameType).
export function deepMerge<T>(base: T, patch: unknown, defaults: T = base): T {
  if (!isPlainObject(patch)) return base;
  const baseObj = base as Record<string, unknown>;
  const defaultsObj = defaults as Record<string, unknown>;
  const result: Record<string, unknown> = { ...baseObj };
  for (const key of Object.keys(baseObj)) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const baseValue = baseObj[key];
    const value = patch[key];
    const defaultValue = defaultsObj[key];
    result[key] =
      isPlainObject(baseValue) && isPlainObject(value)
        ? deepMerge(baseValue, value, isPlainObject(defaultValue) ? defaultValue : baseValue)
        : sameType(baseValue, value, defaultValue)
          ? value
          : baseValue;
  }
  return result as T;
}
