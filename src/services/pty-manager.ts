import { mkdirSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ipcPath, isPipePath } from "../cli/ipc-path.mjs";

// The running build's version, stamped on a session as launchedAtVersion.
import { classifyActivityFromTitle } from "./attention-detect.js";
import { readStoredPtySize } from "./session-state-persistence.js";
import type { HookMessage } from "./hook-protocol.js";
import { filterOutstandingBackgroundTasks } from "../shared/background-tasks.js";
import { getAdapterTranscriptFormat } from "./hook-adapters/index.js";
import { resolveClaudeConfigDir } from "./hook-adapters/claude-config-dir.js";
import { claudeProjectDirNames } from "./session-transcript.js";
import { detectDevServerPortForPlainSession, portInUseReason } from "./dev-server-detect.js";
import type { CgroupProcess } from "./cgroup-inventory.js";
import { deriveInstanceId, type SessionLiveness } from "./session-process.js";
// Launching, probing, stopping and listing a session's process all go through the scope backend
// of the host that owns it; see src/services/scope/types.ts.
import { getScopeBackend } from "./scope/index.js";
import { TERMINATE_SPAWN_WAIT_MS } from "./terminate-budget.js";
import { sessionSocketPath } from "./scope/dtach.js";
import { writeSessionWorkersFile } from "./session-workers-file.js";
import type { BackgroundPoolLimits, ScopeBackend } from "./scope/types.js";
import {
  cleanupSessionFiles,
  sweepOrphanedSessionTmpDirs,
  type SweepLogger,
} from "./session-files-cleanup.js";
import { forgetHookToken, registerHookToken, resolveHookToken } from "./hook-token-registry.js";
// Re-exported for existing importers.
export { getSkipPermissionFlag, SKIP_PERMISSION_FLAGS } from "./launch-plan.js";
import type { HostResources, NotificationEvent } from "../shared/types.js";

export type { NotificationEvent };

// Bridges browser terminals to host-persistent processes. Each Session owns one node-pty child,
// a `dtach` attach client, and dtach never sees a second one; that keeps it chrome-free and
// resize-clean. Any number of WebSockets share that child, and the fan-out happens here. The
// child outlives the browser tabs, so its scrollback is a gap-free record that can simply be
// replayed. A new `dtach -a` is needed only after this Node process restarts. The dtach master,
// which owns the program, is a separate untracked process; see Session.spawn().

// `export *` rather than `export type`, so the types file is loaded and gets a coverage entry;
// the patch-coverage script otherwise counts every interface line as uncovered.
export * from "./session-types.js";
import { dropSessionGithubAuth, setSessionGithubAuth } from "./session-github-token.js";
import type { CreateSessionOptions, SessionInfo } from "./session-types.js";

type DataListener = (chunk: Buffer) => void;
type ExitListener = () => void;

import { type EventListener } from "./session-event-bus.js";

// Re-exported for existing importers.
export * from "./terminal-size.js";

// Fallback for a caller that passes no threshold. Deliberately not the user's
// idleThresholdSeconds setting: pass that one wherever `activity` matters.
const IDLE_THRESHOLD_MS = 2_000;

// How often every session's tick() runs. Confirming a signal and noticing silence are
// time-based, with no byte to trigger them. Below ATTENTION_CONFIRM_MS's shortest nonzero value
// so a confirmation is not late. Also runs on an agent host, whose sessions would otherwise
// never confirm.
const ATTENTION_EVAL_INTERVAL_MS = 500;

// How long an agent-prompted turn counts as in flight without a turn end (an interrupted turn
// may send no Stop), so prompt+wait is not refused forever.
const AGENT_TURN_IN_FLIGHT_MAX_MS = 15 * 60_000;

// Output this soon after a keystroke is taken for echo, not work (#97). Kept short: Enter is a
// keystroke too, and a longer window would hide the agent's first real output.
const USER_INPUT_ECHO_MS = 1_000;

// A bind failure is printed right before the process dies, so the tail is enough (#2069).
const PORT_IN_USE_SCAN_TAIL_BYTES = 16 * 1024;

import { assertValidSessionId, SessionRuntime } from "./pty-manager-session.js";

export class Session extends SessionRuntime {
  get liveCwd(): string | null {
    return this._liveCwd;
  }

  get liveBranch(): string | null {
    return this._liveBranch;
  }

  get agentSessionId(): string | null {
    return this._agentSessionId;
  }

  get isAlive(): boolean {
    return this.ptyProcess !== null;
  }

  get isSpawning(): boolean {
    return this.spawning !== null;
  }

  // The size after clamping. session-attach.ts echoes it to the browser so xterm's grid
  // matches.
  get size(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows };
  }

  get subscriberCount(): number {
    return this.dataListeners.size;
  }

  /**
   * The outcome of the latest spawn() attempt. getOrCreate() is synchronous and discards it,
   * and calling spawn() again would only return the in-flight bookkeeping promise.
   */
  spawnOutcome(): Promise<void> {
    return this.lastSpawnAttempt ?? Promise.resolve();
  }

  /** Records a PR transition on this session. */
  emitPrEvent(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void {
    if (!kind.startsWith("pr_")) throw new Error(`emitPrEvent: not a pr_* kind: ${kind}`);
    this.emitEvent(kind, payload);
  }

  /** Records why this Task Master worker runs on another provider (#4952). */
  emitProviderSwitch(payload: Record<string, unknown>): void {
    this.emitEvent("provider_switch", payload);
  }

  /** Records on this session that its agent changed a setting (#5062). */
  emitSettingsChange(key: string): void {
    this.emitEvent("status_change", { reason: "settings_changed", key });
  }

  /** Records a session-to-session message on this session (#2270). */
  emitMessageEvent(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void {
    if (kind !== "message_sent" && kind !== "message_received") {
      throw new Error(`emitMessageEvent: not a message kind: ${kind}`);
    }
    this.emitEvent(kind, payload);
  }

  /**
   * Sets `hooksProven` for `session_start`, which hooks.ts answers inline and never passes to
   * emitHookEvent. Without it a fresh session counts as unproven during its splash screen.
   */
  markHooksProven(): void {
    this.hooksProven = true;
  }

  /**
   * Whether a real hook message was ever delivered. One that Mullion synthesized must not
   * count.
   */
  areHooksProven(): boolean {
    return this.hooksProven;
  }

  getCodexTranscriptPath(): string | null {
    return this.codexTranscriptPath;
  }

  /**
   * Why a reported transcript cannot be read, or null (#2268). Claude hashes a project
   * directory name past 200 characters in a way this cannot reproduce.
   */
  transcriptSourceBlocker(): string | null {
    if (this._agentTranscriptPath === null || this.getTranscriptSource() !== null) return null;
    return (
      "this session's working directory path is too long for its Claude project directory " +
      "name to be located (over 200 characters), so its transcript cannot be read (not-supported)"
    );
  }

  emitTaskStartupNote(note: string): void {
    this.emitEvent("status_change", { reason: "worker-not-started", note });
  }

  /** Roots derived from launch state, never from hooks. */
  startupTranscriptSearch() {
    const format = getAdapterTranscriptFormat(this.command);
    const roots =
      format === "codex"
        ? [path.join(this.codexHome(), "sessions")]
        : claudeProjectDirNames(this.cwd).map((name) =>
            path.join(this.env.CLAUDE_CONFIG_DIR || resolveClaudeConfigDir(), "projects", name),
          );
    return format ? { format, roots, cwd: this.cwd, since: this.createdAt } : null;
  }

  /** The codex turn whose rate-limit failure was already reported, so each is reported once. */
  getReportedCodexRateLimitTurnId(): string | null {
    return this.reportedCodexRateLimitTurnId;
  }

  setReportedCodexRateLimitTurnId(turnId: string | null): void {
    this.reportedCodexRateLimitTurnId = turnId;
    this.stateFile.schedule();
  }

  /** #3806 — the transcript line already reported as a soft usage limit. */
  getReportedClaudeUsageLimitId(): string | null {
    return this.reportedClaudeUsageLimitId;
  }

  setReportedClaudeUsageLimitId(id: string): void {
    this.reportedClaudeUsageLimitId = id;
    this.stateFile.schedule();
  }

  /**
   * Looks for a dev-server banner in the scrollback and offers a port not handled before
   * (#404). Returns the port if newly offered, else null. The caller checks eligibility and
   * passes `projectId`: a session reattached after a restart does not know its own.
   */
  detectDevServerPort(projectId: number | null): string | null {
    const port = detectDevServerPortForPlainSession(this);
    if (!port || this.handledDevServerPorts.has(port)) return null;
    this.handledDevServerPorts.add(port);
    this.pendingDevServerPort = port;
    this.emitEvent("dev_server_detected", { port, projectId });
    return port;
  }

  /**
   * Accepts the pending dev-server offer. Returns false unless `port` is the one on offer. The
   * port stays in `handledDevServerPorts`, so a reprinted banner does not offer it again.
   */
  acceptDevServerPort(port: string): boolean {
    if (this.pendingDevServerPort !== port) return false;
    this.pendingDevServerPort = null;
    this.emitEvent("dev_server_detected", { port, projectId: this.projectId, state: "accepted" });
    return true;
  }

  /** Dismisses the pending dev-server offer, with the same rules as acceptDevServerPort. */
  dismissDevServerPort(port: string): boolean {
    if (this.pendingDevServerPort !== port) return false;
    this.pendingDevServerPort = null;
    this.emitEvent("dev_server_detected", { port, projectId: this.projectId, state: "dismissed" });
    return true;
  }

  /**
   * Refuses while any per-decision latch is pending. The tracker's own check is not enough: its
   * single `confirmedKind` can miss a blocking kind that is still settling, or one replaced by
   * another, and an acknowledge would then silently drop a decision the agent waits for.
   */
  acknowledgeAttention(): boolean {
    if (
      this.gates.state === "waiting" ||
      this.promoteState === "pending" ||
      this.permissionState === "pending" ||
      this.planState === "pending" ||
      this.elicitationState === "pending" ||
      this.questionState === "pending"
    ) {
      return false;
    }
    return this.attention.acknowledgeAttention();
  }

  /** Subscribes to this session's events. Returns the unsubscribe. */
  onEvent(listener: EventListener): () => void {
    return this.eventBus.onEvent(listener);
  }

  /** Everything buffered, oldest first, for replay to a new client. */
  getEvents(): NotificationEvent[] {
    return this.eventBus.getEvents();
  }

  get seenSeq(): number {
    return this.eventBus.seen;
  }

  /**
   * Advances the read cursor and returns whether it moved, so a stale "seen" is not broadcast
   * again. A `seq` ahead of anything emitted is accepted: the client's cursor may outlive a
   * restart.
   */
  markEventsSeen(seq: number): boolean {
    return this.eventBus.markEventsSeen(seq);
  }

  /**
   * The scrollback, prefixed with escapes for the tracked terminal modes, because the ring may
   * have dropped the bytes that set them. The alt-screen escape is always sent; mouse tracking
   * and bracketed paste only when on, since off is xterm's default.
   */
  getScrollback(): Buffer {
    const preamble = this.modes.buildPreamble();
    return this.scrollbackBuffer.toBuffer(preamble);
  }

  /**
   * The ring without that prefix, for rendering through an emulator (#2112): a leading
   * `ESC[?1049h` would put the whole replay on the alternate screen, which has no scrollback.
   */
  getRenderableScrollback(): Buffer {
    return this.scrollbackBuffer.toBuffer(Buffer.alloc(0));
  }

  /**
   * Writes human input to the pty. node-pty gives no backpressure signal, so bytes are counted
   * per fixed time window and dropped over WRITE_BACKPRESSURE_MAX_BYTES: a lost paste can be
   * repeated, an unbounded queue cannot be undone. The window is not measured from the last
   * write, or a continuous stream would never reset it. The side effects below run even on a
   * drop, because the user did act.
   */
  write(data: string): void {
    const now = Date.now();
    this.writeToPty(data, now);
    this.lastUserInputAt = now;
    this.noteUserInput(data);
  }

  /**
   * Input from an agent, not a human. Same backpressure, but none of the user-input effects: a
   * parent prompting a child does not acknowledge the child's pending decisions. Returns false
   * if the bytes were not delivered.
   */
  writeAgentInput(data: string): boolean {
    return this.writeToPty(data, Date.now());
  }

  /**
   * Starts a new turn for an agent prompt: clears the previous turn's latches, or a wait right
   * after it would match the last turn's end.
   */
  beginAgentTurn(): void {
    // Not in clearTurnLatches(): that also runs on a human's keystroke, and a draft typed
    // after a turn end is not a new turn.
    this.attention.turnEndHandled = false;
    if (this.clearTurnLatches()) this.emitEvent("status_change", { reason: "agent_prompt" });
    this.agentPromptAt = Date.now();
  }

  /**
   * True from an agent prompt until its turn end, or AGENT_TURN_IN_FLIGHT_MAX_MS. The status
   * cannot tell: a just-prompted child reads `idle` until it has produced sustained output.
   */
  get agentTurnInFlight(): boolean {
    if (this.agentPromptAt === null) return false;
    if (Date.now() - this.agentPromptAt > AGENT_TURN_IN_FLIGHT_MAX_MS) return false;
    const ended = this.attention.lastTurnEndedAt;
    return ended === null || ended < this.agentPromptAt;
  }

  /** Tracked DECSET 2004 state — whether the app inside has enabled bracketed paste. */
  get bracketedPaste(): boolean {
    return this.modes.bracketedPaste;
  }

  /**
   * Forces a repaint. Needed when a browser reattaches to a live client, because only a spawn
   * repaints by itself.
   */
  requestRedraw(): void {
    const suppressCapture = true;
    this.redrawNudge.trigger(suppressCapture);
  }

  onData(listener: DataListener): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  /** Whether the last attach failed on a pty-host protocol mismatch (#2168). */
  get attachIncompatible(): boolean {
    return this.incompatibleMaster !== null;
  }

  onExit(listener: ExitListener): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  private derivePortInUseEndedReason(): string | null {
    if (this.isAlive) return null;
    if (this.portInUseEndedReason === undefined) {
      this.portInUseEndedReason = portInUseReason(
        this.getScrollbackTail(PORT_IN_USE_SCAN_TAIL_BYTES).toString("utf8"),
      );
    }
    return this.portInUseEndedReason;
  }

  toInfo(idleThresholdMs: number = IDLE_THRESHOLD_MS): SessionInfo {
    const titleSignal = this.lastTitleRestored
      ? null
      : classifyActivityFromTitle(this.lastTitle, this.command);
    let activity: "working" | "idle";
    if (titleSignal !== null) {
      activity = titleSignal;
    } else {
      const recent =
        this.lastActivityAt !== null && Date.now() - this.lastActivityAt < idleThresholdMs;
      // A single prompt-draw burst at spawn does not count as working.
      const sustained = this.hasSustainedStreak();
      // Likely echo; see USER_INPUT_ECHO_MS.
      const withinEchoWindow =
        this.lastUserInputAt !== null && Date.now() - this.lastUserInputAt < USER_INPUT_ECHO_MS;
      activity = recent && sustained && !withinEchoWindow ? "working" : "idle";
    }
    return {
      id: this.id,
      cwd: this.cwd,
      liveCwd: this._liveCwd,
      browserUrl: null,
      command: this.command,
      cols: this.cols,
      rows: this.rows,
      createdAt: this.createdAt,
      alive: this.isAlive,
      subscriberCount: this.subscriberCount,
      lastActivityAt: this.lastActivityAt,
      activity,
      attention: this.attention.state.confirmedAt !== null,
      attentionAt: this.attention.state.confirmedAt,
      lastTitle: this.lastTitle,
      gateState: this.gates.state,
      gatePrompt: this.gates.prompt,
      gateAt: this.gates.at,
      gates: this.gates.entries(),
      promoteState: this.promoteState,
      promoteSummary: this.promoteSummary,
      promoteSuggestedBaseRef: this.promoteSuggestedBaseRef,
      promoteAt: this.promoteAt,
      permissionState: this.permissionState,
      permissionAt: this.permissionAt,
      planState: this.planState,
      planAt: this.planAt,
      errorState: this.error.errorState,
      errorAt: this.error.errorAt,
      endedReason: this.endedReason ?? this.derivePortInUseEndedReason(),
      exitCode: this.exitCode,
      liveBranch: this.liveBranch,
      agentSessionId: this._agentSessionId,
      attentionKind: this.attention.state.confirmedKind,
      errorDetail: this.error.errorDetail,
      errorTransient: this.error.errorTransient,
      lastAssistantMessage: this.lastAssistantMessage,
      currentTodo: this.currentTodo,
      toolInFlight: this.toolInFlight,
      compactState: this.compactState,
      compactAt: this.compactAt,
      subagentCount: this.subagentCount,
      subagentCountAt: this.subagentCountAt,
      subagents: this.publicSubagents(),
      elicitationState: this.elicitationState,
      elicitationServer: this.elicitationServer,
      elicitationAt: this.elicitationAt,
      questionState: this.questionState,
      questionHeader: this.questionHeader,
      questionAt: this.questionAt,
      lastTurnEndedAt: this.attention.lastTurnEndedAt,
      turnResumedAt: this.attention.turnResumedAt,
      turnMayBeOpen: this.attention.turnMayBeOpen,
      lastSubmitAt: this.lastSubmitAt,
      eventSeqHead: this.eventSeqHead,
      agentTurnInFlight: this.agentTurnInFlight,
      workFinishedAt: this.attention.workFinishedAt,
      backgroundTasks: this.attention.backgroundTasks,
      backgroundTasksAt: this.attention.backgroundTasksAt,
      outstandingBackgroundTasks: filterOutstandingBackgroundTasks(this.attention.backgroundTasks),
      stateRestored: this.stateRestored,
      staleHooks: this.staleHooks,
      restoredVersion: this.restoredVersion,
      hookEmits: this.hookEmits,
      pendingDevServerPort: this.pendingDevServerPort,
    };
  }
}

export class PtyManager {
  private sessions = new Map<string, Session>();
  // Ids with a terminate() in flight; getOrCreate() refuses these.
  private terminating = new Set<string>();
  // Unsubscribes for the fan-out subscription made in getOrCreate(); called from kill().
  private eventUnsubs = new Map<string, () => void>();
  /**
   * Where this instance's per-session files live; may be a short fallback instead of
   * SESSIONS_DIR. Do not derive it from `hookSocketPath`, which is a named pipe on Windows.
   */
  readonly sessionsDir: string;
  // Tells this instance's scopes apart from another Mullion's on the same host (#1140). Derived
  // from the resolved `sessionsDir`, not from the configured one.
  private readonly instanceId: string;
  // Every directory this instance may own scopes in (#1770): a scope belongs to whoever owns
  // its dtach socket's directory, and older releases used other fallback directories. Without
  // them a running session would read as dead.
  private readonly ownedSessionsDirs: ReadonlySet<string>;
  // This host's scope backend. Resolved on first use, see `scope` below.
  private scopeBackend: ScopeBackend | null = null;
  private readonly backgroundSpawnListeners = new Set<() => void>();
  private workerNumberSource?: (id: string) => number;
  // A stub backend for tests.
  private readonly scopeOverride: ScopeBackend | undefined;

  /**
   * Resolved lazily because it throws on a platform without a backend, and such a host must
   * still boot to serve remote agents. Methods that use it are `async`, so the throw becomes a
   * rejection.
   */
  private get scope(): ScopeBackend {
    if (this.scopeBackend === null) {
      this.scopeBackend =
        this.scopeOverride ??
        getScopeBackend({
          sessionsDir: this.sessionsDir,
          instanceId: this.instanceId,
          ownedDirs: this.ownedSessionsDirs,
        });
    }
    return this.scopeBackend;
  }
  // Random per process start (#1427). The event counters restart at 0, and comparing numbers
  // alone cannot always tell a restart from growth, so clients compare this.
  readonly bootId: string = crypto.randomUUID();
  // See stashSeed().
  private pendingSeeds = new Map<string, string>();
  // The one hook socket every session is given as MULLION_HOOK_SOCKET.
  readonly hookSocketPath: string;
  // The control socket. Unlike the hook socket it also accepts the operator's
  // MULLION_AUTH_TOKEN. Next to the hook socket unless MULLION_SOCKET_PATH overrides it.
  readonly controlSocketPath: string;
  // See Session.controlUnavailable.
  readonly controlUnavailable: boolean;
  // Listeners for the events of every session.
  private eventListeners = new Set<EventListener>();
  // See ATTENTION_EVAL_INTERVAL_MS.
  private readonly attentionEvalTimer: ReturnType<typeof setInterval>;
  private readonly sshAuthSock: string;
  // Whether login is enabled, passed to the launch plan. Defaults to true, the safe direction.
  private readonly authEnabled: boolean;
  private readonly browserEnabled: boolean;
  // A closure rather than a value, because the setting can change at runtime and this class has
  // no database access. Read on every new session.
  private readonly getInjectAgentGuide: () => boolean;
  private readonly getInjectProjectBriefing: () => boolean;
  private readonly getInjectMullionBundle: () => boolean;

  constructor(opts: {
    sessionsDir: string;
    /** Defaults to the sessions directory alone; see `ownedSessionsDirs`. */
    ownedSessionsDirs?: ReadonlySet<string>;
    sshAuthSock?: string;
    authEnabled?: boolean;
    browserEnabled?: boolean;
    controlSocketPath?: string;
    controlUnavailable?: boolean;
    getInjectAgentGuide?: () => boolean;
    getInjectProjectBriefing?: () => boolean;
    getInjectMullionBundle?: () => boolean;
    /** Replaces the platform's scope backend, for tests. */
    scope?: ScopeBackend;
  }) {
    // Must be absolute: dtach runs in the session's project directory.
    this.sessionsDir = path.resolve(opts.sessionsDir);
    mkdirSync(this.sessionsDir, { recursive: true });
    this.instanceId = deriveInstanceId(this.sessionsDir);
    this.ownedSessionsDirs = new Set(
      opts.ownedSessionsDirs ? [...opts.ownedSessionsDirs, this.sessionsDir] : [this.sessionsDir],
    );
    this.scopeOverride = opts.scope;
    // On Windows this and the control socket are named pipes mapped from these paths.
    this.hookSocketPath = ipcPath(path.join(this.sessionsDir, "hooks.sock"));
    // An explicit MULLION_SOCKET_PATH is never relocated for the socket path length limit:
    // listen() then fails loudly instead of moving a path the operator chose.
    this.controlUnavailable = opts.controlUnavailable === true;
    // A path that already names a pipe is taken as given; resolving it would mangle it.
    this.controlSocketPath = ipcPath(
      opts.controlSocketPath
        ? isPipePath(opts.controlSocketPath)
          ? opts.controlSocketPath
          : path.resolve(opts.controlSocketPath)
        : path.join(this.sessionsDir, "mullion.sock"),
    );
    // Absolute for the same reason as `sessionsDir`.
    this.sshAuthSock = opts.sshAuthSock ? path.resolve(opts.sshAuthSock) : "";
    this.authEnabled = opts.authEnabled ?? true;
    this.browserEnabled = opts.browserEnabled ?? false;
    this.getInjectAgentGuide = opts.getInjectAgentGuide ?? (() => true);
    this.getInjectProjectBriefing = opts.getInjectProjectBriefing ?? (() => true);
    this.getInjectMullionBundle = opts.getInjectMullionBundle ?? (() => true);

    // Never keeps the process alive by itself.
    this.attentionEvalTimer = setInterval(() => {
      for (const session of this.sessions.values()) session.tick();
    }, ATTENTION_EVAL_INTERVAL_MS);
    this.attentionEvalTimer.unref();
  }

  /** The size an untracked session last had, from its state file, or null (#2271). */
  storedPtySize(id: string): { cols: number; rows: number } | null {
    assertValidSessionId(id);
    return readStoredPtySize(this.sessionsDir, id);
  }

  private socketPathFor(id: string): string {
    // Shared with the scope backends, so both look for the socket in the same place.
    return sessionSocketPath(this.sessionsDir, id);
  }

  /** The session a hook token belongs to, or undefined. Compared in constant time. */
  resolveToken(token: string): string | undefined {
    return resolveHookToken(token);
  }

  /**
   * Returns the tracked session, creating it if needed, and respawns its attach client if that
   * has died.
   */
  getOrCreate(opts: CreateSessionOptions): Session {
    // Before the id is used in a path (#1521).
    assertValidSessionId(opts.id);
    // A terminate() is running for this id; a new Session would resurrect what is being
    // deleted.
    if (this.terminating.has(opts.id)) {
      throw new Error(`session ${opts.id} is being terminated`);
    }
    let session = this.sessions.get(opts.id);
    const isNewSession = !session;
    if (!session) {
      session = new Session({
        id: opts.id,
        cwd: opts.cwd,
        command: opts.command,
        socketPath: this.socketPathFor(opts.id),
        cols: opts.cols,
        rows: opts.rows,
        hookSocketPath: this.hookSocketPath,
        controlSocketPath: this.controlSocketPath,
        controlUnavailable: this.controlUnavailable,
        sessionsDir: this.sessionsDir,
        scope: this.scope,
        sshAuthSock: this.sshAuthSock,
        authEnabled: this.authEnabled,
        browserEnabled: this.browserEnabled,
        // The caller's value already includes the project's override; without one, read the
        // setting now.
        injectAgentGuide: opts.injectAgentGuide ?? this.getInjectAgentGuide(),
        injectProjectBriefing: opts.injectProjectBriefing ?? this.getInjectProjectBriefing(),
        // The caller's value must win: a remote host has no database, so its closure always
        // says true.
        injectMullionBundle: opts.injectMullionBundle ?? this.getInjectMullionBundle(),
        // No fallback to a setting; see CreateSessionOptions.mcpConfirm.
        mcpConfirm: opts.mcpConfirm ?? false,
        claudeNoChrome: opts.claudeNoChrome ?? false,
        leanLaunch: opts.leanLaunch ?? false,
        signCommits: opts.signCommits ?? false,
        mcpServers: opts.mcpServers,
        skipPermissions: opts.skipPermissions,
        promptsOn: opts.promptsOn,
        initialPrompt: opts.initialPrompt,
        seedPrompt: opts.seedPrompt,
        resumeAgentSessionId: opts.resumeAgentSessionId,
        projectId: opts.projectId,
        env: opts.env,
        briefingOverride: opts.briefingOverride,
        workflowConventionsText: opts.workflowConventionsText,
        projectSkill: opts.projectSkill,
        projectReviewerAgent: opts.projectReviewerAgent,
        model: opts.model,
        smallModel: opts.smallModel,
        workerNumber: () => this.workerNumberSource?.(opts.id),
        taskId: opts.taskId,
        background: opts.background,
        gitIdentity: opts.gitIdentity,
        githubAuthMode: opts.githubAuth?.mode ?? opts.githubAuthMode,
      });
      // After the constructor, which may throw and must not leave a token behind; before the
      // process can ask for it (#2246).
      if (opts.githubAuth) setSessionGithubAuth(opts.id, opts.githubAuth);
      // Once per session. kill() unsubscribes, so a retired Session's late events do not mix
      // with its successor's.
      const unsubscribe = session.onEvent((event) => {
        // One throwing subscriber must not starve the rest.
        for (const listener of this.eventListeners) {
          try {
            listener(event);
          } catch (err) {
            console.error(`[pty-manager] event listener threw for session ${opts.id}:`, err);
          }
        }
      });
      this.eventUnsubs.set(opts.id, unsubscribe);
      this.sessions.set(opts.id, session);
      registerHookToken(session.hookToken, opts.id);
    }
    if (!session.isAlive) {
      // Respawn a dead client at the caller's size, not at the size its predecessor died with
      // (#1156). A new Session already has it.
      if (!isNewSession) {
        session.resize(opts.cols, opts.rows);
      }
      // Not awaited: getOrCreate() is synchronous. Use session.spawnOutcome() for the result.
      const spawned = session.spawn({ reattachOnly: opts.reattachOnly });
      if (session.inBackgroundPool) {
        const notify = () => this.backgroundSpawnListeners.forEach((listener) => listener());
        void spawned.then(notify, () => {});
      }
    }
    return session;
  }

  /**
   * Runs `fn` on the tracked session, or returns `fallback`. An unknown id is never an error
   * here: it may have been killed meanwhile, or not reattached since a restart.
   */
  private withSession<T>(id: string, fallback: T, fn: (session: Session) => T): T {
    const session = this.sessions.get(id);
    return session ? fn(session) : fallback;
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  /** Whether the session's agent is in a turn, as its hooks report it. */
  agentInTurn(id: string): boolean {
    return this.withSession(id, false, (session) => session.agentInTurn);
  }

  /** Where a launching background session gets its number of test workers. */
  setWorkerNumberSource(source: (id: string) => number): void {
    this.workerNumberSource = source;
  }

  /** Writes each running background session's number of test workers to its file. */
  writeWorkerNumbers(resources: HostResources | null): void {
    if (!resources) return;
    for (const id of this.backgroundSessionIds()) {
      const workers = resources.sessions[id]?.workers;
      if (workers === undefined) continue;
      try {
        writeSessionWorkersFile(this.sessionsDir, id, workers);
      } catch (err) {
        // The next sample tries again.
        console.warn(`[pty-manager] could not write the workers file for session ${id}:`, err);
      }
    }
  }

  /** Called after a background session's spawn settles. Returns the unsubscribe. */
  onBackgroundSpawn(listener: () => void): () => void {
    this.backgroundSpawnListeners.add(listener);
    return () => this.backgroundSpawnListeners.delete(listener);
  }

  /** The running background sessions on this host. */
  backgroundSessionIds(): string[] {
    return [...this.sessions.values()]
      .filter((s) => s.inBackgroundPool && s.isAlive)
      .map((s) => s.id);
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.toInfo());
  }

  /** Live local sessions of `projectId`, with what is needed to tell which
   * branch each is on: the hook-reported one and the directory to probe. */
  projectSessions(projectId: number): { id: string; cwd: string; liveBranch: string | null }[] {
    return [...this.sessions.values()]
      .filter((s) => s.projectId === projectId)
      .map((s) => ({ id: s.id, cwd: s.liveCwd ?? s.cwd, liveBranch: s.liveBranch }));
  }

  /**
   * After a project merge (#2232), moves the live sessions to the surviving project. Returns
   * how many.
   */
  repointProject(from: number, to: number): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.projectId !== from) continue;
      s.projectId = to;
      n++;
    }
    return n;
  }

  /** Expires errors nothing has cleared, on this host's sessions. Returns the ids that changed. */
  sweepStaleErrors(maxAgeMs: number): string[] {
    const now = Date.now();
    const cleared: string[] = [];
    for (const [id, session] of this.sessions) {
      if (session.clearStaleErrorIfOlderThan(maxAgeMs, now)) cleared.push(id);
    }
    return cleared;
  }

  /**
   * Expires blocked and busy latches older than their limit without PTY activity (#320).
   * Returns the ids that changed.
   */
  sweepStaleStates(blockedMaxAgeMs: number, busyMaxAgeMs: number): string[] {
    const now = Date.now();
    const cleared: string[] = [];
    for (const [id, session] of this.sessions) {
      if (session.clearStaleBlockedIfOlderThan(blockedMaxAgeMs, busyMaxAgeMs, now))
        cleared.push(id);
    }
    return cleared;
  }

  /** Subscribes to the events of every session, present and future. */
  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /**
   * Every buffered event of every session, dead ones included, unsorted: a client that connects
   * late still wants the final "exited".
   */
  listEvents(): NotificationEvent[] {
    return [...this.sessions.values()].flatMap((s) => s.getEvents());
  }

  /**
   * Read cursors of this process's sessions (#1427), sent before the replay so a client can
   * reconcile its own. A session missing here is unknown, not read; remote hosts send their
   * own.
   */
  listCursors(): Record<number, { seen: number; head: number }> {
    const cursors: Record<number, { seen: number; head: number }> = {};
    for (const [id, session] of this.sessions) {
      cursors[Number(id)] = { seen: session.seenSeq, head: session.eventSeqHead };
    }
    return cursors;
  }

  /** Returns whether the cursor moved. */
  markEventsSeen(id: string, seq: number): boolean {
    return this.withSession(id, false, (s) => s.markEventsSeen(seq));
  }

  /**
   * Routes a hook message to its session. The id may be untracked: a session that survived a
   * restart keeps its token before its Session is rebuilt.
   */
  emitHookEvent(
    id: string,
    message: HookMessage,
    now?: number,
    options?: { provesHookPipeline?: boolean },
  ): void {
    this.withSession(id, undefined, (s) => s.emitHookEvent(message, now, options));
  }

  /** See Session.markHooksProven. */
  markHooksProven(id: string): void {
    this.withSession(id, undefined, (s) => s.markHooksProven());
  }

  areHooksProven(id: string): boolean {
    return this.withSession(id, false, (s) => s.areHooksProven());
  }

  setCodexTranscriptPath(id: string, path: string): void {
    this.withSession(id, undefined, (s) => s.setCodexTranscriptPath(path));
  }

  /** Sessions that have reported a codex rollout path, for the rate-limit sweep. */
  codexTranscriptPathSessions(): Array<{ id: string; transcriptPath: string; codexHome: string }> {
    const out: Array<{ id: string; transcriptPath: string; codexHome: string }> = [];
    for (const [id, session] of this.sessions) {
      const path = session.getCodexTranscriptPath();
      if (path !== null) {
        out.push({ id, transcriptPath: path, codexHome: session.codexHome() });
      }
    }
    return out;
  }

  reportedCodexRateLimitTurnId(id: string): string | null {
    return this.withSession(id, null, (s) => s.getReportedCodexRateLimitTurnId());
  }

  setReportedCodexRateLimitTurnId(id: string, turnId: string | null): void {
    this.withSession(id, undefined, (s) => s.setReportedCodexRateLimitTurnId(turnId));
  }

  /** See Session.resolveGate. */
  resolveGate(
    id: string,
    gateId: string,
    decision: "approved" | "denied" | "lapsed",
    reason?: string,
  ): void {
    this.withSession(id, undefined, (s) => s.resolveGate(gateId, decision, reason));
  }

  /** See Session.resolvePromote. */
  resolvePromote(id: string, decision: "accepted" | "declined"): void {
    this.withSession(id, undefined, (s) => s.resolvePromote(decision));
  }

  /**
   * Looks for dev-server banners. `eligible` maps session to project and is already filtered by
   * the caller, which has the database. Returns what was newly offered.
   */
  sweepDevServerDetection(
    eligible: ReadonlyMap<string, number | null>,
  ): { sessionId: string; port: string }[] {
    const detected: { sessionId: string; port: string }[] = [];
    for (const [id, projectId] of eligible) {
      const session = this.sessions.get(id);
      if (!session) continue;
      const port = session.detectDevServerPort(projectId);
      if (port) detected.push({ sessionId: id, port });
    }
    return detected;
  }

  /** See Session.acceptDevServerPort. */
  acceptDevServerPort(id: string, port: string): boolean {
    return this.withSession(id, false, (s) => s.acceptDevServerPort(port));
  }

  /** See Session.dismissDevServerPort. */
  dismissDevServerPort(id: string, port: string): boolean {
    return this.withSession(id, false, (s) => s.dismissDevServerPort(port));
  }

  /** See Session.acknowledgeAttention. False also when this process does not track the id. */
  acknowledgeAttention(id: string): boolean {
    return this.withSession(id, false, (s) => s.acknowledgeAttention());
  }

  /**
   * Holds a seed prompt for a new session's `SessionStart` hook. Call it before spawning, or
   * the hook may fire first (#678). Not a Session field, because the Session may not exist yet.
   */
  stashSeed(id: string, seed: string): void {
    this.pendingSeeds.set(id, seed);
  }

  /** Returns the stashed seed once, or null. */
  consumeSeed(id: string): string | null {
    const seed = this.pendingSeeds.get(id);
    if (seed === undefined) return null;
    this.pendingSeeds.delete(id);
    return seed;
  }

  /**
   * Drops a seed that will never be consumed. Call it only when the session is gone for good.
   * kill() must not: it also runs on a redeploy, which the agent survives and may still ask for
   * its seed.
   */
  discardPendingSeed(id: string): void {
    this.pendingSeeds.delete(id);
  }

  /** Detaches our client only; the dtach master and the program survive. */
  kill(id: string): void {
    const session = this.sessions.get(id);
    try {
      session?.kill();
    } catch (err) {
      // One already-dead process must not abort killAll()'s loop.
      console.error(`[pty-manager] error killing session ${id}:`, err);
    }
    this.sessions.delete(id);
    this.eventUnsubs.get(id)?.();
    this.eventUnsubs.delete(id);
    // Drops the token from the registry but keeps its file and any pending seed: after a
    // redeploy the surviving agent still presents that token. Removed by token and id, so a
    // successor's entry stays.
    if (session) forgetHookToken(session.hookToken, session.id);
  }

  /**
   * Ends a session for good: detaches our client and stops the scope that owns the dtach master
   * and the program. Works for an untracked id too. The token file and seed go as well, since
   * nothing can use them again. If scopes cannot be listed, the stop falls back to this
   * instance's own unit name, which can leak a session from before those names existed but not
   * stop another instance's.
   */
  async terminate(id: string): Promise<void> {
    this.terminating.add(id);
    try {
      await this.terminateInner(id);
    } finally {
      this.terminating.delete(id);
    }
  }

  private async terminateInner(id: string): Promise<void> {
    const session = this.sessions.get(id);
    this.kill(id);
    this.discardPendingSeed(id);
    // kill() alone keeps the GitHub token, because the program survives a restart (#2246).
    dropSessionGithubAuth(id);
    // A spawn in flight could create its scope after the stop below and leak it. kill() made it
    // stop at its next check; wait for that, but not forever.
    if (session) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        session.spawnOutcome().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, TERMINATE_SPAWN_WAIT_MS);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    }
    // Rejects when the session may still be running. Its token and files are then kept, so it
    // can be reattached and stopped again.
    await this.scope.stop(id);
    await cleanupSessionFiles(this.sessionsDir, id);
  }

  /** Detaches every client on shutdown; the dtach masters survive. */
  killAll(): void {
    clearInterval(this.attentionEvalTimer);
    for (const id of [...this.sessions.keys()]) this.kill(id);
  }

  /**
   * Whether the session's scope is alive, dead or unknown. A caller that acts on "not alive"
   * must not treat "unknown" as dead (#1232).
   */
  async isMasterAliveState(id: string): Promise<SessionLiveness> {
    // An id the backend omits is unknown, never dead: callers mark a dead session exited, which
    // would orphan a running one for good.
    return this.scope.isAliveBatch([id]).then((state) => state[id] ?? "unknown");
  }

  /** The processes running inside the session's scope. */
  async listSessionProcesses(id: string): Promise<CgroupProcess[]> {
    return this.scope.listProcesses(id);
  }

  async sampleSessionMemory(ids: string[]): Promise<Map<string, number>> {
    return (await this.scope.sampleMemory?.(ids)) ?? new Map();
  }

  async sampleSessionCpu(ids: string[]): Promise<Map<string, number>> {
    return (await this.scope.sampleCpu?.(ids)) ?? new Map();
  }

  /** See ScopeBackend.enforcesBackgroundCpuLimit. */
  enforcesBackgroundCpuLimit(): boolean {
    try {
      return this.scope.enforcesBackgroundCpuLimit?.() ?? false;
    } catch {
      // No backend for this platform, so no limit. Synchronous, so the getter's
      // throw would otherwise fail the caller's whole capacity report.
      return false;
    }
  }

  /** Set the limits all background sessions on this host share. */
  async applyBackgroundPool(limits: BackgroundPoolLimits): Promise<void> {
    await this.scope.applyBackgroundPool?.(limits);
  }

  /** Liveness of every requested id; none is omitted (#1265). */
  async isMasterAliveStateBatch(ids: string[]): Promise<Record<string, SessionLiveness>> {
    return this.scope.isAliveBatch(ids);
  }

  /**
   * Wire format of `/internal/sessions/liveness` only, kept because hosts run different builds:
   * "unknown" ids are omitted. Everything else uses isMasterAliveStateBatch().
   */
  async isMasterAliveBatch(ids: string[]): Promise<Record<string, boolean>> {
    return this.scope.isAliveBatch(ids).then((state) => {
      const result: Record<string, boolean> = Object.create(null);
      for (const id of ids) {
        if (state[id] === "alive") {
          result[id] = true;
        } else if (state[id] === "dead") {
          result[id] = false;
        }
        // "unknown" is omitted.
      }
      return result;
    });
  }

  /**
   * Removes the `<id>.tmp` directories of sessions confirmed dead (#1681). `keepSessionIds` are
   * kept either way (#4407): after a reboot a still-active row's scope is dead, but the
   * reconciler has yet to read its files.
   */
  sweepOrphanedTmpDirs(log?: SweepLogger, keepSessionIds: string[] = []): Promise<number> {
    return sweepOrphanedSessionTmpDirs(
      this.sessionsDir,
      async (candidateIds: string[]) => {
        const liveness = await this.isMasterAliveStateBatch(candidateIds);
        return new Set(candidateIds.filter((id) => liveness[id] === "dead"));
      },
      {
        activeSessionIds: new Set([...this.sessions.keys(), ...keepSessionIds]),
        log,
      },
    );
  }
}
