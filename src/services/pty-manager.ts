import { mkdirSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ipcPath, isPipePath } from "../cli/ipc-path.mjs";

// The running build's version (stamped as launchedAtVersion), shared with
// server-info/placement rather than read from package.json a second time.
import { classifyActivityFromTitle } from "./attention-detect.js";
import { readStoredPtySize } from "./session-state-persistence.js";
import type { HookMessage } from "./hook-protocol.js";
import { filterOutstandingBackgroundTasks } from "./background-tasks.js";
import { getAdapterTranscriptFormat } from "./hook-adapters/index.js";
import { resolveClaudeConfigDir } from "./hook-adapters/claude-config-dir.js";
import { claudeProjectDirNames } from "./session-transcript.js";
import { detectDevServerPortForPlainSession, portInUseReason } from "./dev-server-detect.js";
import type { CgroupProcess } from "./cgroup-inventory.js";
import { deriveInstanceId, type SessionLiveness } from "./session-process.js";
// Issue #1715 — the platform-neutral scope seam. Everything this module used
// to do by talking to `systemd-run`/`systemctl` directly (spawn the master in
// a transient scope, read liveness, stop it, list its processes) now goes
// through a backend, chosen on the host that OWNS the scope — so this module
// no longer knows or cares that a Linux scope happens to be a systemd
// transient scope. See src/services/scope/types.ts for the seam's contract.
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
// Re-exported so existing importers (src/routes/agents.ts, this module's own
// tests) keep reaching these through pty-manager.js unchanged — PR 32 moved
// their actual definitions into launch-plan.ts, alongside buildLaunchPlan().
export { getSkipPermissionFlag, SKIP_PERMISSION_FLAGS } from "./launch-plan.js";
// NotificationEvent now physically lives in src/shared/types.ts
// (hand-mirrored 1:1 on the frontend — see frontend/src/api.ts's own
// re-export). Re-exported below so every existing backend importer of this
// module keeps working unchanged.
import type { HostResources, NotificationEvent } from "../shared/types.js";

export type { NotificationEvent };

// Bridges browser terminals to real, host-persistent processes.
//
// Each Session owns exactly one node-pty child: a `dtach` attach-client. That
// client is dtach's *only* attaching process — dtach itself never sees more
// than one, which is what keeps it chrome-free and resize-clean (see the
// plan's persistence discussion). Any number of browser WebSocket connections
// may subscribe to that single child's data stream and write to it; the
// fan-out/fan-in across tabs happens here in the manager, not in dtach.
//
// The child is spawned once and kept alive for as long as this Node process
// runs, independent of how many browser tabs are attached — closing the last
// tab does NOT kill it. That means the common case (browser tab closes,
// reopens later, Node process never restarted) never needs a fresh dtach-level
// reattach at all: the scrollback ring buffer (Session's own ScrollbackBuffer,
// see scrollback-buffer.ts) is a continuous, gap-free record of everything the
// session produced while unwatched, so replaying it reconstructs the screen
// exactly. A fresh OS-level `dtach -a`
// attach (and the redraw-reliability question in Risk 1 of the plan) is only
// needed when this Node process itself restarts and the child is gone.
//
// The underlying dtach *master* (which actually owns the program) is a
// separate, untracked, fire-and-forget process bootstrapped once via `dtach
// -n` — see Session.spawn() for why conflating master and attach-client was
// Milestone 1's first real finding.

// `export *` (not `export type {...}`) so the module is loaded at runtime and
// the type-only file gets a (statement-free) coverage entry — the patch-
// coverage script otherwise counts every interface member line as uncovered.
export * from "./session-types.js";
import { dropSessionGithubAuth, setSessionGithubAuth } from "./session-github-token.js";
import type { CreateSessionOptions, SessionInfo } from "./session-types.js";

type DataListener = (chunk: Buffer) => void;
type ExitListener = () => void;

// NotificationEvent (Phase 1's notification event model, issue #166) now
// physically lives in src/shared/types.ts — see that file for the full doc
// comment (the byte-driven "something happened" model, `seq`'s per-session
// keying, and each `kind`'s own rationale). Deliberately does NOT include a
// `working`/`idle` kind — see wireAttachClient's onData (session-attach-client.ts) on why activity
// stays poll-derived.

// The per-session event ring buffer (and its EVENTS_MAX cap) lives in
// session-event-bus.ts (#2403).
import { type EventListener } from "./session-event-bus.js";

// The terminal-size bounds were split out; re-exported for existing importers.
export * from "./terminal-size.js";

// Issue #1715 — `isUsableCwd` used to live here, for bootstrapMaster()'s own
// ENOENT classification: a path that exists but is a plain file (not a
// directory) spawns with the identical ENOENT and would otherwise still
// surface the misleading raw error. It moved to src/services/scope/spawn.ts,
// next to the spawn orchestration that actually uses it — the classification
// is a property of "spawn something under a scope", not of this one caller,
// and every backend needs it.

// Phase 5 (Track A) — cap on each session's subagent registry, same
// bounded-not-unbounded posture as EVENTS_MAX (session-event-bus.ts). A runaway parent
// spawning far more subagents than this evicts its OLDEST FINISHED entry
// per new start (see recordSubagentStart) — a still-running entry is never
// evicted, so this is a soft cap under pathological load, not a hard one.

// B9 — WS->PTY backpressure (write()'s own doc comment has the full
// rationale). 4 MiB matches every other *_BACKPRESSURE_MAX_BUFFERED_BYTES
// constant in this codebase (terminal.ts, browser.ts, ws-pipe.ts,
// task-events.ts, events.ts) rather than inventing a new magnitude — the
// mechanism differs (there's no live "buffered bytes" signal to read from
// node-pty, only what this class tracks itself), but the threshold doesn't
// need to.
// Window over which WRITE_BACKPRESSURE_MAX_BYTES resets. A real shell (or
// any program actually reading stdin) drains 4 MiB in well under a second
// under normal conditions, so this only ever engages against a program
// that's genuinely not reading its input at all.

// A session showing no output for this long is considered "idle" rather
// than "working" — a coarse, admittedly heuristic threshold (see the plan's
// WS-6: we plumb activity timing, we don't over-promise a precise
// "waiting for input" classifier). This is a fallback only, used when a
// caller doesn't pass its own threshold — it does NOT mirror
// DEFAULT_SETTINGS.notifications.idleThresholdSeconds (services/settings.ts,
// 30s live default); the two are deliberately different numbers, not the
// same value read twice. Every production caller that actually cares about
// `activity` passes the live, server-persisted setting explicitly
// (routes/sessions.ts, push-delivery.ts, task-claim.ts, task-reconciler.ts,
// session-live-info.ts, and over the wire via internal-schemas.ts's required
// idleThresholdMs) — as of the fix for #674, that's every caller. The one
// remaining caller that relies on this default, list() below, never reads
// `activity` off its result, so the fallback value is inert there; it exists
// only so toInfo() has a sane default for a hypothetical future caller that
// doesn't have a settings row to read from.
const IDLE_THRESHOLD_MS = 2_000;

// M3 — upper bound on bootstrapMaster()'s `systemd-run` child (it normally
// exits within milliseconds once the scope is created).
// H5 — how long terminate() waits for an in-flight spawn to settle before
// proceeding to stopScope anyway: TERMINATE_SPAWN_WAIT_MS, in terminate-budget.ts.

// Issue #320 staleness sweep — PTY output within this window of a latch
// timestamp (e.g. gateAt, permissionAt) is treated as part of the same
// triggering event (the dialog render that follows the hook firing), not
// as evidence the agent is still progressing. Without this window, a
// dialog's own PTY render bumps lastActivityAt to >= the latch timestamp,
// permanently blocking the sweep for the exact "cleanly rendered prompt
// that never got answered" scenario this PR fixes.
//
// 2000 ms is long enough to absorb the dialog-rendering burst from any
// hook adapter (claude-code, codex, opencode, agy) but short enough that
// genuine new agent output — a real turn starting after the prompt —
// would arrive well past this window and correctly disqualify the sweep.

// A session that was genuinely working (a sustained activity streak — see
// SUSTAIN_MS below) and then falls silent for at least this long is the
// #98 "sustained silence after work" attention signal: quiet for long
// enough after real output that it's more likely waiting on the user than
// merely between status pings. Deliberately more generous than
// IDLE_THRESHOLD_MS/STREAK_GAP_MS (which classify the coarse working/idle
// poll field, expected to flip on ordinary short pauses) — this signal
// instead feeds attention-detect.ts's state machine (as the zero-threshold
// "silence" kind — see ATTENTION_CONFIRM_MS's own comment for why), so
// firing it too eagerly would turn every brief lull into a false "needs
// attention". Evaluated periodically by Session.tick(), never from onData
// directly — see ATTENTION_EVAL_INTERVAL_MS below for why this needs its
// own timer at all.

// Same idea as SUSTAINED_SILENCE_MS above, but the bound used for a
// `hooksActive && hooksProven` session instead — see Session.tick()'s doc
// comment. A hook agent's own Stop/session.idle hook is the normal,
// authoritative way its session's attention gets set, but that hook message
// travels over a separate process (the forwarder subprocess) and socket that
// can itself die or wedge AFTER having already proven itself once — a killed
// agent process, a crashed forwarder, a hook socket that drops — none of
// which stop this evaluator from running. Without SOME fallback, a session
// in that state would never surface attention at all, silently worse than
// the pre-`hooksActive` behavior this PR otherwise improves on. Deliberately
// much longer than SUSTAINED_SILENCE_MS (which a hook agent's own
// multi-chunk startup splash render can spuriously satisfy in ~1-2s, the
// false positive this PR fixes) — no legitimate startup render comes close
// to a full minute, so this bound only ever fires for a genuinely broken
// hook pipeline, not a slow splash. Follow-up to #275 (gap #1): a session
// that's merely `hooksActive` but never `hooksProven` (a pipeline that's
// never fired even ONCE — e.g. untrusted codex, see `hooksProven`'s field
// doc) does NOT get this bound at all; it uses SUSTAINED_SILENCE_MS instead,
// since there's no track record here to have "died or wedged" from.

// How often PtyManager's own attention-evaluator interval runs
// Session.tick() across every tracked session — the ONE new timer this PR
// (#171/#98) adds; see attention-detect.ts's "Attention state machine"
// comment for why PENDING_ATTENTION -> ATTENTION and the sustained-silence
// signal above are both fundamentally time-based (no byte arrives at the
// exact moment silence becomes "confirmed"), unlike every other signal in
// this file which is driven straight off onData. Mirrors the re-armable
// setInterval/.unref() shape src/plugins/pty.ts already uses for
// session-reconciler.ts's 30s exited-session sweep — kept comfortably below
// ATTENTION_CONFIRM_MS's shortest nonzero threshold (notification's 1s) so
// a confirmation is never meaningfully delayed past when it's actually due.
// Deliberately NOT gated behind MULLION_ROLE === "primary" the way the
// reconciler is (see src/plugins/pty.ts): this evaluator is pure in-memory
// state, no DB access, and PtyManager itself is constructed on an agent
// role too — gating it would silently strand every remote-agent session's
// pending/silent attention signals unconfirmed forever.
const ATTENTION_EVAL_INTERVAL_MS = 500;

// Issue #1228 — how much of the tail to scan for a silence event's
// attached context line. Much smaller than dev-server-detect.ts's own
// DEV_SERVER_SCAN_TAIL_BYTES (64 KiB): that scan is hunting for a banner
// line that can appear anywhere in a dev server's early startup output, but
// this one only ever wants the single most recent real line, which — by
// construction, since the signal only fires after SUSTAINED_SILENCE_MS/
// HOOK_FALLBACK_SILENCE_MS of quiet — is always close to the end of the
// buffer.

// Notification-row text, not a tab badge — this repo's tightest existing
// cap for a similar purpose is session-status.ts's STATUS_DETAIL_MAX_CHARS
// (48), sized for a glanceable label; this is closer to a full line, and
// the frontend's own notification row cap (NotificationBell.tsx's
// NOTIF_ROW_TEXT_MAX) is 90. 120 gives some headroom above that for
// context that's more informative pre-truncation, without being unbounded
// — this matters because sessionEvents.payload (schema.ts) has no size cap
// of its own once eventPersistence is on.

// STREAK_GAP_MS (the gap that starts a fresh activity streak) lives with the
// onData wiring in session-attach-client.ts.

// An activity streak must span at least this long before it counts as
// "working" rather than a single spawn-time prompt-draw burst.

// How long a turn started by an agent prompt (Session.beginAgentTurn) is
// presumed still in flight if no turn-end signal ever arrives (an interrupted
// turn may fire no Stop hook). Bounds how long `agentTurnInFlight` can wrongly
// refuse a prompt+wait.
const AGENT_TURN_IN_FLIGHT_MAX_MS = 15 * 60_000;

// Output arriving within this window of a user keystroke is treated as echo
// or a redraw of that input, not autonomous work — see toInfo()'s timing
// fall-through (issue #97: a TUI's own keystroke echo kept accruing a
// "sustained" streak while the user was just typing at its prompt, reading as
// "working"). Deliberately short and NOT the settings-derived idle threshold
// (30s default): pressing Enter to submit a prompt is also a write(), and a
// 30s window would mask that much genuine agent output as idle immediately
// after submission. Kept close to SUSTAIN_MS's scale instead, so only the
// first moment after a keystroke/submit is suppressed.
//
// Known limitation: write() also carries a couple of automated
// terminal-protocol replies from the same browser->pty channel (OSC 10/11/12
// color-query responses and a theme-change OSC push in TerminalPane.tsx) —
// neither is a recurring per-write source, so the worst case is a rare,
// self-limiting false "idle" of at most this long right after one of those,
// not activity being masked indefinitely.
const USER_INPUT_ECHO_MS = 1_000;

const SESSION_ID_RE = /^\d+$/;

/** Session ids are DB-issued digit strings; reject anything else before it is used to build a path. */
function assertValidSessionId(id: string): void {
  if (typeof id !== "string" || !SESSION_ID_RE.test(id)) {
    throw new Error(`Session id must be numeric, got: ${JSON.stringify(id)}`);
  }
}

// Issue #2069 — a bind failure is printed right before the process dies, so
// the tail of the output is all the scan needs.
const PORT_IN_USE_SCAN_TAIL_BYTES = 16 * 1024;

import { SessionRuntime } from "./pty-manager-session.js";

export class Session extends SessionRuntime {
  get liveCwd(): string | null {
    return this._liveCwd;
  }

  get liveBranch(): string | null {
    return this._liveBranch;
  }

  // Issue #271 follow-up — see SessionInfo.agentSessionId's own doc comment.
  get agentSessionId(): string | null {
    return this._agentSessionId;
  }

  get isAlive(): boolean {
    return this.ptyProcess !== null;
  }

  get isSpawning(): boolean {
    return this.spawning !== null;
  }

  // The post-clamp geometry actually applied to the pty (constructor and
  // resize() above both funnel through clampTerminalSize before assigning
  // this.cols/this.rows) — services/session-attach.ts echoes this back to the
  // browser as a GeometryMessage so xterm's own grid never drifts from what
  // a too-small request was floored to. See MIN_TERMINAL_COLS/ROWS's own
  // doc comment for why that floor exists.
  get size(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows };
  }

  get subscriberCount(): number {
    return this.dataListeners.size;
  }

  /**
   * B6 — the outcome of this session's most recent spawn() attempt, for a
   * caller that needs to know whether it actually succeeded rather than
   * just that one was kicked off. `null` if spawn() has never run on this
   * instance (e.g. a Session constructed but never handed to getOrCreate() —
   * not a real path today, but a safe default regardless).
   *
   * `LocalBackend.spawn` (session-backend.ts) is the intended caller:
   * `PtyManager.getOrCreate()` already calls `session.spawn()` internally
   * and discards its return value (getOrCreate() itself is synchronous and
   * used by many callers that must NOT block on a spawn completing), so
   * this is how a caller that specifically needs the awaited outcome
   * — without re-invoking spawn() itself, which would just hit the
   * reentrancy guard and return the always-resolves `spawning` bookkeeping
   * promise instead of this attempt's real result — gets at it.
   */
  spawnOutcome(): Promise<void> {
    return this.lastSpawnAttempt ?? Promise.resolve();
  }

  /** Records a PR transition (github-pr-poller) on this session — the one
   * public door onto the private emitEvent, restricted to the pr_* kinds. */
  emitPrEvent(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void {
    if (!kind.startsWith("pr_")) throw new Error(`emitPrEvent: not a pr_* kind: ${kind}`);
    this.emitEvent(kind, payload);
  }

  /** Records the audit of a session-to-session message (issue #2270) on this session:
   * the second public door onto the private emitEvent, restricted to the two
   * message kinds. */
  emitMessageEvent(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void {
    if (kind !== "message_sent" && kind !== "message_received") {
      throw new Error(`emitMessageEvent: not a message kind: ${kind}`);
    }
    this.emitEvent(kind, payload);
  }

  /**
   * Follow-up to #275 (gap #1): latches `hooksProven` for the one hook kind
   * that bypasses emitHookEvent entirely — `session_start`, answered inline
   * by hooks.ts because it needs `app.pty.consumeSeed`, which this
   * Session-scoped class has no access to (see the `session_start` case
   * above). Without this, a freshly-spawned Claude Code session would stay
   * UNPROVEN through its own startup splash render — its genuinely-first
   * hook at cold start — re-opening the exact false positive #275 fixed
   * (see `hooksProven`'s field doc). Idempotent, like the latch itself.
   */
  markHooksProven(): void {
    this.hooksProven = true;
  }

  /**
   * Whether this session's hook pipeline has ever delivered a message.
   *
   * Issue #1734 — a READ accessor for a latch that nothing currently reads
   * (the silence watchdog stopped gating on it), added so the invariant the
   * codex rate-limit sweep depends on is enforceable: a message that
   * Mullion synthesized itself must never make a session look hook-proven.
   */
  areHooksProven(): boolean {
    return this.hooksProven;
  }

  /** Issue #1734 — the rollout file path, or null when there is none. */
  getCodexTranscriptPath(): string | null {
    return this.codexTranscriptPath;
  }

  /**
   * Issue #2268 — why a session that reported a transcript has no readable source: a
   * Claude project directory name past 200 characters is hashed by Claude in a way this
   * cannot reproduce, so such a cwd's conversation is deliberately not served. Null when
   * nothing was reported yet (the caller then says "not reported yet") or all is fine.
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

  /**
   * Issue #1734 — the codex turn whose rate-limit failure has already been
   * reported, so the sweep reports each failed turn exactly once.
   */
  getReportedCodexRateLimitTurnId(): string | null {
    return this.reportedCodexRateLimitTurnId;
  }

  /** Issue #1734 — see getReportedCodexRateLimitTurnId. */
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
   * Issue #404 — scans this session's scrollback for a dev-server banner
   * (dev-server-detect.ts's parseDevServerPort) and, if a NEW port not
   * already offered/dismissed this session's in-process lifetime is found,
   * latches it as `pendingDevServerPort` and emits a `dev_server_detected`
   * event carrying it. Callers are expected to only call this for a session
   * already confirmed eligible (terminal or dock kind, project has no
   * devServerUrl set yet) — see PtyManager.sweepDevServerDetection's own doc
   * comment for where that DB-derived eligibility check actually lives
   * (Session itself has no DB access, same as every other in-memory field
   * here). `projectId` is passed in by the caller rather than read off
   * `this.projectId`, since the latter is only reliably populated for a
   * session spawned fresh in this process's own lifetime (see
   * session-lifecycle.ts's createSessionRecord) — a session reattached via
   * /ws/terminal after a restart never threads it through — while the
   * caller's own DB query (joining sessions -> projects) always has the
   * real value.
   *
   * Returns the port when a new event was actually emitted, else null (no
   * banner found yet, or this exact port was already handled).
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
   * Issue #404 — accepts a pending dev-server offer for `port`, called from
   * POST /api/sessions/:id/dev-server/accept once the route has patched the
   * project's devServerUrl (and created/reused its preview). Validates
   * against this session's OWN `pendingDevServerPort` rather than trusting
   * an arbitrary client-supplied port — returns false (the route 409s) when
   * it doesn't match: already resolved elsewhere, a stale port from a
   * dev-server restart since the offer was made, or a port that was never
   * actually offered. Leaves the port in `handledDevServerPorts` (never
   * removed) so a re-printed banner for the SAME port doesn't re-offer.
   */
  acceptDevServerPort(port: string): boolean {
    if (this.pendingDevServerPort !== port) return false;
    this.pendingDevServerPort = null;
    this.emitEvent("dev_server_detected", { port, projectId: this.projectId, state: "accepted" });
    return true;
  }

  /**
   * Issue #404 — dismisses a pending dev-server offer for `port`, called
   * from POST /api/sessions/:id/dev-server/dismiss. Same validation posture
   * as acceptDevServerPort above (matches against the session's own live
   * `pendingDevServerPort`, not a trusted client value). The port stays in
   * `handledDevServerPorts` — that's what suppresses the SAME port from
   * being re-offered after a dismiss, per issue #404's "don't re-offer
   * after a dismiss" requirement.
   */
  dismissDevServerPort(port: string): boolean {
    if (this.pendingDevServerPort !== port) return false;
    this.pendingDevServerPort = null;
    this.emitEvent("dev_server_detected", { port, projectId: this.projectId, state: "dismissed" });
    return true;
  }

  /**
   * Self-review fix (issue #1430) — the PRIMARY blocking gate, checked
   * BEFORE ever delegating into the composed AttentionTracker. The
   * attention machine's own `confirmedKind` (which
   * AttentionTracker.acknowledgeAttention's own ACK_BLOCKING_KINDS check
   * guards, kept as defense-in-depth) is a single, debounced slot — it can
   * disagree with what's actually blocking this session in two real ways:
   *
   * 1. A blocking kind can be silently settling in the attention tracker's
   *    OWN deferred queue (ATTENTION_SETTLE_MS) while a DIFFERENT,
   *    non-blocking kind is the currently CONFIRMED one — e.g. Claude Code
   *    fires a generic `hookNotification` moments before a
   *    `permissionRequest` for the same decision (hasRecentStructuredAsk's
   *    own doc comment, hook-handlers.ts). If ack were allowed to proceed
   *    in that window, AttentionTracker.clearAttention()'s unconditional
   *    `this.deferred.clear()` would silently discard the still-settling
   *    permission request's own NotificationEvent forever — no bell row,
   *    no timeline row, no push, for a decision the agent is genuinely
   *    still blocked on.
   * 2. `moreAuthoritativeKind` (attention-detect.ts) lets one confirmed
   *    blocking kind be silently superseded by a different one — the
   *    FIRST kind's own per-decision latch can still be genuinely pending
   *    even after `confirmedKind` has moved on.
   *
   * These six fields are the actual, non-debounced source of truth
   * session-status.ts's own `deriveSessionStatus` reads directly for the
   * five `awaiting_*` statuses (same field, same active-value string) —
   * checking them here directly, instead of re-deriving "still blocked"
   * from the attention machine's own derived state, can't be fooled by
   * either race above.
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

  /** Subscribe to this session's own notification events as they're emitted
   * — mirrors onData()/onExit()'s Set<listener> + unsubscribe-closure shape.
   * PtyManager (below) is the only caller: it subscribes once per session
   * (in getOrCreate) and re-emits through its own manager-level onEvent()
   * fan-out, the same one-layer-up relationship dataListeners has to
   * services/session-attach.ts's per-session subscriptions — except here the
   * manager itself is the aggregation point, not each route call. */
  onEvent(listener: EventListener): () => void {
    return this.eventBus.onEvent(listener);
  }

  /** Everything currently buffered for this session, oldest first — replay
   * this (alongside every other tracked session's own buffer) to a newly
   * connecting /ws/events client. Mirrors getScrollback()'s "replay on
   * connect" role, just for structured events instead of raw bytes. */
  getEvents(): NotificationEvent[] {
    return this.eventBus.getEvents();
  }

  /** Public accessor for `lastSeenSeq` — this session's own server-side read
   * cursor. See `eventSeqHead` above for why it's ephemeral by design. */
  get seenSeq(): number {
    return this.eventBus.seen;
  }

  /** Advance this session's read cursor to `seq` (a no-op if `seq` is behind
   * the cursor already — e.g. a duplicate or out-of-order "seen" message).
   * Never rejects an out-of-range seq outright: a client-supplied cursor
   * ahead of what this process has ever emitted (e.g. right after a
   * restart wiped the in-memory ring buffer but the client's own
   * last-known seq survived) is harmless to just accept.
   *
   * Returns whether the cursor actually advanced — issue #1427's
   * cross-client "seen" broadcast (services/session-events.ts) uses this so a
   * stale/duplicate "seen" message (e.g. replayed by a reconnecting
   * client) doesn't re-broadcast a no-op update to every other connection. */
  markEventsSeen(seq: number): boolean {
    return this.eventBus.markEventsSeen(seq);
  }

  /**
   * Everything currently buffered, oldest first, prefixed with a preamble
   * synthesized from tracked alt-screen, mouse-tracking, and bracketed-paste
   * state — replay this to a newly-attaching client. The alt-screen half of
   * the preamble is unconditional (even against an empty buffer) so a
   * freshly-connecting xterm.js always lands in the correct mode rather than
   * whatever it happened to default to; forcing primary when already in
   * primary, or alt when already in alt, is a no-op escape sequence either
   * way. See inAltScreen's docstring for why this can't just trust the
   * buffered bytes
   * themselves to be self-balanced.
   *
   * The mouse-tracking half is appended only when tracked state isn't the
   * default (protocol "NONE" / encoding "DEFAULT") — unlike alt-screen mode,
   * xterm.js's own default already IS "no tracking," so there's nothing to
   * force when that's also the tracked truth; this also keeps the emitted
   * bytes identical to before this mechanism existed for the common
   * untracked case. Order (alt-screen, then protocol, then encoding) isn't
   * load-bearing — these are independent xterm.js subsystems (?1049 never
   * touches CoreMouseService) — chosen only to match typical program emit
   * order. See MouseTrackingState's docstring in attention-detect.ts for why
   * this exists (issue #93).
   *
   * The bracketed-paste half (?2004h) is appended only when tracked state is
   * active — same "keep the emitted bytes identical for the common off case"
   * rationale as mouse-tracking above (issue #1155).
   *
   * The preamble is synthesized here (not in ScrollbackBuffer) because it
   * depends on inAltScreen/mouseTracking/bracketedPaste — Session-level
   * state that's read and written by more than just scrollback replay (see
   * this class's inAltScreen field doc, and scrollback-buffer.ts's own
   * header comment, for why those fields didn't move with the ring buffer
   * itself). ScrollbackBuffer.toBuffer() does the actual concat over the
   * raw,
   * preamble-free bytes.
   */
  getScrollback(): Buffer {
    const preamble = this.modes.buildPreamble();
    return this.scrollbackBuffer.toBuffer(preamble);
  }

  /**
   * The whole ring, WITHOUT the terminal-mode preamble getScrollback() prepends.
   * For rendering through an emulator (issue #2112): while a session sits on the
   * alternate screen the preamble opens with `ESC[?1049h`, which would put the
   * entire replay into the alternate buffer — and that buffer has no scrollback,
   * so everything before the last screen (including the pre-TUI output) would be
   * lost. The stream's own escapes switch screens at the right points instead.
   */
  getRenderableScrollback(): Buffer {
    return this.scrollbackBuffer.toBuffer(Buffer.alloc(0));
  }

  /**
   * Writes browser/control-socket input into the pty. B9 — services/session-attach.ts's
   * `message` handler (and control-socket.ts's `sessions.input` op, which
   * ultimately calls this too) used to write straight through with no cap,
   * while the PTY->WS direction (the onData fan-out's consumer in terminal.ts)
   * has always dropped past BACKPRESSURE_MAX_BUFFERED_BYTES using the
   * browser WS socket's own live `bufferedAmount`. There's no equivalent
   * signal on this side: node-pty's IPty.write() returns void, and the
   * underlying write queue (unixTerminal.js's private `_writeQueue`) isn't
   * exposed — so a large paste (or a burst of rapid messages) into a
   * program that isn't reading its stdin would otherwise grow that queue
   * without bound in a process meant to run for days. This tracks bytes
   * handed to ptyProcess.write() in a fixed WRITE_BACKPRESSURE_WINDOW_MS
   * window instead (NOT a sliding/rolling window keyed off the gap since
   * the previous write — see the tradeoff paragraph below for why that
   * distinction matters), and drops (never queues) once
   * WRITE_BACKPRESSURE_MAX_BYTES is exceeded within it — a dropped paste is
   * recoverable (retype/repaste) in a way an unbounded in-process buffer
   * for a stuck program is not.
   *
   * Only the actual pty write is skipped on a drop — everything below
   * (lastUserInputAt, the genuine-user-input attention transition) still
   * runs unconditionally: the user DID act, and clearing a stale permission/
   * gate/promote latch on that basis is correct regardless of whether this
   * particular chunk made it to the program.
   *
   * Tradeoff, stated explicitly: this keys off elapsed wall-clock time, not
   * whether the pty is actually draining — there's no signal to key off
   * instead (see above). `writeWindowStartedAt` only advances on a RESET,
   * never on every write, so the window boundary is fixed relative to when
   * it last reset — not a per-write idle timer. That's deliberate: keying
   * the reset off the gap since the previous write instead would mean a
   * genuinely continuous stream (a user typing/pasting with no gap ever
   * exceeding the window) never resets at all, permanently capping that
   * session at WRITE_BACKPRESSURE_MAX_BYTES for its entire lifetime — far
   * worse than this design's own known caveat: a classic fixed-window-
   * counter can admit up to ~2x WRITE_BACKPRESSURE_MAX_BYTES in a short
   * span straddling a reset boundary (a burst filling the tail of one
   * window immediately followed by a fresh burst at the start of the
   * next). Averaged over any window-aligned interval this still bounds
   * throughput to WRITE_BACKPRESSURE_MAX_BYTES/WRITE_BACKPRESSURE_WINDOW_MS;
   * a legitimate multi-megabyte paste into a program reading its stdin
   * perfectly well can still land truncated if it crosses the cap within
   * one window regardless. 4 MiB/window is generous enough that this is
   * expected to be rare in practice, and the alternative (no cap at all) is
   * unbounded growth. No single `data` call can exceed the cap on its own
   * and get stuck permanently undeliverable either: every path that
   * reaches this method caps an individual frame well under
   * WRITE_BACKPRESSURE_MAX_BYTES already (`plugins/websocket.ts`'s
   * `maxPayload: 1 MiB`, `control-socket.ts`'s `MAX_LINE_BYTES` = 2 MiB).
   */
  write(data: string): void {
    const now = Date.now();
    this.writeToPty(data, now);
    this.lastUserInputAt = now;
    this.noteUserInput(data);
  }

  /**
   * Input typed by an AGENT (sessions.prompt), not a human. Shares write()'s
   * backpressure accounting (so an agent can't flood the PTY either) but
   * deliberately skips every user-input side effect: it must NOT touch
   * `lastUserInputAt` or run the genuine-user-input attention clears — a
   * parent prompting a child is not the human acknowledging the child's
   * pending badge/notification. Starting a new turn is explicit, via
   * beginAgentTurn(). Returns false if the bytes were NOT delivered (dropped
   * over the backpressure cap, or no live PTY) — unlike a human keystroke,
   * a silently dropped prompt must be reportable.
   */
  writeAgentInput(data: string): boolean {
    return this.writeToPty(data, Date.now());
  }

  /**
   * An agent-driven prompt DOES start a new turn, so clear the same
   * "previous turn" latches a genuine keystroke would (`finished`, stale
   * error, stale backgroundTasks) — otherwise a wait started right after a
   * prompt would instantly match the last turn's `finished`/`api_error`.
   * Emits a status_change only if something actually changed. Does NOT run
   * the attention "userInput" transition (see writeAgentInput).
   */
  beginAgentTurn(): void {
    // Not in clearTurnLatches(): that also runs on a human's keystroke, and a draft typed
    // after a turn end is not a new turn.
    this.attention.turnEndHandled = false;
    if (this.clearTurnLatches()) this.emitEvent("status_change", { reason: "agent_prompt" });
    this.agentPromptAt = Date.now();
  }

  /**
   * True from an agent prompt (beginAgentTurn) until that turn ends — i.e. a
   * turn-end signal (`lastTurnEndedAt`) at or after the prompt — or
   * AGENT_TURN_IN_FLIGHT_MAX_MS passes. The derived status can't answer this:
   * a just-prompted child reads `idle` until it has produced sustained output,
   * so a second prompt+wait would otherwise slip past a "busy" check and
   * match the FIRST turn's end.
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
   * Force a repaint on an already-alive session that a fresh attach would
   * otherwise not get: attachClient() nudges on every spawn/respawn, but a
   * reattach to a still-alive client never respawns, so it must ask
   * explicitly (see attachSocketToSession's `wasAlive` check in
   * services/session-attach.ts). Safe to call any time — RedrawNudgeHost.resize()'s
   * optional chaining no-ops if the client has since died. Passes
   * suppressCapture: true — see RedrawNudge.trigger()'s docstring for why
   * this path (unlike the initial spawn-time nudge) shouldn't buffer its
   * own repaint.
   */
  requestRedraw(): void {
    const suppressCapture = true;
    this.redrawNudge.trigger(suppressCapture);
  }

  onData(listener: DataListener): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  /** Whether the last attach failed on a pty-host protocol mismatch (issue #2168). */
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
      // A single spawn-time prompt-draw burst doesn't count as "working" —
      // require output to have persisted for at least SUSTAIN_MS (see the
      // streak tracking in onData).
      const sustained = this.hasSustainedStreak();
      // Recent output that closely follows a keystroke is more likely echo
      // or a redraw of that input than autonomous work — see
      // USER_INPUT_ECHO_MS's docstring.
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
      // Rich statuses — attentionKind mirrors attentionState.confirmedKind
      // directly (see its own SessionInfo doc comment for why), same
      // posture as attention/attentionAt just above.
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
      lastSubmitAt: this.lastSubmitAt,
      eventSeqHead: this.eventSeqHead,
      agentTurnInFlight: this.agentTurnInFlight,
      // Issue #1735 — the last turn end that meant "the work is done".
      workFinishedAt: this.attention.workFinishedAt,
      backgroundTasks: this.attention.backgroundTasks,
      backgroundTasksAt: this.attention.backgroundTasksAt,
      outstandingBackgroundTasks: filterOutstandingBackgroundTasks(this.attention.backgroundTasks),
      // Issue #323: state file persistence metadata.
      stateRestored: this.stateRestored,
      staleHooks: this.staleHooks,
      restoredVersion: this.restoredVersion,
      hookEmits: this.hookEmits,
      pendingDevServerPort: this.pendingDevServerPort,
    };
  }
}

// SKIP_PERMISSION_FLAGS/getSkipPermissionFlag moved to launch-plan.ts in
// PR 32 (Wave 6) alongside buildLaunchPlan(), the only other place that
// calls getSkipPermissionFlag(); re-exported near the top of this file for
// existing importers (src/routes/agents.ts, this module's own tests).

export class PtyManager {
  private sessions = new Map<string, Session>();
  // H5 — ids with a terminate() in flight; getOrCreate() refuses these.
  private terminating = new Set<string>();
  // M2 — per-session unsubscribe closures for the manager-level event
  // fan-out subscription made in getOrCreate(); called from kill().
  private eventUnsubs = new Map<string, () => void>();
  /**
   * The directory this instance's per-session files (hook/MCP configs, the
   * agent guide, task findings, ...) and endpoints live in — ensureSessionsDir's
   * resolved value, which may be a short fallback rather than SESSIONS_DIR.
   * Read this rather than deriving it from `hookSocketPath`: on Windows that
   * is a named pipe (cli/ipc-path.mjs), which has no parent directory.
   */
  readonly sessionsDir: string;
  // Issue #1140 (PR 1) — a short, deterministic id for THIS instance's own
  // sessionsDir, derived once here (never from app.config.SESSIONS_DIR
  // directly — see deriveInstanceId's own doc comment on why that could
  // disagree with the possibly-redirected `this.sessionsDir` above).
  // Threaded into every session-process.ts ownership check below
  // (terminate()'s stopScope, isMasterAliveState, isMasterAliveStateBatch,
  // isMasterAliveBatch, listSessionProcesses) so each can tell this
  // instance's own `crs-session-*` scopes apart from another Mullion
  // instance's on the same host by dtach socket path, not by unit name.
  private readonly instanceId: string;
  // Issue #1770 — every dir this instance may own SCOPES in: the sessions dir
  // above plus every fallback root an earlier release shipped for the same
  // configured path. Ownership is resolved by a scope's dtach socket path, so
  // a scope created before the fallback root moved keeps its socket in the OLD
  // dir — this set is what keeps such a scope this instance's own (alive, and
  // stoppable) instead of an orphan the reconciler reads as "dead".
  private readonly ownedSessionsDirs: ReadonlySet<string>;
  // Issue #1715 — the scope backend for THIS host: it launches each
  // session's dtach master, answers "is it still alive?", stops it, and
  // lists the processes inside it. Chosen once, here, from this host's own
  // platform (scope/index.ts's getScopeBackend) — never negotiated with
  // another host: a primary and its remote agents are separate processes,
  // each running its own backend, and the primary only ever speaks HTTP/WS
  // to a remote host anyway.
  //
  // Resolved LAZILY, on first use: a host with no backend for its platform
  // (macOS today) must still be able to BOOT and serve a fleet of remote
  // agents, and only fail when a LOCAL scope is genuinely needed. See the
  // `scope` getter below.
  private scopeBackend: ScopeBackend | null = null;
  private readonly backgroundSpawnListeners = new Set<() => void>();
  private workerNumberSource?: (id: string) => number;
  // A caller-supplied backend, bypassing platform selection. Tests use it to
  // inject a stub; production never sets it.
  private readonly scopeOverride: ScopeBackend | undefined;

  /**
   * The scope backend for this host — resolved on first use.
   *
   * Issue #1715 — the resolution is deliberately lazy, and it can THROW (a
   * platform with no backend). Every method that reaches it through this
   * getter is therefore `async`, so a synchronous throw becomes a REJECTED
   * promise — which is what a `Promise<T>` return type promises. A plain
   * method returning `Promise<T>` that throws synchronously breaks any
   * caller doing `.catch()` on the result rather than awaiting it inside
   * an async function.
   *
   * Issue #1715 — the resolution is deliberately lazy. `getScopeBackend()`
   * throws on a platform with no backend, and that throw must not gate the
   * app's BOOT: a macOS primary whose sessions all run on remote Linux
   * agents never needs a local scope backend, and refusing to start would
   * make that topology impossible. The failure surfaces the first time a
   * local scope is actually needed — a local session spawning, a local
   * session's liveness being read, a local session being stopped — with a
   * message that says exactly which platform is unsupported.
   */
  private get scope(): ScopeBackend {
    if (this.scopeBackend === null) {
      this.scopeBackend =
        this.scopeOverride ??
        getScopeBackend({
          sessionsDir: this.sessionsDir,
          instanceId: this.instanceId,
          // Issue #1770 — the ownership set, so a scope created under a
          // fallback root an earlier release shipped is still this
          // instance's own (see ownedSessionsDirs above).
          ownedDirs: this.ownedSessionsDirs,
        });
    }
    return this.scopeBackend;
  }
  // Issue #1427 — a fresh, random id generated once per PROCESS INCARNATION
  // (unlike instanceId above, which is deterministic and stays the same
  // across restarts of this same sessionsDir). eventSeq/lastSeenSeq are
  // both ephemeral, in-memory-only counters that silently reset to 0 on
  // every restart (see Session.eventSeqHead/seenSeq's own doc comments) —
  // a client comparing raw seq numbers alone can't always tell "the server
  // restarted" apart from "ordinary continued growth" (a local cursor that
  // was fully caught up before a restart, if enough new events land before
  // the client reconnects, can end up numerically BELOW the new head even
  // though every one of those new events is unread). Included in the
  // `cursors` frame (services/session-events.ts) precisely so the client has a
  // deterministic, non-numeric signal for "this is a different process
  // than last time I connected" instead of relying on that heuristic alone.
  readonly bootId: string = crypto.randomUUID();
  // Issue #271 — see stashSeed()/consumeSeed() below.
  private pendingSeeds = new Map<string, string>();
  // Phase 2 (issue #172) — the ONE shared Unix socket every session in this
  // process is told about via MULLION_HOOK_SOCKET (see Session.bootstrapMaster()),
  // and the socket src/plugins/hooks.ts's listener actually binds. Computed
  // once here, alongside sessionsDir, rather than re-derived per session.
  readonly hookSocketPath: string;
  // Phase 2 (issue #172) — token -> session id, populated as each Session is
  // constructed (getOrCreate below) and cleaned up when a session is fully
  // removed from `sessions` (kill()). It lives in its own module
  // (src/services/hook-token-registry.ts) rather than here, because as of
  // issue #3166 it must also hold the token of a session THIS PROCESS DOES
  // NOT TRACK — one that survived a restart — and because a process-wide
  // registry is the right scope for a per-session bearer secret.
  // Phase 4 (#185) — the general-purpose control socket
  // src/plugins/control-socket.ts listens on, distinct from hookSocketPath
  // above: the hook socket authenticates a *session's own agent* via its
  // per-session MULLION_HOOK_TOKEN, while this one accepts either the
  // operator's MULLION_AUTH_TOKEN (full scope) or a live session's hook token
  // (pinned to that session) — see control-socket.ts's own doc comment.
  // Defaults alongside hookSocketPath in the same sessionsDir unless
  // MULLION_SOCKET_PATH overrides it (src/plugins/pty.ts).
  readonly controlSocketPath: string;
  // See Session.controlUnavailable — set once at boot for the agent role.
  readonly controlUnavailable: boolean;
  // Manager-level fan-out (issue #166) — mirrors dataListeners/onData()'s
  // Set<listener> + unsubscribe-closure shape, just one layer up: each
  // Session emits to its OWN eventListeners set (above), and getOrCreate()
  // below subscribes once per session to re-emit into this aggregated set,
  // the single subscription point routes/events.ts's /ws/events needs to
  // see every session's events without subscribing to each one individually.
  private eventListeners = new Set<EventListener>();
  // The one new timer this PR (#171/#98) adds — see ATTENTION_EVAL_INTERVAL_MS's
  // doc comment for why it lives here (unconditionally, not gated behind
  // MULLION_ROLE like session-reconciler.ts's timer in src/plugins/pty.ts)
  // rather than as a per-Session timer: one interval regardless of session
  // count, mirroring the reconciler's own single-timer-for-N-sessions shape.
  private readonly attentionEvalTimer: ReturnType<typeof setInterval>;
  // Mirrors app.config.MULLION_SSH_AUTH_SOCK (default "", see env.ts) —
  // threaded into every Session this manager creates (getOrCreate below) so
  // its bootstrapMaster() can pass it through to buildLaunchPlan. Optional
  // in opts, defaulting "", so existing `new PtyManager({ sessionsDir })`
  // call sites (tests, mainly) keep compiling unchanged.
  private readonly sshAuthSock: string;
  // Issue #949 — same boot-time-constant posture as sshAuthSock immediately
  // above (mirrors app.config's resolved isAuthEnabled(), read once at
  // process start): threaded into every Session this manager creates so
  // its bootstrapMaster() can pass it through to buildLaunchPlan for the
  // opencode adapter's own tier-0 push. Optional in opts, defaulting
  // true (session-scope safe direction), so existing
  // `new PtyManager({ sessionsDir })` call sites (tests, mainly) keep
  // compiling unchanged.
  private readonly authEnabled: boolean;
  // See Session.browserEnabled — app.config.BROWSER_ENABLED, a boot constant.
  private readonly browserEnabled: boolean;
  // Issue #437c — a live accessor, not a cached boolean: unlike
  // sshAuthSock above (a boot-time app.config constant),
  // sessions.injectAgentGuide is DB-backed and can be toggled at runtime via
  // Settings -> Sessions with no restart. PtyManager has no DB access of its
  // own (deliberately — see this constructor's opts), so pty.ts hands it a
  // narrow closure over app.db instead of a raw handle. Called fresh inside
  // getOrCreate() below on every new session, not cached here, so each
  // spawn sees the setting's current value at that moment — the closest
  // opencode's spawn-time-only injection mechanism (hook-adapters/
  // opencode.ts) can get to hooks.ts's own per-hook-fire live read for
  // every other agent. Defaults to the setting's own default (`true`, see
  // settings.ts) so existing `new PtyManager({ sessionsDir })` call sites
  // (tests, mainly) keep compiling unchanged and behave as if the setting
  // were on, matching production's default.
  private readonly getInjectAgentGuide: () => boolean;
  // Same live-accessor posture as getInjectAgentGuide immediately above, for
  // the independent sessions.injectProjectBriefing setting — see that
  // field's own doc comment for why it's a separate closure rather than
  // folded into getInjectAgentGuide.
  private readonly getInjectProjectBriefing: () => boolean;
  // Same live-accessor posture as getInjectAgentGuide immediately above, for
  // the independent sessions.injectMullionBundle setting.
  private readonly getInjectMullionBundle: () => boolean;

  constructor(opts: {
    sessionsDir: string;
    /**
     * Issue #1770 — every dir this instance may own SCOPES in, not just the
     * one it creates sockets in. Defaults to the sessions dir alone (the
     * pre-#1770 behavior) so a caller that does not know about the compat
     * roots keeps working; the plugin (src/plugins/pty.ts) passes the full
     * set, resolved once at boot from the configured SESSIONS_DIR.
     *
     * Ownership is resolved by a scope's dtach socket path, so a scope
     * created before the fallback root moved keeps its socket in the OLD
     * dir: without that dir in this set the scope stops being this
     * instance's own, and the reconciler reads it as "dead" and flips the
     * session's row to "exited" while the scope keeps running.
     */
    ownedSessionsDirs?: ReadonlySet<string>;
    sshAuthSock?: string;
    authEnabled?: boolean;
    browserEnabled?: boolean;
    controlSocketPath?: string;
    controlUnavailable?: boolean;
    getInjectAgentGuide?: () => boolean;
    getInjectProjectBriefing?: () => boolean;
    getInjectMullionBundle?: () => boolean;
    /**
     * Issue #1715 — overrides the scope backend, bypassing platform
     * selection. Tests use it to inject a stub; production never sets it
     * (the backend is chosen from the host's own platform, and only when a
     * local scope is actually needed).
     */
    scope?: ScopeBackend;
  }) {
    // Must be absolute: dtach is spawned with cwd set to the *session's*
    // project directory (e.g. a user's repo), not the server's cwd, so a
    // relative sessionsDir would resolve against the wrong directory and
    // dtach would look for the socket in the wrong place entirely.
    this.sessionsDir = path.resolve(opts.sessionsDir);
    mkdirSync(this.sessionsDir, { recursive: true });
    this.instanceId = deriveInstanceId(this.sessionsDir);
    // Issue #1770 — the ownership set defaults to the sessions dir alone, so a
    // caller that knows nothing about the compat roots keeps exactly the
    // pre-#1770 behavior. The plugin passes the full set.
    this.ownedSessionsDirs = new Set(
      opts.ownedSessionsDirs ? [...opts.ownedSessionsDirs, this.sessionsDir] : [this.sessionsDir],
    );
    // Issue #1715 — the scope backend is resolved LAZILY, on first use (see
    // the `scope` getter), not here. A platform with no backend (macOS
    // today — issue #1716 adds it) must not stop the whole app from BOOTING:
    // a macOS primary whose sessions all run on remote Linux agents never
    // needs a local scope backend, and refusing to start would make that
    // (perfectly reasonable) topology impossible. The failure surfaces the
    // first time a LOCAL scope is actually needed, with a message that says
    // so plainly rather than a confusing "spawn systemd-run ENOENT".
    this.scopeOverride = opts.scope;
    // Lives alongside the per-session dtach sockets in the same directory —
    // SESSIONS_DIR is already host-local, per-install storage with no other
    // sanctioned reader, and src/plugins/hooks.ts locks this file down to
    // 0600 once it starts listening. On Windows both this and the control
    // socket below are named pipes mapped from these paths (cli/ipc-path.mjs).
    this.hookSocketPath = ipcPath(path.join(this.sessionsDir, "hooks.sock"));
    // Empty/unset MULLION_SOCKET_PATH (opts.controlSocketPath) means
    // "derive from sessionsDir", same fallback shape as hookSocketPath — see
    // env.ts's MULLION_SOCKET_PATH comment for why an explicit override is
    // resolved rather than defaulted to a fixed path. Deliberately NOT run
    // through pty.ts's ensureSessionsDir sun_path redirect: that logic
    // protects a *derived* path the operator never chose; an explicit
    // MULLION_SOCKET_PATH override is their own choice of path, and if it
    // exceeds the platform's sun_path limit (108 bytes on Linux, 104 on
    // macOS), control-socket.ts's listen()
    // fails loudly at boot rather than silently relocating a path the
    // operator asked for by name.
    this.controlUnavailable = opts.controlUnavailable === true;
    // An override that already names a pipe is taken as given — resolving
    // it as a filesystem path would mangle it.
    this.controlSocketPath = ipcPath(
      opts.controlSocketPath
        ? isPipePath(opts.controlSocketPath)
          ? opts.controlSocketPath
          : path.resolve(opts.controlSocketPath)
        : path.join(this.sessionsDir, "mullion.sock"),
    );
    // Resolved here, once, for the same reason as controlSocketPath just
    // above: dtach (and every session shell) runs with cwd set to the
    // *session's* project directory, not this process's cwd, so a relative
    // MULLION_SSH_AUTH_SOCK would resolve against a different (and
    // per-session-different) directory instead of the single stable path
    // this feature depends on.
    this.sshAuthSock = opts.sshAuthSock ? path.resolve(opts.sshAuthSock) : "";
    this.authEnabled = opts.authEnabled ?? true;
    this.browserEnabled = opts.browserEnabled ?? false;
    this.getInjectAgentGuide = opts.getInjectAgentGuide ?? (() => true);
    this.getInjectProjectBriefing = opts.getInjectProjectBriefing ?? (() => true);
    this.getInjectMullionBundle = opts.getInjectMullionBundle ?? (() => true);

    // unref() so this timer alone never keeps the process (or, in tests, a
    // PtyManager instance nobody explicitly tore down) alive — same
    // reasoning as src/plugins/pty.ts's reconcile timer.
    this.attentionEvalTimer = setInterval(() => {
      for (const session of this.sessions.values()) session.tick();
    }, ATTENTION_EVAL_INTERVAL_MS);
    this.attentionEvalTimer.unref();
  }

  /**
   * Issue #2271 — the pty size `id` last had, from its state file, or null when
   * none was recorded (no file, or one written before sizes were persisted).
   * Read straight off disk: this is for a session this manager is not tracking.
   */
  storedPtySize(id: string): { cols: number; rows: number } | null {
    assertValidSessionId(id);
    return readStoredPtySize(this.sessionsDir, id);
  }

  private socketPathFor(id: string): string {
    // One definition of the convention, shared with the scope backends — the
    // backend that looks for a session's master and the code that creates
    // the session cannot disagree about where that session's socket lives.
    return sessionSocketPath(this.sessionsDir, id);
  }

  /** Resolve a hook-socket handshake token to the session id it belongs to,
   * or undefined if it matches no session this process accepts (unknown,
   * stale/already-killed, or forged). Linear scan + timingSafeTokenMatch
   * rather than Map.get(token) — see the hook-token registry's own doc
   * comment (src/services/hook-token-registry.ts). */
  resolveToken(token: string): string | undefined {
    return resolveHookToken(token);
  }

  /**
   * Get the tracked session for `id`, creating and spawning it if this is
   * the first time this process has seen it. If a previously-tracked
   * session's attach-client has died (Node restart, crash), respawn it —
   * this is the fresh-dtach-reattach path.
   */
  getOrCreate(opts: CreateSessionOptions): Session {
    // Issue #1521 — before socketPathFor()/terminating lookups touch the id.
    assertValidSessionId(opts.id);
    // H5 — a terminate() is mid-flight for this id (draining an in-flight
    // spawn, then stopping the scope): creating a Session now would race
    // that teardown and resurrect the very session being deleted.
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
        // Issue #1715 — the session's process runs under this host's scope
        // backend; passed down rather than re-resolved per session.
        scope: this.scope,
        sshAuthSock: this.sshAuthSock,
        authEnabled: this.authEnabled,
        browserEnabled: this.browserEnabled,
        // Called now, at this session's own creation — see getInjectAgentGuide's
        // own doc comment for why this must be a fresh call, not a value
        // cached at PtyManager-construction/boot time. Issue #884 — an
        // explicit `opts.injectAgentGuide` (session-lifecycle.ts's
        // createSessionRecord, already merged with this project's own
        // override) wins when present; a caller that omits it (any
        // getOrCreate() outside that producer) falls through to the live
        // global-settings-only closure exactly as before.
        injectAgentGuide: opts.injectAgentGuide ?? this.getInjectAgentGuide(),
        injectProjectBriefing: opts.injectProjectBriefing ?? this.getInjectProjectBriefing(),
        // Issue #1089 — same "explicit opt wins, else the live closure"
        // posture as injectAgentGuide/injectProjectBriefing immediately
        // above. Before this fix, this line ignored `opts.injectMullionBundle`
        // entirely, which meant a remote agent host (routes/internal.ts's
        // /internal/sessions -> here) always fell back to its own
        // DB-less getInjectMullionBundle() closure — always `true` — no
        // matter what the primary's actual stored setting was.
        injectMullionBundle: opts.injectMullionBundle ?? this.getInjectMullionBundle(),
        // No live-settings fallback, unlike the inject* flags: a caller that
        // omits it (a respawn, a dock/reconciler path) gets a session that
        // never asks — see CreateSessionOptions.mcpConfirm.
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
      // #2246 — after the Session exists (a throwing constructor must not
      // leave a token behind), before its process can ask for it.
      if (opts.githubAuth) setSessionGithubAuth(opts.id, opts.githubAuth);
      // Subscribed exactly once, at creation — re-emits every event this
      // brand-new session ever produces into the manager-level fan-out
      // above, for as long as this process runs (never unsubscribed; a
      // Session's own eventListeners set only otherwise loses subscribers
      // via a WS route's unsubscribe closure, which this internal one never
      // is).
      // M2 — the unsubscribe closure is kept (eventUnsubs) and called from
      // kill(), so a retired Session's late emits (e.g. its flushed title
      // timer) can't reach the manager fan-out racing its successor.
      const unsubscribe = session.onEvent((event) => {
        // M9 — one throwing subscriber must not starve the rest.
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
      // Registered once, at creation, mirroring the onEvent subscription
      // just above — see resolveToken()/the hook-token registry's own doc
      // comment (src/services/hook-token-registry.ts).
      registerHookToken(session.hookToken, opts.id);
    }
    if (!session.isAlive) {
      // Issue #1156 — apply the caller's requested size before spawn, but
      // only when reattaching to a session that already existed (isNewSession
      // false): a brand-new Session's constructor just clamped/assigned
      // opts.cols/opts.rows to this.cols/this.rows moments ago, so calling
      // resize() again here would be a redundant no-op re-clamp for that
      // case. For the actual target case — an existing-but-dead Session (in
      // the map, but its attach-client died; the dtach master is still
      // alive) — spawn() -> attachClient() spawns the pty at the Session's
      // own this.cols/this.rows, never at the opts it was handed, so without
      // this the respawn would come back at whatever size it happened to be
      // at when the previous client died, silently ignoring the new
      // caller's size. resize() clamps via clampTerminalSize and, with
      // ptyProcess null, does nothing beyond updating those two fields (the
      // `ptyProcess?.resize()` call inside it no-ops) — exactly what
      // attachClient() then reads.
      if (!isNewSession) {
        session.resize(opts.cols, opts.rows);
      }
      // getOrCreate() itself stays synchronous (many callers rely on that),
      // so this fire-and-forget call is unchanged behavior even though
      // spawn() now returns a promise (B6) — see spawn()'s own doc comment.
      // A caller that specifically needs the awaited outcome uses
      // session.spawnOutcome() after this returns, not this call's own
      // (intentionally discarded) return value.
      const spawned = session.spawn({ reattachOnly: opts.reattachOnly });
      if (session.inBackgroundPool) {
        const notify = () => this.backgroundSpawnListeners.forEach((listener) => listener());
        void spawned.then(notify, () => {});
      }
    }
    return session;
  }

  /** The one implementation behind every pure per-id delegation below
   * (markEventsSeen, emitHookEvent, markHooksProven, areHooksProven,
   * setCodexTranscriptPath, reportedCodexRateLimitTurnId,
   * setReportedCodexRateLimitTurnId, resolveGate, resolvePromote,
   * acceptDevServerPort, dismissDevServerPort, acknowledgeAttention): runs
   * `fn` against the tracked session, or returns `fallback` for an id this
   * process isn't tracking — the "unknown id is quietly ignored" posture
   * every per-id lookup in this class shares (#2403). */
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

  /** A project merge (issue #2232) moved the DB rows of `from` to `to`; the
   * live sessions follow, so `projectSessions(to)` and the events they emit
   * carry the surviving project. Returns how many were re-keyed. */
  repointProject(from: number, to: number): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.projectId !== from) continue;
      s.projectId = to;
      n++;
    }
    return n;
  }

  /** Rich statuses — the TTL backstop's entry point, called from the
   * periodic sweeps (host-session-sweeps.ts, both roles). Local-only by
   * construction: `this.sessions` only ever tracks sessions this process's
   * PtyManager owns, same scope as list()/get() above — a remote host's own
   * sessions are its own PtyManager's problem. Returns the ids actually
   * cleared, purely so the caller can log a real transition rather than a
   * no-op sweep. */
  sweepStaleErrors(maxAgeMs: number): string[] {
    const now = Date.now();
    const cleared: string[] = [];
    for (const [id, session] of this.sessions) {
      if (session.clearStaleErrorIfOlderThan(maxAgeMs, now)) cleared.push(id);
    }
    return cleared;
  }

  /**
   * Issue #320 — sweeps every tracked session's blocked/busy latches and
   * degrades any that have been non-idle for longer than their TTL
   * (blockedMaxAgeMs for permission/plan/gate/promote/elicitation,
   * busyMaxAgeMs for compact/subagent/tool in flight — see clearStaleBlockedIfOlderThan's
   * doc comment for why they're separate) without intervening PTY activity.
   * Mirrors sweepStaleErrors()'s local-only-by-construction posture. Returns
   * the ids of any sessions that changed, purely so the caller can log real
   * transitions.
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

  /** Subscribe to every tracked session's notification events, present and
   * future — see the eventListeners field doc comment above. Returns an
   * unsubscribe closure, mirroring every other listener registration in
   * this file. */
  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Every currently-buffered event across every tracked session (alive or
   * not — a session's final `status_change` "exited" event is exactly the
   * kind of thing a client connecting moments later still wants to see),
   * unsorted. Callers (services/session-events.ts, routes/events.ts) sort/cap
   * this for replay. */
  listEvents(): NotificationEvent[] {
    return [...this.sessions.values()].flatMap((s) => s.getEvents());
  }

  /** Snapshot of every locally-tracked session's read-cursor state, keyed by
   * numeric session id — issue #1427's "cursors" frame
   * (attachAggregatedEventsSocket, routes/events.ts), sent to a newly
   * connecting /ws/events client before its replay so it can reconcile its
   * own locally-persisted read cursor against what this process currently
   * knows. Covers local sessions only, same as listEvents() above — a
   * remote host's own sessions are outside this process's `this.sessions`
   * map entirely, so a client must leave any session id absent from this
   * snapshot untouched rather than treating it as "fully read".
   *
   * As of issue #1459, that's no longer the whole multi-host story: a
   * remote host's OWN PtyManager.listCursors() (this same method, called on
   * that host's own agent process) reaches the primary's browsers too, via
   * that agent's own `/internal/ws/events?cursors=1` (routes/internal.ts)
   * and the primary's relayRemoteEventsHost (routes/events.ts), which
   * re-emits it as a separate, `hostId`-tagged `cursors` frame after
   * filtering it down to sessions that host actually owns. This method
   * itself is unchanged — still local-only — that multi-host reach is
   * composed entirely on the routing side, not by teaching PtyManager
   * anything about other hosts. */
  listCursors(): Record<number, { seen: number; head: number }> {
    const cursors: Record<number, { seen: number; head: number }> = {};
    for (const [id, session] of this.sessions) {
      cursors[Number(id)] = { seen: session.seenSeq, head: session.eventSeqHead };
    }
    return cursors;
  }

  /** Advance a tracked session's read cursor — a no-op (not an error) for an
   * id this process isn't tracking, the same "unknown id is harmless" shape
   * as every other per-id lookup in this class (e.g. get()). Returns
   * whether the cursor actually advanced (see Session.markEventsSeen). */
  markEventsSeen(id: string, seq: number): boolean {
    return this.withSession(id, false, (s) => s.markEventsSeen(seq));
  }

  /** Routes one validated hook message (src/plugins/hooks.ts) to the session
   * it's attributed to — a no-op (not an error) for an id this process
   * isn't tracking, the same "unknown id is harmless" shape as every other
   * per-id lookup in this class. An untracked id is NOT hypothetical:
   * hooks.ts only ever calls this with an id resolveToken() just returned,
   * and since issue #3166 resolveToken() also resolves the token of a
   * session this process does NOT track — a survivor of a restart, whose
   * token was re-registered at boot (`src/services/hook-token-adopt.ts`)
   * without rebuilding the `Session`. Its hook messages therefore land
   * here with no `Session` to route them into, and a session can in
   * principle be killed in the gap between resolving a message's token and
   * this call reaching it, so the no-op fallback matters, not just
   * consistency with markEventsSeen(). */
  emitHookEvent(
    id: string,
    message: HookMessage,
    now?: number,
    options?: { provesHookPipeline?: boolean },
  ): void {
    this.withSession(id, undefined, (s) => s.emitHookEvent(message, now, options));
  }

  /** Follow-up to #275 (gap #1) — see Session.markHooksProven's doc comment
   * for why `session_start` needs its own dedicated delegator rather than
   * going through emitHookEvent above. Same "unknown id is quietly ignored"
   * posture as every other per-id lookup in this class. */
  markHooksProven(id: string): void {
    this.withSession(id, undefined, (s) => s.markHooksProven());
  }

  /**
   * Issue #1734 — whether this session's hook pipeline has ever delivered a
   * message. See Session.areHooksProven's own doc comment.
   */
  areHooksProven(id: string): boolean {
    return this.withSession(id, false, (s) => s.areHooksProven());
  }

  /** Issue #1734 — see Session.setCodexTranscriptPath's doc comment. Same
   * "unknown id is quietly ignored" posture as emitHookEvent above. */
  setCodexTranscriptPath(id: string, path: string): void {
    this.withSession(id, undefined, (s) => s.setCodexTranscriptPath(path));
  }

  /**
   * Issue #1734 — the live sessions that could carry a codex rollout path,
   * for the rate-limit sweep (src/services/codex-rate-limit.ts).
   *
   * Returns only the ids of sessions that actually HAVE a rollout path, so
   * the sweep's per-tick file reads are limited to codex sessions that have
   * reported one. A session's own state is otherwise untouched.
   */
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

  /**
   * Issue #1734 — the codex turn whose rate-limit failure this session has
   * already reported, so the sweep reports each failed turn exactly once.
   */
  reportedCodexRateLimitTurnId(id: string): string | null {
    return this.withSession(id, null, (s) => s.getReportedCodexRateLimitTurnId());
  }

  /** Issue #1734 — see reportedCodexRateLimitTurnId. */
  setReportedCodexRateLimitTurnId(id: string, turnId: string | null): void {
    this.withSession(id, undefined, (s) => s.setReportedCodexRateLimitTurnId(turnId));
  }

  /** Issue #178 — see Session.resolveGate's doc comment. A no-op (never
   * throws) if `id` isn't tracked, same "unknown id is quietly ignored"
   * posture as emitHookEvent above — including the case that matters since
   * issue #3166: hooks.ts only ever calls this with an id resolveToken()
   * itself returned, and that id may belong to a session this process does
   * NOT track (a survivor of a restart, adopted at boot).
   * `gateId` added (issue: correlate concurrent permission gates) — a
   * no-op, same posture, if this specific gate isn't tracked either
   * (already resolved, or unknown). */
  resolveGate(
    id: string,
    gateId: string,
    decision: "approved" | "denied" | "lapsed",
    reason?: string,
  ): void {
    this.withSession(id, undefined, (s) => s.resolveGate(gateId, decision, reason));
  }

  /** Issue #271 — see Session.resolvePromote's doc comment. Same "unknown id
   * is quietly ignored" posture as resolveGate above. */
  resolvePromote(id: string, decision: "accepted" | "declined"): void {
    this.withSession(id, undefined, (s) => s.resolvePromote(decision));
  }

  /**
   * Issue #404 — the DB-aware entry point src/plugins/pty.ts's dedicated
   * dev-server-detection timer calls: `eligible` is a sessionId -> projectId
   * map the caller has ALREADY filtered down to terminal or dock,
   * active sessions whose project has no devServerUrl set yet (a DB join
   * only the caller can do — see Session.detectDevServerPort's own doc
   * comment for why that filtering can't live here or on Session itself).
   * Skips any id this process isn't currently tracking (e.g. a DB row for a
   * session that hasn't been attached since a restart) the same "unknown id
   * is quietly ignored" way every other per-id lookup in this class does.
   * Returns every newly-detected (sessionId, port) pair, purely so the
   * caller can log real transitions the same way sweepStaleErrors/
   * sweepStaleStates do.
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

  /** Issue #404 — see Session.acceptDevServerPort's doc comment. Same
   * "unknown id is quietly ignored" posture as resolveGate/resolvePromote
   * above (returns false, the route's own 409). */
  acceptDevServerPort(id: string, port: string): boolean {
    return this.withSession(id, false, (s) => s.acceptDevServerPort(port));
  }

  /** Issue #404 — see Session.dismissDevServerPort's doc comment. Same
   * "unknown id is quietly ignored" posture as acceptDevServerPort above. */
  dismissDevServerPort(id: string, port: string): boolean {
    return this.withSession(id, false, (s) => s.dismissDevServerPort(port));
  }

  /** Issue #1430 — see Session.acknowledgeAttention's (and, underneath it,
   * AttentionTracker.acknowledgeAttention's) doc comments. Same "unknown id
   * is quietly ignored" posture as acceptDevServerPort/dismissDevServerPort
   * above: `false` for an id THIS process isn't tracking, whether that's
   * because it's genuinely unknown or because it belongs to a
   * remote-hosted session (the `sessions` DB row is shared across hosts, so
   * such a row still exists and passes routes/sessions.ts's own 404 check).
   * Issue #1472 — as of that fix, this is no longer reachable for a
   * remote-hosted session at all: routes/sessions.ts's ack route resolves
   * the OWNING host via resolveBackend/SessionBackend first, so this method
   * only ever runs against an id this process's own PtyManager should be
   * tracking. A `false` here now means only "tracked, but still blocked" or
   * "not tracked by this process's PtyManager for some other reason (e.g. a
   * restart before reattach)" — both still collapse to the same 409 the
   * route reports, since there's nothing more specific to tell the caller
   * either way. */
  acknowledgeAttention(id: string): boolean {
    return this.withSession(id, false, (s) => s.acknowledgeAttention());
  }

  /**
   * Stashes a seed prompt (issue #271's promote flow) for a NEW session's
   * `SessionStart` hook to pick up once it fires — see consumeSeed() below
   * and hooks.ts's "session_start" handling. Keyed independently of the
   * `sessions` map (rather than as a Session field) so a one-shot handoff
   * value isn't coupled to a Session's full lifecycle — this works whether
   * or not a Session object for `id` exists yet.
   *
   * Issue #678 — session-lifecycle.ts's createSessionRecord calls this
   * BEFORE resolveBackend(...).spawn(...), not after (the previous ordering
   * — see hooks.ts's own doc comment on the "session_start" branch for what
   * that race looked like): the agent's own process, and therefore its
   * SessionStart hook, can't fire until spawn() actually runs, so stashing
   * ahead of that call guarantees the seed is already here by the time it
   * does, for both local and remote hosts.
   */
  stashSeed(id: string, seed: string): void {
    this.pendingSeeds.set(id, seed);
  }

  /** Reads and clears a stashed seed (single-use — a SessionStart hook only
   * ever fires once per real session start). Returns null if nothing was
   * stashed for `id` (the ordinary case: most sessions are never promoted
   * targets). */
  consumeSeed(id: string): string | null {
    const seed = this.pendingSeeds.get(id);
    if (seed === undefined) return null;
    this.pendingSeeds.delete(id);
    return seed;
  }

  /**
   * B9 — the terminal-lifecycle counterpart to stashSeed()/consumeSeed():
   * discards a stashed-but-never-consumed seed so it can't leak in this map
   * for the process's entire lifetime (see stashSeed's own doc comment for
   * the leak scenario). Deliberately NOT called from kill() itself — kill()
   * is also reached via killAll() on a graceful shutdown/redeploy, which is
   * explicitly NOT terminal for `id`: the dtach master and the program
   * inside it survive (see kill()'s and killAll()'s own doc comments, and
   * the hook-token registry's identical non-clearing treatment right below
   * in kill()), so
   * a SessionStart hook that hasn't fired yet by the time a redeploy's
   * killAll() runs can still fire once the process reattaches afterward —
   * clearing pendingSeeds unconditionally in kill() would silently and
   * permanently lose that seed even though the promoted session itself
   * survives the redeploy (independent review, PR #587).
   *
   * Callers are exactly the genuinely-terminal moments for `id`: this
   * class's own terminate() (below), the exited-session reconciler
   * (session-reconciler.ts, once its liveness check confirms the process is
   * actually gone), and the local-spawn-failure rollback
   * (session-lifecycle.ts, where the session row itself is deleted right
   * after). None of those has any live process left that could ever fire a
   * SessionStart hook again.
   */
  discardPendingSeed(id: string): void {
    this.pendingSeeds.delete(id);
  }

  /** Kill our tracked attach-client only (detach); the dtach master + program survive. */
  kill(id: string): void {
    const session = this.sessions.get(id);
    try {
      session?.kill();
    } catch (err) {
      // Don't let one already-dead process (e.g. ESRCH) abort killAll()'s
      // loop over every other tracked session.
      console.error(`[pty-manager] error killing session ${id}:`, err);
    }
    this.sessions.delete(id);
    this.eventUnsubs.get(id)?.();
    this.eventUnsubs.delete(id);
    // B9 — deliberately NOT clearing pendingSeeds here (unlike an earlier
    // version of this fix — see discardPendingSeed's own doc comment for
    // why): this method is also reached via killAll() on a graceful
    // shutdown/redeploy, which is NOT terminal for `id` — the dtach master
    // and the program inside it survive that, same reasoning as the
    // hook-token registry's own non-clearing treatment just below. Callers
    // that DO know `id` is genuinely done (terminate(), the exited-session
    // reconciler, session-lifecycle.ts's spawn-failure rollback) call
    // discardPendingSeed(id) themselves alongside this method.
    // A killed session's in-memory Session object is discarded here, but —
    // unlike before hook-token persistence — its hookToken is NOT: this
    // path (via killAll()) runs on every graceful shutdown/redeploy, and
    // the whole point of persisting the token to `<id>.token` is that the
    // dtach master + agent process kill() deliberately leaves running (see
    // this method's own doc comment) still hold that exact value in their
    // env. Deleting the file here would make the very next restart repeat
    // the bug this fixes. getOrCreate() reconstructs a Session with the
    // SAME token via loadOrCreateHookToken() the next time this id is
    // requested (on reattach), so it's re-added to this map then. Only
    // remove the map entry now, so resolveToken() can't match hook
    // messages against a token whose in-memory Session is momentarily gone.
    // The session id rides along (issue #3206): the registry is process
    // state, so the drop is by (token, id) and only takes the entry out
    // while it still belongs to THIS session.
    if (session) forgetHookToken(session.hookToken, session.id);
  }

  /**
   * Fully end a session: kill our tracked attach-client (if any) AND stop
   * its systemd scope, which is what actually owns the dtach master and the
   * program running inside it. Unlike kill(), this works even when nothing
   * is tracked in this process's memory at all — e.g. right after a restart,
   * before anything has re-attached — because the scope name is derived
   * from `id` alone, not from any in-memory Session. This is the operation
   * an explicit user-initiated "delete this session" should use; kill() by
   * itself would just detach and leave the program running forever, since
   * nothing will ever reattach to a session once it's marked killed.
   *
   * This IS the right place to delete the persisted hook-token file (unlike
   * kill() above): stopScope() actually ends the dtach master and program,
   * so nothing will ever again present this token, and no future
   * getOrCreate() for this id should silently resurrect it either. Same
   * reasoning makes this the right place for discardPendingSeed(id) (B9) —
   * stopScope() below actually ends the process, so no SessionStart hook
   * for `id` will ever fire again.
   *
   * Issue #1140 (PR 1) — stopScope() below failed CLOSED on a degraded
   * `--user` bus: a listing failure left the scope running rather than
   * risk stopping a unit this instance never confirmed owning, because the
   * only fallback name available then (`crs-session-<id>`, no instanceId)
   * could itself name a DIFFERENT instance's live scope.
   *
   * Issue #1140 (PR 2) — stopScope() now falls back to the NAMESPACED name
   * (`crs-session-<instanceId>-<id>`) on a listing failure instead of
   * no-oping. That fallback string cannot name a unit a DIFFERENT Mullion
   * instance minted absent an 8-hex-char `deriveInstanceId` hash collision
   * between the two instances' `sessionsDir` values (astronomically
   * unlikely, not structurally impossible — see that function's own doc
   * comment) — so, unlike PR 1's bare fallback, using it practically never
   * stops a foreign instance's scope. This is a different fallback string,
   * not the same flag flipped back for the same reasoning; do not read
   * this as reopening PR 1's cross-instance-kill concern — it's a change
   * in risk CLASS (a confirmed listing vs. a near-certain-but-not-provable
   * name), not degree. What it does NOT close:
   * a session still running under its pre-upgrade legacy bare name whose
   * listing fails won't match this fallback string at all, so `systemctl
   * stop` on it no-ops and that scope leaks instead of stopping — caught
   * later only by scripts/check-scope-leaks.ts, same accepted trade as PR
   * 1's leak-on-listing-failure case, just narrower (legacy-named sessions
   * only, during the upgrade window).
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
    // #2246 — the session is done for good: drop its GitHub token. (kill()
    // alone keeps it: a restart's kill leaves the program running.)
    dropSessionGithubAuth(id);
    // H5 — a spawn still in flight (awaiting bootstrapMaster's systemd-run)
    // would otherwise land its scope AFTER stopScope below ran, leaking an
    // orphan. kill() above retired the Session, so the attempt will stop at
    // its next check; wait for it (bounded — a wedged spawn must not wedge
    // terminate) so stopScope sees the scope it created.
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
    // Issue #1715 — through the scope backend, which owns the "stop the
    // scope this id owns" rule (including the ownership check that keeps
    // one instance from stopping another's scope — see session-process.ts's
    // stopScope() for the full reasoning).
    // Rejects when the session may still be running; its token and files are
    // then kept, so it can be reattached and stopped again.
    await this.scope.stop(id);
    await cleanupSessionFiles(this.sessionsDir, id);
  }

  /** Kill every tracked attach-client. Called on server shutdown; the dtach masters survive. */
  killAll(): void {
    // Defense-in-depth alongside attentionEvalTimer's own unref() — same
    // "stop it explicitly on shutdown too, don't rely on unref() alone"
    // posture as src/plugins/pty.ts's onClose hook takes with its
    // reconcile timer.
    clearInterval(this.attentionEvalTimer);
    for (const id of [...this.sessions.keys()]) this.kill(id);
  }

  /**
   * Issue #1232 — whether `id`'s systemd scope — the true owner of the
   * dtach master and the program running inside it, per terminate()'s doc
   * comment above — is confidently "alive"/"dead", or merely "unknown" (an
   * unverifiable id, or the underlying listing timing out). See
   * isMasterAliveState() in session-process.ts for the full doc comment on
   * why a caller that takes a destructive action (mark-exited, kill,
   * recreate) on "not alive" must treat "unknown" as "don't know," never
   * fold it into "dead." Kept as a real instance method — not just a
   * re-export of the imported function — so `app.pty.isMasterAliveState`
   * stays the one call surface routes/projects.ts's
   * startStackSession/findActiveStackSession and their tests use.
   */
  async isMasterAliveState(id: string): Promise<SessionLiveness> {
    // Issue #1715 — the backend's batch answer is contractually TOTAL (every
    // requested id is always present), but this is now a TRUST BOUNDARY: the
    // answer comes from a `ScopeBackend` implementation, and a future one
    // need not be the implementation that wrote the contract.
    //
    // An omitted id must read as "unknown", NEVER as "dead" — the callers
    // above are destructive on a confident negative. `routes/projects.ts`'s
    // startStackSession conflict check, for one, treats "alive" as reuse,
    // "unknown" as a clean refusal, and anything ELSE as a confirmed dead
    // session it may mark exited — so an omitted id must land in the
    // "unknown" branch, not fall through it. That branch's own comment
    // spells out the cost of getting this backwards: the still-running scope
    // is orphaned permanently, because session-reconciler.ts never revisits a
    // row once it leaves `status: "active"`.
    return this.scope.isAliveBatch([id]).then((state) => state[id] ?? "unknown");
  }

  /**
   * Lists the genuine OS processes currently running inside `id`'s systemd
   * scope. See listSessionProcesses() in session-process.ts for the full
   * doc comment; same "keep it a real method" reasoning as
   * isMasterAliveState() above — session-backend.ts calls
   * `app.pty.listSessionProcesses(id)`.
   */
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

  /**
   * Issue #1265 — the TOTAL tri-state batch liveness check: every requested
   * id is always present in the result, so there's no omitted key for a
   * caller to mistake for "dead." See isMasterAliveStateBatch() in
   * session-process.ts for the full trust-rule doc comment. This is the
   * primitive `session-backend.ts`'s `LocalBackend.liveness` and
   * `session-reconciler.ts` (via that seam) consume — kept as a real method
   * for the same reason as isMasterAliveState() above.
   */
  async isMasterAliveStateBatch(ids: string[]): Promise<Record<string, SessionLiveness>> {
    return this.scope.isAliveBatch(ids);
  }

  /**
   * Perf audit finding B8(2) — wire-format adapter ONLY, for
   * `/internal/sessions/liveness`.
   *
   * This boolean-with-omitted-keys shape is preserved byte-for-byte (issue
   * #1265) purely so an already-deployed remote agent's response stays
   * parseable by an already-deployed primary and vice versa (remote agents
   * run different builds than the primary by design — see docs/multi-host.md's
   * "Agent updates"). Every OTHER caller in this codebase should use
   * isMasterAliveStateBatch() above instead — the omitted-key convention
   * this function preserves is exactly the footgun #1265 exists to stop new
   * callers from reaching for.
   *
   * Issue #1715 — this used to live in session-process.ts, as the systemd
   * implementation's own adapter over isMasterAliveStateBatch(). It lives
   * HERE now because the tri-state it adapts comes from the scope BACKEND,
   * not from any one implementation of it — so the adapter belongs above the
   * seam, not inside one implementation of it. The systemd-level copy is
   * gone; there is exactly one adapter, and it is the one the route calls.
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
        // "unknown" -> omitted, matching this route's existing wire contract.
      }
      return result;
    });
  }

  /**
   * Issue #1681 — sweeps orphaned `<id>.tmp` directories under `sessionsDir` whose
   * session is confirmed dead. Untracked sessions are checked via
   * `isMasterAliveStateBatch()`, skipping "alive" and "unknown" to prevent
   * deleting the TMPDIR of a live dtach session after a server restart.
   *
   * `keepSessionIds` are never swept, dead or not (#4407): the primary passes
   * the ids of its still-`active` rows. After a reboot their scopes are dead,
   * but the reconciler has yet to read their state files; its `terminate()`
   * removes them afterwards.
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
