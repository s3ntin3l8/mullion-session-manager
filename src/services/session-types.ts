import type { GitIdentity } from "./git-env.js";
import type { SessionGithubAuth } from "./session-github-token.js";
import type { HookMessageKind, BackgroundTask } from "./hook-protocol.js";
import type { AttentionSignalKind } from "./attention-detect.js";
import type { McpServerEntry, SubagentInfo } from "../shared/types.js";
export type { SubagentInfo } from "../shared/types.js";

export interface CreateSessionOptions {
  /** An agent spawned this session (it has a parent): it launches with the
   * background CPU/IO constraints (launch-plan.ts). Decided on the primary. */
  background?: boolean;
  /** #4628 — for a relaunch from a row, which carries no `githubAuth`: keeps a
   * restricted session on the task credential chain. The token itself is then
   * recovered on demand (session-github-auth.ts). */
  githubAuthMode?: "task";
  id: string;
  cwd: string;
  /** Shell command line to run inside the session, e.g. "claude", "bash". */
  command: string;
  cols: number;
  rows: number;
  /** Append the agent's skip-permissions flag (getSkipPermissionFlag()). Default false. */
  skipPermissions?: boolean;
  /** #2211 — make the agent ask even where its own config would not. Ignored
   * with skipPermissions; only opencode needs it. */
  promptsOn?: boolean;
  /**
   * A prompt that starts the agent's first turn, passed as argv through the adapter's
   * `initialPromptArgs`. Ignored for an agent without that form. stashSeed's
   * `additionalContext` cannot replace it: that injects context but starts no turn.
   */
  initialPrompt?: string;
  /**
   * Context to inject without submitting a turn (#678), for an adapter that has no
   * `initialPromptArgs`. See PtyManager.stashSeed and HookAdapterContext.seedPrompt.
   */
  seedPrompt?: string;
  /**
   * The agent conversation to resume, after a promote copied it into this worktree or a host
   * reboot. Passed as argv before `initialPrompt`, so the prompt is that conversation's next
   * turn. Ignored if the adapter cannot resume.
   */
  resumeAgentSessionId?: string;
  projectId?: number;
  /**
   * Extra env vars from sessions.env (#822). Applied before every Mullion-owned variable, so
   * they cannot override one.
   */
  env?: Record<string, string>;
  /**
   * The project's pinned note (#942). Like the options below, it is resolved on the primary by
   * session-lifecycle.ts and passed along, because a remote agent host has no database.
   */
  briefingOverride?: string;
  /** See HookAdapterContext.projectSkill. */
  projectSkill?: string;
  /** See HookAdapterContext.projectReviewerAgent. */
  projectReviewerAgent?: string;
  /** See HookAdapterContext.model. */
  model?: string;
  /** opencode's `small_model` (#958). */
  smallModel?: string;
  /**
   * sessions.injectAgentGuide merged with the project's override. Wins over the live
   * getInjectAgentGuide(); a caller that omits it gets the global setting.
   */
  injectAgentGuide?: boolean;
  /** Same as `injectAgentGuide`, for sessions.injectProjectBriefing. */
  injectProjectBriefing?: boolean;
  /**
   * Same as `injectAgentGuide`, for sessions.injectMullionBundle, which has no project
   * override.
   */
  injectMullionBundle?: boolean;
  /**
   * Whether the `mullion` MCP server asks the human before a destructive tool runs. Off for
   * Task Master, agent-spawned and skip-permissions sessions. Absent means off, with no live
   * fallback: wrongly on, an unattended session would stall on a dialog nobody answers.
   */
  mcpConfirm?: boolean;
  /** The sessions.claudeNoChrome setting, resolved on the primary —
   * HookAdapterContext.claudeNoChrome. Absent = off. */
  claudeNoChrome?: boolean;
  /** The taskMaster.leanLaunch setting, resolved on the primary —
   * HookAdapterContext.leanLaunch. Absent = off. */
  leanLaunch?: boolean;
  /** The taskMaster.signCommits setting, resolved on the primary —
   * LaunchPlanSession.signCommits. Only a task session reads it; absent = off. */
  signCommits?: boolean;
  /**
   * The user's enabled extra MCP servers, with `${VAR}` unresolved: each host resolves it
   * against its own environment at launch.
   */
  mcpServers?: Record<string, McpServerEntry>;
  /** #3175 — never launch: a dead dtach master makes spawn throw ReattachOnlyDeadError. */
  reattachOnly?: boolean;
  /**
   * The workflow-conventions text (#937), already gated on the project's setting. Undefined or
   * empty injects nothing.
   */
  workflowConventionsText?: string;
  /**
   * Set only for sessions Task Master spawns: the opencode and codex adapters then deny skills
   * that wait for a human. Not persisted, because a reattach keeps the launch-time config.
   */
  taskId?: number;
  /** The git identity for this session's commits — see LaunchPlanSession.gitIdentity. */
  gitIdentity?: GitIdentity;
  /** #2246 — the GitHub credential this session's own git/gh may use, resolved
   * on the primary (session-github-auth.ts). getOrCreate keeps it in memory
   * (session-github-token.ts); only its `mode` reaches the launch plan. */
  githubAuth?: SessionGithubAuth;
}

export interface ToolInFlight {
  tool: string;
  summary: string | null;
  startedAt: number;
}

export interface SessionInfo {
  /** When a person last submitted input in the terminal (not Mullion or an
   * agent). Absent from a host running an older build. */
  lastSubmitAt?: number | null;
  id: string;
  cwd: string;
  /**
   * The shell's directory as last announced through OSC 7, or null. `cwd` is the fixed spawn
   * directory, so git status and branch must follow this one once the shell moves into a
   * worktree.
   */
  liveCwd: string | null;
  browserUrl: string | null;
  command: string;
  cols: number;
  rows: number;
  createdAt: number;
  alive: boolean;
  subscriberCount: number;
  /** Ms-epoch of the last PTY output, or null if none has arrived yet. */
  lastActivityAt: number | null;
  /**
   * A heuristic: "working" if the terminal title says so, or if output persisted for SUSTAIN_MS
   * and does not follow a keystroke (which would be echo).
   */
  activity: "working" | "idle";
  /** True while an attention signal is confirmed; see advanceAttention() in attention-detect.ts. */
  attention: boolean;
  /** When attention was last confirmed, or null once cleared. */
  attentionAt: number | null;
  /** The last OSC 0/2 title; some agent CLIs report their status in it. */
  lastTitle: string | null;
  /**
   * A summary over `gates`: "waiting" while at least one gate waits, then the last decision.
   * "lapsed" means nobody answered (timeout, dropped connection, shutdown) and the agent's own
   * prompt took over; a restored "waiting" becomes "lapsed" on reattach, because no gate
   * connection survives a restart.
   */
  gateState: "idle" | "waiting" | "approved" | "denied" | "lapsed";
  /** The prompt of the oldest waiting gate, or null. */
  gatePrompt: string | null;
  /** When the oldest waiting gate was registered, or null. */
  gateAt: number | null;
  /**
   * Every waiting gate, oldest first, each resolvable by its id. Not persisted, so empty after
   * a restart.
   */
  gates: Array<{ gateId: string; prompt: string; at: number }>;
  /** "pending" while a model-invoked `promote_request` waits for a human (#271). */
  promoteState: "idle" | "pending" | "accepted" | "declined";
  /** The model's summary while promoteState is "pending", else null. */
  promoteSummary: string | null;
  /** The base ref the model suggested alongside `promoteSummary`, if any. */
  promoteSuggestedBaseRef: string | null;
  /** When promoteState became "pending", or null. */
  promoteAt: number | null;
  /** "pending" while the agent waits for permission to use a tool. */
  permissionState: "idle" | "pending";
  /** When permissionState became "pending", or null. Used by the staleness sweep. */
  permissionAt: number | null;
  /** "pending" while the agent's plan waits for human review. */
  planState: "idle" | "pending";
  /** When planState became "pending", or null. */
  planAt: number | null;
  /** Set by a StopFailure hook (API error) or a PostToolUseFailure hook. */
  errorState: "idle" | "api_error" | "tool_failure";
  /**
   * When `errorState` was set, or null, so the staleness sweep can expire an error whose
   * resolving hook never came.
   */
  errorAt: number | null;
  /** Why the session ended, from a SessionEnd hook. */
  endedReason: string | null;
  /** The exit code, when the SessionEnd hook can report one. */
  exitCode: number | null;
  /** The latest known branch of this session's worktree, or null. */
  liveBranch: string | null;
  /**
   * The agent CLI's own conversation id, or null until reported. Used to promote or restore the
   * conversation and to read token usage.
   */
  agentSessionId: string | null;
  /**
   * The tool call currently running (Claude Code only, #4197). While set, silence is not read
   * as waiting for input. An older agent host omits it, which reads as null.
   */
  toolInFlight: ToolInFlight | null;
  /**
   * Which signal is confirmed, or null: why a session is `needs_input`. Do not use it to detect
   * `finished`; see `lastTurnEndedAt`.
   */
  attentionKind: AttentionSignalKind | null;
  /**
   * A short label for `errorState`: the API error type (or its text), or the failing tool's
   * name.
   */
  errorDetail: string | null;
  /** #4399 — the live `api_error` is transient although `errorDetail` is free
   * text (StopFailureHookMessage.transient). Optional: a remote host on an
   * older build does not send it. */
  errorTransient?: boolean;
  /**
   * The last Stop/progress hook's message, cleared when a new turn begins so it never describes
   * an earlier one.
   */
  lastAssistantMessage: string | null;
  /**
   * The current todo item. Kept across turns, cleared when the latest `todo` message reports a
   * terminal status. opencode sends one message per item, so another item finishing can clear
   * it early.
   */
  currentTodo: { content: string; status: string } | null;
  /** "compacting" between PreCompact and PostCompact (Claude Code only). */
  compactState: "idle" | "compacting";
  /** When compactState became "compacting", or null. */
  compactAt: number | null;
  /** SubagentStart hooks not yet matched by a SubagentStop (Claude Code only). */
  subagentCount: number;
  /**
   * When a subagent last started while the count is above zero, else null. Used by the
   * staleness sweep.
   */
  subagentCountAt: number | null;
  /**
   * Named subagents, oldest first. May be shorter than `subagentCount`, because not every
   * adapter reports their identity.
   */
  subagents: SubagentInfo[];
  /** "pending" while an MCP server's elicitation waits for a human (Claude Code only). */
  elicitationState: "idle" | "pending";
  /** The MCP server behind the pending elicitation, or null. */
  elicitationServer: string | null;
  /** When elicitationState became "pending", or null. */
  elicitationAt: number | null;
  /** "pending" while an opencode question waits for an answer. */
  questionState: "idle" | "pending";
  /** The first question's short label, or null while idle. */
  questionHeader: string | null;
  /** When questionState became "pending", or null. */
  questionAt: number | null;
  /**
   * When the turn last ended, held until a new turn starts, a human keystroke or an exit. A
   * latch rather than attentionKind === "agentIdle", because output clears that kind and the
   * `finished` status would flicker.
   */
  lastTurnEndedAt: number | null;
  /** When a hook last showed the agent loop running (`turn_start`, a
   * non-"done" `progress`, `tool_done`). Absent from an agent host that
   * predates it. */
  turnResumedAt?: number | null;
  /** A hook showed a turn begin and nothing showed it end, also while the agent
   * prints nothing, and across a restart. Absent from an older agent host. */
  turnMayBeOpen?: boolean;
  /** The last turn end that meant the work is done; see AttentionTracker.workFinishedAt. */
  workFinishedAt: number | null;
  /**
   * The host's event counter (#1962), so a primary waiting on a remote session compares against
   * the right one. An older agent host omits it, and the wait then runs without that guard.
   */
  eventSeqHead?: number;
  /**
   * A prompted turn has begun and not ended; `sessions.prompt` + `wait` refuses such a child.
   * An older agent host omits it.
   */
  agentTurnInFlight?: boolean;
  /**
   * The raw task list from the last hook message that carried one. Cleared when a new turn
   * starts, a prompt is submitted, or on respawn.
   */
  backgroundTasks: BackgroundTask[];
  /**
   * When `backgroundTasks` was last reported with outstanding work, or null. Used by the
   * staleness sweep.
   */
  backgroundTasksAt: number | null;
  /** `backgroundTasks` without the finished ones, filtered once here for every reader. */
  outstandingBackgroundTasks: BackgroundTask[];
  /**
   * Whether the state came from the saved state file. Separates "unknown until a hook arrives"
   * from "nothing pending" after a restart (#323).
   */
  stateRestored: boolean;
  /**
   * Launched by a different Mullion version than the one running, so its hooks may be out of
   * date and it needs a restart.
   */
  staleHooks: boolean;
  /** The Mullion version the session was launched under, or null. */
  restoredVersion: string | null;
  /** The hook kinds the matched adapter can send; empty for shells and unmatched commands. */
  hookEmits: readonly HookMessageKind[];
  /**
   * A dev-server port detected in the scrollback and not yet accepted or dismissed (#404). Not
   * persisted: the next sweep finds it again.
   */
  pendingDevServerPort: string | null;
}
