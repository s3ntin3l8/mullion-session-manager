// @vitest-environment jsdom
// #5000 — where each setting and each old link ends up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { Settings } from "../Settings.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { SHORTCUTS } from "../lib/shortcutCatalog.js";
import { makeLocalHost } from "../test/fixtures.js";
import { SERVER_INFO_FIXTURE } from "../test/serverInfoFixture.js";
import {
  filterSettingsSections,
  OLD_SECTIONS,
  resolveSettingsSection,
  SECTIONS,
} from "./settingsSections.js";
import type { SettingsSection, SettingsSectionLink } from "./settingsSections.js";

/** Each key of the defaults table: the text it is shown under, by page. */
const SHOWN: Record<string, Record<string, string>> = {
  general: {
    theme: "Theme",
    sidebarDensity: "Sidebar density",
    layoutMode: "Layout mode",
    balancePanesOnDrop: "Balance panes after dragging",
  },
  terminal: {
    "terminal.fontFamily": "Font",
    "terminal.fontSize": "Font size",
    "terminal.padding": "Pane padding",
    "terminal.colorScheme": "Color scheme",
    "terminal.cursorStyle": "Cursor style",
    "terminal.cursorBlink": "Cursor blink",
    "terminal.scrollback": "Scrollback",
    "terminal.copyOnSelect": "Copy on select",
    "terminal.pasteOnRightClick": "Paste on right-click",
    "terminal.clipboardWrite": "Allow programs to set the clipboard",
    "terminal.reconnect.enabled": "Auto-reconnect",
    "terminal.reconnect.maxAttempts": "Auto-reconnect",
    "terminal.keyCapture.ctrlR": "Ctrl + R",
    "terminal.keyCapture.ctrlL": "Ctrl + L",
    "terminal.keyCapture.ctrlK": "Ctrl + K",
    "terminal.clipboardKeys.ctrlV": "Ctrl + V",
    "terminal.clipboardKeys.ctrlC": "Ctrl + C",
    "terminal.voice.enabled": "Enable dictation",
    "terminal.voice.hotkeyEnabled": "Dictation hotkey",
    "terminal.voice.hotkey": "Hotkey",
    "terminal.voice.lang": "Dictation language",
    "terminal.voice.hostMicrophone": "Share microphone with CLIs",
  },
  notifications: {
    "notifications.channels.browser": "Browser permission",
    "notifications.channels.sound": "Sound",
    "notifications.channels.push": "Push notification",
    "notifications.soundName": "Sound",
    "notifications.notificationMatrix": "Status notifications",
    "notifications.idleThresholdSeconds": "Idle threshold",
    "notifications.autoFocusOnAttention": "Auto-focus on attention",
  },
  agents: {
    "launchers.defaultShell": "Default shell",
    "launchers.defaultAgent": "Default agent",
    "launchers.hiddenAgents": "Show in the launcher",
  },
  runway: {
    "runway.apiUrl": "Runway server URL",
    "runway.pollSeconds": "Poll interval (seconds)",
    "runway.headroomPercent": "Quota headroom (%)",
    "runway.providerMap": "Provider map",
  },
  context: {
    "sessions.injectAgentGuide": "Inject agent guide",
    "sessions.injectProjectBriefing": "Inject project briefing",
    "sessions.injectMullionBundle": "Inject Mullion tooling bundle",
    "sessions.workflowConventionsText": "Workflow conventions",
    "sessions.workflowConventionAnswers": "Workflow conventions",
    "sessions.workflowConventionsAppliedText": "Workflow conventions",
    mcpServers: "Shared MCP servers",
  },
  sessions: {
    "sessions.namePattern": "New-session name pattern",
    "sessions.confirmBeforeKill": "Confirm before kill",
    "sessions.confirmDestructiveMcpTools": "Agents ask before irreversible actions",
    "sessions.claudeNoChrome": "Disable Claude in Chrome",
    "sessions.gitIdentity.name": "Git identity",
    "sessions.gitIdentity.email": "Git identity",
    "sessions.hideEndedSessions": "Show exited & killed sessions",
    "sessions.showTaskSessions": "Show task sessions",
    "sessions.maxChildSessionsPerParent": "Max child sessions per parent",
    "sessions.fanOutQuotaWarnPercent": "Fan-out quota warning",
    "sessions.autoOpenChildPanels": "Auto-open child session panels",
    "sessions.notifyParentOnChildFinish": "Tell the parent when a child finishes or needs a human",
    "sessions.autoResumeAfterRateLimit": "Continue a session after a usage limit resets",
    "sessions.eventPersistence": "Persist session event history",
    "sessions.eventRetentionDays": "Event history retention",
    "sessions.eventRetentionPerSession": "Event history cap per session",
  },
  tasks: {
    "taskMaster.enabled": "Enable Task Master",
    "taskMaster.autoClaimPaused": "Pause auto-claim",
    "taskMaster.maxConcurrent": "Max concurrent claims",
    "taskMaster.maxInReview": "Max tasks in review",
    "taskMaster.budgetMinutes": "Per-task budget",
    "taskMaster.featureBudgetHours": "Feature build budget",
    "taskMaster.providers": "Providers",
    "taskMaster.providerFallback": "Use the next provider when one is out",
    "taskMaster.defaultReviewAgent": "Default review agent",
    "taskMaster.maxAutoReturnRounds": "Automatic fix-up rounds",
    "taskMaster.skipPermissions": "Skip permissions on unattended spawns",
    "taskMaster.avoidFileOverlap": "Avoid file overlap",
    "taskMaster.fileOverlapIgnore": "Files that may overlap",
    "taskMaster.pacing.maxLoadPerCore": "Slow claiming: host load",
    "taskMaster.pacing.quotaSlowdownPercent": "Slow claiming: provider quota",
    "taskMaster.pacing.rateLimitParkThreshold": "Slow claiming: rate-limited tasks",
    "taskMaster.autoAdoptRebasedRemote": "Auto-adopt rebased remote head",
    "taskMaster.leanLaunch": "Lean launch",
    "taskMaster.workerStartTimeoutMinutes": "Worker startup timeout",
    "taskMaster.progressCommentMinutes": "Progress-comment throttle",
    "taskMaster.rateLimitGraceMinutes": "Rate-limit grace period",
    "taskMaster.rateLimitMaxParkHours": "Longest rate-limit park",
    "taskMaster.reviewDuringCi": "Review while CI runs",
    "taskMaster.reviewCiWaitMinutes": "Review-agent CI wait",
    "taskMaster.autoApproveFollowUps": "Auto-approve worker follow-ups",
    "taskMaster.signCommits": "Sign task commits",
    "taskMaster.reviewProviderAutoRetry": "Retry after a review rate limit",
    "taskMaster.trustedLogins": "Trusted GitHub logins",
    "taskMaster.nitSweep.minItems": "Nit sweep: batch size",
    "taskMaster.nitSweep.maxAgeDays": "Nit sweep: longest wait",
    "taskMaster.nitSweep.autoApprove": "Nit sweep: approve automatically",
  },
  projects: {
    autoDetectHostCheckouts: "Auto-detect checkouts on other hosts",
    externalReadRoots: "Readable paths",
    "sessions.gitAutoFetchIntervalSeconds": "Git auto-fetch interval",
    "dock.defaultWorktreeRefresh": "Refresh worktree on agent commits",
    "dock.autoDetectDevServer": "Detect dev servers in plain sessions",
    "dock.dockerServices": "Docker Compose services",
    "dock.autoAttachDockerLogs": "Auto-attach Docker logs",
  },
  hosts: { "hosts.staleAfterDays": "Flag offline hosts after" },
  github: {
    "reviewRelay.provider": "Reviewer",
    "reviewRelay.apiUrl": "API URL",
    "reviewRelay.taskMasterReviewer": "Task Master reviews",
    "reviewRelay.promptRepo": "Prompt repository",
    "reviewRelay.promptPath": "Prompt path",
    "reviewRelay.triagePromptRepo": "Triage prompt repository",
    "reviewRelay.triagePromptPath": "Triage prompt path",
    "reviewRelay.model": "Model",
    "reviewRelay.modelProvider": "Model",
    "reviewRelay.reviewerBotLogin": "Reviewer bot login",
    "reviewRelay.ledgerName": "Ledger check-run name",
    "reviewRelay.reReviewAfterApproval": "After an approval",
    "reviewRelay.cooldownMinutes": "Cooldown",
  },
  server: {
    "server.logLevel": "Log level",
    "hosts.publicUrl": "Dashboard URL",
    "hosts.agentUrl": "Agent pairing address",
  },
};

/** Keys with no row on a settings page, and where they are set. */
const ELSEWHERE: Record<string, string> = {
  "diskCleanup.cacheDirs": "Storage's cleanup run, listed with what the disk report finds",
  "diskCleanup.optIns": "Storage's cleanup run",
  "diskCleanup.turboMaxAgeDays": "Storage's cleanup run",
  "diskCleanup.worktreeArtifactIdleDays": "Storage's cleanup run",
  "launchers.skipPermissionsAgents": "the page of each agent on Agents",
  "models.tiers": "the page of each agent on Agents",
  "models.steps": "Task Master's model tier per step",
  "taskBoard.savedViews": "the task board",
};

/** A key of the table stops here, though its value has keys of its own. */
const WHOLE = new Set([
  "notifications.notificationMatrix",
  "runway.providerMap",
  "sessions.workflowConventionAnswers",
  "models.tiers",
  "models.steps",
  "mcpServers",
]);

function keys(value: unknown, path = ""): string[] {
  const isGroup = value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isGroup || WHOLE.has(path)) return [path];
  return Object.entries(value).flatMap(([key, inner]) =>
    keys(inner, path ? `${path}.${key}` : key),
  );
}

/** The files that draw each page's rows. */
const DRAWN_IN: Record<SettingsSection, string> = {
  general: "AccountSection AppearanceSection",
  terminal: "TerminalSection InputSection",
  notifications: "NotificationsSection",
  agents: "AgentsSection AgentPage RunwaySection",
  context: "AgentContextSection McpServersSection SkillsSection BundleSyncPanel",
  sessions: "SessionsSection",
  tasks: "TaskMasterSection TaskMasterProjects TaskMasterProviders TaskMasterSteps",
  projects:
    "ProjectsSection DockSection BrowserSection BrowserCookiesSection DuplicateProjectsBanner",
  devices: "DevicesSection DeviceCreateForm NewSimulatorForm SdkSystemImages SimulatorPicker",
  hosts: "HostsSection HostPage HostPairings BridgesSection",
  github: "GitHubSection ReviewRelaySection",
  storage: "StorageSection AndroidImagesOptIn WorktreeArtifacts",
  server: "ServerInfoSection AutomationTokensSection HostAddressSettings",
};

const SOURCES = import.meta.glob<string>("./**/*.tsx", {
  query: "?raw",
  import: "default",
  eager: true,
});

/** The labels a file writes on its rows: as an attribute, in a table with texts, or for a percent row. */
function labelsIn(file: string): string[] {
  const source = SOURCES[`./sections/${file}.tsx`] ?? SOURCES[`./${file}.tsx`]!;
  const attributes = [...source.matchAll(/\slabel=(?:"[^"]+"|\{[^}]*\})/g)].flatMap(([text]) =>
    [...text.matchAll(/"([^"]+)"|>([^<]+)</g)].map(([, quoted, inner]) => quoted ?? inner!),
  );
  const others = source.matchAll(/label: "([^"]+)",\s*desc:|percentRow\(\s*"\w+",\s*"([^"]+)"/g);
  return [...attributes, ...[...others].map(([, row, percent]) => row ?? percent!)].filter(
    (label) => !label.startsWith("settings-"),
  );
}

const pageOf = (name: string): SettingsSection => (name === "runway" ? "agents" : (name as never));

/** Every text an element of the open page holds on its own. */
async function textsOf(link: SettingsSectionLink): Promise<Set<string>> {
  render(<Settings onClose={() => {}} initialSection={link} />);
  await act(async () => {});
  const content = document.querySelector(".settings-content")!;
  const texts = new Set(
    [...content.querySelectorAll("*")].flatMap((el) => [
      el.textContent?.trim() ?? "",
      el.getAttribute("aria-label") ?? "",
    ]),
  );
  cleanup();
  return texts;
}

describe("the settings pages", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url === "/api/server-info"
          ? Promise.resolve(jsonResponse(200, SERVER_INFO_FIXTURE))
          : Promise.reject(new Error("no network in test")),
      ),
    );
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        reviewRelay: { ...DEFAULT_SETTINGS.reviewRelay, provider: "hermes" },
      },
      settingsLoaded: true,
      hosts: [],
      hostsLoaded: true,
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows every setting of the defaults table on one page, or says where it is set", async () => {
    const listed = [...Object.values(SHOWN).flatMap(Object.keys), ...Object.keys(ELSEWHERE)];
    expect([...listed].sort()).toEqual(keys(DEFAULT_SETTINGS).sort());

    const pages = new Map<string, Set<string>>();
    for (const { id } of SECTIONS) pages.set(id, await textsOf(id));
    pages.set("runway", await textsOf("runway"));
    const missing: string[] = [];
    const twice: string[] = [];
    for (const [page, settings] of Object.entries(SHOWN)) {
      for (const [key, text] of Object.entries(settings)) {
        if (!pages.get(page)!.has(text)) missing.push(`${key} on ${page}`);
        // The Agents page's fixed rows show on its list entries too; a few
        // short words name different things on different pages.
        if (["Sound", "Providers", "Reviewer", "Model", "Scrollback"].includes(text)) {
          continue;
        }
        const others = [...pages].filter(
          ([other, texts]) => pageOf(other) !== pageOf(page) && texts.has(text),
        );
        if (others.length) twice.push(`${key} also on ${others.map(([o]) => o).join(", ")}`);
      }
    }
    expect({ missing, twice }).toEqual({ missing: [], twice: [] });
  });

  it("opens every old id on the page that now holds its settings", async () => {
    const holds: Record<keyof typeof OLD_SECTIONS, string> = {
      account: "Account",
      appearance: "Theme",
      input: "Copy on select",
      skills: "Installed skills",
      "agent-context": "Inject agent guide",
      "mcp-servers": "Shared MCP servers",
      launchers: "Default agent",
      models: "Default agent",
      runway: "Runway server URL",
      dock: "Docker Compose services",
      browser: "Browser panes",
      integrations: "Personal access token",
      "review-relay": "Task Master reviews",
    };
    // The browser switch is on a host's page.
    useDashboardStore.setState({ hosts: [makeLocalHost()] });
    for (const [old, text] of Object.entries(holds)) {
      expect((await textsOf(old as SettingsSectionLink)).has(text), old).toBe(true);
    }
    expect(resolveSettingsSection("server")).toEqual({ section: "server", page: null });
  });

  it("finds each row by its label, and each page by its old and new names", () => {
    const found = (query: string) => filterSettingsSections(SECTIONS, query).map((s) => s.id);
    for (const { id, title } of SECTIONS) expect(found(title), title).toContain(id);
    for (const { to, name } of Object.values(OLD_SECTIONS)) expect(found(name), name).toContain(to);
    const rows = [
      ...Object.entries(SHOWN).map(
        ([page, shown]) => [pageOf(page), Object.values(shown)] as const,
      ),
      ...SECTIONS.map(({ id }) => [id, DRAWN_IN[id].split(" ").flatMap(labelsIn)] as const),
      ["terminal", SHORTCUTS.map(({ action }) => action)] as const,
    ];
    const lost = rows.flatMap(([page, labels]) =>
      labels.filter((text) => !found(text).includes(page)).map((text) => `${text} on ${page}`),
    );
    // A new file with rows has to be listed under its page.
    const listed = Object.values(DRAWN_IN).join(" ").split(" ");
    const unlisted = Object.keys(SOURCES)
      .filter((path) => !path.includes(".test."))
      .map((path) => path.replace(/^.*\/|\.tsx$/g, ""))
      .filter((file) => !listed.includes(file) && labelsIn(file).length);
    expect(unlisted).toEqual([]);
    expect(lost).toEqual([]);
  });

  it("filters by name, description and control text, ignoring case and spaces", () => {
    const found = (query: string) => filterSettingsSections(SECTIONS, query).map((s) => s.id);
    expect(found("   ")).toEqual(SECTIONS.map((s) => s.id));
    expect(found("  TERMINAL & INPUT ")).toEqual(["terminal"]);
    expect(found("sign-in")).toContain("projects");
    expect(found("zzzzz")).toEqual([]);
  });
});
