// Session's state and the methods that own it: gates, subagents, transcripts, stale latches,
// the state file, spawn. The public Session in pty-manager.ts extends this; the split keeps
// both files under the line limit.
import * as pty from "node-pty";
import { attachPtyHost, type AttachClient } from "./pty-host-client.js";
import { readPtyHostToken } from "./pty-host-token.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { probeSocket, ReattachOnlyDeadError, removeStaleSocket } from "./unix-socket.js";
import { isPipePath } from "../cli/ipc-path.mjs";

// The running build's version, stamped on a session as launchedAtVersion.
import { appVersion as APP_VERSION } from "./app-version.js";
import { advanceAttention, INITIAL_ATTENTION_STATE } from "./attention-detect.js";
import { ProtocolTrace } from "./terminal-protocol-trace.js";
import { AttentionTracker } from "./attention-tracker.js";
import { GateRegistry } from "./gate-registry.js";
import {
  applyStoredState,
  restoreStateFields,
  type StoredStateFields,
  type StoredStateHost,
} from "./session-state-persistence.js";
import { SessionErrorState } from "./session-error-state.js";
import { buildHookContext } from "./session-hook-context.js";
import { wireAttachClient, type AttachWiringPorts } from "./session-attach-client.js";
import { sweepStaleLatches, isLatchStale, type StaleLatch } from "./stale-latch-sweep.js";
import { TerminalModeTracker } from "./terminal-mode-tracker.js";
import { buildSessionEnv } from "./session-env.js";
import type { HookMessageKind, HookMessage, ProgressHookMessage } from "./hook-protocol.js";
import { filterOutstandingBackgroundTasks } from "../shared/background-tasks.js";
import { getAdapterEmits } from "./hook-adapters/index.js";
import { sessionTranscriptSource } from "./session-transcript.js";
import type { TranscriptSource } from "./session-transcript.js";
import { lastMeaningfulLine, collapseAndTruncate } from "./terminal-text.js";
import { ScrollbackBuffer } from "./scrollback-buffer.js";
import { SessionStateFile, stateFilePath, type StoredSessionState } from "./session-state-file.js";
import { RedrawNudge } from "./redraw-nudge.js";
// Launching, probing and stopping go through the scope backend; see
// src/services/scope/types.ts.
import type { ScopeBackend } from "./scope/types.js";
import { buildLaunchPlan } from "./launch-plan.js";
import { TitleChangeDebouncer } from "./title-change-debouncer.js";
import { loadOrCreateHookToken } from "./hook-token.js";
import { isGenuineUserInput, isInterruptKey, isSubmitInput } from "./terminal-input-classify.js";
import { HOOK_HANDLERS, type SessionHookContext } from "./hook-handlers.js";
import { noteHookForAnswerStart } from "./answer-start-offsets.js";
import type { McpServerEntry, NotificationEvent } from "../shared/types.js";

// One session's PTY child, state and hook handling. How a session, its dtach
// master and the attach-client relate is described in pty-manager.ts.

import type { GitIdentity } from "./git-env.js";
import { type SessionGithubMode } from "./session-github-token.js";
import {
  publicSubagent,
  subagentTranscriptSource,
  type TrackedSubagent,
} from "./subagent-transcripts.js";

type DataListener = (chunk: Buffer) => void;
type ExitListener = () => void;

import { SessionEventBus } from "./session-event-bus.js";

import { clampTerminalSize } from "./terminal-size.js";
import { mcodeRateLimitDetectorFor, type McodeRateLimitDetector } from "./mcode-rate-limit.js";
import { homedir } from "node:os";
import type { ToolInFlight } from "./session-types.js";

// Cap on tracked subagents. Only finished ones are evicted, so many running ones can exceed it.
const MAX_TRACKED_SUBAGENTS = 50;

// Same limit as the other backpressure constants; see Session.write().
const WRITE_BACKPRESSURE_MAX_BYTES = 4 * 1024 * 1024;
// A program that reads its input drains the limit well within this window.
const WRITE_BACKPRESSURE_WINDOW_MS = 1000;

// Limit for launching the master, which normally takes milliseconds.
const BOOTSTRAP_MASTER_TIMEOUT_MS = 30_000;

// Output this soon after a latch was set is the prompt being drawn, not progress. Without it,
// every drawn prompt would look like activity and never go stale (#320).
const BLOCKED_STALE_GRACE_MS = 2_000;

// How long a session must be silent after real work before it counts as waiting for the user
// (#98). Longer than the working/idle thresholds, or every pause would ask for attention.
const SUSTAINED_SILENCE_MS = 10_000;

// The same for a session with hooks. Its hooks normally report the turn end, so this only
// catches a hook process that died. Long, because a startup splash can look like work followed
// by silence.
const HOOK_FALLBACK_SILENCE_MS = 60_000;

// How much of the tail to scan for a silence event's context line, which is always near the
// end.
const SILENCE_SCAN_TAIL_BYTES = 8 * 1024;

// Cap on that line. sessionEvents.payload has no size limit of its own.
const SILENCE_CONTEXT_MAX_CHARS = 120;

// A streak must last this long to count as work rather than one prompt draw.
const SUSTAIN_MS = 1_000;

const SESSION_ID_RE = /^\d+$/;

/**
 * Session ids are digit strings from the database. Reject anything else before it reaches a
 * path.
 */
export function assertValidSessionId(id: string): void {
  if (typeof id !== "string" || !SESSION_ID_RE.test(id)) {
    throw new Error(`Session id must be numeric, got: ${JSON.stringify(id)}`);
  }
}

export class SessionRuntime {
  readonly id: string;
  readonly cwd: string;
  readonly command: string;
  readonly socketPath: string;
  readonly createdAt: number;
  // Traces color/query/reply escapes in both directions; see terminal-protocol-trace.ts.
  protected readonly protocolTrace: ProtocolTrace;
  // This session's secret on the shared hook socket, passed in its env, so another session
  // cannot impersonate it (its own children can). Persisted, because the agent outlives this
  // process and keeps presenting the same value.
  readonly hookToken: string;
  // See PtyManager.hookSocketPath.
  readonly hookSocketPath: string;
  // See PtyManager.controlSocketPath. In the session's env, so the `mullion` CLI can use it.
  readonly controlSocketPath: string;
  // True on an agent host (#1627), which has no control socket: the CLI and MCP then say so
  // instead of failing to connect.
  readonly controlUnavailable: boolean;
  protected readonly sessionsDir: string;
  protected readonly scope: ScopeBackend;
  protected readonly sshAuthSock: string;
  // See HookAdapterContext.authEnabled.
  protected readonly authEnabled: boolean;
  // See HookAdapterContext.browserEnabled.
  protected readonly browserEnabled: boolean;
  // The setting as resolved when this session was created. The SessionStart hook reads it here
  // rather than from the settings, because only this value includes the project's override and
  // is right on a remote host (#884). Changing the setting needs a respawn.
  readonly injectAgentGuide: boolean;
  // As `injectAgentGuide`, for sessions.injectProjectBriefing.
  readonly injectProjectBriefing: boolean;
  // As `injectAgentGuide`, for sessions.injectMullionBundle.
  readonly injectMullionBundle: boolean;
  // CreateSessionOptions.mcpConfirm; public so the spawn paths can echo it back.
  readonly mcpConfirm: boolean;
  readonly claudeNoChrome: boolean;
  readonly leanLaunch: boolean;
  protected readonly signCommits: boolean;
  readonly mcpServers: Record<string, McpServerEntry> | undefined;
  // Whether permission prompts are bypassed. Public because hooks.ts auto-approves gates for
  // mcode, which has no such flag, only a host-wide config that Mullion must not change.
  readonly skipPermissions: boolean;
  readonly promptsOn: boolean;
  // Submitted by the first launch only. Never part of `command`, so a reattach does not submit
  // it again.
  protected readonly initialPrompt: string | undefined;
  protected readonly seedPrompt: string | undefined;
  protected readonly resumeAgentSessionId: string | undefined;
  protected readonly briefingOverride: string | undefined;
  protected readonly workflowConventionsText: string | undefined;
  protected readonly projectSkill: string | undefined;
  protected readonly projectReviewerAgent: string | undefined;
  protected readonly model: string | undefined;
  protected readonly smallModel: string | undefined;
  protected readonly gitIdentity: GitIdentity | undefined;
  // Which GitHub credential chain the launch sets up. The token itself is never kept on the
  // Session (#2246).
  protected readonly githubAuthMode: SessionGithubMode | undefined;
  // Set only for Task Master sessions; see CreateSessionOptions.taskId. Public so the spawn can
  // echo it back: an older agent host drops the field, and the skill denials are then not in
  // effect.
  readonly taskId: number | undefined;
  readonly background: boolean;
  private readonly workerNumber?: () => number | undefined;
  /**
   * Whether this session's scope runs in the background pool, for resource
   * sampling. Unlike `background`, it includes task sessions and is restored
   * from the state file after a restart. Never affects a launch.
   */
  inBackgroundPool: boolean;
  // Applied on every launch, a respawn included, unlike the one-time prompts above.
  protected readonly env: Record<string, string>;
  // Mutable only for repointProject (project merge, issue #2232).
  projectId: number | null;

  protected ptyProcess: AttachClient | null = null;
  protected cols: number;
  protected rows: number;
  protected readonly scrollbackBuffer = new ScrollbackBuffer();
  // Screen, mouse and paste modes. They survive a respawn and a restart, because the program
  // keeps running with them.
  protected readonly modes = new TerminalModeTracker();
  // The scrollback position where the alternate screen was last left, so a silence event's
  // context line never shows a leftover of the TUI (#1296).
  altScreenExitedAtBytes = 0;
  // See SessionInfo.liveCwd.
  _liveCwd: string | null = null;
  // Runs the git-ignore checks for `file_change` one after another, so the events keep their
  // order.
  fileChangeQueue: Promise<void> = Promise.resolve();
  // Caches git-ignore answers, or every changed file would spawn a `git check-ignore`.
  readonly gitIgnoreDirCache = new Map<string, boolean>();
  // Forces a repaint on attach by resizing briefly; see redraw-nudge.ts. While its
  // `suppressingOutput` is set, output is our own repaint: it still goes to clients, but it is
  // not stored in the scrollback and does not clear attention. onData checks it in both places.
  protected readonly redrawNudge = new RedrawNudge({
    resize: (cols, rows) => this.resizeAttachClient(cols, rows),
    getSize: () => ({ cols: this.cols, rows: this.rows }),
  });
  /** The attach client whose failed resize was already logged. */
  private resizeFailedClient: AttachClient | null = null;
  protected dataListeners = new Set<DataListener>();
  protected exitListeners = new Set<ExitListener>();
  /**
   * Set when the last attach failed because the pty-host master speaks an unsupported protocol
   * (#2168). Its program is still running.
   */
  incompatibleMaster: { masterVersion: number; minClient: number } | null = null;
  protected readonly eventBus: SessionEventBus;
  lastActivityAt: number | null = null;
  activityStreakStart: number | null = null;
  // When an agent last sent a prompt; see agentTurnInFlight.
  protected agentPromptAt: number | null = null;
  // Built once and reused for every hook message. The fields it forwards (HookContextSource)
  // are public only for that; nothing else should touch them.
  protected hookContext: SessionHookContext | null = null;
  // The `now` of the emitHookEvent() call being dispatched.
  hookNow = 0;
  readonly attention: AttentionTracker;
  // The waiting gates. Only a summary is persisted, not the gates themselves: a restart drops
  // the connections they would answer.
  readonly gates = new GateRegistry({
    emitEvent: (kind, payload) => this.emitEvent(kind, payload),
    clearReviewGateAttention: () => this.attention.clearIfConfirmedKind("reviewGate"),
  });

  promoteState: "idle" | "pending" | "accepted" | "declined" = "idle";
  promoteSummary: string | null = null;
  promoteSuggestedBaseRef: string | null = null;
  promoteAt: number | null = null;
  permissionState: "idle" | "pending" = "idle";
  permissionAt: number | null = null;
  // The tool behind the pending permission. Claude Code reports no "granted", so a finished
  // tool call is the only sign; tools run in parallel, so it must be this one. Matched by name,
  // because the hooks carry no request id.
  pendingPermissionTool: string | null = null;
  planState: "idle" | "pending" = "idle";
  planAt: number | null = null;
  error = new SessionErrorState();
  protected clearError(): void {
    this.error.clear();
  }
  endedReason: string | null = null;
  // "port N in use", read once from the output of a session that ended without a reason
  // (#2069). undefined means not scanned yet.
  protected portInUseEndedReason: string | null | undefined = undefined;
  exitCode: number | null = null;
  _liveBranch: string | null = null;
  _agentSessionId: string | null = null;
  // Claude Code's conversation file. Persisted, because after a restart no later hook repeats a
  // missed turn end (#3946).
  _agentTranscriptPath: string | null = null;
  lastAssistantMessage: string | null = null;
  currentTodo: { content: string; status: string } | null = null;
  toolInFlight: ToolInFlight | null = null;
  compactState: "idle" | "compacting" = "idle";
  compactAt: number | null = null;
  subagentCount = 0;
  subagentCountAt: number | null = null;
  // Keyed by agentId. May hold fewer than `subagentCount`; see SessionInfo.subagents.
  protected subagents = new Map<string, TrackedSubagent>();
  elicitationState: "idle" | "pending" = "idle";
  elicitationServer: string | null = null;
  elicitationAt: number | null = null;
  questionState: "idle" | "pending" = "idle";
  questionHeader: string | null = null;
  questionAt: number | null = null;
  protected pendingDevServerPort: string | null = null;
  // Every port ever offered, so a restarted dev server or a dismissed port is not offered
  // again.
  protected handledDevServerPorts = new Set<string>();
  // The previous title-derived state, to notice a change from working to idle (#98).
  lastTitleActivity: "working" | "idle" | null = null;
  lastTitle: string | null = null;
  // True while `lastTitle` comes from the state file. One saved mid-turn still says "working",
  // so toInfo() must not read status from it.
  lastTitleRestored = false;
  // Debounces only the title_change event. `lastTitle` stays immediate, so working/idle
  // detection is not delayed.
  protected readonly titleChange = new TitleChangeDebouncer((title) =>
    this.emitEvent("title_change", { title }),
  );
  // The last write from the browser, including automated terminal replies; used to recognise
  // echo.
  lastUserInputAt: number | null = null;
  // The last real keystroke, paste or decline, never an automated terminal reply. Tells queued
  // prompts that a person is typing.
  lastGenuineUserInputAt: number | null = null;
  /** When a person last pressed Enter, not just any key (#4620). */
  lastSubmitAt: number | null = null;
  // Bytes written in the current backpressure window; see write().
  protected pendingWriteBytes = 0;
  protected writeWindowStartedAt = 0;
  // Log a drop once per window, not once per chunk.
  protected writeDropLogged = false;
  // Whether a hook adapter matched the command. It does not mean that its hooks work; see
  // `hooksProven`.
  protected hooksActive = false;
  protected hookEmits: readonly HookMessageKind[] = [];
  // mcode fires no hook for a failed turn, so its quota failures are read off
  // the terminal (mcode-rate-limit.ts). Null for every other agent.
  protected mcodeRateLimit: McodeRateLimitDetector | null = null;
  // Whether a real hook message was ever delivered. Matching an adapter is not enough: codex
  // sends nothing until the user grants `/hooks` trust. Not persisted, and the silence watchdog
  // must not depend on it, or it would fire early after every restart.
  protected hooksProven = false;
  /** The latest turn end was replayed from a file, not delivered by a hook. */
  private turnEndReplayed = false;

  // Codex's session file (#1734). The only place codex records a rate limit, because it fires
  // no hook for a failed turn. Null until its `SessionStart` hook reports it.
  protected codexTranscriptPath: string | null = null;

  // The codex home that path belongs to. Persisted, because the session's own env is not, and
  // the backend's home would reject the path after a restart.
  protected codexTranscriptHome: string | null = null;

  // The codex turn whose rate-limit failure was already reported. The file keeps showing it
  // until the next turn, so each sweep would report it again and restart the grace period.
  protected reportedCodexRateLimitTurnId: string | null = null;
  // The same for Claude Code's soft limit (#3806). Both are persisted, so a restart does not
  // report a turn twice.
  protected reportedClaudeUsageLimitId: string | null = null;

  protected stateRestored: boolean = false;
  protected staleHooks: boolean = false;
  protected restoredVersion: string | null = null;
  // Debounced writes of `<id>.state.json`. Assigned in the constructor, because it needs `id`
  // and `sessionsDir`.
  protected readonly stateFile: SessionStateFile<StoredStateFields>;

  constructor(opts: {
    id: string;
    cwd: string;
    command: string;
    socketPath: string;
    cols: number;
    rows: number;
    hookSocketPath: string;
    controlSocketPath: string;
    controlUnavailable?: boolean;
    sessionsDir: string;
    scope: ScopeBackend;
    sshAuthSock?: string;
    authEnabled?: boolean;
    browserEnabled?: boolean;
    injectAgentGuide?: boolean;
    injectProjectBriefing?: boolean;
    injectMullionBundle?: boolean;
    mcpConfirm?: boolean;
    claudeNoChrome?: boolean;
    leanLaunch?: boolean;
    signCommits?: boolean;
    mcpServers?: Record<string, McpServerEntry>;
    skipPermissions?: boolean;
    promptsOn?: boolean;
    initialPrompt?: string;
    seedPrompt?: string;
    resumeAgentSessionId?: string;
    projectId?: number;
    env?: Record<string, string>;
    briefingOverride?: string;
    workflowConventionsText?: string;
    projectSkill?: string;
    projectReviewerAgent?: string;
    model?: string;
    smallModel?: string;
    taskId?: number;
    background?: boolean;
    workerNumber?: () => number | undefined;
    gitIdentity?: GitIdentity;
    githubAuthMode?: SessionGithubMode;
  }) {
    // Before anything builds a path from the id (#1521).
    assertValidSessionId(opts.id);
    this.id = opts.id;
    this.cwd = opts.cwd;
    this.command = opts.command;
    this.socketPath = opts.socketPath;
    // The first attach can already supply a uselessly small size (#676).
    const initialSize = clampTerminalSize(opts.cols, opts.rows);
    this.cols = initialSize.cols;
    this.rows = initialSize.rows;
    this.createdAt = Date.now();
    this.protocolTrace = new ProtocolTrace(this.id, this.createdAt);
    this.hookSocketPath = opts.hookSocketPath;
    this.controlSocketPath = opts.controlSocketPath;
    this.controlUnavailable = opts.controlUnavailable === true;
    this.sessionsDir = opts.sessionsDir;
    this.scope = opts.scope;
    this.sshAuthSock = opts.sshAuthSock ?? "";
    this.authEnabled = opts.authEnabled ?? true;
    this.browserEnabled = opts.browserEnabled ?? false;
    this.injectAgentGuide = opts.injectAgentGuide ?? true;
    this.injectProjectBriefing = opts.injectProjectBriefing ?? true;
    this.injectMullionBundle = opts.injectMullionBundle ?? true;
    this.mcpConfirm = opts.mcpConfirm ?? false;
    this.claudeNoChrome = opts.claudeNoChrome ?? false;
    this.leanLaunch = opts.leanLaunch ?? false;
    this.signCommits = opts.signCommits ?? false;
    this.mcpServers = opts.mcpServers;
    this.skipPermissions = opts.skipPermissions ?? false;
    this.promptsOn = opts.promptsOn ?? false;
    this.initialPrompt = opts.initialPrompt;
    this.seedPrompt = opts.seedPrompt;
    this.resumeAgentSessionId = opts.resumeAgentSessionId;
    this.briefingOverride = opts.briefingOverride;
    this.workflowConventionsText = opts.workflowConventionsText;
    this.projectSkill = opts.projectSkill;
    this.projectReviewerAgent = opts.projectReviewerAgent;
    this.model = opts.model;
    this.smallModel = opts.smallModel;
    this.gitIdentity = opts.gitIdentity;
    this.githubAuthMode = opts.githubAuthMode;
    this.taskId = opts.taskId;
    this.background = opts.background ?? false;
    this.workerNumber = opts.workerNumber;
    this.inBackgroundPool = this.taskId !== undefined || this.background;
    this.env = opts.env ?? {};
    this.projectId = opts.projectId ?? null;
    // Must exist before readStateFile(), which drives it.
    this.attention = new AttentionTracker({
      sessionId: this.id,
      emitEvent: (kind, payload) => this.emitEvent(kind, payload),
    });
    // On every construction, because a reattach does not run bootstrapMaster().
    this.hookEmits = getAdapterEmits(this.command);
    this.mcodeRateLimit = mcodeRateLimitDetectorFor(this.command);
    this.hookToken = loadOrCreateHookToken(this.sessionsDir, this.id);
    // Already validated above.
    const numericId = Number(this.id);
    // Must exist before readStateFile(), which can emit.
    this.eventBus = new SessionEventBus(this.id, numericId, () => this.stateFile.schedule());

    this.stateFile = new SessionStateFile<StoredStateFields>(
      stateFilePath(this.sessionsDir, this.id),
      () => {
        // Keep the version the session was launched with; the current one would hide stale
        // hooks after a second restart.
        const payload: StoredSessionState<StoredStateFields> = {
          v: 1,
          launchedAtVersion: this.restoredVersion ?? APP_VERSION,
          state: this.collectState(),
        };
        return payload;
      },
      () => console.warn(`[pty-manager] session ${this.id} corrupt state file, using defaults`),
      (err) => console.error(`[pty-manager] session ${this.id} failed to write state file:`, err),
    );

    this.readStateFile();

    // No socket means a new session, with nothing to restore. Not checked for a Windows pipe: a
    // stat would open a connection to it, and a new session has no state file anyway.
    if (!isPipePath(this.socketPath) && !existsSync(this.socketPath)) {
      this.stateRestored = true;
    }
  }

  /** The adapter session-state-persistence.ts's applyStoredState() writes through. */
  protected storedStateHost(): StoredStateHost {
    return {
      set: {
        permissionState: (v) => {
          this.permissionState = v;
        },
        planState: (v) => {
          this.planState = v;
        },
        ...this.error.setters(),
        promoteState: (v) => {
          this.promoteState = v;
        },
        promoteSummary: (v) => {
          this.promoteSummary = v;
        },
        promoteSuggestedBaseRef: (v) => {
          this.promoteSuggestedBaseRef = v;
        },
        toolInFlight: (v) => {
          this.toolInFlight = v;
        },
        compactState: (v) => {
          this.compactState = v;
        },
        subagentCount: (v) => {
          this.subagentCount = v;
        },
        subagents: (v) => {
          this.subagents = new Map(v.map((info) => [info.agentId, info]));
        },
        elicitationState: (v) => {
          this.elicitationState = v;
        },
        elicitationServer: (v) => {
          this.elicitationServer = v;
        },
        questionState: (v) => {
          this.questionState = v;
        },
        questionHeader: (v) => {
          this.questionHeader = v;
        },
        questionAt: (v) => {
          this.questionAt = v;
        },
        lastAssistantMessage: (v) => {
          this.lastAssistantMessage = v;
        },
        currentTodo: (v) => {
          this.currentTodo = v;
        },
      },
      attention: this.attention,
      gates: this.gates,
      modes: this.modes,
      emitEvent: (kind, payload) => this.emitEvent(kind, payload),
      stampRestoredLatches: () => this.stampRestoredLatches(),
      setCodexTranscriptPath: (path) => this.setCodexTranscriptPath(path),
      setCodexTranscriptHome: (home) => this.setCodexTranscriptHome(home),
      setReportedUsageLimits: (codexTurnId, claudeId) => {
        this.reportedCodexRateLimitTurnId = codexTurnId ?? this.reportedCodexRateLimitTurnId;
        this.reportedClaudeUsageLimitId = claudeId ?? this.reportedClaudeUsageLimitId;
      },
      setTurnPromptSource: (source) => {
        this.attention.turnPromptSource = source;
      },
      setAgentTranscriptPath: (path) => {
        this._agentTranscriptPath = path;
      },
      setAgentSessionId: (id) => {
        this._agentSessionId = id;
      },
      setLastGenuineUserInputAt: (at) => {
        this.lastGenuineUserInputAt = at;
      },
      setRestoredTitle: (title) => {
        // spawn() re-applies an unchanged title, which must not demote a live one.
        if (title === this.lastTitle) return;
        this.lastTitle = title;
        this.lastTitleRestored = true;
      },
    };
  }

  /**
   * Restored latches get the current time, because their old timestamps are not trusted.
   * Without one the stale sweep could never clear them.
   */
  protected stampRestoredLatches(): void {
    const now = Date.now();
    if (this.permissionState !== "idle" && this.permissionAt === null) this.permissionAt = now;
    if (this.planState !== "idle" && this.planAt === null) this.planAt = now;
    if (this.promoteState === "pending" && this.promoteAt === null) this.promoteAt = now;
    if (this.elicitationState !== "idle" && this.elicitationAt === null) {
      this.elicitationAt = now;
    }
    if (this.compactState !== "idle" && this.compactAt === null) this.compactAt = now;
    if (this.subagentCount > 0 && this.subagentCountAt === null) this.subagentCountAt = now;
  }

  protected readStateFile(): void {
    const parsed = this.stateFile.read();
    if (parsed === null) return;

    // Restores everything, a "waiting" gate included; spawn() lapses it later, once there are
    // subscribers.
    applyStoredState(this.storedStateHost(), parsed.state, {
      lapseWaitingGate: false,
      restoreAttentionKind: true,
      restoreTermModes: true,
    });

    if (parsed.state.backgroundPool === true) this.inBackgroundPool = true;
    this.stateRestored = true;
    this.restoredVersion = parsed.launchedAtVersion;
    // A plain string comparison on purpose: any version change can change the hooks.
    this.staleHooks = parsed.launchedAtVersion !== APP_VERSION;
  }

  protected collectState(): StoredStateFields {
    return {
      permissionState: this.permissionState,
      planState: this.planState,
      ...this.error.snapshot(),
      gateState: this.gates.state,
      gatePrompt: this.gates.prompt,
      promoteState: this.promoteState,
      promoteSummary: this.promoteSummary,
      promoteSuggestedBaseRef: this.promoteSuggestedBaseRef,
      attentionKind: this.attention.state.confirmedKind,
      toolInFlight: this.toolInFlight,
      compactState: this.compactState,
      subagentCount: this.subagentCount,
      subagents: Array.from(this.subagents.values()),
      elicitationState: this.elicitationState,
      elicitationServer: this.elicitationServer,
      questionState: this.questionState,
      questionHeader: this.questionHeader,
      questionAt: this.questionAt,
      lastTurnEndedAt: this.attention.lastTurnEndedAt,
      turnResumedAt: this.attention.turnResumedAt,
      turnMayBeOpen: this.attention.turnMayBeOpen,
      workFinishedAt: this.attention.workFinishedAt,
      // Persisted, so the next turn end is judged by the right author.
      turnPromptSource: this.attention.turnPromptSource,
      lastAssistantMessage: this.lastAssistantMessage,
      currentTodo: this.currentTodo,
      backgroundTasks: this.attention.backgroundTasks,
      lastTitle: this.lastTitle,
      reportedCodexRateLimitTurnId: this.reportedCodexRateLimitTurnId,
      reportedClaudeUsageLimitId: this.reportedClaudeUsageLimitId,
      termModes: this.modes.snapshot(),
      ptySize: { cols: this.cols, rows: this.rows },
      backgroundPool: this.inBackgroundPool,
      // Persisted, so the rate-limit watch continues after a restart.
      codexTranscriptPath: this.codexTranscriptPath,
      agentTranscriptPath: this._agentTranscriptPath,
      codexTranscriptHome: this.codexTranscriptHome,
      // Persisted, so an unsent draft still cancels a queued auto-resume after a restart
      // (#3985).
      lastGenuineUserInputAt: this.lastGenuineUserInputAt,
      ...restoreStateFields(this._agentSessionId),
    };
  }

  /**
   * Debounces the title_change event, which costs a buffer slot and a database row. A ceiling
   * timer still emits one for a TUI that never stops retitling. Detection in onData() must not
   * wait for this.
   */
  protected scheduleTitleChangeEvent(title: string): void {
    this.titleChange.schedule(title);
  }

  /** Emits the pending title_change event, if any. */
  protected flushTitleChangeEvent(): void {
    this.titleChange.flush();
  }

  protected spawning: Promise<void> | null = null;
  // Set by kill() and never cleared. A spawn in flight checks it after each await, so it cannot
  // launch or attach for a killed session.
  protected retired = false;
  // The real outcome of the latest spawn(), kept after it settles; see spawnOutcome().
  protected lastSpawnAttempt: Promise<void> | null = null;

  /**
   * Attaches to the session, launching the dtach master first if there is none. Does nothing if
   * a client runs or a spawn is in flight. Never uses `dtach -A`: the process it starts is
   * itself the master, so killing our client on a redeploy would kill the program. The returned
   * promise rejects if this attempt fails, but a call during a running spawn gets one that
   * always resolves.
   */
  spawn(opts: { reattachOnly?: boolean } = {}): Promise<void> {
    if (this.ptyProcess || this.spawning) return this.spawning ?? Promise.resolve();
    // Keep the restored state through the reset below, until hooks catch up.
    const hadRestoredState = this.stateRestored;
    const savedState = hadRestoredState ? this.collectState() : null;
    this.permissionState = "idle";
    this.permissionAt = null;
    this.pendingPermissionTool = null;
    this.planState = "idle";
    this.planAt = null;
    this.gates.resetSummary();
    this.promoteState = "idle";
    this.promoteAt = null;
    this.promoteSummary = null;
    this.promoteSuggestedBaseRef = null;
    this.clearError();
    this.endedReason = null;
    this.exitCode = null;
    this._liveBranch = null;
    this.lastAssistantMessage = null;
    this.currentTodo = null;
    this.toolInFlight = null;
    this.compactState = "idle";
    this.compactAt = null;
    this.subagentCount = 0;
    this.subagentCountAt = null;
    this.subagents = new Map();
    this.elicitationState = "idle";
    this.elicitationServer = null;
    this.elicitationAt = null;
    this.questionState = "idle";
    this.questionHeader = null;
    this.questionAt = null;
    this.attention.lastTurnEndedAt = null;
    this.attention.workFinishedAt = null;
    this.agentPromptAt = null;
    this.attention.turnOpen = false;
    this.attention.turnEndHandled = false;
    this.attention.turnEndPingSent = false;
    this.attention.backgroundTasks = [];
    this.attention.backgroundTasksAt = null;
    this.attention.state = INITIAL_ATTENTION_STATE;
    this.attention.clearDeferred();
    // Show the state from before the restart until hooks catch up. A "waiting" gate lapses,
    // because its connection died with the old process; that emits, so it happens here and not
    // in the constructor. attentionKind is left to the attention machine.
    if (savedState) {
      applyStoredState(this.storedStateHost(), savedState, {
        lapseWaitingGate: true,
        restoreAttentionKind: false,
        restoreTermModes: false,
      });
    }
    const attempt = this.spawnInternal(opts.reattachOnly === true);
    this.lastSpawnAttempt = attempt;
    // Attached in the same tick, so a failed spawn is never an unhandled rejection.
    this.spawning = attempt
      .catch((err) => {
        console.error(`[pty-manager] failed to spawn session ${this.id}:`, err);
      })
      .finally(() => {
        this.spawning = null;
      });
    return attempt;
  }

  protected async spawnInternal(reattachOnly = false): Promise<void> {
    if (this.retired) return;
    // Read before the await: what is reported during the probe is not stale.
    const carriedTranscriptPath = this._agentTranscriptPath;
    const carriedAgentSessionId = this._agentSessionId;
    // Not isSocketLive(): a probe that timed out does not prove the master is gone, and
    // unlinking its socket would orphan a running program for good.
    const probeResult = await probeSocket(this.socketPath);
    if (this.retired) return;
    if (probeResult === "dead") {
      // A reattach must never launch (#3175). Throw before the socket is removed; the route
      // answers 409.
      if (reattachOnly) {
        throw new ReattachOnlyDeadError(this.id);
      }
      // Never run, or its master died and left a stale socket: launch a new one.
      removeStaleSocket(this.socketPath);
      // A new process has its own conversation and reports it with its first hook (#2268). A
      // reattach keeps both: an idle agent reports nothing, and a reboot restore needs the id.
      if (this._agentTranscriptPath === carriedTranscriptPath) this._agentTranscriptPath = null;
      if (this._agentSessionId === carriedAgentSessionId) this._agentSessionId = null;
      await this.bootstrapMaster();
      // terminate() waits for this attempt and stops the new scope; after a plain kill() it
      // just stays detached.
      if (this.retired) return;
    }
    this.attachClient();
  }

  /**
   * Launches the dtach master, without attaching. buildLaunchPlan() decides what is launched,
   * the scope backend how it is kept alive.
   */
  protected async bootstrapMaster(): Promise<void> {
    const plan = buildLaunchPlan({
      id: this.id,
      cwd: this.cwd,
      command: this.command,
      socketPath: this.socketPath,
      hookToken: this.hookToken,
      hookSocketPath: this.hookSocketPath,
      controlSocketPath: this.controlSocketPath,
      controlUnavailable: this.controlUnavailable,
      sessionsDir: this.sessionsDir,
      sshAuthSock: this.sshAuthSock,
      authEnabled: this.authEnabled,
      browserEnabled: this.browserEnabled,
      injectAgentGuide: this.injectAgentGuide,
      injectProjectBriefing: this.injectProjectBriefing,
      injectMullionBundle: this.injectMullionBundle,
      mcpConfirm: this.mcpConfirm,
      claudeNoChrome: this.claudeNoChrome,
      leanLaunch: this.leanLaunch,
      signCommits: this.signCommits,
      mcpServers: this.mcpServers,
      skipPermissions: this.skipPermissions,
      promptsOn: this.promptsOn,
      initialPrompt: this.initialPrompt,
      seedPrompt: this.seedPrompt,
      resumeAgentSessionId: this.resumeAgentSessionId,
      env: this.env,
      briefingOverride: this.briefingOverride,
      workflowConventionsText: this.workflowConventionsText,
      projectSkill: this.projectSkill,
      projectReviewerAgent: this.projectReviewerAgent,
      model: this.model,
      smallModel: this.smallModel,
      taskId: this.taskId,
      background: this.background,
      gitIdentity: this.gitIdentity,
      githubAuthMode: this.githubAuthMode,
      workers: this.workerNumber?.(),
    });
    this.hooksActive = plan.hooksActive;
    this.hookEmits = plan.hookEmits;
    // This launch decides, not an earlier state file.
    this.inBackgroundPool = plan.pool === "background";
    if (this.inBackgroundPool) this.stateFile.schedule();

    return this.scope.start({
      id: this.id,
      argv: plan.argv,
      cwd: this.cwd,
      env: plan.env,
      timeoutMs: BOOTSTRAP_MASTER_TIMEOUT_MS,
      // Appears in the backend's error messages.
      label: "master bootstrap",
      constraints: plan.constraints,
      pool: plan.pool,
      unpooledCpuQuotaPercent: plan.unpooledCpuQuotaPercent,
    });
  }

  /** Starts the one attach client this process tracks and can safely kill. */
  protected attachClient(): void {
    // Never attach for a killed session.
    if (this.retired) return;
    // A named pipe (Windows) is served by a pty-host master; see pty-host-client.ts.
    const ptyProcess: AttachClient = isPipePath(this.socketPath)
      ? attachPtyHost(
          this.socketPath,
          { cols: this.cols, rows: this.rows },
          readPtyHostToken(this.sessionsDir, this.id),
        )
      : this.spawnDtachClient();
    wireAttachClient(this, this.attachWiringPorts(), ptyProcess);
  }

  /** What wireAttachClient (session-attach-client.ts) needs of this session's private parts. */
  protected attachWiringPorts(): AttachWiringPorts {
    return {
      protocolTrace: this.protocolTrace,
      scrollbackBuffer: this.scrollbackBuffer,
      modes: this.modes,
      redrawNudge: this.redrawNudge,
      mcodeRateLimit: this.mcodeRateLimit,
      dataListeners: this.dataListeners,
      exitListeners: this.exitListeners,
      isRetired: () => this.retired,
      currentClient: () => this.ptyProcess,
      setClient: (client) => {
        this.ptyProcess = client;
      },
      writeToPty: (data, now) => this.writeToPty(data, now),
      emitEvent: (kind, payload) => this.emitEvent(kind, payload),
      scheduleTitleChangeEvent: (title) => this.scheduleTitleChangeEvent(title),
      markStateDirty: () => this.stateFile.schedule(),
      flushTitleChangeEvent: () => this.flushTitleChangeEvent(),
    };
  }

  protected spawnDtachClient(): AttachClient {
    return pty.spawn(
      "dtach",
      [
        "-a",
        this.socketPath,
        // No detach key: this process detaches by exiting.
        "-E",
        // Pass Ctrl-Z to the program.
        "-z",
        // Redraw by SIGWINCH, which TUIs handle; dtach's default Ctrl-L depends on the program.
        "-r",
        "winch",
      ],
      {
        name: "xterm-256color",
        cols: this.cols,
        rows: this.rows,
        // Not this.cwd: the program may have deleted its launch directory
        // (a merged worktree), and node-pty then exits before dtach runs.
        cwd: this.sessionsDir,
        // Only a proxy, so this env does not reach the session's commands; scrubbed for
        // consistency.
        env: buildSessionEnv(),
      },
    );
  }

  /**
   * Records an event and sends it to subscribers. Call it only when state really changed;
   * nothing here removes duplicates.
   */
  protected emitEvent(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void {
    // The bus also schedules the state-file write, so every state change is saved.
    this.eventBus.emit(kind, payload);
  }

  /**
   * Adds a subagent on SubagentStart. Over the cap, the oldest finished one is evicted, never a
   * running one.
   */
  protected recordSubagentStart(
    agentId: string,
    agentType: string | null,
    now: number,
    transcriptPath?: string,
  ): void {
    // A repeated start is a redelivery; overwriting would lose what was collected.
    if (this.subagents.has(agentId)) return;
    if (this.subagents.size >= MAX_TRACKED_SUBAGENTS) {
      let oldestFinishedId: string | null = null;
      let oldestFinishedAt = Infinity;
      for (const [id, info] of this.subagents) {
        if (info.endedAt !== null && info.endedAt < oldestFinishedAt) {
          oldestFinishedId = id;
          oldestFinishedAt = info.endedAt;
        }
      }
      if (oldestFinishedId !== null) this.subagents.delete(oldestFinishedId);
    }
    this.subagents.set(agentId, {
      agentId,
      agentType,
      startedAt: now,
      endedAt: null,
      summary: null,
      fileChanges: 0,
      toolFailures: 0,
      eventCount: 0,
      ...(transcriptPath ? { transcriptPath } : {}),
    });
  }

  /**
   * Closes a subagent on SubagentStop; ignores one whose start was never seen. Returns true for
   * a late stop of one already closed as interrupted: the caller must then leave subagentCount
   * alone, which the interrupt already reset.
   */
  protected recordSubagentStop(
    agentId: string,
    summary: string | null,
    now: number,
    transcriptPath?: string,
  ): boolean {
    const entry = this.subagents.get(agentId);
    if (entry === undefined) return false;
    if (transcriptPath) entry.transcriptPath = transcriptPath;
    if (summary !== null) entry.summary = summary;
    if (entry.endReason === "interrupted") return true;
    entry.endedAt = now;
    entry.endReason = "stopped";
    return false;
  }

  /**
   * Closes every open subagent when the parent's turn or session ended under them, because no
   * SubagentStop will come (#4200). Not for a normal turn end, which background subagents
   * outlive.
   */
  interruptSubagents(now: number): void {
    let interrupted = this.subagentCount > 0;
    for (const info of this.subagents.values()) {
      if (info.endedAt !== null) continue;
      info.endedAt = now;
      info.endReason = "interrupted";
      interrupted = true;
    }
    this.subagentCount = 0;
    this.subagentCountAt = null;
    if (interrupted) this.emitEvent("status_change", { reason: "subagents_interrupted" });
  }

  /** Our client died on its own. The subagents ended only if the master is dead too. */
  async interruptSubagentsIfProgramGone(): Promise<void> {
    if ((await probeSocket(this.socketPath)) !== "dead") return;
    // A kill() or respawn during the probe owns the state now.
    if (this.retired || this.ptyProcess) return;
    this.interruptSubagents(Date.now());
  }

  /** Counts a file change or tool failure for the subagent that caused it, if known. */
  protected bumpSubagentActivity(agentId: string, kind: "file_change" | "tool_failure"): void {
    const entry = this.subagents.get(agentId);
    if (entry === undefined) return;
    if (kind === "file_change") entry.fileChanges += 1;
    else entry.toolFailures += 1;
    entry.eventCount += 1;
  }

  /** Applies one validated hook message to this session. An unknown kind is ignored. */
  // `now` is a parameter so tests can use one clock for the message and the later tick().
  emitHookEvent(
    message: HookMessage,
    now: number = Date.now(),
    options?: { provesHookPipeline?: boolean },
  ): void {
    // Any delivered hook proves the pipeline, except a message Mullion synthesized itself:
    // codex's trust gate must not look granted because of one.
    if (options?.provesHookPipeline !== false) this.hooksProven = true;
    if (message.kind === "progress") {
      const progress = message as ProgressHookMessage;
      if (progress.phase === "done" && progress.source !== "idle_prompt") {
        const replayed = options?.provesHookPipeline === false;
        // The first real `Stop` after a replayed turn end, without a new turn in between, is a
        // retry of it: treat it as an echo (#4920).
        if (!replayed && this.turnEndReplayed && this.attention.turnEndHandled) {
          message = { ...progress, source: "idle_prompt" };
        }
        this.turnEndReplayed = replayed;
      }
    }
    noteHookForAnswerStart(this, message.kind);
    const handler = HOOK_HANDLERS.get(message.kind);
    if (handler) {
      // Built once; only `now` changes per call. Saved and restored, because a handler can
      // re-enter this method.
      this.hookContext ??= buildHookContext(this, {
        emitEvent: (kind, payload) => this.emitEvent(kind, payload),
        markStateDirty: () => this.stateFile.schedule(),
        bumpSubagentActivity: (agentId, kind) => this.bumpSubagentActivity(agentId, kind),
        recordSubagentStart: (agentId, agentType, now, transcriptPath) =>
          this.recordSubagentStart(agentId, agentType, now, transcriptPath),
        recordSubagentStop: (agentId, summary, now, transcriptPath) =>
          this.recordSubagentStop(agentId, summary, now, transcriptPath),
        interruptSubagents: (now) => this.interruptSubagents(now),
      });
      const prevNow = this.hookNow;
      this.hookNow = now;
      try {
        handler(this.hookContext, message);
      } finally {
        this.hookNow = prevNow;
      }
    }
  }

  /**
   * Whether the agent is in a turn and not waiting on anyone. False for an
   * agent without hooks, and after a restart until its next hook.
   */
  get agentInTurn(): boolean {
    return (
      this.attention.turnOpen &&
      this.permissionState !== "pending" &&
      this.planState !== "pending" &&
      this.questionState !== "pending" &&
      this.elicitationState !== "pending" &&
      this.promoteState !== "pending" &&
      this.gates.state !== "waiting"
    );
  }

  /** Records codex's session file, as its `SessionStart` hook reports it. */
  setCodexTranscriptPath(path: string): void {
    // Another path means that codex was restarted, possibly under another CODEX_HOME, so
    // resolve the home again.
    if (this.codexTranscriptPath !== null && this.codexTranscriptPath !== path) {
      this.codexTranscriptHome = null;
    }
    this.codexTranscriptPath = path;
    // Resolve the home once, now: it depends on the session's env, which does not survive a
    // restart. A persisted home wins over this.
    if (this.codexTranscriptHome === null) {
      this.codexTranscriptHome = this.resolveCodexHome();
    }
  }

  /** Restores the persisted codex home. */
  setCodexTranscriptHome(home: string): void {
    this.codexTranscriptHome = home;
  }

  /** The subagents without their transcript paths, for clients. */
  publicSubagents() {
    return Array.from(this.subagents.values(), publicSubagent);
  }

  getSubagentTranscriptSource(agentId: string) {
    return subagentTranscriptSource(
      this.subagents.get(agentId),
      this.env.CLAUDE_CONFIG_DIR,
      [this.cwd, this._liveCwd].filter((cwd): cwd is string => !!cwd),
    );
  }

  getTranscriptSource(): TranscriptSource | null {
    return sessionTranscriptSource(
      this.command,
      this.codexTranscriptPath,
      this.codexHome(),
      this._agentTranscriptPath,
      this.env.CLAUDE_CONFIG_DIR,
      [this.cwd, this._liveCwd].filter((cwd): cwd is string => !!cwd),
    );
  }

  /**
   * The codex home of this session's agent: the one recorded with its session file, else the
   * session's own CODEX_HOME, else the backend's, else ~/.codex.
   */
  codexHome(): string {
    if (this.codexTranscriptHome !== null) return this.codexTranscriptHome;
    return this.resolveCodexHome();
  }

  protected resolveCodexHome(): string {
    const fromSession = this.env.CODEX_HOME;
    if (typeof fromSession === "string" && fromSession.length > 0) return fromSession;
    const fromBackend = process.env.CODEX_HOME;
    if (typeof fromBackend === "string" && fromBackend.length > 0) return fromBackend;
    return path.join(homedir(), ".codex");
  }

  /**
   * Resolves the pending promote request (#271). Called once a human decided, because the MCP
   * tool sends no further hook message.
   */
  resolvePromote(decision: "accepted" | "declined"): void {
    this.promoteState = decision;
    this.promoteSummary = null;
    this.promoteSuggestedBaseRef = null;
    this.promoteAt = null;
    this.emitEvent("promote_request", { state: decision });
    this.attention.clearIfConfirmedKind("promoteRequest");
  }

  /**
   * The time-based half of the attention machine, called every ATTENTION_EVAL_INTERVAL_MS.
   * First confirms a pending signal nothing contradicted; then raises "silence" for a session
   * that worked and went quiet. With hooks that takes HOOK_FALLBACK_SILENCE_MS and only catches
   * a dead hook pipeline, since the hooks report a normal turn end; without hooks it takes
   * SUSTAINED_SILENCE_MS. `now` is a parameter for tests.
   */
  tick(now: number = Date.now()): void {
    this.attention.applyAttentionTransition(
      advanceAttention(this.attention.state, { type: "tick", now }),
    );
    this.attention.drainDeferred(now);

    const hadSustainedStreak = this.hasSustainedStreak();
    const requiredSilenceMs = this.hooksActive ? HOOK_FALLBACK_SILENCE_MS : SUSTAINED_SILENCE_MS;
    const silentLongEnough =
      this.lastActivityAt !== null && now - this.lastActivityAt >= requiredSilenceMs;

    // A running tool call or background task can be silent for minutes (#4197). After a
    // reported turn end, silence means the agent is done; only a CLI that reports turn starts
    // (agy does not) can end that state.
    const backgroundBusy =
      filterOutstandingBackgroundTasks(this.attention.backgroundTasks).length > 0;
    const betweenTurns = this.attention.turnEndHandled && this.hookEmits.includes("turn_start");
    if (
      this.attention.state.state === "idle" &&
      this.toolInFlight === null &&
      !backgroundBusy &&
      !betweenTurns &&
      hadSustainedStreak &&
      silentLongEnough
    ) {
      const context =
        !this.hooksActive && !this.modes.inAltScreen ? this.silenceContextFromScrollback() : null;
      this.attention.applyAttentionTransition(
        advanceAttention(this.attention.state, { type: "signal", kind: "silence", now }),
        context !== null ? { context } : undefined,
      );
    }
  }

  /**
   * The last real output line, as context for a silence event, or null (#1228). Not for
   * sessions with hooks, which have better context, nor on the alternate screen, where a redraw
   * fragment says nothing.
   */
  protected silenceContextFromScrollback(): string | null {
    // Skip everything up to the last alt-screen exit. The totals only ever grow, so eviction
    // cannot invalidate them; an index into the ring could.
    const sinceAltExit = this.scrollbackBuffer.totalBytesEverPushed() - this.altScreenExitedAtBytes;
    if (sinceAltExit <= 0) return null;
    const scanBytes = Math.min(SILENCE_SCAN_TAIL_BYTES, sinceAltExit);
    const tail = this.getScrollbackTail(scanBytes);
    // Only the byte cap can cut a line in half. A cut at the alt-screen exit does not count as
    // truncated, because the first line after a TUI is often the only one. Compare against what
    // is still buffered of that range.
    const available = Math.min(this.scrollbackBuffer.totalBufferedBytes(), sinceAltExit);
    const truncated = available > tail.length;
    const line = lastMeaningfulLine(tail.toString("utf8"), { truncated });
    return line ? collapseAndTruncate(line, SILENCE_CONTEXT_MAX_CHARS) : null;
  }

  /** The last `maxBytes` of output without the mode prefix, for text scans. */
  getScrollbackTail(maxBytes: number): Buffer {
    return this.scrollbackBuffer.tail(maxBytes);
  }

  /**
   * Output since `offset` (an earlier `outputOffset`), or the newest part still buffered. Lets
   * sessions.wait_for_output cover the gap between prompt and wait.
   */
  getOutputSince(offset: number): Buffer {
    const produced = this.outputOffset - offset;
    if (produced <= 0) return Buffer.alloc(0);
    return this.scrollbackBuffer.tail(
      Math.min(produced, this.scrollbackBuffer.totalBufferedBytes()),
    );
  }

  /** The backpressure-limited write shared by write() and writeAgentInput(). */
  protected writeToPty(data: string, now: number): boolean {
    if (now - this.writeWindowStartedAt >= WRITE_BACKPRESSURE_WINDOW_MS) {
      this.writeWindowStartedAt = now;
      this.pendingWriteBytes = 0;
      this.writeDropLogged = false;
    }
    const byteLength = Buffer.byteLength(data, "utf8");
    if (this.pendingWriteBytes + byteLength > WRITE_BACKPRESSURE_MAX_BYTES) {
      if (!this.writeDropLogged) {
        this.writeDropLogged = true;
        console.warn(
          `[pty-manager] session ${this.id} dropping input — write backpressure cap ` +
            `(${WRITE_BACKPRESSURE_MAX_BYTES} bytes/${WRITE_BACKPRESSURE_WINDOW_MS}ms) exceeded ` +
            `(further drops in this window are not logged individually)`,
        );
      }
      return false;
    }
    this.pendingWriteBytes += byteLength;
    if (!this.ptyProcess) return false;
    this.protocolTrace.record("to-pty", data);
    this.ptyProcess.write(data);
    return true;
  }

  /** write()'s human-input effects, which writeAgentInput() skips. */
  protected noteUserInput(data: string): void {
    // A real keystroke clears attention that output alone may not.
    if (isGenuineUserInput(data)) {
      this.lastGenuineUserInputAt = Date.now();
      if (isSubmitInput(data)) this.lastSubmitAt = this.lastGenuineUserInputAt;
      // Escape or Ctrl-C may interrupt a tool without any end hook (#4197).
      const toolWasInFlight = this.toolInFlight !== null;
      this.toolInFlight = null;
      // Nor does an interrupted turn send a turn end. Any other key leaves the turn open:
      // typing does not stop a working agent.
      if (isInterruptKey(data)) this.attention.turnOpen = false;
      this.stateFile.schedule();
      // Keep the badge of a gate Mullion still holds: a second permission request can fall
      // through to the agent's own prompt, and this keystroke may answer that one. Only
      // resolveGate() or the stale sweep clears it. If a newer kind has replaced it as
      // confirmed, the keystroke clears that as usual.
      if (!(
        this.gates.state === "waiting" && this.attention.state.confirmedKind === "reviewGate"
      )) {
        this.attention.applyAttentionTransition(
          advanceAttention(this.attention.state, { type: "userInput", now: Date.now() }),
        );
      }
      if (this.clearTurnLatches(isSubmitInput(data)) || toolWasInFlight) {
        this.emitEvent("status_change", { reason: "genuine_user_input" });
      }
    }
  }

  /**
   * Clears what describes the previous turn, because a new one starts. Returns whether anything
   * changed. `submitted` is false for a draft keystroke, which leaves the background tasks
   * running and so still listed.
   */
  protected clearTurnLatches(submitted = true): boolean {
    let changed = this.attention.lastTurnEndedAt !== null;
    this.attention.lastTurnEndedAt = null;
    // The old final message must not read as the new turn's answer (#3970).
    if (this.lastAssistantMessage !== null) changed = true;
    this.lastAssistantMessage = null;
    // Or the reconciler would send the task to review during the new turn (#1735).
    if (this.attention.workFinishedAt !== null) changed = true;
    this.attention.workFinishedAt = null;
    this.attention.turnEndPingSent = false;
    if (submitted && this.attention.backgroundTasks.length > 0) {
      changed = true;
      this.attention.backgroundTasks = [];
      this.attention.backgroundTasksAt = null;
    }
    // Typing into a session with an error is the retry. Without a working hook only the stale
    // sweep would clear it otherwise.
    if (this.error.errorState !== "idle") {
      this.clearError();
      changed = true;
    }
    return changed;
  }

  /**
   * Expires an error whose resolving hook never came. Viewing a session does not clear an error
   * on purpose. Returns whether it cleared one.
   */
  clearStaleErrorIfOlderThan(maxAgeMs: number, now: number): boolean {
    if (this.error.errorState === "idle" || this.error.errorAt === null) return false;
    if (now - this.error.errorAt < maxAgeMs) return false;
    this.clearError();
    this.emitEvent("status_change", { reason: "stale_error_cleared" });
    return true;
  }

  /** The latches the stale sweep walks, in order. */
  protected staleLatches(): StaleLatch[] {
    return [
      {
        name: "permissionState",
        tier: "blocked",
        isActive: () => this.permissionState !== "idle",
        at: () => this.permissionAt,
        clear: () => {
          this.permissionState = "idle";
          this.permissionAt = null;
          this.pendingPermissionTool = null;
        },
        attentionKind: "permissionRequest",
      },
      {
        name: "planState",
        tier: "blocked",
        isActive: () => this.planState !== "idle",
        at: () => this.planAt,
        clear: () => {
          this.planState = "idle";
          this.planAt = null;
        },
        attentionKind: "planReady",
      },
      {
        name: "gateState",
        tier: "blocked",
        isActive: () => this.gates.state === "waiting",
        at: () => this.gates.at,
        // Also lapses every waiting gate.
        clear: () => this.gates.clearStale(),
        attentionKind: "reviewGate",
      },
      {
        name: "promoteState",
        tier: "blocked",
        isActive: () => this.promoteState === "pending",
        at: () => this.promoteAt,
        clear: () => {
          this.promoteState = "idle";
          this.promoteAt = null;
          this.promoteSummary = null;
          this.promoteSuggestedBaseRef = null;
        },
        attentionKind: "promoteRequest",
      },
      {
        name: "elicitationState",
        tier: "blocked",
        isActive: () => this.elicitationState !== "idle",
        at: () => this.elicitationAt,
        clear: () => {
          this.elicitationState = "idle";
          this.elicitationAt = null;
          this.elicitationServer = null;
        },
        attentionKind: "elicitation",
      },
      {
        name: "questionState",
        tier: "blocked",
        isActive: () => this.questionState !== "idle",
        at: () => this.questionAt,
        clear: () => {
          this.questionState = "idle";
          this.questionHeader = null;
          this.questionAt = null;
        },
        attentionKind: "question",
      },
      {
        name: "toolInFlight",
        tier: "busy",
        isActive: () => this.toolInFlight !== null,
        // Measured from the latest output, not the start: a call that printed
        // and then lost its end hook must still age out.
        at: () =>
          this.toolInFlight && Math.max(this.toolInFlight.startedAt, this.lastActivityAt ?? 0),
        clear: () => {
          this.toolInFlight = null;
        },
      },
      {
        name: "compactState",
        tier: "busy",
        isActive: () => this.compactState !== "idle",
        at: () => this.compactAt,
        clear: () => {
          this.compactState = "idle";
          this.compactAt = null;
        },
      },
      {
        name: "subagentCount",
        tier: "busy",
        isActive: () => this.subagentCount > 0,
        at: () => this.subagentCountAt,
        clear: () => {
          this.subagentCount = 0;
          this.subagentCountAt = null;
        },
      },
      // Outstanding background work is not a failure, so it gets the longer limit. Does not
      // call resolveDeferredTurnEnd(): a silent background task may still run, so giving up on
      // it must not announce the work as done.
      {
        name: "backgroundTasks",
        tier: "busy",
        isActive: () => filterOutstandingBackgroundTasks(this.attention.backgroundTasks).length > 0,
        at: () => this.attention.backgroundTasksAt,
        clear: () => {
          this.attention.backgroundTasks = [];
          this.attention.backgroundTasksAt = null;
        },
      },
    ];
  }

  /**
   * Expires latches older than their limit whose resolving hook never came (#320):
   * blockedMaxAgeMs where a human decision is pending, the longer busyMaxAgeMs for ongoing
   * work. Only if the session has been silent since, apart from drawing the prompt
   * (BLOCKED_STALE_GRACE_MS). Returns whether anything changed.
   */
  clearStaleBlockedIfOlderThan(
    blockedMaxAgeMs: number,
    busyMaxAgeMs: number,
    now: number,
  ): boolean {
    // Each expired latch also clears its own attention kind. `hookNotification` belongs to no
    // latch and is left alone: only a human response clears it, not a timeout.
    let changed = sweepStaleLatches(this.staleLatches(), {
      now,
      blockedMaxAgeMs,
      busyMaxAgeMs,
      graceMs: BLOCKED_STALE_GRACE_MS,
      lastActivityAt: () => this.lastActivityAt,
      clearAttention: (kind) => this.attention.clearIfConfirmedKind(kind),
      emit: (name) =>
        this.emitEvent("status_change", { reason: "stale_blocked_cleared", state: name }),
    });

    const isStale = (at: number | null, maxAgeMs: number): boolean =>
      isLatchStale(at, maxAgeMs, now, this.lastActivityAt, BLOCKED_STALE_GRACE_MS);

    // Checked per subagent, not through subagentCount: a stray or duplicate stop can bring the
    // count to 0 while another one is still open.
    let staleSubagentsCleared = false;
    for (const info of this.subagents.values()) {
      if (info.endedAt === null && isStale(info.startedAt, busyMaxAgeMs)) {
        // No summary, which tells it apart from a real stop.
        info.endedAt = now;
        info.endReason = "stale";
        staleSubagentsCleared = true;
      }
    }
    if (staleSubagentsCleared) {
      this.emitEvent("status_change", { reason: "stale_blocked_cleared", state: "subagents" });
      changed = true;
    }

    return changed;
  }

  resize(cols: number, rows: number): void {
    // A size that is too small can kill the running program (#676).
    const clamped = clampTerminalSize(cols, rows);
    this.cols = clamped.cols;
    this.rows = clamped.rows;
    // dtach passes the resize on as SIGWINCH. Do not cancel a pending redraw nudge here: the
    // browser sends a same-size resize on attach, which triggers no repaint, so the screen
    // would stay blank.
    this.resizeAttachClient(clamped.cols, clamped.rows);
    this.stateFile.schedule();
  }

  /**
   * The only way to resize the client. node-pty closes the fd before it emits "exit", and
   * resize() throws in between; in an event handler that would end the server.
   */
  private resizeAttachClient(cols: number, rows: number): void {
    const client = this.ptyProcess;
    if (!client) return;
    try {
      client.resize(cols, rows);
    } catch (err) {
      if (this.resizeFailedClient === client) return;
      this.resizeFailedClient = client;
      console.debug(`[pty-manager] resize failed for session ${this.id}:`, err);
    }
  }

  /** Kills our client only; the dtach master and its program survive. */
  kill(): void {
    // First, so a spawn in flight sees it and does not attach.
    this.retired = true;
    // Disable, then flush, before anything else. The debounce timers do not keep the process
    // alive, so a restart would lose the last changes without the flush. Without the disable,
    // the client's exit event below would schedule another write and bring back the file of a
    // deleted session.
    this.stateFile.disable();
    this.stateFile.flush();
    // Emit the pending title now: a later timer would fire for a dead Session, next to its
    // successor's events. Before the client is killed, so it precedes the "exited" event.
    this.flushTitleChangeEvent();
    // Or its timer would fire against the next attach client.
    this.redrawNudge.cancel();
    this.ptyProcess?.kill();
    this.ptyProcess = null;
    // A leftover of the old byte stream, unlike the modes themselves, which persist.
    this.modes.clearDetectCarry();
    this.gitIgnoreDirCache.clear();
    // The same for the cwd parser. `_liveCwd` stays, because the shell is still there.
    this.modes.clearCwdDetectCarry();
  }

  /**
   * Ends a prompted turn that was cancelled, which fires no turn-end hook. Also drops the
   * output streak, so the session stops reading as working.
   */
  endAgentTurn(): void {
    this.agentPromptAt = null;
    this.attention.turnOpen = false;
    // The cancelled tool call reports no end either.
    this.toolInFlight = null;
    this.stateFile.schedule();
    // Not null: onData starts a streak only after a gap, so it might never start again.
    this.activityStreakStart = Date.now();
  }

  /** Whether the current output streak has lasted SUSTAIN_MS. */
  protected hasSustainedStreak(): boolean {
    return (
      this.activityStreakStart !== null &&
      this.lastActivityAt !== null &&
      this.lastActivityAt - this.activityStreakStart >= SUSTAIN_MS
    );
  }

  /** Total output bytes ever, unaffected by eviction. Pair with getOutputSince(). */
  get outputOffset(): number {
    return this.scrollbackBuffer.totalBytesEverPushed();
  }

  /**
   * The last event number. Not persisted, like `seenSeq`; clients detect the reset
   * (PtyManager.bootId).
   */
  get eventSeqHead(): number {
    return this.eventBus.head;
  }

  /**
   * Resolves one waiting gate, once a human decided or as "lapsed" when nobody did. The
   * forwarder sends no further message, so this is the only way out of "waiting". An unknown or
   * already resolved id is ignored. The summary and the attention badge change only when no
   * other gate is waiting.
   */
  resolveGate(gateId: string, decision: "approved" | "denied" | "lapsed", reason?: string): void {
    this.gates.resolve(gateId, decision, reason);
  }

  /** Waiting gates, oldest first. */
  pendingGateIds(): string[] {
    return this.gates.pendingIds();
  }

  /**
   * Records a waiting gate. The summary keeps showing the oldest one, whose age the stale sweep
   * measures. The caller raises the attention signal.
   */
  registerPendingGate(gateId: string, prompt: string, now: number = Date.now()): void {
    this.gates.register(gateId, prompt, now);
  }
}
