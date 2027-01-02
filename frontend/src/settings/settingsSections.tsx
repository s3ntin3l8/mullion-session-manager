import type React from "react";
import {
  AccountIcon,
  BellIcon,
  BoltIcon,
  BotIcon,
  DeviceIcon,
  DiskIcon,
  FolderIcon,
  GitHubIcon,
  HostsIcon,
  LayersIcon,
  ServerRackIcon,
  SkillIcon,
  TerminalPromptIcon,
} from "../ui/icons.js";

export type SettingsSection =
  | "general"
  | "terminal"
  | "notifications"
  | "agents"
  | "context"
  | "sessions"
  | "tasks"
  | "projects"
  | "devices"
  | "hosts"
  | "github"
  | "storage"
  | "server";

// Every id a page had before (#5000): links, the command palette and the
// search resolve them here. `page` opens that entry of a list page.
export const OLD_SECTIONS = {
  account: { to: "general", name: "Account" },
  appearance: { to: "general", name: "Appearance" },
  input: { to: "terminal", name: "Keyboard & input" },
  skills: { to: "context", name: "Skills" },
  "agent-context": { to: "context", name: "Agent context & skills" },
  "mcp-servers": { to: "context", name: "MCP servers" },
  launchers: { to: "agents", name: "Launchers" },
  models: { to: "agents", name: "Models" },
  runway: { to: "agents", name: "Runway usage limits", page: "runway" },
  dock: { to: "projects", name: "Dock & previews" },
  // Its one setting, on or off, is per host now; the cookies are on Projects.
  browser: { to: "hosts", name: "Browser" },
  integrations: { to: "github", name: "Integrations" },
  "review-relay": { to: "github", name: "Review relay" },
} as const satisfies Record<string, { to: SettingsSection; name: string; page?: string }>;

export type SettingsSectionLink = SettingsSection | keyof typeof OLD_SECTIONS;

export function resolveSettingsSection(link: SettingsSectionLink): {
  section: SettingsSection;
  page: string | null;
} {
  const old: { to: SettingsSection; page?: string } | undefined =
    OLD_SECTIONS[link as keyof typeof OLD_SECTIONS];
  return old
    ? { section: old.to, page: old.page ?? null }
    : { section: link as SettingsSection, page: null };
}

type SettingsNavGroup = "Personal" | "Agents" | "Work" | "Connections" | "System";

// Nav order is this array's order; a group heading is rendered before the
// first section of each group.
export const SECTIONS: Array<{
  id: SettingsSection;
  group: SettingsNavGroup;
  title: string;
  desc: string;
  icon: (size: number) => React.ReactNode;
}> = [
  {
    id: "general",
    group: "Personal",
    title: "General",
    desc: "Your account and how Mullion looks.",
    icon: (size) => <AccountIcon size={size} />,
  },
  {
    id: "terminal",
    group: "Personal",
    title: "Terminal & input",
    desc: "The terminal's look, clipboard, keys and voice dictation.",
    icon: (size) => <TerminalPromptIcon size={size} />,
  },
  {
    id: "notifications",
    group: "Personal",
    title: "Notifications",
    desc: "Attention alerts and how they reach you.",
    icon: (size) => <BellIcon size={size} />,
  },
  {
    id: "agents",
    group: "Agents",
    title: "Agents",
    desc: "Each agent's state per host, models and launch settings.",
    icon: (size) => <BoltIcon size={size} />,
  },
  {
    id: "context",
    group: "Agents",
    title: "Context & tools",
    desc: "What Mullion adds to every session, installed skills and MCP servers.",
    icon: (size) => <SkillIcon size={size} />,
  },
  {
    id: "sessions",
    group: "Agents",
    title: "Sessions",
    desc: "Naming, visibility, child sessions, and cleanup.",
    icon: (size) => <LayersIcon size={size} />,
  },
  {
    id: "tasks",
    group: "Agents",
    title: "Task Master",
    desc: "Autonomous task claiming and its safety limits.",
    icon: (size) => <BotIcon size={size} />,
  },
  {
    id: "projects",
    group: "Work",
    title: "Projects & previews",
    desc: "Repositories, preview worktrees, dev servers and browser sign-in.",
    icon: (size) => <FolderIcon size={size} />,
  },
  {
    id: "devices",
    group: "Work",
    title: "Devices",
    desc: "Android emulators and phones streamed into the dashboard.",
    icon: (size) => <DeviceIcon size={size} />,
  },
  {
    id: "hosts",
    group: "Work",
    title: "Hosts",
    desc: "The machines sessions run on, and what differs between them.",
    icon: (size) => <HostsIcon size={size} />,
  },
  {
    id: "github",
    group: "Connections",
    title: "GitHub & reviews",
    desc: "GitHub account, Apps, webhooks and who reviews pull requests.",
    icon: (size) => <GitHubIcon size={size} />,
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
    desc: "Version, diagnostics, addresses and automation tokens.",
    icon: (size) => <ServerRackIcon size={size} />,
  },
];

// The settings filter, shared by the desktop nav rail (Settings.tsx) and the
// phone list (Settings.tsx, `phone`) so the two agree on what a
// query finds (issue #1880). The phone's list had no filter at all, so
// finding one of the sections meant scrolling; the desktop's had one.
//
// A query matches the page's NAME, its old names, its DESCRIPTION, and the
// control text the page holds (SEARCH_INDEX).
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
      Object.values(OLD_SECTIONS).some(
        (old) => old.to === s.id && old.name.toLowerCase().includes(q),
      ) ||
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
  { section: "general", text: "account identity username email authentication sign out logout" },
  { section: "general", text: "theme dark light system" },
  { section: "general", text: "sidebar density comfortable compact" },
  { section: "general", text: "layout auto phone tablet desktop foldable" },
  { section: "terminal", text: "terminal font family geist jetbrains ibm plex sf mono menlo" },
  { section: "terminal", text: "font size" },
  { section: "terminal", text: "pane padding margin inset panel edge" },
  { section: "terminal", text: "color scheme tokyo night dracula solarized gruvbox one dark" },
  { section: "terminal", text: "cursor style block bar underline blink" },
  { section: "terminal", text: "scrollback lines history" },
  { section: "terminal", text: "auto reconnect drop" },
  { section: "terminal", text: "copy on select clipboard" },
  { section: "terminal", text: "allow programs set clipboard write osc 52" },
  { section: "terminal", text: "paste on right click" },
  { section: "terminal", text: "key conflict handling ctrl r l k reverse search clear kill line" },
  {
    section: "terminal",
    text: "clipboard shortcuts ctrl v paste ctrl c copy selection sigint insert",
  },
  {
    section: "terminal",
    text: "keyboard shortcuts command palette escape right sidebar find scrollback copy selection copy mode",
  },
  {
    section: "terminal",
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
  { section: "sessions", text: "event history persistence retention days cap rate limit" },
  {
    section: "agents",
    text: "detected clis shells agents check all hosts version update refresh",
  },
  { section: "agents", text: "ai agents skip permissions status show hide" },
  { section: "agents", text: "default shell" },
  { section: "agents", text: "default agent" },
  { section: "agents", text: "global launchers manage actions" },
  {
    section: "agents",
    text: "default model tier max high medium low claude code opus sonnet haiku fable opusplan",
  },
  { section: "agents", text: "codex model gpt" },
  { section: "agents", text: "agy antigravity gemini mcode minimax grok pi model" },
  { section: "agents", text: "opencode models small background model" },
  { section: "context", text: "inject agent guide session start context" },
  { section: "context", text: "inject project briefing pinned note" },
  { section: "context", text: "workflow conventions wizard branching merge review policy" },
  { section: "context", text: "mullion tooling bundle sync re-sync remove" },
  {
    section: "context",
    text: "skills subagents slash commands claude codex opencode agy installed",
  },
  {
    section: "context",
    text: "mcp servers model context protocol command url args env headers stdio http secret",
  },
  { section: "tasks", text: "task master enable autonomous claim board" },
  {
    section: "tasks",
    text: "model tier per step feature build orchestrator reviewer repair ci fix rebase conflict pr comment round subagent delegate",
  },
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
  { section: "tasks", text: "default agent default review agent per-project" },
  { section: "hosts", text: "project roots folder add root directory discovery" },
  { section: "projects", text: "discover now rescan" },
  { section: "projects", text: "git auto fetch interval origin" },
  { section: "projects", text: "global config directory" },
  { section: "projects", text: "worktree refresh branch sync monitor hmr preview" },
  { section: "projects", text: "detect dev servers vite next port preview" },
  { section: "projects", text: "docker compose services logs auto attach" },
  { section: "projects", text: "browser cookies import chrome firefox profile signed in" },
  { section: "devices", text: "android emulator avd adb scrcpy device panel phone" },
  { section: "devices", text: "new device create stop delete pair wireless" },
  { section: "devices", text: "sdk system images install licenses" },
  { section: "hosts", text: "remote host agent register pair add" },
  { section: "hosts", text: "browser panes enable chromium" },
  { section: "hosts", text: "android emulator graphics gpu software rendering" },
  { section: "hosts", text: "max task workers role worker burst park cpu memory rename remove" },
  { section: "server", text: "dashboard url public address agent pairing address" },
  { section: "server", text: "automation tokens api" },
  { section: "hosts", text: "test connection ping online offline" },
  { section: "hosts", text: "cascade delete host projects" },
  { section: "hosts", text: "agent update version skew self-update" },
  { section: "hosts", text: "ssh agent bridge pair laptop 1password forward helper revoke" },
  { section: "github", text: "github personal access token pat connect disconnect" },
  { section: "github", text: "issues pull requests actions device flow oauth" },
  { section: "github", text: "webhooks real-time updates" },
  { section: "github", text: "github app reviewer app private key rotate installation" },
  {
    section: "github",
    text: "hermes review relay reviewer api key connection model prompt repository triage ledger cooldown approval",
  },
  { section: "agents", text: "runway quota usage provider mapping admin key poll interval" },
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
  // The rows' own labels, where no entry above already holds one. A test
  // reads them from the pages' sources and names each one missing here.
  { section: "general", text: "layout mode \u00b7 balance panes after dragging" },
  {
    section: "terminal",
    text: "cursor blink \u00b7 paste on right-click \u00b7 allow programs to set the clipboard \u00b7 auto-reconnect \u00b7 ctrl + r \u00b7 ctrl + l \u00b7 ctrl + k \u00b7 ctrl + v \u00b7 ctrl + c \u00b7 enable dictation \u00b7 dictation hotkey \u00b7 dictation language \u00b7 share microphone with clis \u00b7 key conflicts \u00b7 settings \u00b7 git view \u00b7 github view \u00b7 workspace / tasks \u00b7 dismiss \u00b7 find in scrollback \u00b7 voice dictation hotkey",
  },
  {
    section: "notifications",
    text: "push notification \u00b7 status notifications \u00b7 auto-focus on attention",
  },
  {
    section: "agents",
    text: "show in the launcher \u00b7 runway server url \u00b7 poll interval (seconds) \u00b7 quota headroom (%) \u00b7 actions.json \u00b7 skip permission prompts \u00b7 update automatically \u00b7 copy path",
  },
  {
    section: "context",
    text: "inject mullion tooling bundle \u00b7 shared mcp servers \u00b7 name \u00b7 transport \u00b7 enabled \u00b7 arguments \u00b7 environment variables \u00b7 environment variable \u00b7 bundle sync status",
  },
  {
    section: "sessions",
    text: "new-session name pattern \u00b7 agents ask before irreversible actions \u00b7 disable claude in chrome \u00b7 git identity \u00b7 show exited & killed sessions \u00b7 fan-out quota warning \u00b7 auto-open child session panels \u00b7 tell the parent when a child finishes or needs a human \u00b7 continue a session after a usage limit resets \u00b7 persist session event history \u00b7 event history retention \u00b7 event history cap per session",
  },
  {
    section: "tasks",
    text: "enable task master \u00b7 max tasks in review \u00b7 feature build budget \u00b7 providers \u00b7 use the next provider when one is out \u00b7 automatic fix-up rounds \u00b7 skip permissions on unattended spawns \u00b7 avoid file overlap \u00b7 files that may overlap \u00b7 slow claiming: host load \u00b7 slow claiming: provider quota \u00b7 slow claiming: rate-limited tasks \u00b7 auto-adopt rebased remote head \u00b7 lean launch \u00b7 worker startup timeout \u00b7 progress-comment throttle \u00b7 rate-limit grace period \u00b7 longest rate-limit park \u00b7 review-agent ci wait \u00b7 auto-approve worker follow-ups \u00b7 sign task commits \u00b7 retry after a review rate limit \u00b7 trusted github logins \u00b7 nit sweep: batch size \u00b7 nit sweep: longest wait \u00b7 nit sweep: approve automatically \u00b7 slowing down, file overlap, reviews, nit sweep, trusted logins \u00b7 model per tier \u00b7 reviews \u00b7 repair rounds \u00b7 handing work to subagents",
  },
  {
    section: "projects",
    text: "auto-detect checkouts on other hosts \u00b7 readable paths \u00b7 git auto-fetch interval \u00b7 refresh worktree on agent commits \u00b7 detect dev servers in plain sessions \u00b7 auto-attach docker logs \u00b7 detect checkouts now \u00b7 import source \u00b7 cookies file path \u00b7 upload cookies file \u00b7 label \u00b7 duplicate projects",
  },
  {
    section: "hosts",
    text: "flag offline hosts after \u00b7 capabilities \u00b7 protocol \u00b7 session environment \u00b7 project folder \u00b7 park host \u00b7 task limits \u00b7 status \u00b7 ssh agent bridges (all hosts) \u00b7 rename or remove \u00b7 details \u00b7 runs as \u00b7 sessions directory \u00b7 global config directory \u00b7 browser automation \u00b7 ssh agent socket \u00b7 guaranteed cpu \u00b7 cpu when idle \u00b7 background memory \u00b7 pairing link \u00b7 server address \u00b7 pairing code \u00b7 install command (linux / macos) \u00b7 install command (windows powershell)",
  },
  {
    section: "github",
    text: "api url \u00b7 task master reviews \u00b7 prompt path \u00b7 triage prompt repository \u00b7 triage prompt path \u00b7 reviewer bot login \u00b7 ledger check-run name \u00b7 after an approval \u00b7 app id \u00b7 recent reviews \u00b7 prompts \u00b7 policy",
  },
  {
    section: "devices",
    text: "new address \u00b7 host \u00b7 virtual device \u00b7 new virtual device name \u00b7 device profile \u00b7 ram \u00b7 sd card \u00b7 data partition \u00b7 name \u00b7 simulator \u00b7 new simulator name \u00b7 device type \u00b7 runtime",
  },
  {
    section: "storage",
    text: "unused anonymous volumes \u00b7 unused system images \u00b7 idle for at least",
  },
];
