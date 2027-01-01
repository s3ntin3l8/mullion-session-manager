// The agent protocol registry (issue #2248): the ONE place that names what a
// Mullion agent can be asked to do. The agent's `GET /internal/protocol`
// answers from it and the primary's support checks read it, so neither side
// keeps a list of its own that can drift.
//
// This is independent of the release version: two hosts on different releases
// are compatible while the primary's range includes the agent's
// `protocolVersion`, and what an agent supports is what it advertises, not
// what its version string implies.

/** The protocol revision this build speaks (bump on a breaking wire change). */
export const PROTOCOL_VERSION = 1;

/** The inclusive range of agent `protocolVersion`s this build can drive. */
const SUPPORTED_PROTOCOL_RANGE = { min: 1, max: 1 } as const;

/**
 * Operations an agent can perform, by route family. Add a name when a family
 * of `/internal/*` routes is introduced; never reuse one for a new meaning.
 */
export const AGENT_OPERATIONS = [
  "sessions",
  "session-control",
  "session-transcript",
  // Issue #3996: `GET /internal/sessions/:id/subagents/:agentId/transcript`.
  "session-subagent-transcript",
  // Issue #4176: `POST /internal/sessions/:id/usage`.
  "session-usage",
  "git",
  "git-worktrees",
  "project-files",
  "project-discovery",
  "skills",
  "agent-rules",
  "dock",
  "previews",
  "browser",
  "browser-targets",
  // Issue #2688: the agent keys its browser contexts by the preview endpoint
  // (`?endpoint=`, the spawn body's `browserTarget.endpoint`) and accepts a
  // later target (`POST /internal/sessions/:id/browser-target`). An agent
  // without it ignores or strips the endpoint, so the primary sends the legacy
  // (empty) endpoint on every path and the panel and `use_browser` share one
  // context.
  "browser-endpoints",
  // The session browser's file actions: `upload` and `download` with `save`
  // (src/services/browser-file-transfer.ts). An agent without it rejects
  // `upload` as an unknown action and strips `save`, so the primary refuses
  // both with a 501 instead.
  "browser-files",
  "uploads",
  "updates",
  "capacity",
  "capabilities",
  "agent-detect",
  // Issue #4881: `POST /internal/agents/refresh`, a forced CLI detection.
  "agent-refresh",
  // Issue #4994: `POST /internal/agents/:cli/:action`, install or update a CLI.
  "agent-change",
  // Issue #4992: `GET /internal/models/:cli`.
  "model-lists",
  "setup",
  "scaffold",
  // Issue #4422: `POST /internal/git-setup-worktree/retire`, the check made
  // before a setup scratch worktree is written over or removed.
  "setup-retire",
  "bundle-sync",
  "terminal-palette",
  // Issue #4205: `PUT /internal/background-pool`.
  "background-pool",
  // Issue #4988: `PUT /internal/host-settings`.
  "host-settings",
  // `expectedMtimeMs` on the agent-rules and dock-config writes. An agent
  // without it strips the field and writes unchecked.
  "file-mtime-check",
  // Issue #2451: the agent serves request/response operations over its OUTBOUND
  // channel (src/shared/agent-channel.ts). A support flag for the transport,
  // not a route family.
  "channel-requests",
  // Issue #2571: attach, events, control relay and ssh-agent over the channel.
  "channel-streams",
] as const;
export type AgentOperation = (typeof AGENT_OPERATIONS)[number];

/** See "browser-files" above. */
export const BROWSER_FILES_OPERATION: AgentOperation = "browser-files";

/** See "file-mtime-check" above. */
export const FILE_MTIME_CHECK_OPERATION: AgentOperation = "file-mtime-check";

/**
 * Optional fields of the agent's spawn body (`POST /internal/sessions`). An old
 * agent's `additionalProperties: false` schema silently strips a field it
 * does not know, so the primary must know before sending one.
 */
export const AGENT_LAUNCH_OPTIONS = [
  "skipPermissions",
  "promptsOn",
  "initialPrompt",
  "seedPrompt",
  // An agent that strips it starts a new conversation instead of resuming.
  "resumeAgentSessionId",
  "projectId",
  "env",
  "briefingOverride",
  "workflowConventionsText",
  "projectSkill",
  "projectReviewerAgent",
  "injectAgentGuide",
  "injectProjectBriefing",
  "injectMullionBundle",
  // Not a required launch option (launch-requirements.ts): an agent that
  // strips it launches a session that never asks, which is the old behaviour.
  "mcpConfirm",
  // `sessions.claudeNoChrome`. Not required: an agent that strips it launches
  // with Claude in Chrome available.
  "claudeNoChrome",
  // `taskMaster.leanLaunch`. Not required: an agent that strips it launches a
  // task session with every MCP server.
  "leanLaunch",
  // `taskMaster.signCommits`. Not required: an agent that strips it launches a
  // task session with the host's own signing config, as before.
  "signCommits",
  // The user's extra MCP servers (`AppSettings.mcpServers`). Not required: an
  // agent that strips it launches the session without them.
  "mcpServers",
  "model",
  "smallModel",
  "taskId",
  "githubAuth",
  "gitIdentity",
  // Issue #2639: the session's browser target, resolved on the primary. An
  // agent without it cannot know which target its hook-socket browser serves.
  "browserTarget",
  // #2857: the creating dashboard's terminal palette. Cosmetic and best-effort:
  // deliberately NOT a required launch option (launch-requirements.ts), so an
  // agent without it still spawns and answers from its own global palette.
  "palette",
  // A child session's lower CPU/IO priority. Not a required launch option: an
  // agent that strips it still launches the child, without the limits.
  "background",
  // #3175: `reattachOnly` (and its `replayStopSince`) on the spawn body — attach
  // to a session whose dtach master survived and never launch a new program.
  // An agent without it strips the field and would spawn, so the primary
  // gates on it before sending either.
  "reattachOnly",
  "replayStopSince",
] as const;
export type AgentLaunchOption = (typeof AGENT_LAUNCH_OPTIONS)[number];

export interface AgentProtocolInfo {
  protocolVersion: number;
  operations: string[];
  launchOptions: string[];
}

/** What this build advertises on `GET /internal/protocol`. */
export function localProtocolInfo(): AgentProtocolInfo {
  return {
    protocolVersion: PROTOCOL_VERSION,
    operations: [...AGENT_OPERATIONS],
    launchOptions: [...AGENT_LAUNCH_OPTIONS],
  };
}

const LATE_OPERATIONS: ReadonlySet<string> = new Set([
  "agent-detect",
  "capabilities",
  "updates",
  "channel-requests",
  "channel-streams",
  "browser-targets",
  "browser-endpoints",
  "browser-files",
  "session-subagent-transcript",
  "background-pool",
  "host-settings",
  "session-usage",
  "file-mtime-check",
  "setup-retire",
  "agent-refresh",
  "agent-change",
  "model-lists",
]);

/**
 * What an agent that predates the handshake (404 on `/internal/protocol`) is
 * assumed to support: the operations and launch options that existed before it.
 * Frozen — new registry entries are NOT added here, so a legacy host reads as
 * lacking them.
 */
export const LEGACY_BASELINE: Readonly<AgentProtocolInfo> = Object.freeze({
  protocolVersion: 0,
  // Routes added after the first agent builds, each one already known to 404
  // on an old agent elsewhere in the primary (#2240, #2306, #647).
  operations: Object.freeze(
    AGENT_OPERATIONS.filter((op) => !LATE_OPERATIONS.has(op)),
  ) as unknown as string[],
  launchOptions: Object.freeze([
    "skipPermissions",
    "initialPrompt",
    "seedPrompt",
    "projectId",
    "env",
  ]) as unknown as string[],
});

/** True when `protocolVersion` is inside the range this build can drive. */
export function isProtocolCompatible(protocolVersion: number): boolean {
  return (
    protocolVersion >= SUPPORTED_PROTOCOL_RANGE.min &&
    protocolVersion <= SUPPORTED_PROTOCOL_RANGE.max
  );
}

/** Issue #2248 — what `GET /api/hosts` reports of a host's protocol handshake. */
export interface HostProtocolStatus {
  /** null for a legacy agent (no handshake route). */
  protocolVersion: number | null;
  /** The agent's protocol is outside the primary's supported range. */
  incompatible: boolean;
  /** Registry operations the host does not support (the remedy is Update). */
  missingOperations: string[];
  /** Launch options the host would silently drop; a launch needing one is refused. */
  missingLaunchOptions: string[];
  legacy: boolean;
}
