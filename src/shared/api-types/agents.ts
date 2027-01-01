// Shared API types for agent rules, the skills/agents bundle sync, the Browser pane's quick pick and Codex hook trust (#2412).
//
// The single declaration of each API shape here, used by both workspaces.
// Most were hand-copied into frontend/src/api/ before #2412; the backend
// module that produces one re-exports it, so its importers are unchanged, and
// the frontend imports it through src/shared/types.ts, the one entry point.
// Type-only: no runtime code, and no import from outside src/shared/ (an
// import back from types.ts would be a cycle).

import type { AgentCliId } from "../agent-clis.js";

export type CodexHookTrust = "trusted" | "pending" | "not-installed";

/** One shell or agent CLI as detected on one host (`detectAgents`). */
export interface DetectedAgent {
  id: string;
  title: string;
  command: string;
  kind: "shell" | "agent";
  available: boolean;
  /** Resolved absolute path, or null if not found on PATH. */
  path: string | null;
  /** Set when "not found" cannot be trusted, and no earlier good result could
   * stand in: `available: false` then means "could not be checked", NOT "not
   * installed". Three causes: the probe timed out (`"timeout"`), it failed to
   * run (`"error"`), or it ran cleanly but on an unverified PATH because the
   * interactive-PATH resolve failed transiently (also `"error"`). Omitted for
   * a probe that ran cleanly on a verified PATH. */
  probeError?: "timeout" | "error";
  /** The CLI is installed but no session can start it: `available` is false.
   * `windows-script`: only a `.cmd`, `.bat` or `.ps1` exists, which Git Bash
   * can't start by its bare name. Absent from an older agent. */
  blocked?: { path: string; reason: "windows-script" };
  /** Codex's `/hooks` trust status for Mullion's merged forwarder hooks
   * (issue #259), per machine. Only set for the "codex" agent. */
  hookTrust?: CodexHookTrust;
  /** The CLI's reported `x.y.z`, probed with its adapter's `versionProbe`
   * (issue #3812). Omitted when the agent is unavailable, or when the output
   * has no parseable version: unknown, never "older". */
  version?: string;
  /** Set (opencode only) when `version` is older than the adapter's minimum,
   * so the UI can say why a hosted session would fail to launch. */
  versionWarning?: string;
  /** Whether the CLI is signed in. Omitted: unknown. Never says who. */
  signIn?: "signed-in" | "signed-out";
  /** The hook-protocol `kind`s this agent's launch can ever produce (the
   * adapter's own `emits`), so the UI can hide status legend entries and
   * filters it can never reach. Empty for shells and for an agent with no hook
   * adapter (pi), which reach only the states derived from PTY output. */
  emits: readonly string[];
}

export type CliAction = "install" | "update";

/** One install or update of a CLI (its binary, `cli`) on one host. */
export interface CliJob {
  hostId: string;
  cli: string;
  action: CliAction;
  /** `queued`: another CLI is being changed on the same host. */
  state: "queued" | "running" | "done" | "failed";
  /** Why it failed, for a person. */
  reason: string | null;
  /** The version found afterwards. */
  version: string | null;
  finishedAt: string | null;
}

/** What the host that ran a job answers the primary. */
export interface CliChange {
  before: string | null;
  after: string | null;
  /** Why the command failed; null when it ended well. */
  failure: string | null;
  /** What detection found afterwards. */
  clis: DetectedAgent[];
}

/** What `GET /api/hosts/:id/agents/jobs` says of each CLI. */
export interface CliJobStatus {
  /** The last job since the server started. */
  job: CliJob | null;
  /** Why the CLI can't be changed now; null when it can. */
  blocked: string | null;
  /** Open sessions keep their version until they are restarted. */
  keepsSessions?: boolean;
  /** The host updates this CLI by itself. */
  autoUpdate?: boolean;
  /** The automatic update tried this release twice and stopped. */
  gaveUp?: boolean;
}

export interface BrowserDestination {
  /** Stable id of the entry: `dev-server`, `dock:<sessionId>`,
   * `compose:<stack>:<service>:<port>`, `target:<id>`, `branch:<slug>`. */
  key: string;
  group: "running" | "saved";
  kind: BrowserDestinationKind;
  label: string;
  /** Secondary text: the port, the stack, the destination. */
  detail: string | null;
  /** The address as seen from `hostId` (a bare port is that host's
   * `localhost`), or null when there is none to show. */
  address: string | null;
  /** The host the address is on: where `localhost` in it points. */
  hostId: string;
  /** A branch preview's slug. */
  previewSlug: string | null;
  /** A named target's id. */
  targetId: string | null;
}

export interface BrowserDestinations {
  destinations: BrowserDestination[];
  /** Why the running group is empty or incomplete, or null. */
  runningNote: string | null;
  /** With `?sessionId=`: the host that session's browser runs on, or why it
   * cannot be told; null without the query. The route adds it, so the
   * service's own result (listBrowserDestinations) leaves it out. */
  agentBrowser?: { hostId: string | null; reason: string | null } | null;
}

export type BrowserDestinationKind = "dev-server" | "dock" | "compose" | "target" | "branch";

export type AgentRuleAgent = "claude-code" | "codex" | "opencode" | "agy";

export type AgentRuleScope = "project" | "global";

export type AgentRuleStatus = "active" | "shadowed";

export interface AgentRuleTarget {
  id: string;
  agent: AgentRuleAgent;
  agentLabel: string;
  scope: AgentRuleScope;
  fileName: string;
  absolutePath: string;
  exists: boolean;
  size: number | null;
  mtimeMs: number | null;
  status: AgentRuleStatus | null;
  content: string | null;
  /** Set when `content` was withheld because the file exceeds
   * MAX_RULE_FILE_BYTES — the target still reports exists/size/mtime, just
   * not the body. */
  truncated: boolean;
  /** Set when the resolved path is itself a symlink (issue #431, Hermes
   * review on PR #458) — `content` is still populated (informational), but
   * writeAgentRule refuses to save through it (AgentRuleSymlinkError), so
   * the UI should treat this target as read-only rather than offer an edit
   * whose Save is guaranteed to fail. */
  isSymlink: boolean;
}

export type BundleSyncCli = AgentCliId;

export type BundleSyncStatus = "synced" | "not-synced" | "stale" | "n-a" | "disabled";

export interface BundleSyncCliStatus {
  cli: BundleSyncCli;
  /** From agent-detect.ts's getCachedAgents() — whether this CLI's binary
   * was found on PATH at all, independent of whether Mullion has ever
   * synced content to it. */
  detected: boolean;
  skills: BundleSyncCliFieldStatus;
  agents: BundleSyncCliAgentsStatus;
}

export interface BundleSyncStatusReport {
  enabled: boolean;
  /** The shipped bundle's content hash as of the last successful sync, or
   * `null` when disabled or never synced. */
  bundleHash: string | null;
  manifestPath: string;
  clis: BundleSyncCliStatus[];
}

export interface BundleSyncCliFieldStatus {
  status: BundleSyncStatus;
  root: string;
  count: number;
}

export interface BundleSyncCliAgentsStatus {
  status: BundleSyncStatus;
  // null for codex ("n-a" — no per-agent file format, so there's no root to
  // report either).
  root: string | null;
  count: number;
}

/** `GET /api/models/:cli` — a CLI's models and the hosts that offer each. */
export interface ModelList {
  /** The hosts that have a list for this CLI. */
  hosts: { id: string; name: string }[];
  models: { id: string; hosts: string[] }[];
}
