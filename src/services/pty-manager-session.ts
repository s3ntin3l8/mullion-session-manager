// Session's fields and the method clusters that own them (permission and
// promote gates, subagent tracking, Codex transcript paths, stale latches,
// state-file persistence, spawn and the info projection). Moved out of
// pty-manager.ts so that file stays under the line ceiling. Same fields, same
// method bodies — Session below extends this and adds nothing the move
// changed.
import * as pty from "node-pty";
import { attachPtyHost, type AttachClient } from "./pty-host-client.js";
import { readPtyHostToken } from "./pty-host-token.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { probeSocket, ReattachOnlyDeadError, removeStaleSocket } from "./unix-socket.js";
import { isPipePath } from "../cli/ipc-path.mjs";

// The running build's version (stamped as launchedAtVersion), shared with
// server-info/placement rather than read from package.json a second time.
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
import { filterOutstandingBackgroundTasks } from "./background-tasks.js";
import { getAdapterEmits } from "./hook-adapters/index.js";
import { sessionTranscriptSource } from "./session-transcript.js";
import type { TranscriptSource } from "./session-transcript.js";
import { lastMeaningfulLine, collapseAndTruncate } from "./terminal-text.js";
import { ScrollbackBuffer } from "./scrollback-buffer.js";
import { SessionStateFile, stateFilePath, type StoredSessionState } from "./session-state-file.js";
import { RedrawNudge } from "./redraw-nudge.js";
// Issue #1715 — the platform-neutral scope seam. Everything this module used
// to do by talking to `systemd-run`/`systemctl` directly (spawn the master in
// a transient scope, read liveness, stop it, list its processes) now goes
// through a backend, chosen on the host that OWNS the scope — so this module
// no longer knows or cares that a Linux scope happens to be a systemd
// transient scope. See src/services/scope/types.ts for the seam's contract.
import type { ScopeBackend } from "./scope/types.js";
import { buildLaunchPlan } from "./launch-plan.js";
import { TitleChangeDebouncer } from "./title-change-debouncer.js";
import { loadOrCreateHookToken } from "./hook-token.js";
import { isGenuineUserInput, isInterruptKey, isSubmitInput } from "./terminal-input-classify.js";
import { HOOK_HANDLERS, type SessionHookContext } from "./hook-handlers.js";
import { noteHookForAnswerStart } from "./answer-start-offsets.js";
// Re-exported so existing importers (src/routes/agents.ts, this module's own
// tests) keep reaching these through pty-manager.js unchanged — PR 32 moved
// their actual definitions into launch-plan.ts, alongside buildLaunchPlan().
// NotificationEvent now physically lives in src/shared/types.ts
// (hand-mirrored 1:1 on the frontend — see frontend/src/api.ts's own
// re-export). Re-exported below so every existing backend importer of this
// module keeps working unchanged.
import type { McpServerEntry, NotificationEvent } from "../shared/types.js";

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
import type { GitIdentity } from "./git-env.js";
import { type SessionGithubMode } from "./session-github-token.js";
import {
  publicSubagent,
  subagentTranscriptSource,
  type TrackedSubagent,
} from "./subagent-transcripts.js";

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
import { SessionEventBus } from "./session-event-bus.js";

import { clampTerminalSize } from "./terminal-size.js";
import { mcodeRateLimitDetectorFor, type McodeRateLimitDetector } from "./mcode-rate-limit.js";
// The terminal-size bounds were split out; re-exported for existing importers.
import { homedir } from "node:os";
import type { ToolInFlight } from "./session-types.js";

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
const MAX_TRACKED_SUBAGENTS = 50;

// B9 — WS->PTY backpressure (write()'s own doc comment has the full
// rationale). 4 MiB matches every other *_BACKPRESSURE_MAX_BUFFERED_BYTES
// constant in this codebase (terminal.ts, browser.ts, ws-pipe.ts,
// task-events.ts, events.ts) rather than inventing a new magnitude — the
// mechanism differs (there's no live "buffered bytes" signal to read from
// node-pty, only what this class tracks itself), but the threshold doesn't
// need to.
const WRITE_BACKPRESSURE_MAX_BYTES = 4 * 1024 * 1024;
// Window over which WRITE_BACKPRESSURE_MAX_BYTES resets. A real shell (or
// any program actually reading stdin) drains 4 MiB in well under a second
// under normal conditions, so this only ever engages against a program
// that's genuinely not reading its input at all.
const WRITE_BACKPRESSURE_WINDOW_MS = 1000;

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

// M3 — upper bound on bootstrapMaster()'s `systemd-run` child (it normally
// exits within milliseconds once the scope is created).
const BOOTSTRAP_MASTER_TIMEOUT_MS = 30_000;
// H5 — how long terminate() waits for an in-flight spawn to settle before
// proceeding to stopScope anyway.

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
const BLOCKED_STALE_GRACE_MS = 2_000;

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
const SUSTAINED_SILENCE_MS = 10_000;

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
const HOOK_FALLBACK_SILENCE_MS = 60_000;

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

// Issue #1228 — how much of the tail to scan for a silence event's
// attached context line. Much smaller than dev-server-detect.ts's own
// DEV_SERVER_SCAN_TAIL_BYTES (64 KiB): that scan is hunting for a banner
// line that can appear anywhere in a dev server's early startup output, but
// this one only ever wants the single most recent real line, which — by
// construction, since the signal only fires after SUSTAINED_SILENCE_MS/
// HOOK_FALLBACK_SILENCE_MS of quiet — is always close to the end of the
// buffer.
const SILENCE_SCAN_TAIL_BYTES = 8 * 1024;

// Notification-row text, not a tab badge — this repo's tightest existing
// cap for a similar purpose is session-status.ts's STATUS_DETAIL_MAX_CHARS
// (48), sized for a glanceable label; this is closer to a full line, and
// the frontend's own notification row cap (NotificationBell.tsx's
// NOTIF_ROW_TEXT_MAX) is 90. 120 gives some headroom above that for
// context that's more informative pre-truncation, without being unbounded
// — this matters because sessionEvents.payload (schema.ts) has no size cap
// of its own once eventPersistence is on.
const SILENCE_CONTEXT_MAX_CHARS = 120;

// STREAK_GAP_MS (the gap that starts a fresh activity streak) lives with the
// onData wiring in session-attach-client.ts.

// An activity streak must span at least this long before it counts as
// "working" rather than a single spawn-time prompt-draw burst.
const SUSTAIN_MS = 1_000;

// How long a turn started by an agent prompt (Session.beginAgentTurn) is
// presumed still in flight if no turn-end signal ever arrives (an interrupted
// turn may fire no Stop hook). Bounds how long `agentTurnInFlight` can wrongly
// refuse a prompt+wait.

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

const SESSION_ID_RE = /^\d+$/;

/** Session ids are DB-issued digit strings; reject anything else before it is used to build a path. */
function assertValidSessionId(id: string): void {
  if (typeof id !== "string" || !SESSION_ID_RE.test(id)) {
    throw new Error(`Session id must be numeric, got: ${JSON.stringify(id)}`);
  }
}

// Issue #2069 — a bind failure is printed right before the process dies, so
// the tail of the output is all the scan needs.

export class SessionRuntime {
  readonly id: string;
  readonly cwd: string;
  readonly command: string;
  readonly socketPath: string;
  readonly createdAt: number;
  // Journal trace of color/query/reply escape sequences crossing the PTY in
  // either direction — see terminal-protocol-trace.ts.
  protected readonly protocolTrace: ProtocolTrace;
  // Phase 2 (issue #172): a per-session, high-entropy secret disambiguating
  // this session's hook messages on the ONE shared hook socket every session
  // connects to (see PtyManager.hookSocketPath below) — hook authors aren't
  // meant to know or guess another session's token. Injected into this
  // session's own env (bootstrapMaster() below) at every spawn. Persisted
  // to `<sessionsDir>/<id>.token` (0o600, same directory and permissions as
  // this session's `.hooks.json`/`.mcp.json`) — see loadOrCreateHookToken()
  // above for why: the dtach master this token is handed to outlives this
  // Mullion process, so a fresh in-memory-only token minted after a restart
  // would never match what the still-running agent already has baked into
  // its env, permanently killing that session's hooks. The file's secrecy
  // (not its ephemerality) is what protects this token — same trust model
  // as those neighboring files. Not a defense against this session's own
  // children forging messages (they inherit it, same as any other env var)
  // — only against a *different* session on the same shared socket
  // impersonating this one.
  readonly hookToken: string;
  // The shared hook-socket path every session (and PtyManager's own
  // src/plugins/hooks.ts listener) uses — same value for every session in
  // this process, unlike hookToken above. Passed in from PtyManager rather
  // than derived locally so there's exactly one source of truth for it (see
  // PtyManager.hookSocketPath).
  readonly hookSocketPath: string;
  // The control socket path (Phase 4, #134) — same value for every session
  // in this process, same "passed in rather than derived locally" reasoning
  // as hookSocketPath above (see PtyManager.controlSocketPath). Injected
  // into this session's own env (bootstrapMaster() below) as
  // MULLION_SOCKET_PATH, alongside MULLION_SESSION_ID, so the `mullion` CLI
  // (src/cli/) run from inside this session can reach the control socket
  // and default its own session-targeting to this session with no flags.
  readonly controlSocketPath: string;
  // True on an "agent"-role host (#1627): the control socket is primary-only,
  // so this session's env carries MULLION_CONTROL_UNAVAILABLE=remote-host and
  // the CLI/MCP report that instead of failing to connect to a dead path.
  readonly controlUnavailable: boolean;
  // The manager-level sessions directory (SESSIONS_DIR) — needed here only
  // for applyShellIntegrationEnv's ZDOTDIR shim directory (bootstrapMaster
  // below); passed in the same way as hookSocketPath above rather than
  // re-derived, since PtyManager already resolved it once at its own
  // construction.
  protected readonly sessionsDir: string;
  // Issue #1715 — the scope backend that owns this session's process: it
  // launches the dtach master, answers "is it still alive?", stops it, and
  // lists the processes inside it. Chosen on the host that OWNS the session
  // (see scope/index.ts's getScopeBackend) and passed down from PtyManager,
  // which already resolved the sessions dir and instance id it needs.
  //
  // This REPLACES the `instanceId` field that used to live here: how a scope
  // is named (and which systemd unit it maps to) is the backend's business
  // now, so this class has no reason to know. Two independent derivations of
  // the same input can't disagree, but computing it once per session would
  // still be pure waste — and the backend computes it exactly once, at
  // PtyManager's own construction.
  protected readonly scope: ScopeBackend;
  // Mirrors app.config.MULLION_SSH_AUTH_SOCK, passed down from PtyManager —
  // bootstrapMaster() below puts this into the LaunchPlanSession.sshAuthSock
  // field it hands to buildLaunchPlan(), which reads it back out and injects
  // it into the session's own SSH_AUTH_SOCK.
  protected readonly sshAuthSock: string;
  // Issue #949 — mirrors app.config's resolved isAuthEnabled(), passed down
  // from PtyManager (same boot-time-constant posture as sshAuthSock
  // immediately above, not a live per-request read). bootstrapMaster()
  // below puts this into the LaunchPlanSession.authEnabled field it hands
  // to buildLaunchPlan(), which threads it into the opencode adapter's ctx
  // for its own tier-0 push — see HookAdapterContext.authEnabled's own doc
  // comment (hook-adapters/types.ts) for why only that one adapter reads
  // it.
  protected readonly authEnabled: boolean;
  // Mirrors app.config.BROWSER_ENABLED, passed down from PtyManager with the
  // same boot-constant posture as authEnabled above. bootstrapMaster() hands
  // it to buildLaunchPlan() as LaunchPlanSession.browserEnabled, which puts it
  // on every adapter's ctx — see HookAdapterContext.browserEnabled.
  protected readonly browserEnabled: boolean;
  // Issue #437c, revised by issue #884 — the resolved value of
  // sessions.injectAgentGuide AT THIS SESSION'S CREATION
  // (PtyManager.getOrCreate() passes `opts.injectAgentGuide` when the
  // caller resolved a per-project override, else calls
  // getInjectAgentGuide() fresh for the global-only fallback — see that
  // field's own doc comment on PtyManager). Public (not private) since
  // issue #884: plugins/hooks.ts's SessionStart handler now reads this
  // directly (`app.pty.get(sessionId)?.injectAgentGuide`) instead of
  // independently re-deriving the GLOBAL setting via getStoredSettings —
  // the only way a per-project override can reach that gate on ANY host,
  // including a multi-host agent role with no settings DB of its own to
  // read at all. This does trade away hooks.ts's previous "live re-read on
  // every hook fire" semantics for claude-code/codex/agy (a global toggle
  // flipped mid-session no longer applies without a respawn) — an accepted
  // cost: that live-ness was already illusory on a remote agent host,
  // which always saw DEFAULT_SETTINGS regardless of what the operator
  // configured. Threaded into applyHookAdapters' ctx in bootstrapMaster()
  // below, where opencode's adapter is the other consumer.
  readonly injectAgentGuide: boolean;
  // Same spawn-time-snapshot posture and public visibility as
  // injectAgentGuide immediately above, for the independent
  // sessions.injectProjectBriefing setting — see that setting's own doc
  // comment (settings.ts) for why it's a separate key rather than reusing
  // injectAgentGuide.
  readonly injectProjectBriefing: boolean;
  // Same spawn-time-snapshot posture as injectAgentGuide above, for the
  // independent sessions.injectMullionBundle setting (see settings.ts's own
  // doc comment for why this gates a different mechanism entirely — Claude
  // Code's `--plugin-dir`, not a SessionStart text injection). Issue #1089 —
  // public `readonly` (not `private`), same posture as injectAgentGuide/
  // injectProjectBriefing above: an external reader now exists (this
  // field is the only way to prove, from outside bootstrapMaster, that the
  // primary's resolved sessions.injectMullionBundle value — or an explicit
  // per-call opts override — actually reached this Session, the same proof
  // injectAgentGuide's own public visibility exists for). Not part of
  // SessionInfo/toInfo()'s public surface, same as injectAgentGuide.
  readonly injectMullionBundle: boolean;
  // CreateSessionOptions.mcpConfirm at this session's creation (spawn-time
  // snapshot, `?? false`) — public so the spawn paths can echo it back.
  readonly mcpConfirm: boolean;
  // CreateSessionOptions.claudeNoChrome at this session's creation.
  readonly claudeNoChrome: boolean;
  // CreateSessionOptions.leanLaunch at this session's creation.
  readonly leanLaunch: boolean;
  // CreateSessionOptions.signCommits at this session's creation.
  protected readonly signCommits: boolean;
  // CreateSessionOptions.mcpServers at this session's creation — the extra
  // MCP servers the adapters add at launch (HookAdapterContext.mcpServers).
  readonly mcpServers: Record<string, McpServerEntry> | undefined;
  // Whether this session was spawned with tool-permission prompts bypassed.
  //
  // Public (not private) since issue: mcode support — plugins/hooks.ts needs
  // to read it to AUTO-APPROVE a review gate for an agent whose CLI has no
  // skip-permissions flag of its own. mcode's TUI has no `--permission`
  // option (verified empirically against mcode 0.6.12) and its
  // `permissionMode` lives in the HOST-GLOBAL ~/.minimax/config.yaml, which
  // Mullion must never mutate (it would leak the bypass into every non-Mullion
  // mcode on the host). So for mcode the bypass is delivered the only way it
  // can be per-session: Mullion's own hook server answers the agent's
  // PermissionRequest with "allow" instead of raising a review gate. The
  // other four agents get the same effect from their own CLI flag
  // (getSkipPermissionFlag), which is why only mcode needs this.
  //
  // Same spawn-time-snapshot posture as injectAgentGuide above: read once, at
  // spawn, never re-derived — a mid-session change to the setting cannot
  // retroactively flip an already-running agent's permission posture.
  readonly skipPermissions: boolean;
  readonly promptsOn: boolean;
  // Task Master's initial-turn prompt (see CreateSessionOptions.initialPrompt
  // above) — consumed once, in bootstrapMaster() below, to build finalCommand;
  // never persisted into `command`/`this.command`, so a later reattach or
  // respawn never re-submits it. Not cleared after use (nothing re-reads it
  // once bootstrapMaster() has run for this Session instance).
  protected readonly initialPrompt: string | undefined;
  // Issue #678 — see CreateSessionOptions.seedPrompt's own doc comment.
  // Consumed once, in bootstrapMaster() below, to build the LaunchPlanSession
  // literal passed to buildLaunchPlan() — same "spawn-time snapshot, not
  // re-read later" posture as initialPrompt/injectAgentGuide above.
  protected readonly seedPrompt: string | undefined;
  // Issue #271 follow-up — see CreateSessionOptions.resumeAgentSessionId's
  // own doc comment. Same "spawn-time snapshot, consumed once in
  // bootstrapMaster()" posture as initialPrompt/seedPrompt above.
  protected readonly resumeAgentSessionId: string | undefined;
  // Issue: per-project briefing storage / #942 (pinned note) needs a
  // channel that also works on a multi-host agent-role process, which has
  // no DB of its own — resolved on the PRIMARY, threaded through the spawn
  // body the same way seedPrompt already is, all the way to
  // writeSessionBriefing's `note` param (project-briefing.ts). Same
  // "spawn-time snapshot, consumed once in bootstrapMaster()" posture as
  // initialPrompt/seedPrompt/resumeAgentSessionId above. Producer:
  // session-lifecycle.ts's createSessionRecord; a caller that omits it
  // leaves writeSessionBriefing with no note to write for this session.
  protected readonly briefingOverride: string | undefined;
  // Issue #937 — see CreateSessionOptions.workflowConventionsText's own doc
  // comment immediately above for why this is a single resolved value, not
  // a boolean + raw text pair. Same "spawn-time snapshot, consumed once in
  // bootstrapMaster()" posture as briefingOverride immediately above.
  protected readonly workflowConventionsText: string | undefined;
  // PR-5 — see HookAdapterContext.projectSkill/projectReviewerAgent's own
  // doc comments (hook-adapters/types.ts). Same producer/pass-through
  // posture as briefingOverride immediately above.
  protected readonly projectSkill: string | undefined;
  protected readonly projectReviewerAgent: string | undefined;
  protected readonly model: string | undefined;
  protected readonly smallModel: string | undefined;
  // Spawn-time snapshot of the resolved git identity — see
  // LaunchPlanSession.gitIdentity (launch-plan.ts).
  protected readonly gitIdentity: GitIdentity | undefined;
  // #2246 — which GitHub credential chain the launch plan sets up (the token
  // itself lives in session-github-token.ts, never on the Session).
  protected readonly githubAuthMode: SessionGithubMode | undefined;
  // Set ONLY for Task Master worker/review/retry/re-seed sessions. Same
  // "spawn-time snapshot, consumed once in bootstrapMaster()" posture as
  // initialPrompt/seedPrompt/resumeAgentSessionId above; threaded through
  // to HookAdapterContext.taskId, where the opencode and codex adapters
  // use it to deny brainstorming/writing-plans/finishing-a-development-
  // branch for unattended worker sessions. See CreateSessionOptions.taskId's
  // own doc comment for the full rationale.
  //
  // Public `readonly` (not `private`) — same posture as
  // `injectAgentGuide`/`injectProjectBriefing` above. LocalBackend.spawn
  // (session-backend.ts) reads it off the resulting Session to compute
  // the `taskIdApplied` echo-back for version-skew detection (an older
  // agent build that strips the field from the request body has a
  // `taskId: undefined` Session, and the echo is the only signal a
  // primary has to know that the opencode/codex skill denials are not in
  // effect for that spawn — see session-lifecycle.ts's own version-skew
  // loop and PR #966's review thread). Not part of SessionInfo /
  // toInfo()'s public surface, just as injectAgentGuide is not.
  readonly taskId: number | undefined;
  readonly background: boolean;
  private readonly workerNumber?: () => number | undefined;
  /**
   * Whether this session's scope runs in the background pool, for resource
   * sampling. Unlike `background`, it includes task sessions and is restored
   * from the state file after a restart. Never affects a launch.
   */
  inBackgroundPool: boolean;
  // Issue #822 — see CreateSessionOptions.env's own doc comment. Unlike
  // initialPrompt/seedPrompt/resumeAgentSessionId above, this IS re-read on
  // every bootstrapMaster() call for this instance, including a later
  // spawnInternal()-triggered respawn (a dead dtach master, Session object
  // otherwise unchanged) — it describes ongoing launch configuration, not a
  // one-time consumable.
  protected readonly env: Record<string, string>;
  // Mutable only for repointProject (project merge, issue #2232).
  projectId: number | null;

  protected ptyProcess: AttachClient | null = null;
  protected cols: number;
  protected rows: number;
  // The byte-level ring buffer itself — see scrollback-buffer.ts's own header
  // comment for exactly what moved there vs. what stayed here (inAltScreen/
  // mouseTracking/detectCarry/cwdDetectCarry all stay on Session; only the
  // append/evict/read logic over raw chunks moved).
  protected readonly scrollbackBuffer = new ScrollbackBuffer();
  // Tracked screen-mode / mouse-tracking / bracketed-paste truth plus the two
  // detect carries (and the scrollback-replay preamble synthesized from them)
  // live in terminal-mode-tracker.ts — see its header and wireAttachClient's
  // onData (session-attach-client.ts) for
  // the order the steps are driven in. Persisted/restored via
  // collectState()/readStateFile() (`termModes`); modes deliberately persist
  // across a respawn (they track true, ongoing screen/mouse state), unlike the
  // carries, which kill()/onExit clear. One accepted drift direction: a
  // restored `inAltScreen=true` replays the HARMFUL direction (hiding the
  // scrollbar) if the real program left alt-screen while the backend was
  // down — far less likely than the bug the restore fixes (a restart
  // resetting it to false under a still-running dtach master), and the live
  // detector self-corrects on the next real mode change.
  protected readonly modes = new TerminalModeTracker();
  // Issue #1296 — the scrollbackBuffer's own monotonic
  // totalBytesEverPushed() reading at the moment alt-screen was last
  // exited (the `altScreenExited` branch in onData below) — issue #1303
  // narrowed this to the exit sequence's own end offset rather than the
  // whole chunk's end, whenever that chunk actually landed in the ring
  // (the unadjusted, whole-chunk reading is still used when it didn't —
  // see onData's own `pushedToScrollback` branch). Lets
  // silenceContextFromScrollback() exclude every byte written while a TUI
  // was still in alt-screen, even past the point where inAltScreen itself
  // has flipped back to false — a signal-time-only check on inAltScreen
  // can't do that, since a stale alt-screen redraw byte physically stays in
  // the ring regardless of the CURRENT screen mode. Not restored from
  // termModes on reattach (unlike inAltScreen itself): a freshly restored
  // Session gets a brand-new, empty ScrollbackBuffer, so 0 — "nothing to
  // exclude yet" — is already correct.
  altScreenExitedAtBytes = 0;
  // The shell's last-announced cwd via OSC 7 — see SessionInfo.liveCwd's
  // docstring. `null` until the first OSC 7 sequence arrives (or forever, for
  // a shell without the injected integration hook).
  _liveCwd: string | null = null;
  // Serializes this session's `file_change` git-ignore checks (issue:
  // sidebar worktree display's Part B) — each check is a real `git`
  // shell-out (git-ignore.ts's isPathGitIgnored), so chaining onto this
  // promise rather than firing each check independently keeps same-session
  // file_change events landing in the event bus's ring buffer
  // (SessionEventBus, session-event-bus.ts) in the order they actually
  // arrived, even though emitHookEvent() itself stays synchronous for every
  // other message kind.
  fileChangeQueue: Promise<void> = Promise.resolve();
  // Perf audit finding B8(3) — memoizes isPathGitIgnoredCached's
  // check-ignore results (both a directory-level "is this whole directory
  // excluded" answer and, for a directory that isn't, per-file answers —
  // see that function's own doc comment for why both levels are needed
  // for correctness, not just directory-level) for this session's whole
  // lifetime (cleared in kill() below, alongside this class's other
  // per-lifetime state). Real edits overwhelmingly cluster in a handful of
  // directories, so this eliminates the vast majority of redundant `git
  // check-ignore` subprocess spawns an agent's multi-file operation would
  // otherwise cause, one per changed file. Unbounded per session (not an
  // LRU) — a session realistically touches at most a few hundred distinct
  // directories/files over its lifetime, nowhere near a memory concern, and
  // it's fully discarded at kill() either way.
  readonly gitIgnoreDirCache = new Map<string, boolean>();
  // The redraw-nudge state machine itself (Milestone 1's Risk 1, hardened by
  // #107 — see redraw-nudge.ts's own header comment for why Claude's
  // Ink-based TUI needs a real dip/restore resize on attach, not just
  // dtach's `-r winch`).
  // `resize` and `getSize` are read/written live against this Session's own
  // ptyProcess/cols/rows (rather than captured once) — see RedrawNudgeHost's
  // docstring for why a real client resize landing mid-cycle must still be
  // respected. `suppressingOutput` is deliberately dual-purpose from onData's
  // side (two call sites below both check it) rather than two separate
  // flags with the same lifecycle, since both readings are really the same
  // fact — "this chunk is OUR synthesized repaint, not real program
  // content" — just applied to two different consumers:
  //  1. Scrollback capture: while set, onData still fans chunks out to live
  //     subscribers (a reconnecting client must see the repaint) but does not
  //     buffer them into scrollback, so repeated reconnect-triggered repaints
  //     don't evict real user output from the ring buffer.
  //  2. Attention: while set, onData does not feed a signal-less chunk to the
  //     attention state machine as `{type:"output"}` — a synthesized repaint
  //     is not the program resuming activity, so it must not be able to
  //     clear a confirmed attention flag (see the onData call site's own
  //     comment for why this matters — issue: opening a workspace tab must
  //     not silently dismiss a pending "needs permission" flag).
  // A future change to this flag's lifecycle (e.g. narrowing the window for
  // scrollback reasons alone) affects BOTH consumers — keep this comment and
  // both call sites in sync if that ever happens.
  protected readonly redrawNudge = new RedrawNudge({
    resize: (cols, rows) => this.resizeAttachClient(cols, rows),
    getSize: () => ({ cols: this.cols, rows: this.rows }),
  });
  /** The attach client whose failed resize was already logged. */
  private resizeFailedClient: AttachClient | null = null;
  protected dataListeners = new Set<DataListener>();
  protected exitListeners = new Set<ExitListener>();
  /**
   * Set when the last attach ended because the session's pty-host master speaks
   * a protocol this build cannot (issue #2168) - its program is still running,
   * it just cannot be attached. Reset when the next attach client is wired.
   */
  incompatibleMaster: { masterVersion: number; minClient: number } | null = null;
  // This session's own notification-event ring buffer, its seq counter, its
  // read cursor and its listeners (issue #166) — see session-event-bus.ts.
  protected readonly eventBus: SessionEventBus;
  lastActivityAt: number | null = null;
  activityStreakStart: number | null = null;
  // ms-epoch of the last agent prompt (beginAgentTurn); see agentTurnInFlight.
  protected agentPromptAt: number | null = null;
  // Lazily-built, then reused for every hook message — see emitHookEvent().
  // The hook-driven state fields that facade proxies onto (HookContextSource
  // in session-hook-context.ts: liveCwd/liveBranch, the gate/promote/
  // permission/plan/question/elicitation/compact/subagent latches, attention,
  // gates, error, endedReason/exitCode, hookNow) are non-private ONLY so that
  // module can reach them (#2403). Nothing else should touch them directly.
  protected hookContext: SessionHookContext | null = null;
  // The `now` of the emitHookEvent() call currently dispatching.
  hookNow = 0;
  // PR 33b (Wave 6) — the attention state machine's own live state
  // (`attention.state`, issue #171/#98) plus issue #428's outstanding-
  // background-task tracking (`backgroundTasks`/`backgroundTasksAt`/
  // `lastTurnEndedAt`/`turnEndPingSent`) and the methods that mutate them
  // (applyAttentionTransition/clearIfConfirmedKind/
  // emitAttentionSignalWithExtras/setBackgroundTasks/resolveDeferredTurnEnd)
  // now live on this composed AttentionTracker instance — see
  // attention-tracker.ts's own header comment for the full rationale
  // (mirrors RedrawNudge's "hand it callbacks, don't reach into Session's
  // private fields" shape) and for why bumpSubagentActivity/
  // recordSubagentStart/recordSubagentStop stay on Session instead, despite
  // being reached through the same SessionHookContext. Constructed in the
  // constructor body below (not as a field initializer) so `this.id` is
  // already assigned by the time it's built.
  readonly attention: AttentionTracker;
  // Minimal review gate (Phase 2, issue #178) — see SessionInfo.gateState's
  // doc comment for the state meanings. Set from emitHookEvent's
  // "review_gate" case and from resolveGate() below; read by toInfo().
  //
  // `gateState`/`gatePrompt`/`gateAt` are DERIVED SUMMARIES, not the source
  // of truth, since issue: correlate concurrent permission gates. The real,
  // live set of currently-waiting gates is `pendingGates` below — an
  // in-memory-only map (NOT part of StoredStateFields; deliberately not
  // persisted, unlike the scalar summary fields). A restart drops it by
  // construction, same as it always dropped hooks.ts's own `pendingGates`
  // socket/timer map — there is no live connection left to correlate a
  // restored gate against regardless of how many were pending, so
  // persisting the per-gate list would add real complexity (a state-file
  // shape migration, a back-compat read path) for zero behavioral gain:
  // `spawn()`'s savedState reattach path below still only ever needs to
  // know "was something waiting?" to resolve it to "lapsed" — see that
  // code's own comment. `gateState` reflects whether `pendingGates.size >
  // 0` (`"waiting"`) or the last resolved outcome; `gatePrompt`/`gateAt`
  // mirror the OLDEST still-waiting gate (or null once none remain) for
  // every consumer that only ever needed a single representative gate
  // (session-status.ts, session-live-info.ts, push-delivery.ts, the
  // persisted state file). `SessionInfo.gates` (see its own doc comment)
  // is the real, full list a multi-gate-aware UI (NotificationBell.tsx)
  // renders from.
  // The registry owns the live pendingGates map and the derived
  // gateState/gatePrompt/gateAt summary — see gate-registry.ts.
  readonly gates = new GateRegistry({
    emitEvent: (kind, payload) => this.emitEvent(kind, payload),
    clearReviewGateAttention: () => this.attention.clearIfConfirmedKind("reviewGate"),
  });

  // Issue #271, option 2 — see SessionInfo.promoteState's doc comment. Set
  // from emitHookEvent's "promote_request" case and from resolvePromote()
  // below; read by toInfo().
  promoteState: "idle" | "pending" | "accepted" | "declined" = "idle";
  promoteSummary: string | null = null;
  promoteSuggestedBaseRef: string | null = null;
  promoteAt: number | null = null;
  permissionState: "idle" | "pending" = "idle";
  permissionAt: number | null = null;
  // Fix: status-clearing-semantics — the tool name from the permission_request
  // that set permissionState to "pending" (or null once resolved/never set).
  // Claude Code has no "permission granted" hook, so a completed tool call
  // (`tool_done`) is the only forward-progress evidence a pending permission
  // has actually resolved — but Claude Code runs tools in parallel, so an
  // unrelated already-permitted tool completing must NOT release a still-open
  // dialog for a different one. Matched by tool NAME, not a request id (the
  // hook payloads don't carry one) — see the "tool_done" case below for the
  // accepted residual edge this leaves (two same-named tools in one parallel
  // batch). Cleared everywhere permissionState resets to "idle", including by
  // the "tool_done" case itself once a release actually happens.
  pendingPermissionTool: string | null = null;
  planState: "idle" | "pending" = "idle";
  planAt: number | null = null;
  // Issue #3274 — errorState/errorAt/errorDetail are one latch. Public names
  // and the .state.json keys stay the three fields on SessionErrorState.
  error = new SessionErrorState();
  protected clearError(): void {
    this.error.clear();
  }
  endedReason: string | null = null;
  // Issue #2069 — "port N in use", derived once from the output of a session
  // whose process has ended without a hook-reported reason. undefined = not
  // scanned yet (a live session is never scanned: its output isn't final).
  protected portInUseEndedReason: string | null | undefined = undefined;
  exitCode: number | null = null;
  _liveBranch: string | null = null;
  // Issue #271 follow-up — see SessionInfo.agentSessionId's own doc comment.
  _agentSessionId: string | null = null;
  // Issue #2268 — Claude Code's conversation file, reported by the `cwd_changed`
  // hook. Persisted (#3946): a restarted agent needs it to see a turn end that
  // no later hook will repeat.
  _agentTranscriptPath: string | null = null;
  // Rich statuses (issue: extend surfaced session statuses) — see each
  // field's own doc comment on SessionInfo above for what it means; toInfo()
  // reads these straight through (or, for attentionKind, off attentionState
  // directly — see that field's own doc comment for why).
  lastAssistantMessage: string | null = null;
  currentTodo: { content: string; status: string } | null = null;
  // Issue #4197 — see SessionInfo.toolInFlight.
  toolInFlight: ToolInFlight | null = null;
  compactState: "idle" | "compacting" = "idle";
  compactAt: number | null = null;
  subagentCount = 0;
  subagentCountAt: number | null = null;
  // Phase 5 (Track A) — keyed by agentId. Purely additive to subagentCount
  // above (see SubagentInfo's doc comment for why they can legitimately
  // disagree in length).
  protected subagents = new Map<string, TrackedSubagent>();
  elicitationState: "idle" | "pending" = "idle";
  elicitationServer: string | null = null;
  elicitationAt: number | null = null;
  // OpenCode v2 question events — see SessionInfo.questionState's doc comment.
  questionState: "idle" | "pending" = "idle";
  questionHeader: string | null = null;
  questionAt: number | null = null;
  // lastTurnEndedAt/backgroundTasks/backgroundTasksAt/turnEndPingSent moved
  // to the composed AttentionTracker (this.attention) above — issue #428's
  // outstanding-background-task tracking is part of the attention machine's
  // own coupled state (resolveDeferredTurnEnd's whole job is deciding when
  // a deferred `agentIdle` ping fires off of exactly these four fields), not
  // a Session-level concern. See attention-tracker.ts for their doc comments
  // moved verbatim.
  // Issue #404 — the port most recently detected pending accept/dismiss; see
  // SessionInfo.pendingDevServerPort's own doc comment. In-memory only, same
  // resets-on-restart posture as gateState/promoteState above.
  protected pendingDevServerPort: string | null = null;
  // Every port this session has EVER offered (whether the offer was
  // accepted, dismissed, or is still pending) — never removed from, so a
  // dev-server restart on the SAME port doesn't re-notify, and a dismissed
  // port stays suppressed for the rest of this session's in-process
  // lifetime. A new/different port (a restart that lands on a new port
  // because the original was in use) is a genuinely new (session, port)
  // pair and is still offered. Resets on restart, same posture as
  // pendingDevServerPort above — an accepted/dismissed port re-offering
  // once after a Mullion restart is a minor, accepted UX blip, not a
  // correctness bug (see this file's other "in-memory only" fields).
  protected handledDevServerPorts = new Set<string>();
  // Last title-derived working/idle read (classifyActivityFromTitle), kept
  // ONLY to detect the #98 working->idle TRANSITION (a program that was
  // working just went idle — "ready for input") — distinct from `activity`
  // in toInfo(), which recomputes this from scratch on every poll and has
  // no memory of the previous read.
  lastTitleActivity: "working" | "idle" | null = null;
  lastTitle: string | null = null;
  // True while `lastTitle` comes from the state file and no live title has
  // arrived since. toInfo() must not read status from such a title: one saved
  // mid-turn still carries its "working" words.
  lastTitleRestored = false;
  // A1: debounced title_change EVENT emission bookkeeping (ring buffer/DB
  // persistence/WS broadcast) — deliberately separate from lastTitle/
  // lastTitleActivity above, which stay driven by the RAW, un-coalesced
  // signal on every tick so #98's working->idle detection timing is
  // completely unaffected. See scheduleTitleChangeEvent()'s doc comment.
  protected readonly titleChange = new TitleChangeDebouncer((title) =>
    this.emitEvent("title_change", { title }),
  );
  // Ms-epoch of the last write() call (user keystrokes, plus a couple of
  // automated terminal-protocol replies routed through the same browser->pty
  // channel — see USER_INPUT_ECHO_MS's docstring). Used by toInfo()'s timing
  // fall-through to tell keystroke echo apart from autonomous output.
  lastUserInputAt: number | null = null;
  // Ms-epoch of the last write() that passed isGenuineUserInput — a real keystroke,
  // paste or decline, never an automated terminal-protocol reply (OSC colour answers,
  // DEC 997 theme pushes). The "is a human typing here" signal for queued prompts.
  lastGenuineUserInputAt: number | null = null;
  /** #4620 — when a person last submitted (Enter), not merely pressed a key. */
  lastSubmitAt: number | null = null;
  // B9 — WS->PTY backpressure. Bytes written to ptyProcess.write() within
  // the current WRITE_BACKPRESSURE_WINDOW_MS window; reset to 0 whenever a
  // write() call lands outside that window. See write()'s own doc comment
  // for why this exists (node-pty exposes no drain signal, unlike a WS
  // socket's own bufferedAmount).
  protected pendingWriteBytes = 0;
  protected writeWindowStartedAt = 0;
  // Log at most once per window (not once per dropped chunk) — a sustained
  // flood would otherwise spam a console.warn line, unfiltered by pino's
  // level machinery, at the frequency of every subsequent WS frame for as
  // long as the flood continues. Same rationale applyAttentionTransition
  // documents for suppressing PENDING_ATTENTION churn.
  protected writeDropLogged = false;
  // Set once spawn() learns whether applyHookAdapters actually matched this
  // session's command to a real hook adapter (Claude Code/opencode/codex/agy)
  // — see AppliedHooks.matched's own docstring. Gates Session.tick()'s
  // byte-driven sustained-silence guess: a hook agent's own Stop/
  // session.idle hook (routed through emitHookEvent's "progress"/"done" case
  // into the `agentIdle` signal) is authoritative, so the byte guess — which
  // can't tell a real "went quiet after work" apart from this same agent's
  // own startup splash render — only runs for hookless sessions (plain
  // shells, unrecognized commands). NOTE: matching an adapter is necessary
  // but not sufficient for that authority to actually exist — see
  // `hooksProven` below, latched once the pipeline has delivered a message.
  protected hooksActive = false;
  protected hookEmits: readonly HookMessageKind[] = [];
  // mcode fires no hook for a failed turn, so its quota failures are read off
  // the terminal (mcode-rate-limit.ts). Null for every other agent.
  protected mcodeRateLimit: McodeRateLimitDetector | null = null;
  // Follow-up to #275 (gap #1): `hooksActive` alone means "a command matched
  // an adapter", NOT "this session's hook pipeline has ever actually
  // delivered a message" — those are different claims. Codex in particular
  // requires a one-time interactive `/hooks` trust grant before ANY hook it
  // registers fires at all (see hook-adapters/codex.ts); until that grant
  // exists, `hooksActive` is true but the pipeline is completely silent. A
  // fresh `hooksActive` session with `tick()` gated on `hooksActive` alone
  // would get neither the fast byte-driven guess (disabled because
  // `hooksActive`) NOR the hook's own signal (never arrives). `hooksProven`
  // is a monotonic per-session latch — still useful for other gates — but the
  // silence watchdog no longer requires it: any `hooksActive` session gets
  // the slow HOOK_FALLBACK_SILENCE_MS watchdog regardless of proof status.
  // This avoids the "needs input" cycle after Mullion restarts, where
  // `hooksProven` (in-memory only) is lost and the 10s fast bound fired
  // between every turn while waiting for the hook pipeline to re-prove
  // itself.
  protected hooksProven = false;
  /** The latest turn end was replayed from a file, not delivered by a hook. */
  private turnEndReplayed = false;

  // Issue #1734 — Codex's session rollout file path, as reported by the
  // `SessionStart` hook's `transcript_path` (forwarder-core.mjs's
  // mapCodexSessionStart carries it through the hook protocol). Codex's
  // hook payloads carry NO error, status or usage field at all, and codex
  // does not fire `Stop` for a turn that failed — so a provider rate limit
  // is invisible to every hook, and the rollout file is the only place
  // codex records it (as a machine-readable `codex_error_info`). This path
  // is what lets the backend read that file; see codex-rate-limit.ts.
  //
  // `null` for every non-codex session, and for a codex session whose
  // `SessionStart` hook has not fired yet (or never will — codex skips all
  // command hooks until the user grants `/hooks` trust; see
  // hook-adapters/codex.ts's file header).
  protected codexTranscriptPath: string | null = null;

  // Issue #1734 — the codex home resolved ALONGSIDE the rollout path, at the
  // moment the path was recorded. It is the session's own home (which may
  // differ from the backend's) and it does NOT survive a backend restart on
  // its own — the session's environment is not persisted — so it is stored
  // here and persisted with the path. Without it, a restored session would
  // resolve the BACKEND's home, reject its own stored path, and silently
  // stop being watched.
  protected codexTranscriptHome: string | null = null;

  // Issue #1734 — the codex turn whose rate-limit failure has already been
  // reported for this session. Codex records the failure in the rollout, and
  // the rollout's LAST completed turn keeps saying so until the next turn
  // completes — so without this, every sweep tick would re-report the same
  // failure and restart the rate-limit grace window forever. Keyed by codex's
  // own turn id, so a NEW rate-limited turn is still reported (and restarts
  // the window, which matches the "a fresh rate_limit resets the clock"
  // model task-rate-limit-grace.ts documents).
  protected reportedCodexRateLimitTurnId: string | null = null;
  // #3806 — the same latch for Claude Code's soft-limit transcript line. Both
  // are persisted (#4609), so a restart does not report one turn twice.
  protected reportedClaudeUsageLimitId: string | null = null;

  // Issue #323: state file persistence — tracks whether a state file was
  // successfully read and applied on construction.
  protected stateRestored: boolean = false;
  // Issue #323: whether the session was launched with a different server
  // version (detected by comparing stored launchedAtVersion with current).
  protected staleHooks: boolean = false;
  // Issue #323: the version stored in the state file at construction time.
  protected restoredVersion: string | null = null;
  // Issue #323: debounced, atomic persistence for this session's
  // `<sessionsDir>/<id>.state.json` — see session-state-file.ts. Declared
  // without an initializer and assigned in the constructor body (unlike
  // scrollbackBuffer above, which needs no per-instance arguments): field
  // initializers run before the constructor body, so
  // `this.sessionsDir`/`this.id` would still be undefined at that point.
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
    // Issue #1715 — the scope backend this session's process runs under.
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
    // Issue #1521 — validate BEFORE anything below builds a path from the id
    // (hook token file, state file, ...): a non-digit id must never reach the
    // filesystem. Stricter than the old Number.isNaN guard ("1e3", " 5", "")
    // all passed Number() but are not DB-issued ids.
    assertValidSessionId(opts.id);
    this.id = opts.id;
    this.cwd = opts.cwd;
    this.command = opts.command;
    this.socketPath = opts.socketPath;
    // Issue #676 — clamp at construction too, not just resize() below: the
    // very first attach can be the one that supplies a garbage-tiny size
    // (see MIN_TERMINAL_COLS/ROWS's own doc comment).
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
    // Built here (constructor body), not as a field initializer, so
    // `this.id` above is already assigned — the host object's `sessionId`
    // is captured once (readonly `id` is never reassigned, same posture as
    // every other readonly-id capture in this constructor); `emitEvent` is
    // a deferred closure, same as RedrawNudge's own `resize`/`getSize`
    // callbacks below, so it's safe regardless of ordering. Must exist
    // before readStateFile() below, which drives it directly.
    this.attention = new AttentionTracker({
      sessionId: this.id,
      emitEvent: (kind, payload) => this.emitEvent(kind, payload),
    });
    // Issue #351 — compute hookEmits on every construction (including reattach
    // after server restart) so toInfo() always reflects the adapter that
    // matches this.session.command, not just the one bootstrapMaster() saw at
    // fresh spawn time. Pure lookup (no I/O), same as bootstrapMaster's own
    // applyHookAdapters call.
    this.hookEmits = getAdapterEmits(this.command);
    this.mcodeRateLimit = mcodeRateLimitDetectorFor(this.command);
    // 24 random bytes -> 48 hex chars: same order of magnitude as the
    // MULLION_AUTH_TOKEN guidance elsewhere in this repo
    // (openssl rand -hex 32) — see loadOrCreateHookToken() above for why
    // this is read-or-minted against a per-session file rather than always
    // freshly generated.
    this.hookToken = loadOrCreateHookToken(this.sessionsDir, this.id);
    // Computed once here (rather than re-parsed on every emitEvent() call);
    // the id was already validated at the top of the constructor.
    // Numeric form of `id`, validated once at the constructor's guard above;
    // the event bus stamps it on every event instead of re-parsing `id`.
    const numericId = Number(this.id);
    // Must exist before readStateFile() below, which can emit; `afterEmit` is
    // a deferred closure, so stateFile need not exist yet.
    this.eventBus = new SessionEventBus(this.id, numericId, () => this.stateFile.schedule());

    this.stateFile = new SessionStateFile<StoredStateFields>(
      stateFilePath(this.sessionsDir, this.id),
      () => {
        // Preserve the original launch version when state was restored
        // from a file (restoredVersion) — otherwise the write path would
        // overwrite it with the current APP_VERSION on every write, losing
        // the true session-launch version and making stale-hooks detection
        // unreliable after multiple server restarts.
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

    // Issue #323: read persisted state from disk (e.g. after a server
    // restart the session's dtach master survived but in-memory state was
    // lost). The state file is written by the debounced flush mechanism
    // below on every emitEvent() call.
    this.readStateFile();

    // Issue #323, fix: if the dtach socket doesn't exist yet, this is a
    // brand-new session — nothing lost, nothing to restore. Only a reattach
    // scenario (where the socket already exists from a prior spawn) could
    // have lost state. Skipped for a named pipe (Windows): stat-ing a live
    // pipe opens client connections to it (see unix-socket.ts), and leaving
    // stateRestored to readStateFile() above costs nothing — a brand-new
    // session has no state to keep, so spawn()'s reset to idle is right.
    if (!isPipePath(this.socketPath) && !existsSync(this.socketPath)) {
      this.stateRestored = true;
    }
  }

  // --- State file persistence (issue #323) ---

  /** Read and apply persisted state from disk. Called once at construction.
   * If the file exists and parses correctly, all non-null state fields are
   * applied and stateRestored is set to true. A missing or corrupt file is
   * handled silently — defaults remain at their idle/zero values. */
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
      // Issue #1734 — restore Codex's rollout path from the state file.
      setCodexTranscriptPath: (path) => this.setCodexTranscriptPath(path),
      setCodexTranscriptHome: (home) => this.setCodexTranscriptHome(home),
      setReportedUsageLimits: (codexTurnId, claudeId) => {
        this.reportedCodexRateLimitTurnId = codexTurnId ?? this.reportedCodexRateLimitTurnId;
        this.reportedClaudeUsageLimitId = claudeId ?? this.reportedClaudeUsageLimitId;
      },
      // Issue #1735 — restore who authored the turn in flight.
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
        // spawn()'s re-apply of an unchanged title must not demote a live one.
        if (title === this.lastTitle) return;
        this.lastTitle = title;
        this.lastTitleRestored = true;
      },
    };
  }

  /**
   * H6 — the persisted `*At` timestamps are deliberately not restored (a
   * restored process shouldn't trust a pre-restart clock — same posture as
   * backgroundTasksAt), but the latch STATES are. Without a baseline, a
   * restored non-idle latch has a null `*At`, `isStale(null, ...)` is always
   * false, and the stale sweep could never clear it. Stamp each non-idle
   * latch's `*At` to now (only where still null) so the sweep has something
   * to measure from.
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

    // Issue #1544 — the field-by-field restore (and the termModes /
    // turnEndPingSent steps) is session-state-persistence.ts's
    // applyStoredState(); this caller restores everything, including the
    // persisted attentionKind and termModes, and restores a "waiting" gate
    // verbatim (this runs mid-constructor, before any event subscription).
    applyStoredState(this.storedStateHost(), parsed.state, {
      lapseWaitingGate: false,
      restoreAttentionKind: true,
      restoreTermModes: true,
    });

    if (parsed.state.backgroundPool === true) this.inBackgroundPool = true;
    this.stateRestored = true;
    this.restoredVersion = parsed.launchedAtVersion;
    // Compare stored launchedAtVersion with current APP_VERSION.
    // A change in any segment of the version string indicates a potential
    // hook config change; a plain string comparison is deliberate — semver
    // parsing would be overprecise here since even a build metadata change
    // could mean hook changes.
    this.staleHooks = parsed.launchedAtVersion !== APP_VERSION;
  }

  /** Gather the current state fields into a `StoredStateFields` object. */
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
      // Issue #1735 — the last turn end that meant "the work is done".
      workFinishedAt: this.attention.workFinishedAt,
      // Issue #1735 — who authored the turn in flight; persisted so a
      // resumed session keeps judging its next turn end against the right
      // source.
      turnPromptSource: this.attention.turnPromptSource,
      lastAssistantMessage: this.lastAssistantMessage,
      currentTodo: this.currentTodo,
      backgroundTasks: this.attention.backgroundTasks,
      lastTitle: this.lastTitle,
      reportedCodexRateLimitTurnId: this.reportedCodexRateLimitTurnId,
      reportedClaudeUsageLimitId: this.reportedClaudeUsageLimitId,
      termModes: this.modes.snapshot(),
      // Issue #2271 — see StoredStateFields.ptySize.
      ptySize: { cols: this.cols, rows: this.rows },
      backgroundPool: this.inBackgroundPool,
      // Issue #1734 — Codex's rollout path, so a codex session that survives
      // a Mullion restart keeps being watched for provider rate limits.
      codexTranscriptPath: this.codexTranscriptPath,
      agentTranscriptPath: this._agentTranscriptPath,
      codexTranscriptHome: this.codexTranscriptHome,
      // Issue #3985 — persisted so a draft typed without Enter still cancels a
      // queued rate-limit auto-resume after a Mullion restart.
      lastGenuineUserInputAt: this.lastGenuineUserInputAt,
      // What a restore after a host reboot needs — see StoredStateFields.
      ...restoreStateFields(this._agentSessionId),
    };
  }

  // --- Title-change event coalescing (A1) — see title-change-debouncer.ts ---

  /**
   * Debounce the title_change EVENT — the thing that consumes a ring-buffer
   * slot, gets persisted to `session_events`, and gets broadcast over WS —
   * separately from title-change DETECTION. onData()'s title-change block
   * calls this instead of emitEvent() directly, but still updates
   * `lastTitle`/`lastTitleActivity` and evaluates the #98 working->idle
   * transition synchronously on EVERY raw title, uninterrupted by this
   * debounce: those two concerns must stay decoupled, or attention would
   * silently start lagging title changes by up to
   * TITLE_CHANGE_EVENT_DEBOUNCE_MS, which is exactly the regression this
   * split exists to avoid (see the PR description / A1 finding).
   *
   * Trailing-edge, reset on every new title, mirroring
   * SessionStateFile.schedule()'s shape (session-state-file.ts): a
   * per-session timer plus a ceiling timer armed only on the first pending
   * title, so a session whose TUI
   * NEVER stops retitling (the common case for an actively-working agent)
   * still gets an eventual title_change event rather than none at all.
   * Always emits the LATEST pending title at fire time, not the one that
   * started the window — an intermediate title a user never saw isn't
   * worth a slot in the ring buffer or a DB row.
   */
  protected scheduleTitleChangeEvent(title: string): void {
    this.titleChange.schedule(title);
  }

  /** Fire the pending (possibly coalesced) title_change event, if any, and
   * clear both timers. Safe to call directly (kill()'s flush-on-detach
   * path below, tests) — a no-op when nothing is pending. */
  protected flushTitleChangeEvent(): void {
    this.titleChange.flush();
  }

  protected spawning: Promise<void> | null = null;
  // H5 — set once, by kill(), and never cleared: this Session instance is
  // permanently done after kill() (a later reattach builds a brand-new one).
  // An in-flight spawnInternal() checks it after each await so it can't go
  // on to bootstrap a master or attach a client for a session that was
  // killed/terminated while the spawn was still awaiting.
  protected retired = false;
  // B6 — the raw (un-swallowed) promise from this session's most recent
  // spawn() attempt, kept around after `spawning` itself is nulled out by
  // that attempt's own `.finally()`. `spawning`'s truthiness is only useful
  // WHILE a spawn is in flight; a caller that needs to know whether the
  // attempt actually SUCCEEDED (LocalBackend.spawn, via spawnOutcome()
  // below) needs a reference that survives settlement too. `null` until
  // spawn() has been called at least once on this instance.
  protected lastSpawnAttempt: Promise<void> | null = null;

  /**
   * Spawn (or respawn) this session's dtach attach-client, bootstrapping the
   * underlying dtach master first if it doesn't exist yet. A no-op if a
   * client is already running or a spawn is already in flight — call sites
   * don't need to check `isAlive` first.
   *
   * Deliberately does NOT use `dtach -A` (attach-or-create) for the tracked
   * client: Milestone 1 found empirically that when `-A` creates a session,
   * the process it spawns is *itself* the master (dtach forks the program
   * as its child but does not detach into a separate master), not merely an
   * attach-client. Killing that process — which is exactly what happens on
   * every graceful shutdown/redeploy via killAll() below — killed the
   * program too, defeating the entire point. Master creation (`-n`, which
   * creates and immediately detaches/exits on its own) is therefore always
   * a separate, untracked, fire-and-forget step; only the subsequent
   * attach-only (`-a`) process is ever tracked as this.ptyProcess.
   *
   * B6 — returns a promise reflecting THIS attempt's real outcome (rejects
   * if spawnInternal() rejects), unlike the internal `this.spawning`
   * bookkeeping promise below (which always resolves, even on failure, by
   * design — see its own inline comment). This is deliberately additive,
   * not a behavior change for existing callers: every current call site
   * (PtyManager.getOrCreate, below) already ignored spawn()'s return value
   * back when it was `void`, and nothing about that changes just because
   * the value now exists — `this.spawning`'s own `.catch()` below still
   * unconditionally logs-and-swallows on the same tick this promise is
   * created, so an uncaught rejection here can never surface as an
   * unhandled-rejection warning regardless of whether a caller awaits it.
   * `LocalBackend.spawn` (session-backend.ts) is the one caller that DOES
   * await it, specifically so a genuine first-attempt failure (missing
   * systemd-run/dtach, a vanished cwd, a scope-name collision) can finally
   * propagate to session-lifecycle.ts's existing rollback `catch` block
   * instead of silently returning 201 with a dead session and an
   * unregistered worktree (see this method's git history / issue tracker
   * for the full incident this closes).
   *
   * A second/concurrent call while a spawn is already in flight
   * (`this.spawning` truthy) intentionally still returns the same
   * always-resolves bookkeeping promise, not this attempt's raw outcome —
   * that case isn't a "first attempt," so it keeps today's degenerate
   * "reports success" behavior rather than growing new failure-propagation
   * plumbing for a race outside this fix's stated scope.
   */
  spawn(opts: { reattachOnly?: boolean } = {}): Promise<void> {
    if (this.ptyProcess || this.spawning) return this.spawning ?? Promise.resolve();
    // Issue #323: save restored state so it survives the reset below.
    // When a session is reattached after a restart (stateRestored === true),
    // the restored state should be preserved until hooks catch up, rather
    // than silently lost to idle defaults.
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
    this._agentSessionId = null;
    // Rich statuses — same "fresh session identity" reset as the fields
    // just above. The error latch was cleared with them, above.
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
    // Issue #1735 — and the "the work is done" stamp with it: a fresh
    // identity has done no work yet.
    this.attention.workFinishedAt = null;
    this.agentPromptAt = null;
    this.attention.turnOpen = false;
    this.attention.turnEndHandled = false;
    this.attention.turnEndPingSent = false;
    this.attention.backgroundTasks = [];
    this.attention.backgroundTasksAt = null;
    this.attention.state = INITIAL_ATTENTION_STATE;
    this.attention.clearDeferred();
    // Re-apply restored state if we had it, so the UI sees the known
    // pre-restart state until hooks catch up with fresh data. Differences from
    // readStateFile()'s restore (see session-state-persistence.ts):
    //   - a "waiting" gate is known stale (issue #844 — the hooks.ts socket/
    //     timer it depended on died with the previous process, and this
    //     Session's own pendingGates is empty, so there is no per-gate id to
    //     resolve) and is lapsed in place, emitting `review_gate` and clearing
    //     the "reviewGate" attention badge. This call site is deliberately
    //     AFTER construction/onEvent subscription, unlike readStateFile();
    //   - attentionKind is NOT re-applied: the attention machine has its own
    //     tick-based confirmations that are cleaner to let re-establish;
    //   - termModes are untouched (they persist across a respawn as-is).
    // endedReason/exitCode are session-scoped, not state-restorable.
    if (savedState) {
      applyStoredState(this.storedStateHost(), savedState, {
        lapseWaitingGate: true,
        restoreAttentionKind: false,
        restoreTermModes: false,
      });
    }
    const attempt = this.spawnInternal(opts.reattachOnly === true);
    this.lastSpawnAttempt = attempt;
    // Chained synchronously, in the same tick `attempt` is created — this is
    // what makes returning the raw `attempt` below safe: Node only reports
    // an unhandled rejection if a promise reaches the end of a microtask
    // turn with no handler attached at all, and `.catch()` here attaches
    // one immediately, independent of whether `spawn()`'s own caller ever
    // looks at its return value.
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
    // A10 — probeSocket() (not isSocketLive()) here on purpose. probeSocket's
    // own doc comment is explicit: "unknown" (the 2s probe timeout, or any
    // non-ECONNREFUSED error — EACCES, ENOTSOCK, a plain file at the path)
    // has "no way to positively confirm this case is safe, so callers should
    // treat it the same as 'live'." isSocketLive() collapses "unknown" to
    // `false` for callers that want a simple boolean (its own doc comment
    // says as much) — fine for most, but wrong here: unlinkSync + a fresh
    // bootstrapMaster() below is a DESTRUCTIVE action, and a probe that
    // merely timed out under load (or hit a permissions hiccup) is not
    // evidence the master is actually gone. Treating that as "dead" deletes
    // the only handle to a genuinely running agent process, and the
    // follow-on `systemd-run` then collides with the still-active scope and
    // is rejected — orphaning the original program forever, with nothing
    // left that will ever reattach to it. reclaimSocketPath() in this same
    // module reaches the identical conclusion for the same reason (see its
    // own doc comment) — this call site now matches it instead of being the
    // one place in the codebase that guesses "unknown" means safe to delete.
    // H5 — retired (kill()/terminate() ran) before or during any await below:
    // stop rather than bootstrap a master / attach a client nobody owns.
    if (this.retired) return;
    // Read before the await: a path reported during the probe is not stale.
    const carriedTranscriptPath = this._agentTranscriptPath;
    const probeResult = await probeSocket(this.socketPath);
    if (this.retired) return;
    if (probeResult === "dead") {
      // #3175 — a reattach must never launch: the master died between the
      // caller's liveness check and this probe. Throw before the unlink and
      // bootstrapMaster() below (the route maps it to a 409).
      if (reattachOnly) {
        throw new ReattachOnlyDeadError(this.id);
      }
      // Either this session has never run, or its master died and left a
      // stale socket file behind (dtach doesn't clean these up itself) —
      // either way, `-a` alone would fail, so bootstrap a fresh master.
      removeStaleSocket(this.socketPath);
      // Issue #2268 — a new process: the previous one's conversation file is not
      // its own, and it reports that with its first hook.
      if (this._agentTranscriptPath === carriedTranscriptPath) this._agentTranscriptPath = null;
      await this.bootstrapMaster();
      // The scope bootstrapMaster just created is reaped by terminate()'s
      // stopScope (which awaits this attempt); a plain kill() leaves it
      // detached like any other master, so the session can reattach later.
      if (this.retired) return;
    }
    this.attachClient();
  }

  /**
   * Create the dtach master and exit — no attach, nothing to track.
   *
   * PR 32 (Wave 6) split this into two parts: buildLaunchPlan() (launch-
   * plan.ts) computes everything about WHAT gets launched — the env scrub,
   * shell-integration setup, the five MULLION_* injections, the
   * SSH_AUTH_SOCK injection, agent-guide injection, hook-adapter wiring,
   * skip-permissions handling, and initial-prompt composition — and this
   * method now does only the actual
   * process launch: handing that plan to the scope backend, which decides
   * how to keep it alive. See launch-plan.ts's own doc comments for
   * the full step-by-step reasoning that used to live inline here.
   *
   * Issue #1715 — the launch used to be a `spawnChild("systemd-run", ...)`
   * right here, with the transient-scope argv assembled by buildLaunchPlan()
   * and the failure classification inline below it. All of that now lives in
   * the scope backend (src/services/scope/), which is what makes the spawn
   * path platform-neutral: the PROGRAM (a dtach master) is the same on every
   * platform, and only the supervisor around it differs.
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
    // This launch decides, not an earlier one's state file.
    this.inBackgroundPool = plan.pool === "background";
    if (this.inBackgroundPool) this.stateFile.schedule();

    return this.scope.start({
      id: this.id,
      argv: plan.argv,
      cwd: this.cwd,
      env: plan.env,
      timeoutMs: BOOTSTRAP_MASTER_TIMEOUT_MS,
      // The wording of the backend's own diagnostics — "master bootstrap
      // timed out after ...ms (unit ...)", "master bootstrap failed: cwd
      // does not exist: ...", "master bootstrap exited with code N (unit
      // ...)" — is what this label produces, unchanged from before the seam.
      label: "master bootstrap",
      constraints: plan.constraints,
      pool: plan.pool,
      unpooledCpuQuotaPercent: plan.unpooledCpuQuotaPercent,
    });
  }

  /** Spawn the one attach-only client this process tracks and can safely kill. */
  protected attachClient(): void {
    // H5 — never attach for a retired session (belt-and-braces alongside
    // spawnInternal's own checks: attachClient is the one place a pty
    // actually gets created, so guard it directly too).
    if (this.retired) return;
    // A named-pipe endpoint (Windows) is served by a pty-host master, not a
    // dtach one: attach to it in-process instead of through `dtach -a` —
    // see pty-host-client.ts for why it is not a second pseudo-terminal.
    const ptyProcess: AttachClient = isPipePath(this.socketPath)
      ? attachPtyHost(
          this.socketPath,
          { cols: this.cols, rows: this.rows },
          readPtyHostToken(this.sessionsDir, this.id),
        )
      : this.spawnDtachClient();
    wireAttachClient(this, this.attachWiringPorts(), ptyProcess);
  }

  /** The private parts of this session that `wireAttachClient`
   * (session-attach-client.ts) needs — see AttachWiringPorts there. */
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

  /** The `dtach -a` attach client every platform with dtach uses. */
  protected spawnDtachClient(): AttachClient {
    return pty.spawn(
      "dtach",
      [
        "-a",
        this.socketPath,
        // Never treat any input byte as a detach keystroke — this process
        // detaches by exiting (kill()), not via a magic character passed
        // through from the browser.
        "-E",
        // Don't let dtach intercept Ctrl-Z as a suspend either; pass it
        // through to the program like any other keystroke.
        "-z",
        // On (re)attach, ask the program to redraw via SIGWINCH rather than
        // dtach's default Ctrl-L. This is the one setting Milestone 1 exists
        // to validate empirically against a real TUI (see the plan's Risk 1) —
        // WINCH is what most resize-aware TUI frameworks already listen for,
        // whereas Ctrl-L relies on the program treating that byte specially.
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
        // This dtach client is I/O-proxy-only (it attaches to an
        // already-running shell rather than spawning a new one), so this
        // env has no functional effect on the session's own commands. Kept
        // scrubbed for consistency with bootstrapMaster() above — see
        // session-env.ts.
        env: buildSessionEnv(),
      },
    );
  }

  /**
   * Record a notification event into this session's ring buffer and fan it
   * out to live subscribers (mirrors scrollbackBuffer's own FIFO-eviction
   * shape — see ScrollbackBuffer.push() in scrollback-buffer.ts — and
   * dataListeners' fan-out shape respectively). Only ever called from
   * genuinely byte-driven (or exit-driven) transitions — see onData/onExit
   * below — or from the attention state machine's own time-based
   * confirmations (tick(), via applyAttentionTransition() below) — never
   * from a plain poll, so callers don't need their own dedup: each call
   * site already only calls this when its own tracked state actually
   * changed (advanceAttention()'s transition-guards give tick() the same
   * guarantee onData's other call sites already have).
   */
  protected emitEvent(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void {
    // Issue #323: the bus's afterEmit schedules the debounced state-file
    // write — every state change flows through here (directly or via
    // emitHookEvent), so that is the single funnel point for it.
    this.eventBus.emit(kind, payload);
  }

  // applyAttentionTransition()/clearIfConfirmedKind() moved to the composed
  // AttentionTracker (PR 33b, Wave 6) — see this.attention and
  // attention-tracker.ts's own doc comments (moved verbatim). Call sites
  // below now read `this.attention.applyAttentionTransition(...)`/
  // `this.attention.clearIfConfirmedKind(...)`.

  /** Phase 5 (Track A) — creates a registry entry on SubagentStart. Evicts
   * the oldest FINISHED entry (by endedAt) if the cap is exceeded; a
   * still-running entry is never evicted, so a runaway parent can push the
   * map briefly over MAX_TRACKED_SUBAGENTS rather than losing live state. */
  protected recordSubagentStart(
    agentId: string,
    agentType: string | null,
    now: number,
    transcriptPath?: string,
  ): void {
    // A duplicate/retried start for an already-tracked agentId (real
    // Claude Code agent_ids are unpredictable per-instance hex strings —
    // reuse means redelivery, not a new subagent) is a no-op: overwriting
    // would reset startedAt and discard accumulated fileChanges/
    // toolFailures/eventCount, and would needlessly trigger the eviction
    // check below even though the map wouldn't actually grow (independent
    // review finding, PR #415).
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

  /** Phase 5 (Track A) — closes a registry entry on SubagentStop. A no-op
   * if this session never saw the matching start (e.g. one that began just
   * before this process restarted) — same defensive posture as
   * subagentCount's own clamp-at-0 for the identical race.
   *
   * Returns true for a late stop of an entry already closed as interrupted:
   * it only fills in what the entry lacks, and the caller must leave
   * subagentCount alone (the interrupt already reset it, so a decrement would
   * come off a subagent started since). */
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

  /** #4200 — the parent's turn or session ended under its subagents, so no
   * SubagentStop is coming: close every open entry and reset the count. Not
   * for a normal turn end, which background subagents outlive. */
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

  /** The attach client died on its own. Only a dead master means the program
   * is gone; a client that crashed alone leaves its subagents running. */
  async interruptSubagentsIfProgramGone(): Promise<void> {
    if ((await probeSocket(this.socketPath)) !== "dead") return;
    // A kill() or respawn while probing owns the session's state now.
    if (this.retired || this.ptyProcess) return;
    this.interruptSubagents(Date.now());
  }

  /** Phase 5 (Track A) — attributes one file_change/tool_failure hook to
   * the subagent that caused it, when its agentId matches a tracked entry.
   * Silently a no-op for an unmatched agentId (orphaned by a restart, or an
   * adapter that can't supply identity at all) — this registry is additive
   * only, never a gate on the surrounding hook handling. */
  protected bumpSubagentActivity(agentId: string, kind: "file_change" | "tool_failure"): void {
    const entry = this.subagents.get(agentId);
    if (entry === undefined) return;
    if (kind === "file_change") entry.fileChanges += 1;
    else entry.toolFailures += 1;
    entry.eventCount += 1;
  }

  /**
   * Routes one validated hook message (issue #173's protocol, see
   * hook-protocol.ts) into this session's notification event model (issue
   * #176) — the structured-channel counterpart of the byte-driven
   * emitEvent()/applyAttentionTransition() call sites above. `notification`
   * and `review_gate` (state "waiting") additionally drive the attention
   * state machine via emitAttentionSignalWithExtras() below, so
   * SessionInfo.attention/attentionAt — and everything that reads them
   * (Kanban's "Needs Attention" column, the sidebar's status dot) — react
   * too, not just the event feed. A future/unrecognized kind the protocol
   * layer already accepts verbatim (extensibility) is likewise a no-op here
   * until a later phase teaches this method about it.
   */
  // `now` defaults to Date.now() (identical production behavior) — a
  // parameter purely so tests can drive a settle-window-eligible hook
  // message (permission_request/tool_failure/api_error) and later
  // tick()/drainDeferred() against the SAME synthetic clock, rather than
  // racing this call's own internal Date.now() against a `now` the test
  // captured slightly earlier — see emitAttentionSignalDeferred's own doc
  // comment for the failure this caused
  // (test/services/pty-manager-hook-stale-blocked.test.ts's D4 sweep test,
  // intermittently on a loaded CI runner).
  emitHookEvent(
    message: HookMessage,
    now: number = Date.now(),
    options?: { provesHookPipeline?: boolean },
  ): void {
    // Follow-up to #275 (gap #1): ANY delivered hook message — not just
    // "progress"/"done" — proves this session's hook pipeline genuinely
    // fires, so this latches unconditionally before dispatch, ahead of every
    // handler's own early return. See `hooksProven`'s field doc for why this
    // can't be the ONLY place it latches (Claude Code's own first hook,
    // SessionStart, never reaches this method at all — see markHooksProven).
    //
    // Issue #1734 — `provesHookPipeline: false` opts OUT of that latch, for
    // the one caller whose message is NOT a delivered hook: the codex
    // rate-limit sweep synthesizes a `stop_failure` from the session's
    // rollout file (src/services/codex-rate-limit.ts). That message is
    // Mullion's own reading of a file, not evidence that the hook pipeline
    // fires — and codex's `/hooks` trust gate means "a hook has been
    // delivered" is exactly the signal that keeps an untrusted codex
    // session honest. Latching it from a synthesized message would let a
    // session read as hook-proven with no hook ever delivered to it.
    if (options?.provesHookPipeline !== false) this.hooksProven = true;
    if (message.kind === "progress") {
      const progress = message as ProgressHookMessage;
      if (progress.phase === "done" && progress.source !== "idle_prompt") {
        const replayed = options?.provesHookPipeline === false;
        // #4920 — the first real `Stop` after a replayed turn end, with no new
        // turn in between, is the forwarder's retry of it: treat it as an echo.
        if (!replayed && this.turnEndReplayed && this.attention.turnEndHandled) {
          message = { ...progress, source: "idle_prompt" };
        }
        this.turnEndReplayed = replayed;
      }
    }
    // PR 33a (Wave 6) — was a 24-case switch; now a thin dispatch through
    // HOOK_HANDLERS (hook-handlers.ts), one entry per hook kind, each
    // operating over the narrow SessionHookContext built by
    // buildHookContext() (session-hook-context.ts) rather than a full Session. A kind with no
    // entry (`"browser_action"`, or any future/unrecognized kind — see
    // HOOK_HANDLERS' own doc comment for why a missing key is never an
    // error) is a silent no-op, same as the original switch's
    // `default: return`.
    noteHookForAnswerStart(this, message.kind);
    const handler = HOOK_HANDLERS.get(message.kind);
    if (handler) {
      // The context facade is built once per Session (lazily) rather than
      // ~60 accessor closures per message; the only per-call input it needs
      // is `now`, passed through hookNow (saved/restored so a handler that
      // re-enters emitHookEvent can't clobber the outer call's clock).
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

  /**
   * Issue #1734 — records Codex's session rollout file path, as reported by
   * the `SessionStart` hook's `transcript_path`.
   *
   * Idempotent, like markHooksProven above: codex's `SessionStart` fires
   * once per session, and re-reporting the same path is a no-op.
   */
  setCodexTranscriptPath(path: string): void {
    // A DIFFERENT path means a different codex process: the agent was
    // restarted inside the same PTY, possibly under a different
    // CODEX_HOME. Keeping the old home would reject the new path — the
    // session would silently stop being watched — so the home is
    // re-resolved whenever the path changes.
    if (this.codexTranscriptPath !== null && this.codexTranscriptPath !== path) {
      this.codexTranscriptHome = null;
    }
    this.codexTranscriptPath = path;
    // The home is resolved ONCE, here, and kept beside the path. The
    // session's own environment is the only thing that can make it differ
    // from the backend's, and that environment does not survive a backend
    // restart — so re-deriving it later would resolve the backend's home
    // instead, reject this session's own stored path, and silently stop
    // watching it.
    //
    // A RESTORE passes the persisted home in separately (see
    // setCodexTranscriptHome) and it wins over the one resolved here.
    if (this.codexTranscriptHome === null) {
      this.codexTranscriptHome = this.resolveCodexHome();
    }
  }

  /**
   * Issue #1734 — the codex home resolved ALONGSIDE the rollout path.
   *
   * Set by the state-file restore, where the home is the one the session's
   * codex actually ran under — which the session's own (unpersisted)
   * environment could no longer tell us after a restart.
   */
  setCodexTranscriptHome(home: string): void {
    this.codexTranscriptHome = home;
  }

  /** Issue #3996 — the subagents as a client may see them (no transcript path). */
  publicSubagents() {
    return Array.from(this.subagents.values(), publicSubagent);
  }

  /** Issue #3996 — see SubagentTranscriptSession. */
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
   * Issue #1734 — the codex home this SESSION's own agent runs under.
   *
   * The session's own environment wins over the backend's, because a session
   * may be spawned with a custom env: a codex session whose shell exports a
   * different `CODEX_HOME` writes its rollout under THAT home, so the
   * backend's own `CODEX_HOME` would be the wrong root to look for it in.
   * The backend's environment is the fallback, and `~/.codex` the fallback
   * to that — the same rule as `resolveCodexHome()` in
   * hook-adapters/codex.ts, except that the session's own env is consulted
   * first.
   *
   * Once a rollout path has been recorded, the home resolved ALONGSIDE it
   * wins: that is the home the session's codex actually ran under, and it
   * is persisted with the path (see the state file's own fields) so a
   * backend restart cannot lose it.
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
   * Resolves a pending promote request (issue #271) — called from
   * PtyManager.resolvePromote, itself called from hooks.ts's
   * app.resolvePendingPromote once POST /api/sessions/:id/promote or
   * .../promote/decline delivers a real decision. Same "not driven by
   * another incoming hook message" reasoning as resolveGate above: the
   * `promote_to_worktree` MCP tool call this unblocks prints its own result
   * and returns, it never sends a follow-up `promote_request` line. Follow-up
   * to #275 (gap #3): force-clears the attention state machine the same way
   * resolveGate does now, for the same reason — see that method's doc
   * comment.
   */
  resolvePromote(decision: "accepted" | "declined"): void {
    this.promoteState = decision;
    this.promoteSummary = null;
    this.promoteSuggestedBaseRef = null;
    this.promoteAt = null;
    this.emitEvent("promote_request", { state: decision });
    this.attention.clearIfConfirmedKind("promoteRequest");
  }

  // emitAttentionSignalWithExtras()/setBackgroundTasks()/
  // resolveDeferredTurnEnd() moved to the composed AttentionTracker (PR 33b,
  // Wave 6) — see this.attention and attention-tracker.ts's own doc
  // comments (moved verbatim, including the `emitAttentionSignalWithExtras`
  // "deliberately does NOT go through applyAttentionTransition()" rationale
  // and the `resolveDeferredTurnEnd` three-guard ordering). Call sites below
  // now read `this.attention.emitAttentionSignalWithExtras(...)` etc.

  /**
   * The attention state machine's time-based half (issue #171/#98) — called
   * periodically by PtyManager's own evaluator interval (see
   * ATTENTION_EVAL_INTERVAL_MS), never from onData. Two independent checks:
   *
   * 1. Promote a still-PENDING_ATTENTION signal to ATTENTION once it's gone
   *    uncontradicted long enough (advanceAttention's "tick" input) — the
   *    ONLY way a nonzero-threshold signal (bell/notification) ever
   *    confirms when the program stays genuinely silent afterward; nothing
   *    byte-driven would ever re-check it.
   * 2. The #98 "sustained silence after work" signal: a session that had a
   *    real, sustained activity streak (same `sustained` computation
   *    toInfo() uses) and has since gone quiet for at least SUSTAINED_SILENCE_MS
   *    (or HOOK_FALLBACK_SILENCE_MS — see below) raises a zero-threshold
   *    "silence" candidate. Gated to `attentionState.state === "idle"` — if a
   *    signal is already pending or confirmed, that already covers
   *    "something's up", and (2) running AFTER (1) in the same tick() call
   *    means this reads already-updated state rather than racing it.
   *    The required silence duration depends on `this.hooksActive`: a
   *    session whose command matched a real hook adapter (Claude Code/
   *    opencode/codex/agy) normally gets its "turn is over" signal
   *    authoritatively from that agent's own Stop/session.idle hook (routed
   *    to the `agentIdle` signal by emitHookEvent's "progress"/"done" case)
   *    — the byte guess here can't tell a real "went quiet after work" apart
   *    from the SAME agent's own multi-chunk startup splash render on a
   *    brand-new, never-touched terminal, which is indistinguishable in
   *    bytes alone at SUSTAINED_SILENCE_MS's short timescale. So a
   *    `hooksActive` session raises this signal only after the much longer
   *    HOOK_FALLBACK_SILENCE_MS — a bound no legitimate startup render comes
   *    close to — as a safety net for a hook pipeline that died or wedged
   *    (killed agent process, crashed forwarder, socket that never
   *    connected) rather than genuinely finishing quietly. Hookless sessions
   *    (plain shells, unrecognized commands) have no authoritative signal at
   *    all, so they always use the short SUSTAINED_SILENCE_MS bound. Any
   *    `hooksActive` session — proven or not — uses the 60s watchdog. The
   *    prior `hooksProven` gate (gap #1) caused a "needs input" cycle when
   *    Mullion restarted and `hooksProven` (in-memory only) was lost: the 10s
   *    fast bound fired repeatedly between turns while waiting for the hook
   *    pipeline to re-prove itself. A matched-but-never-proven session that
   *    truly stays silent for 60s (dead hook pipeline) still gets the signal
   *    — just without the 10s false-alarm tempo that made it feel permanently
   *    stuck.
   *
   * `now` is a parameter (defaulting to Date.now()) rather than read
   * unconditionally inside, purely so tests can call this directly with a
   * synthetic clock instead of needing fake real timers — see
   * test/services/pty-manager-activity.test.ts.
   *
   * Issue #1228: a hookless session's silence signal (the only kind that
   * ever needed one — a `hooksActive` session already gets a richer
   * hook-derived context line from the frontend's own sessionContextMap,
   * see eventDescriptions.ts) is attached its own last real scrollback
   * line as `context` here, at the exact moment the signal fires — see
   * silenceContextFromScrollback()'s own doc comment for why this is the
   * one and only read site rather than a host callback threaded through
   * applyAttentionTransition unconditionally.
   */
  tick(now: number = Date.now()): void {
    this.attention.applyAttentionTransition(
      advanceAttention(this.attention.state, { type: "tick", now }),
    );
    // Settle-window flush (see attention-tracker.ts's ATTENTION_SETTLE_MS) —
    // piggy-backs on this same tick rather than a second timer, same
    // reasoning as the "tick" input just above.
    this.attention.drainDeferred(now);

    const hadSustainedStreak = this.hasSustainedStreak();
    const requiredSilenceMs = this.hooksActive ? HOOK_FALLBACK_SILENCE_MS : SUSTAINED_SILENCE_MS;
    const silentLongEnough =
      this.lastActivityAt !== null && now - this.lastActivityAt >= requiredSilenceMs;

    // Issue #4197 — a running tool call can be silent for minutes: that is
    // work, not a dead hook pipeline. So can a background task. Nor does silence
    // after a reported turn end mean anything: the agent is done. Only a CLI
    // that reports turn starts (agy does not) can end that state.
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
   * Issue #1228 — the last real (non-blank) line in this session's recent
   * scrollback, collapsed and truncated for display, or null if there's
   * nothing usable. Only ever called from tick()'s silence branch above,
   * and only for a hookless, non-alt-screen session:
   *
   * - `!this.hooksActive` — a hook-confirmed agent session already has a
   *   richer, hook-derived context (todo/file-change/diff — see
   *   eventDescriptions.ts's sessionContextMap on the frontend) for
   *   exactly the sessions this would otherwise duplicate or override;
   *   restricting to hookless sessions means the two mechanisms never
   *   compete for the same row.
   * - `!this.inAltScreen` — an alt-screen TUI's own redraw is not a
   *   meaningful "last line"; attaching it would make the row worse, not
   *   better, for precisely the sessions most likely to be mid-redraw
   *   right before falling silent. This alone is only a signal-time check,
   *   though, not scan-time provenance — getScrollbackTail() reads raw
   *   bytes regardless of the CURRENT screen mode, so without the
   *   `altScreenExitedAtBytes` watermark below, a session that exits
   *   alt-screen and then produces genuinely zero further output could
   *   still surface a stale alt-screen redraw fragment (issue #1296).
   */
  protected silenceContextFromScrollback(): string | null {
    // Issue #1296 — exclude every byte written at or before the last
    // alt-screen exit, using the two monotonic totalBytesEverPushed()
    // readings (never decremented by eviction, unlike totalBufferedBytes())
    // rather than any index into the current ring, which eviction would
    // silently invalidate. `sinceAltExit <= 0` when nothing has been
    // written since the watermark was set (or none was ever set) — that
    // one boundary also degrades correctly to "no context" rather than
    // treating it as reading everything, since an ordinary hookless
    // session's own silence is always the FIRST thing to fire this method,
    // never zero.
    const sinceAltExit = this.scrollbackBuffer.totalBytesEverPushed() - this.altScreenExitedAtBytes;
    if (sinceAltExit <= 0) return null;
    const scanBytes = Math.min(SILENCE_SCAN_TAIL_BYTES, sinceAltExit);
    const tail = this.getScrollbackTail(scanBytes);
    // Only the byte CAP (scanBytes) can leave a partial leading line — a cut
    // at the alt-screen watermark (issue #1303: now the escape sequence's
    // own end offset, not necessarily a whole-chunk boundary) is treated as
    // NOT truncated on purpose: it lands at the start of whatever the
    // program writes right after leaving alt-screen, which even in the rare
    // case that isn't a fresh line is still the most meaningful thing this
    // method can surface — worth the occasional fragment rather than letting
    // lastMeaningfulLine's `truncated` handling discard the first, often
    // only, post-TUI line outright. `available`
    // is how much of the post-watermark range is still actually buffered
    // (eviction may have dropped some of it) — comparing against THAT,
    // not the ring's full totalBufferedBytes(), is what keeps this
    // equivalent to #1228's original formula whenever no alt-screen was
    // ever entered (altScreenExitedAtBytes stays 0, so
    // sinceAltExit === totalBytesEverPushed() and available === totalBufferedBytes()).
    const available = Math.min(this.scrollbackBuffer.totalBufferedBytes(), sinceAltExit);
    const truncated = available > tail.length;
    const line = lastMeaningfulLine(tail.toString("utf8"), { truncated });
    return line ? collapseAndTruncate(line, SILENCE_CONTEXT_MAX_CHARS) : null;
  }

  /**
   * Perf audit finding B8(1) — the LAST `maxBytes` of buffered output, no
   * mode preamble (unlike getScrollback() above, this isn't replayed to a
   * reattaching terminal — it only ever feeds a text scan, e.g.
   * dev-server-detect.ts's banner regex, where alt-screen/mouse-tracking
   * escape sequences are irrelevant noise). Delegates to
   * ScrollbackBuffer.tail() — see that method's own doc comment for the
   * O(chunks needed to reach maxBytes) walk and the maxBytes-trim step.
   */
  getScrollbackTail(maxBytes: number): Buffer {
    return this.scrollbackBuffer.tail(maxBytes);
  }

  /** The output produced after `offset` (a prior `outputOffset` reading) that
   * the scrollback ring still holds — the newest bytes of it if the ring
   * evicted part of the gap. Used by sessions.wait_for_output to cover the prompt → wait gap. */
  getOutputSince(offset: number): Buffer {
    const produced = this.outputOffset - offset;
    if (produced <= 0) return Buffer.alloc(0);
    return this.scrollbackBuffer.tail(
      Math.min(produced, this.scrollbackBuffer.totalBufferedBytes()),
    );
  }

  /** The backpressure-windowed PTY write shared by write() and writeAgentInput(). */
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

  /** write()'s human-input bookkeeping (split out so writeAgentInput can skip it). */
  protected noteUserInput(data: string): void {
    // Follow-up to #275 (gap #3): a genuine human keystroke (or a paste, or a
    // decline like Ctrl-C) is the authoritative "the user actually acted"
    // signal an OUTPUT_IMMUNE_KINDS-confirmed flag (hookNotification/
    // reviewGate/promoteRequest) needs to clear — see isGenuineUserInput's
    // doc comment for why this is filtered separately from, and more
    // strictly than, lastUserInputAt above. A no-op for every other
    // confirmedKind and for idle/pending states (advanceAttention's
    // "userInput" cases).
    //
    if (isGenuineUserInput(data)) {
      this.lastGenuineUserInputAt = Date.now();
      if (isSubmitInput(data)) this.lastSubmitAt = this.lastGenuineUserInputAt;
      // Issue #4197 — an Escape/Ctrl-C that interrupts a tool may fire no
      // end hook.
      const toolWasInFlight = this.toolInFlight !== null;
      this.toolInFlight = null;
      // An interrupted turn fires no turn-end hook either. Any other key
      // leaves the turn open: typing to a working agent does not stop it.
      if (isInterruptKey(data)) this.attention.turnOpen = false;
      this.stateFile.schedule();
      // EXCEPT the attention-clearing itself while gateState === "waiting"
      // (concurrent-gates investigation, live session 566 on branchDAM): a
      // genuine keystroke here is only "authoritative" for THIS gate if
      // it's actually answering the prompt Mullion is holding. When
      // Codex/Claude Code fire a second concurrent PermissionRequest,
      // hooks.ts's single-gate-per-session bookkeeping lets the second one
      // fall through to the agent's own native prompt while this one stays
      // parked — a keystroke answering that fallen-through prompt is
      // genuine user input, but it answers a DIFFERENT tool call, so it
      // must not silently clear the pointer to a gate Mullion is still
      // waiting on a real decision for. That gate's badge (and the "Action
      // Required" title) may only clear via resolveGate() — a real
      // approve/deny, a timeout, a lapse, or the stale sweep — never via a
      // stray keystroke.
      //
      // Hermes review, PR #910 — ALSO requires confirmedKind ===
      // "reviewGate", not just gateState === "waiting": those two are set
      // together when a gate first raises the badge, but a LATER, more
      // authoritative immune kind (e.g. promoteRequest) can supersede
      // confirmedKind via moreAuthoritativeKind while gateState stays
      // "waiting" underneath it (the gate itself hasn't resolved, it's
      // just no longer what's confirmed). Without this, a keystroke
      // genuinely answering that NEWER prompt would be wrongly blocked
      // from clearing its own badge just because an unrelated gate is
      // still pending somewhere in the background. Every OTHER side effect
      // of a genuine keystroke below (lastTurnEndedAt, backgroundTasks,
      // errorState) is unrelated to either and still applies
      // unconditionally.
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
   * Clears the latches describing the PREVIOUS turn, because a new one is
   * starting (a genuine human keystroke via noteUserInput, or an agent's
   * prompt via beginAgentTurn). Returns whether anything changed.
   * `submitted` is false for a draft keystroke, which leaves the background
   * tasks running and so still listed.
   */
  protected clearTurnLatches(submitted = true): boolean {
    // Rich statuses — a new turn means the last finished one is superseded;
    // clear the `finished` latch so the next poll doesn't keep reporting a
    // turn that's no longer the current one. See SessionInfo.lastTurnEndedAt's
    // doc comment.
    let changed = this.attention.lastTurnEndedAt !== null;
    this.attention.lastTurnEndedAt = null;
    // Issue #3970 — the previous turn's final message must not read as the new
    // turn's answer (sessions.wait returns it on a done match).
    if (this.lastAssistantMessage !== null) changed = true;
    this.lastAssistantMessage = null;
    // Issue #1735 — the "the work is done" stamp belongs to the PREVIOUS
    // turn, exactly like `lastTurnEndedAt` above. Leaving it behind would
    // keep the reconciler's worker->review gate open during the NEW turn —
    // the same premature advance this signal exists to prevent, reached by
    // the other door.
    if (this.attention.workFinishedAt !== null) changed = true;
    this.attention.workFinishedAt = null;
    this.attention.turnEndPingSent = false;
    // Issue #428 — same reasoning as turn_start's own clear: the backgroundTasks
    // snapshot belongs to the finished turn, so it's stale too.
    if (submitted && this.attention.backgroundTasks.length > 0) {
      changed = true;
      this.attention.backgroundTasks = [];
      this.attention.backgroundTasksAt = null;
    }
    // Follow-up to fix: status-clearing-semantics — typing into a session
    // showing a stale error IS the retry; it is as authoritative an
    // "unblocking action" as the agent's own recovery (the progress case
    // already treats forward progress this way). This used to be
    // markViewed()'s job (cleared on a mere glance, no action required) —
    // now that markViewed() is gone, a real keystroke (or a parent's prompt)
    // is the replacement unblocking signal. Without this, a hookless or
    // crashed agent would leave errorState clearable only by the TTL sweep
    // (clearStaleErrorIfOlderThan).
    if (this.error.errorState !== "idle") {
      this.clearError();
      changed = true;
    }
    return changed;
  }

  /**
   * Rich statuses — the TTL backstop for `errorState` (issue: transient
   * status clearing). Nothing clears `errorState` on a mere glance (a
   * deliberate choice — a stale error survives a tab switch/reconnect same
   * as every other attention-worthy status; see write()'s genuine-user-input
   * clear just above): it's cleared by the next progress/turn_start hook, a
   * genuine keystroke (write() above), a respawn, or the session dying, but
   * a session whose resolving hook never fires (a crashed adapter, a dropped
   * socket message) would otherwise show a stale error forever. Called from
   * the existing 30s reconciler alongside reconcileExitedSessions — see
   * src/plugins/pty.ts. Returns whether it actually cleared anything, so the
   * caller can log only real transitions.
   */
  clearStaleErrorIfOlderThan(maxAgeMs: number, now: number): boolean {
    if (this.error.errorState === "idle" || this.error.errorAt === null) return false;
    if (now - this.error.errorAt < maxAgeMs) return false;
    this.clearError();
    this.emitEvent("status_change", { reason: "stale_error_cleared" });
    return true;
  }

  /** The blocked/busy latches the stale sweep walks, in sweep order. */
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
        // M4 — also resolves every pending gate as lapsed (the live map is the
        // source of truth for resolveGate()/pendingGateIds()); see
        // GateRegistry.clearStale().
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
      // Issue #428 — same busy tier as compactState/subagentCount: genuinely
      // outstanding background work is ongoing work, not evidence something
      // silently failed. The silence requirement catches a still-running
      // SUBAGENT but NOT a running background Bash/MCP task that produces no
      // PTY output — which is why this deliberately does NOT call
      // resolveDeferredTurnEnd() (Hermes review, PR #453): clearing the list is
      // a "give up tracking it" backstop, NOT a confirmed drain, so it must
      // not assert "the work is done" via a possibly-wrong `agentIdle` ping.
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
   * Issue #320 — the blocked/busy staleness backstop. Sweeps every
   * blocked/busy latch (permissionState, planState, gateState, promoteState,
   * elicitationState, compactState, subagentCount, toolInFlight) and degrades any that
   * have been non-idle for longer than its own TTL without intervening PTY
   * activity. blockedMaxAgeMs applies to the blocked latches (permission/
   * plan/gate/promote/elicitation) — the agent is waiting on a human
   * decision, so a short backstop is right. busyMaxAgeMs applies to the busy
   * latches (compact/subagent/tool in flight) instead — separate and longer-default (issue
   * #320 follow-up), since a genuinely long compaction, subagent run or tool call is
   * ongoing work, not evidence something silently failed, and shouldn't be
   * degraded out from under a still-busy session just because it outran the
   * much shorter blocked-state TTL. A latch is only cleared when the agent
   * has been SILENT since before it was set, or the only intervening
   * activity landed within BLOCKED_STALE_GRACE_MS of the latch timestamp
   * (the dialog render that follows the hook firing, not genuine new work).
   * Returns true if anything was cleared.
   */
  clearStaleBlockedIfOlderThan(
    blockedMaxAgeMs: number,
    busyMaxAgeMs: number,
    now: number,
  ): boolean {
    // Fix: sticky needs_input (D4) — each stale latch also clears its OWN
    // attention-machine kind via clearIfConfirmedKind(). Staleness has already
    // established that latch is dead (past the TTL AND the session silent
    // since), so clearing the confirmed attention flag it owns at the same
    // moment is safe by construction — the generic net that catches ANY
    // orphaned confirmedKind for a session nobody ever returns to.
    // `hookNotification` (the generic immune kind) has no owning latch and is
    // deliberately left alone here: it clears via a genuine keystroke, a
    // resolved decision (notification_resolved), or `turn_start`'s
    // ctx.clearAttention() — authoritative "the human responded" signals, not
    // a TTL guess (Hermes review, PR #675).
    //
    // Table order is the original block order and each entry is evaluated
    // lazily — see stale-latch-sweep.ts. The "blocked" tier is a human
    // decision pending (short backstop); "busy" is ongoing work (longer).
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

    // Phase 5 (Track A) — deliberately INDEPENDENT of the subagentCount
    // block above, checking each open entry against its own `startedAt`
    // rather than the aggregate `subagentCountAt`. An orphaned or duplicate
    // "finished" event (no matching start, or two stops for one start —
    // both already handled defensively by the clamp-at-0 in the "subagent"
    // hook case) can clamp `subagentCount` to 0 while a DIFFERENT,
    // genuinely-still-running subagent's registry entry stays open. Gating
    // this finalization on `subagentCount > 0` would leave that entry stuck
    // "running" forever the moment the count and the registry desync that
    // way (independent review finding, PR #415) — subagentCount being 0
    // must not be read as "nothing is running," since the registry is the
    // more precise of the two once they disagree.
    let staleSubagentsCleared = false;
    for (const info of this.subagents.values()) {
      if (info.endedAt === null && isStale(info.startedAt, busyMaxAgeMs)) {
        // No summary, distinguishing a stale clear from a genuine
        // SubagentStop (which may carry one).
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
    // Issue #676 — floor every resize, not just the initial spawn size (the
    // constructor does the same clamp): see MIN_TERMINAL_COLS/ROWS's own
    // doc comment for why a too-small value here can silently kill the
    // running program.
    const clamped = clampTerminalSize(cols, rows);
    this.cols = clamped.cols;
    this.rows = clamped.rows;
    // Resizing the pty our dtach attach-client lives in delivers SIGWINCH to
    // it, which dtach forwards into the session — the same mechanism a real
    // resized SSH terminal would trigger. No special-casing needed here.
    //
    // Deliberately does NOT cancel a pending redraw-nudge cycle (unlike
    // kill()/onExit below). It's tempting to think a real resize already
    // forces its own repaint, making a pending synthetic dip/restore
    // redundant — but the frontend's resize on attaching alone
    // (terminal-pane/mountSizing.ts) has no delta guard and fires even
    // when the size is unchanged, which lands here as a same-size resize().
    // A same-size resize is a kernel-level TIOCSWINSZ no-op (no SIGWINCH) —
    // see redraw-nudge.ts's own header comment. If this cancelled the
    // pending nudge, the nudge (the only thing that would force a repaint)
    // would never run, reintroducing the exact blank-screen-on-reconnect
    // bug it exists to fix. So any pending nudge must run to completion
    // regardless of what resize() does in the meantime — its restore stage
    // reads this.cols/this.rows live (via RedrawNudgeHost.getSize()), so it
    // still lands at the right size either way.
    this.resizeAttachClient(clamped.cols, clamped.rows);
    // Issue #2271 — keep the persisted size current (debounced).
    this.stateFile.schedule();
  }

  /**
   * The only way to resize the attach client. node-pty closes the pty's fd
   * before it emits "exit", and its resize() throws EBADF in that gap. Both
   * callers run in event handlers (a WebSocket message, a nudge timer), where
   * a throw is an uncaught exception that ends the server.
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

  /** Kill our attach-client only. The dtach master and the program it's running survive. */
  kill(): void {
    // H5 — mark this instance permanently retired FIRST, so an in-flight
    // spawnInternal() (awaiting probeSocket/bootstrapMaster) sees it as soon
    // as it resumes and doesn't attach a client to a killed session.
    this.retired = true;
    // A8 (state-file lifecycle, two bugs/one fix): this must be the very
    // first thing kill() does, before anything else runs.
    //
    // Bug 1 — lost on restart. Both of SessionStateFile's write and ceiling
    // timers are `.unref()`'d (see SessionStateFile.schedule() in
    // session-state-file.ts), specifically so a pending debounced write
    // can't keep the process alive on its own. That's correct for normal
    // operation, but it means a `systemctl --user restart` drains the event
    // loop before either timer ever fires — silently dropping the last
    // <=5s (<=30s at the ceiling) of
    // permissionState/gateState/promoteState/lastTurnEndedAt. Every
    // shutdown path (PtyManager.killAll() on graceful shutdown,
    // session-reconciler.ts, and terminate() below) routes through this
    // method, so flushing synchronously here — instead of trusting the
    // debounce timer to get there first — is what makes a restart capture
    // the true last-known state.
    //
    // Bug 2 — resurrected on delete. SessionStateFile.disable() must be
    // called BEFORE flush(), not after: a few lines down, ptyProcess?.kill()
    // triggers node-pty's onExit, which calls
    // emitEvent("status_change") -> this.stateFile.schedule() — re-arming a
    // brand-new timer *after* this method's own flush already ran. Left
    // unguarded, that timer would fire after terminate()'s
    // unlinkSync(stateFilePath(...)) below, resurrecting a `<id>.state.json`
    // for a session that no longer exists, and pinning this already-unmapped
    // Session (with up to 1 MiB of scrollback) alive until it fires. Since
    // kill() is only ever reached via PtyManager.kill(id) — which always
    // deletes this Session from the `sessions` map in the same call — this
    // instance is permanently done afterward: a later reattach always
    // constructs a brand-new Session (see getOrCreate), so disabling writes
    // here for good can never suppress a legitimate future write.
    this.stateFile.disable();
    this.stateFile.flush();
    // A1: flush (not drop) any still-pending, debounced title_change event
    // for the same two reasons this.stateFile.flush() above flushes rather
    // than waits — (1) this Session instance is permanently retired by this call
    // (see this method's own doc comment: a later reattach always builds a
    // brand-new Session), so a `.unref()`'d timer left dangling on it would
    // either never fire (process exit drains it) or, worse, fire LATE
    // against an abandoned instance whose emitEvent() still reaches the
    // manager-level fan-out (session.onEvent() in getOrCreate() is
    // subscribed once, for life — see its own doc comment) — a stale
    // title_change racing a brand-new Session's own fresh ones on the same
    // numeric session id; (2) the pending title is real, observed state
    // (not synthetic), so — same posture as the state file — it's worth
    // capturing rather than silently discarding on every ordinary detach.
    // Not a new pattern for kill(): a few lines down, ptyProcess?.kill()
    // already triggers node-pty's onExit -> emitEvent("status_change",
    // {reason: "exited"}) synchronously during teardown, same as this call
    // does for title_change. Running this flush BEFORE that means any
    // flushed title_change lands strictly before the exited status_change
    // in event order, matching what actually happened chronologically.
    this.flushTitleChangeEvent();
    // See redraw-nudge.ts's RedrawNudge.cancel() doc comment: without this,
    // a pending nudge timer would survive this kill and fire against
    // whatever NEW attach-client a later respawn of this same Session
    // creates. Covers every higher-level teardown path transitively —
    // PtyManager.killAll() and session-reconciler.ts both route through
    // PtyManager.kill() -> Session.kill(), as does terminate() before its
    // own stopScope() call.
    this.redrawNudge.cancel();
    this.ptyProcess?.kill();
    this.ptyProcess = null;
    // Unlike inAltScreen/mouseTracking (which deliberately persist across a
    // respawn — they track true, ongoing screen/mouse state), detectCarry is
    // just a byte-stream artifact of wherever the old attach-client's last
    // chunk happened to end. It carries no meaning once that stream is gone,
    // so clear it rather than risk it being misread as a prefix of the new
    // attach-client's first chunk.
    this.modes.clearDetectCarry();
    // B8(3) — this Session instance is permanently done after this kill()
    // call (see this method's own doc comment above), so the per-session
    // git-ignore memoization cache has nothing left to serve; drop it
    // explicitly rather than leaving it to whatever later GC pass reclaims
    // this whole Session, same "don't leave per-lifetime state dangling"
    // posture as detectCarry/cwdDetectCarry below.
    this.gitIgnoreDirCache.clear();
    // Same reasoning as detectCarry just above — a byte-stream artifact of
    // the old attach-client, not meaningful once that stream is gone. Note
    // `_liveCwd` itself is NOT cleared here: it tracks true, ongoing shell
    // state (same posture as inAltScreen/mouseTracking) that survives a
    // respawn/reattach to the same dtach session.
    this.modes.clearCwdDetectCarry();
  }

  /**
   * Ends the turn an agent prompt started, because the turn was CANCELLED
   * (sessions.interrupt) rather than finished: a cancelled turn fires no
   * turn-end hook, so without this it stays presumed in flight until
   * AGENT_TURN_IN_FLIGHT_MAX_MS. Also drops the output streak the cancelled
   * turn built up, so the session stops reading as working off its last bytes.
   */
  endAgentTurn(): void {
    this.agentPromptAt = null;
    this.attention.turnOpen = false;
    // The cancelled turn's tool call reports no end either.
    this.toolInFlight = null;
    this.stateFile.schedule();
    // Re-anchor rather than null: a null start with lastActivityAt still set would never
    // re-arm while output keeps arriving inside STREAK_GAP_MS (onData only starts a streak after a gap).
    this.activityStreakStart = Date.now();
  }

  /** Whether the current activity streak has spanned at least SUSTAIN_MS (see onData's streak tracking). */
  protected hasSustainedStreak(): boolean {
    return (
      this.activityStreakStart !== null &&
      this.lastActivityAt !== null &&
      this.lastActivityAt - this.activityStreakStart >= SUSTAIN_MS
    );
  }

  /** Total PTY output bytes ever produced — a monotonic watermark (it keeps
   * counting through scrollback eviction). Pair with getOutputSince(). */
  get outputOffset(): number {
    return this.scrollbackBuffer.totalBytesEverPushed();
  }

  /** Public accessor for `eventSeq` — the highest seq this session has ever
   * emitted, i.e. the head of its event log. Neither this nor `seenSeq`
   * below is persisted (not part of `StoredStateFields`), so both reset to
   * 0 whenever this process restarts and reconstructs the `Session` — issue
   * #1427's "cursors" frame (services/session-events.ts) relies on that reset being
   * visible so a client can tell "the server restarted, my seq is stale"
   * apart from "I've simply seen further than the server has replayed". */
  get eventSeqHead(): number {
    return this.eventBus.head;
  }

  /**
   * Resolves ONE specific pending gate, by id (issue: correlate concurrent
   * permission gates — replaces the older single-scalar-gate version of
   * this method) — called from PtyManager.resolveGate, itself called from
   * hooks.ts once a real decision exists (either POST
   * /api/sessions/:id/review-gate, or hooks.ts's own server-side gate
   * timeout). Deliberately NOT driven by another incoming hook message: the
   * forwarder that receives this decision prints it straight to the
   * agent's stdout and exits — it never sends a follow-up `review_gate`
   * line of its own — so this is the one place a gate transitions out of
   * "waiting". Unknown/already-resolved `gateId` is a silent no-op — same
   * "duplicate/late resolution is harmless" posture PtyManager.resolveGate
   * (and resolvePromote) already document for an unknown session id, now
   * scoped one level deeper to the gate itself.
   *
   * Emits a `review_gate` event carrying the resolved state, the gateId,
   * and the ORIGINAL prompt (so the timeline/event feed can show which
   * gate resolved, not just that "a" gate did — needed now that more than
   * one can be waiting at once) plus `reason` for a denial.
   *
   * The derived scalar summary and the attention badge only update to
   * reflect a FULLY resolved session: if another gate is still waiting
   * after this one resolves, `gateState` stays `"waiting"` (now
   * representing the oldest still-pending gate) and the `reviewGate`
   * attention badge is left untouched — resolving gate A must never clear
   * the pointer to gate B, the write-side half of the same invariant
   * PR 2's `Session.write()` guard protects from the keystroke-clearing
   * angle. Only once `pendingGates` is empty does this force-clear the
   * attention state machine via clearIfConfirmedKind (follow-up to #275
   * gap #3: a confirmed `reviewGate` is output-immune, so a decision made
   * through this web-UI path — no terminal keystroke involved — needs an
   * explicit clear here) and reset the scalar summary to the terminal
   * decision.
   *
   * `decision` also accepts `"lapsed"` (issue #264/#840/#844) — the
   * server-generated "nobody ever answered" outcome, distinct from a real
   * human `"denied"`. Callers: hooks.ts's `resolvePendingGate` for the
   * `GATE_TIMEOUT_MS` timeout and (issue #844) a gate still pending at
   * graceful shutdown; and this class's own `spawn()` reattach path, which
   * resolves the derived scalar directly rather than through this method —
   * see that call site's own comment for why (no per-gate id survives a
   * restart to resolve individually). `POST /api/sessions/:id/review-gate`'s
   * own body schema is unchanged (`approved`/`denied` only) — a human
   * decision is never `"lapsed"`.
   */
  resolveGate(gateId: string, decision: "approved" | "denied" | "lapsed", reason?: string): void {
    this.gates.resolve(gateId, decision, reason);
  }

  /** The ids of every currently-waiting gate, oldest first (Map iteration
   * order is insertion order) — see SessionHookContext.pendingGateIds's
   * own doc comment for its one caller. */
  pendingGateIds(): string[] {
    return this.gates.pendingIds();
  }

  /**
   * Registers a newly-waiting gate (issue: correlate concurrent permission
   * gates) — called from emitHookEvent's "review_gate" case for a `state:
   * "waiting"` message. Adds `gateId` to the live `pendingGates` map and
   * updates the derived scalar summary (`gateState`/`gatePrompt`/`gateAt`
   * — see their own doc comment) to reflect it: `gateState` becomes
   * `"waiting"` on the FIRST gate to arrive and stays `"waiting"` for every
   * subsequent one. `gatePrompt`/`gateAt` are set ONLY on that first
   * arrival and left untouched by every later one (Hermes review, PR #912
   * — a second/third gate arriving must not silently swap the displayed
   * prompt to a newer one, nor reset "waiting since" for the OLDEST gate,
   * which is what `gateAt` is documented as tracking and what the stale
   * sweep's TTL is measured against). `resolveGate()` is the only other
   * place these fields move, re-pointing them at the new oldest once the
   * previous one resolves. Does not, itself, raise the `reviewGate`
   * attention signal — the caller does that (same as before this issue),
   * since a repeat raise while a gate is already confirmed is a harmless
   * no-op (`moreAuthoritativeKind`'s existing idempotence) but keeping the
   * raise at the call site keeps this method a pure "record the gate"
   * operation.
   */
  registerPendingGate(gateId: string, prompt: string, now: number = Date.now()): void {
    this.gates.register(gateId, prompt, now);
  }
}
