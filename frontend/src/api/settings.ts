// App settings (read/patch + the seed default), web push subscription, and
// per-project browser-cookie profiles — all surfaced through Settings.tsx,
// which is why cookie-profile management (otherwise "browser"-shaped) lives
// here rather than with the browser pane's other endpoints (see ./browser.ts)
// — a deliberate deviation from the roadmap's suggested domain list, noted
// in this PR's write-up. Split out of the former flat frontend/src/api.ts
// (PR 22 of the refactoring roadmap).
import { request } from "./client.js";
import { trackSettingsWrite } from "./settingsWrites.js";
import type {
  AppSettings,
  SettingsPatch,
  PushSubscriptionPayload,
  BrowserCookieProfile,
  WorkflowConventionQuestion,
} from "./types.js";
import type { SessionStatus } from "../../../src/shared/types.js";
import type { HostAddresses } from "../../../src/shared/api-types/settings.js";
import { parseChord, type KeyChord } from "../lib/keyChord.js";

export const settingsApi = {
  getSettings: () => request<AppSettings>("/api/settings"),

  // Settings -> Hosts: the dashboard and pairing addresses in effect.
  getHostAddresses: () => request<HostAddresses>("/api/settings/addresses"),

  // Terminal palette the dashboard resolved for the current theme, so the
  // backend can answer a program's startup color query before any pane is
  // attached (src/routes/terminal-palette.ts).
  putTerminalPalette: (palette: { foreground: string; background: string; cursor: string }) =>
    request<void>("/api/terminal/palette", {
      method: "PUT",
      body: JSON.stringify(palette),
    }),

  // The primary's own global git user.name/user.email, to prefill
  // sessions.gitIdentity.
  getGitIdentityDefault: () =>
    request<{ name: string; email: string }>("/api/settings/git-identity-default"),

  patchSettings: (patch: SettingsPatch) =>
    trackSettingsWrite(
      request<AppSettings>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    ),

  // #95 — web push (pushClient.ts). Mirrors src/routes/push.ts's routes and
  // schemas exactly. getVapidPublicKey is fetched fresh each subscribe
  // (rather than cached) since it's cheap and this keeps pushClient.ts from
  // needing its own staleness story.
  getVapidPublicKey: () => request<{ publicKey: string }>("/api/push/vapid-public-key"),

  // Body shape matches PushSubscription.toJSON() exactly (endpoint,
  // expirationTime, keys.p256dh/auth) — pushClient.ts passes
  // JSON.stringify(subscription) directly rather than rebuilding this by
  // hand, so this type only documents what src/routes/push.ts's
  // additionalProperties:false schema accepts.
  subscribePush: (subscription: PushSubscriptionPayload) =>
    request<void>("/api/push/subscribe", {
      method: "POST",
      body: JSON.stringify(subscription),
    }),

  unsubscribePush: (endpoint: string) =>
    request<void>("/api/push/unsubscribe", {
      method: "DELETE",
      body: JSON.stringify({ endpoint }),
    }),

  listBrowserCookieProfiles: (projectId: number) =>
    request<BrowserCookieProfile[]>(`/api/projects/${projectId}/browser-cookies`),

  importBrowserCookieProfile: (
    projectId: number,
    input: { browser: "chrome" | "firefox"; profilePath: string; label: string },
  ) =>
    request<BrowserCookieProfile>(`/api/projects/${projectId}/browser-cookies/import`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  uploadBrowserCookieProfile: (
    projectId: number,
    body: { browser: "chrome" | "firefox"; fileBase64: string; label: string },
  ) =>
    request<BrowserCookieProfile>(`/api/projects/${projectId}/browser-cookies/upload`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  deleteBrowserCookieProfile: (projectId: number, id: number) =>
    request<void>(`/api/projects/${projectId}/browser-cookies/${id}`, { method: "DELETE" }),

  // Issue #937 — the workflow-conventions wizard's two read-only endpoints.
  // Neither reads nor writes settings.sessions.workflowConventionsText
  // itself; the caller (Settings.tsx's Sessions section) calls
  // previewWorkflowConventionsText, shows the result, and — only on
  // confirm — PATCHes it in via patchSettings above.
  getWorkflowConventionQuestions: () =>
    request<{ questions: WorkflowConventionQuestion[] }>("/api/workflow-conventions/questions"),

  previewWorkflowConventionsText: (answers: Record<string, string>) =>
    request<{ text: string }>("/api/workflow-conventions/preview", {
      method: "POST",
      body: JSON.stringify({ answers }),
    }),

  // Hermes review, PR #1200 round 3 (suggestion) — the exact text
  // mullion-scaffold.ts's SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS resolves to,
  // for ProjectSetupPanel.tsx's disclosure to show instead of a
  // hand-copied prose paraphrase that could drift from the real defaults.
  getScaffoldDefaultConventionsText: () =>
    request<{ text: string }>("/api/workflow-conventions/scaffold-defaults"),
};

// Mirrors src/services/settings.ts's DEFAULT_SETTINGS 1:1 — the store seeds
// its `settings` state with this synchronously at module load (before the
// GET /api/settings hydration resolves), so every consumer always has a
// sane value instead of racing an async fetch on first paint.
export const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  terminal: {
    fontFamily: "Geist Mono",
    fontSize: 14,
    // Mirrors settings.ts's DEFAULT_SETTINGS.
    padding: 4,
    colorScheme: "default",
    cursorStyle: "block",
    cursorBlink: true,
    // Mirrors settings.ts's DEFAULT_SETTINGS — raised from 1000 (issue #83),
    // see that file's comment for why.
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
      // Kept as the default despite colliding with 1Password's Quick
      // Access default on Windows/Linux (#1119) — see DEFAULT_VOICE_CHORD
      // below and this field's own doc comment in types.ts. Still the most
      // natural push-to-talk chord: free in every browser, free in every
      // shell/TUI, and free on macOS (1Password uses Cmd+Shift+Space
      // there). Now user-rebindable in Settings -> Terminal.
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
  diskCleanup: { cacheDirs: [], optIns: [], turboMaxAgeDays: 7, worktreeArtifactIdleDays: 7 },
  launchers: {
    defaultShell: "zsh",
    defaultAgent: "claude",
    hiddenAgents: [],
    skipPermissionsAgents: [],
  },
  notifications: {
    channels: {
      browser: true,
      sound: false,
      push: false,
    },
    soundName: "ping",
    idleThresholdSeconds: 30,
    autoFocusOnAttention: false,
    notificationMatrix: {
      exited: { notify: false, sound: false, autoFocus: false },
      // Issue #1727 — a suspended session (its host did not answer) is NOT a
      // notification-worthy event: a laptop that fell asleep is the normal
      // case, and the session may still be running.
      suspended: { notify: false, sound: false, autoFocus: false },
      rate_limited: { notify: true, sound: false, autoFocus: false },
      api_error: { notify: true, sound: false, autoFocus: false },
      tool_failure: { notify: true, sound: false, autoFocus: false },
      awaiting_permission: { notify: true, sound: false, autoFocus: false },
      awaiting_plan: { notify: true, sound: false, autoFocus: false },
      awaiting_review_gate: { notify: true, sound: false, autoFocus: false },
      awaiting_promote: { notify: true, sound: false, autoFocus: false },
      awaiting_question: { notify: true, sound: false, autoFocus: false },
      awaiting_elicitation: { notify: true, sound: false, autoFocus: false },
      finished: { notify: false, sound: false, autoFocus: false },
      needs_input: { notify: true, sound: false, autoFocus: false },
      compacting: { notify: false, sound: false, autoFocus: false },
      subagent: { notify: false, sound: false, autoFocus: false },
      background: { notify: false, sound: false, autoFocus: false },
      working: { notify: false, sound: false, autoFocus: false },
      idle: { notify: false, sound: false, autoFocus: false },
      // No `as Record<SessionStatus, ...>` cast on this object (there used
      // to be one) — it silently defeated the exhaustiveness check, which is
      // exactly how this object went missing `awaiting_question` unnoticed
      // (see #551). The shared AppSettings types the matrix as
      // `Record<string, ...>` (the backend persists a possibly-stale blob,
      // #2412), so the `satisfies` below is what makes a newly-added
      // SessionStatus with no entry here a compile error, not a silent
      // runtime `?? false`.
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
    // Mirrors settings.ts's DEFAULT_SETTINGS — raised from 600 (fix:
    // status-clearing-semantics), see that file's comment for why.
    staleErrorSeconds: 1800,
    // Mirrors settings.ts's DEFAULT_SETTINGS.
    staleBusySeconds: 7200,
    gitAutoFetchIntervalSeconds: 300,
    eventPersistence: false,
    eventRetentionDays: 30,
    eventRetentionPerSession: 0,
    injectAgentGuide: true,
    injectProjectBriefing: true,
    injectMullionBundle: true,
    workflowConventionsText: "",
    // Placeholder only, overwritten wholesale once GET /api/settings
    // resolves — unlike the backend's own DEFAULT_SETTINGS (settings.ts),
    // this store-seed value never goes through a per-key deep-merge, so it
    // doesn't need every current question id pre-populated with "".
    workflowConventionAnswers: {},
    // Server-owned (the backend strips it from every PATCH); seeded like the
    // backend's own default. The hand-mirrored AppSettings never had it
    // (#2412).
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
  claudeCode: { defaultModel: null, reviewerModel: null, smallModel: null, delegateModel: null },
  codex: { defaultModel: null, reviewerModel: null, delegateModel: null },
  agy: { defaultModel: null, reviewerModel: null, delegateModel: null },
  // Issue: mcode support — mcode takes `-m <provider/model>`.
  mcode: { defaultModel: null, reviewerModel: null, delegateModel: null },
  grok: { defaultModel: null, reviewerModel: null, delegateModel: null },
  opencode: {
    implementerModel: null,
    reviewerModel: null,
    defaultSmallModel: null,
    delegateModel: null,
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
    maxAutoReturnRounds: 10,
    maxInReview: 0,
    featureBudgetHours: 24,
    defaultAgent: "claude",
    defaultReviewAgent: "none",
    roundModels: {},
  },
};

// The one home for the parsed default voice hotkey (#1119) — derived from
// DEFAULT_SETTINGS.terminal.voice.hotkey above rather than a second literal,
// since nothing guards the two strings staying in sync (deepMerge only
// proves the backend and frontend DEFAULT_SETTINGS trees have matching
// *shapes*, not matching values, and there's no test asserting the values
// themselves match either). parseChord can't fail on this literal — the
// non-null assertion documents that, it isn't a runtime guess.
export const DEFAULT_VOICE_CHORD: KeyChord = parseChord(DEFAULT_SETTINGS.terminal.voice.hotkey)!;
