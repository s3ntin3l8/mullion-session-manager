// App settings (read/patch + the seed default), web push subscription, and
// per-project browser-cookie profiles — all surfaced through Settings.tsx,
// which is why cookie-profile management (otherwise "browser"-shaped) lives
// here rather than with the browser pane's other endpoints (see ./browser.ts)
// — a deliberate deviation from the roadmap's suggested domain list, noted
// in this PR's write-up. Split out of the former flat frontend/src/api.ts
// (PR 22 of the refactoring roadmap).
import { DEFAULT_SETTINGS } from "../../../src/shared/settings-defaults.js";
import { request } from "./client.js";
import { trackSettingsWrite } from "./settingsWrites.js";
import type {
  AppSettings,
  SettingsPatch,
  PushSubscriptionPayload,
  BrowserCookieProfile,
  WorkflowConventionQuestion,
} from "./types.js";
import type { HostAddresses } from "../../../src/shared/api-types/settings.js";
import { parseChord, type KeyChord } from "../lib/keyChord.js";

export { DEFAULT_SETTINGS };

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
// The one home for the parsed default voice hotkey (#1119). parseChord can't
// fail on this literal, hence the non-null assertion.
export const DEFAULT_VOICE_CHORD: KeyChord = parseChord(DEFAULT_SETTINGS.terminal.voice.hotkey)!;
