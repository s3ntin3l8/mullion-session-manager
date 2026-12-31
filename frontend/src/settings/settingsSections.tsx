import type React from "react";
import {
  CheckIcon,
  ClockIcon,
  AccountIcon,
  AppearanceIcon,
  BellIcon,
  BoltIcon,
  BotIcon,
  DeviceIcon,
  DiskIcon,
  DockIcon,
  FolderIcon,
  GitHubIcon,
  GlobeIcon,
  HostsIcon,
  KeyboardIcon,
  LayersIcon,
  PlugIcon,
  ServerRackIcon,
  SkillIcon,
  StarIcon,
  TerminalPromptIcon,
} from "../ui/icons.js";

export type SettingsSection =
  | "account"
  | "appearance"
  | "terminal"
  | "input"
  | "notifications"
  | "sessions"
  | "launchers"
  | "models"
  | "agent-context"
  | "mcp-servers"
  | "tasks"
  | "projects"
  | "dock"
  | "browser"
  | "devices"
  | "hosts"
  | "github"
  | "review-relay"
  | "runway"
  | "storage"
  | "server";

// Section ids that were folded into another section. `openSettings` only
// accepts current ids, so these only matter for a stale `initialSection`
// value (a saved link, a test) — it resolves to the section that now hosts
// that content instead of crashing on a missing entry.
const LEGACY_SECTION_ALIASES = {
  skills: "agent-context",
  integrations: "github",
} as const satisfies Record<string, SettingsSection>;

export type SettingsSectionLink = SettingsSection | keyof typeof LEGACY_SECTION_ALIASES;

export function resolveSettingsSection(id: SettingsSectionLink): SettingsSection {
  return id in LEGACY_SECTION_ALIASES
    ? LEGACY_SECTION_ALIASES[id as keyof typeof LEGACY_SECTION_ALIASES]
    : (id as SettingsSection);
}

type SettingsGroup = "Personal" | "Sessions & agents" | "Local" | "Connections" | "System";

// Nav order is this array's order; a group heading is rendered before the
// first section of each group.
export const SECTIONS: Array<{
  id: SettingsSection;
  group: SettingsGroup;
  title: string;
  desc: string;
  icon: (size: number) => React.ReactNode;
}> = [
  {
    id: "account",
    group: "Personal",
    title: "Account",
    desc: "Your authenticated identity and sign-out options.",
    icon: (size) => <AccountIcon size={size} />,
  },
  {
    id: "appearance",
    group: "Personal",
    title: "Appearance",
    desc: "Theme, sidebar density, and layout.",
    icon: (size) => <AppearanceIcon size={size} />,
  },
  {
    id: "terminal",
    group: "Personal",
    title: "Terminal",
    desc: "Fonts, colors, cursor, scrollback, and reconnect.",
    icon: (size) => <TerminalPromptIcon size={size} />,
  },
  {
    id: "input",
    group: "Personal",
    title: "Keyboard & input",
    desc: "Clipboard, key capture, voice dictation, and keyboard shortcuts.",
    icon: (size) => <KeyboardIcon size={size} />,
  },
  {
    id: "notifications",
    group: "Personal",
    title: "Notifications",
    desc: "Attention alerts and how they reach you.",
    icon: (size) => <BellIcon size={size} />,
  },
  {
    id: "sessions",
    group: "Sessions & agents",
    title: "Sessions",
    desc: "Naming, visibility, child sessions, and cleanup.",
    icon: (size) => <LayersIcon size={size} />,
  },
  {
    id: "launchers",
    group: "Sessions & agents",
    title: "Agents",
    desc: "Detected CLIs and launcher defaults.",
    icon: (size) => <BoltIcon size={size} />,
  },
  {
    id: "models",
    group: "Sessions & agents",
    title: "Models",
    desc: "A model per tier and a tier per step.",
    icon: (size) => <StarIcon size={size} />,
  },
  {
    id: "agent-context",
    group: "Sessions & agents",
    title: "Agent context & skills",
    desc: "What Mullion adds to every session's context, and installed skills.",
    icon: (size) => <SkillIcon size={size} />,
  },
  {
    id: "mcp-servers",
    group: "Sessions & agents",
    title: "MCP servers",
    desc: "Extra MCP servers added to newly started sessions.",
    icon: (size) => <PlugIcon size={size} />,
  },
  {
    id: "tasks",
    group: "Sessions & agents",
    title: "Task Master",
    desc: "Autonomous task claiming and its safety limits.",
    icon: (size) => <BotIcon size={size} />,
  },
  {
    id: "projects",
    group: "Local",
    title: "Projects",
    desc: "Where Mullion finds repositories, and how often it fetches them.",
    icon: (size) => <FolderIcon size={size} />,
  },
  {
    id: "dock",
    group: "Local",
    title: "Dock & previews",
    desc: "Preview worktrees, dev-server detection, and Docker services.",
    icon: (size) => <DockIcon size={size} />,
  },
  {
    id: "browser",
    group: "Local",
    title: "Browser",
    desc: "Stream quality and sign-in cookies for a project's browser pane.",
    icon: (size) => <GlobeIcon size={size} />,
  },
  {
    id: "devices",
    group: "Local",
    title: "Devices",
    desc: "Android emulators and phones streamed into the dashboard.",
    icon: (size) => <DeviceIcon size={size} />,
  },
  {
    id: "hosts",
    group: "Connections",
    title: "Hosts & SSH bridges",
    desc: "Remote machines Mullion can run sessions on, and forwarded SSH agents.",
    icon: (size) => <HostsIcon size={size} />,
  },
  {
    id: "github",
    group: "Connections",
    title: "GitHub",
    desc: "GitHub account, webhooks, GitHub Apps, and update checks.",
    icon: (size) => <GitHubIcon size={size} />,
  },
  {
    id: "review-relay",
    group: "Connections",
    title: "Review relay",
    desc: "Hermes connection, review and triage prompts, and review policy.",
    icon: (size) => <CheckIcon size={size} />,
  },
  {
    id: "runway",
    group: "Connections",
    title: "Runway",
    desc: "Quota tracking, provider mapping, and Runway connection.",
    icon: (size) => <ClockIcon size={size} />,
  },
  {
    id: "storage",
    group: "System",
    title: "Storage",
    desc: "Disk usage and cleanup.",
    icon: (size) => <DiskIcon size={size} />,
  },
  {
    id: "server",
    group: "System",
    title: "Server",
    desc: "Diagnostics, logging, and updates.",
    icon: (size) => <ServerRackIcon size={size} />,
  },
];

// Sections not offered on phone: "Dock & previews" configures the desktop
// Dock, which phone hides (mobile.css). A deep link to one still opens it —
// this only trims the lists. Add the next hidden-on-phone section id here.
const HIDDEN_ON_PHONE: ReadonlySet<SettingsSection> = new Set<SettingsSection>(["dock"]);

export function phoneSections(): typeof SECTIONS {
  return SECTIONS.filter((s) => !HIDDEN_ON_PHONE.has(s.id));
}

// The settings filter, shared by the desktop nav rail (Settings.tsx) and the
// phone list (Settings.tsx, `phone`) so the two agree on what a
// query finds (issue #1880). The phone's list had no filter at all, so
// finding one of the sections meant scrolling; the desktop's had one.
//
// A query matches the section's NAME, its DESCRIPTION, and the control text
// the section holds (SEARCH_INDEX). The description is new for the desktop
// rail: searching "cleanup" now finds Storage ("Disk usage and cleanup")
// rather than relying on the control index alone.
export function filterSettingsSections(
  sections: ReadonlyArray<(typeof SECTIONS)[number]>,
  query: string,
): Array<(typeof SECTIONS)[number]> {
  const q = query.trim().toLowerCase();
  if (!q) return [...sections];
  return sections.filter(
    (s) =>
      s.title.toLowerCase().includes(q) ||
      s.desc.toLowerCase().includes(q) ||
      SEARCH_INDEX.some((entry) => entry.section === s.id && entry.text.includes(q)),
  );
}

// A real (not cosmetic) filter over control labels — the nav rail's search
// box (ported from the reference's 1a nav) narrows to sections that
// actually contain a matching control, not just a section whose title
// matches. Kept as a flat static index rather than scraping the rendered
// DOM: simpler, and stays correct even for a section that isn't currently
// mounted.
export const SEARCH_INDEX: Array<{ section: SettingsSection; text: string }> = [
  { section: "account", text: "account identity username email authentication sign out logout" },
  { section: "appearance", text: "theme dark light system" },
  { section: "appearance", text: "sidebar density comfortable compact" },
  { section: "appearance", text: "layout auto phone tablet desktop foldable" },
  { section: "terminal", text: "terminal font family geist jetbrains ibm plex sf mono menlo" },
  { section: "terminal", text: "font size" },
  { section: "terminal", text: "pane padding margin inset panel edge" },
  { section: "terminal", text: "color scheme tokyo night dracula solarized gruvbox one dark" },
  { section: "terminal", text: "cursor style block bar underline blink" },
  { section: "terminal", text: "scrollback lines history" },
  { section: "terminal", text: "auto reconnect drop" },
  { section: "input", text: "copy on select clipboard" },
  { section: "input", text: "allow programs set clipboard write osc 52" },
  { section: "input", text: "paste on right click" },
  { section: "input", text: "key conflict handling ctrl r l k reverse search clear kill line" },
  {
    section: "input",
    text: "clipboard shortcuts ctrl v paste ctrl c copy selection sigint insert",
  },
  {
    section: "input",
    text: "keyboard shortcuts command palette escape right sidebar find scrollback copy selection copy mode",
  },
  {
    section: "input",
    text: "voice dictation microphone push to talk speech hotkey language",
  },
  { section: "notifications", text: "browser permission bell osc" },
  { section: "notifications", text: "delivery channels browser sound ping chime blip push" },
  { section: "notifications", text: "idle threshold" },
  { section: "notifications", text: "status notification matrix notify sound focus" },
  { section: "notifications", text: "auto focus on attention" },
  { section: "sessions", text: "new session name pattern agent project" },
  { section: "sessions", text: "confirm before kill" },
  { section: "sessions", text: "show exited killed ended sessions" },
  { section: "sessions", text: "show task sessions worker review" },
  { section: "sessions", text: "auto open child panels spawned subagent" },
  { section: "sessions", text: "max child sessions per parent spawn cap" },
  { section: "sessions", text: "auto reconcile interval" },
  { section: "sessions", text: "stale error busy timeout" },
  { section: "sessions", text: "event history persistence retention days cap rate limit" },
  {
    section: "launchers",
    text: "detected clis shells agents check all hosts version update refresh",
  },
  { section: "launchers", text: "ai agents skip permissions status show hide" },
  { section: "launchers", text: "default shell" },
  { section: "launchers", text: "default agent" },
  { section: "launchers", text: "global launchers manage actions" },
  {
    section: "models",
    text: "default model tier max high medium low claude code opus sonnet haiku fable opusplan",
  },
  { section: "models", text: "codex model gpt" },
  { section: "models", text: "agy antigravity gemini model" },
  { section: "models", text: "opencode models small background model" },
  {
    section: "models",
    text: "task master feature build orchestrator reviewer repair ci fix rebase conflict pr comment round subagent delegate",
  },
  { section: "agent-context", text: "inject agent guide session start context" },
  { section: "agent-context", text: "inject project briefing pinned note" },
  { section: "agent-context", text: "workflow conventions wizard branching merge review policy" },
  { section: "agent-context", text: "mullion tooling bundle sync re-sync remove" },
  {
    section: "agent-context",
    text: "skills subagents slash commands claude codex opencode agy installed",
  },
  {
    section: "mcp-servers",
    text: "mcp servers model context protocol command url args env headers stdio http secret",
  },
  { section: "tasks", text: "task master enable autonomous claim board" },
  { section: "tasks", text: "pause auto-claim kill switch" },
  { section: "tasks", text: "max concurrent claims cap in flight" },
  { section: "tasks", text: "projects auto-claim max tasks at once limit" },
  { section: "tasks", text: "per-task budget minutes timeout" },
  { section: "tasks", text: "progress comment throttle github issue" },
  { section: "tasks", text: "review while ci runs" },
  { section: "tasks", text: "review during ci" },
  { section: "tasks", text: "review agent ci wait" },
  { section: "tasks", text: "rate limit grace period quota" },
  { section: "tasks", text: "skip permissions unattended spawns" },
  { section: "tasks", text: "reset to environment server defaults" },
  { section: "tasks", text: "issue label poll interval deploy-time" },
  { section: "tasks", text: "default agent default review agent per-project" },
  { section: "projects", text: "project roots add root directory discovery" },
  { section: "projects", text: "discover now rescan" },
  { section: "projects", text: "git auto fetch interval origin" },
  { section: "projects", text: "global config directory" },
  { section: "dock", text: "worktree refresh branch sync monitor hmr preview" },
  { section: "dock", text: "detect dev servers vite next port preview" },
  { section: "dock", text: "docker compose services logs auto attach" },
  { section: "browser", text: "browser cookies import chrome firefox profile signed in" },
  { section: "browser", text: "stream frame rate fps smoothness bandwidth" },
  { section: "devices", text: "android emulator avd adb scrcpy device panel phone" },
  { section: "devices", text: "new device create stop delete pair wireless" },
  { section: "devices", text: "sdk system images install licenses" },
  { section: "hosts", text: "remote host agent register base url token" },
  { section: "hosts", text: "test connection ping online offline" },
  { section: "hosts", text: "health check heartbeat interval" },
  { section: "hosts", text: "cascade delete host projects" },
  { section: "hosts", text: "agent update version skew self-update" },
  { section: "hosts", text: "ssh agent bridge pair laptop 1password forward helper revoke" },
  { section: "github", text: "github personal access token pat connect disconnect" },
  { section: "github", text: "issues pull requests actions device flow oauth" },
  { section: "github", text: "webhooks real-time updates" },
  { section: "github", text: "update checks polling interval active quiet webhook silence" },
  { section: "github", text: "github app reviewer app private key rotate installation" },
  {
    section: "review-relay",
    text: "hermes review relay reviewer api key connection model prompt repository triage ledger cooldown approval",
  },
  { section: "runway", text: "runway quota usage provider mapping admin key poll interval" },
  { section: "server", text: "version environment port encryption uptime role primary agent" },
  { section: "server", text: "sessions directory database rate limit cpu ram" },
  { section: "server", text: "log level logging debug trace verbosity" },
  { section: "server", text: "features browser pane android devices discovery" },
  {
    section: "storage",
    text: "storage disk space usage free docker cleanup prune reclaimable safe aggressive",
  },
  {
    section: "storage",
    text: "temp files tmp npm cache playwright hugging face pip go build opencode database worktrees",
  },
  { section: "server", text: "updates update now release latest apply auto-update" },
];
