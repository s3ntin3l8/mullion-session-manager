// Wires an attach client's output and exit into its Session — split out of
// pty-manager.ts's Session class (#2403). This is the SESSION side of an
// attach; the WebSocket side (attachSocketToSession, backpressure, replay) is
// session-attach.ts, which this does not touch. Deliberately imports nothing
// from pty-manager.ts: the slice of a Session it needs is declared below
// (`AttachWiringSession`, which Session satisfies structurally) plus the
// private parts Session hands in (`AttachWiringPorts`), so no import cycle is
// introduced.

import { constants as osConstants } from "node:os";
import type { AttachClient } from "./pty-host-client.js";
import {
  detectAttentionSignals,
  classifyActivityFromTitle,
  advanceAttention,
  type AttentionSignalKind,
  type AttentionSignal,
} from "./attention-detect.js";
import type { AttentionTracker } from "./attention-tracker.js";
import type { HookMessage } from "./hook-protocol.js";
import type { McodeRateLimitDetector } from "./mcode-rate-limit.js";
import type { RedrawNudge } from "./redraw-nudge.js";
import type { ScrollbackBuffer } from "./scrollback-buffer.js";
import type { ProtocolTrace } from "./terminal-protocol-trace.js";
import type { TerminalModeTracker } from "./terminal-mode-tracker.js";
import { getSessionPalette, splitStartupQueries } from "./terminal-query-reply.js";
import type { NotificationEvent } from "../shared/types.js";
import type { ToolInFlight } from "./session-types.js";

/** node-pty reports a killing signal as a number; map it back to its name. */
const SIGNAL_NAMES = new Map<number, string>();
// First name wins: os.constants.signals lists Linux aliases after the
// canonical name (SIGIOT after SIGABRT, SIGPOLL after SIGIO).
for (const [name, num] of Object.entries(osConstants.signals)) {
  if (!SIGNAL_NAMES.has(num)) SIGNAL_NAMES.set(num, name);
}

// A gap of at least this long since the previous chunk starts a fresh
// activity streak — see the streak tracking in onData. Deliberately larger
// than IDLE_THRESHOLD_MS: a program that pings a status line every couple of
// seconds should still accrue a streak rather than have it reset on every
// chunk (which would leave `sustained` permanently false despite steady
// output). Kept below Settings -> Notifications & status's minimum
// configurable idle threshold (5s) so it doesn't itself mask a real idle
// gap at the tightest setting.
const STREAK_GAP_MS = 4_000;

// Result of detectAttentionSignals() for a chunk with no ESC/BEL byte — see the
// onData fast path. Frozen: shared across every plain chunk.
const NO_ATTENTION_SIGNALS: AttentionSignal = Object.freeze({
  bell: false,
  notification: false,
  titleChange: null,
});

// Only a program's STARTUP queries are answered on its behalf (see
// terminal-query-reply.ts): a stray `ESC [ c` in output hours later (a
// `cat`ted capture, say) must not inject bytes into stdin.
const STARTUP_QUERY_REPLY_WINDOW_MS = 30_000;

/** The slice of a Session the wiring reads and writes. These are plain
 * state fields: they are non-private on Session ONLY so this module can
 * update them; nothing else should write them directly. */
export interface AttachWiringSession {
  readonly id: string;
  readonly command: string;
  readonly createdAt: number;
  readonly attention: AttentionTracker;
  _liveCwd: string | null;
  incompatibleMaster: { masterVersion: number; minClient: number } | null;
  altScreenExitedAtBytes: number;
  lastActivityAt: number | null;
  activityStreakStart: number | null;
  lastTitle: string | null;
  lastTitleRestored: boolean;
  lastTitleActivity: "working" | "idle" | null;
  toolInFlight: ToolInFlight | null;
  emitHookEvent(
    message: HookMessage,
    now?: number,
    options?: { provesHookPipeline?: boolean },
  ): void;
  interruptSubagentsIfProgramGone(): Promise<void>;
}

/** The parts of a Session that stay private on Session — its terminal-state
 * components (passed by reference; each is assigned once, in Session's
 * constructor), its listener sets, and its private behaviour, handed in as
 * bound callbacks the way Session.storedStateHost() does. */
export interface AttachWiringPorts {
  readonly protocolTrace: ProtocolTrace;
  readonly scrollbackBuffer: ScrollbackBuffer;
  readonly modes: TerminalModeTracker;
  readonly redrawNudge: RedrawNudge;
  readonly mcodeRateLimit: McodeRateLimitDetector | null;
  readonly dataListeners: ReadonlySet<(chunk: Buffer) => void>;
  readonly exitListeners: ReadonlySet<() => void>;
  isRetired(): boolean;
  /** The session's current attach client (`Session.ptyProcess`). */
  currentClient(): AttachClient | null;
  setClient(client: AttachClient | null): void;
  writeToPty(data: string, now: number): boolean;
  emitEvent(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void;
  scheduleTitleChangeEvent(title: string): void;
  flushTitleChangeEvent(): void;
  /** Schedules a debounced state-file write. */
  markStateDirty(): void;
}

/** Routes an attach client's output and exit into its session. */
export function wireAttachClient(
  session: AttachWiringSession,
  ports: AttachWiringPorts,
  ptyProcess: AttachClient,
): void {
  session.incompatibleMaster = null;
  ptyProcess.onData((rawData) => {
    ports.protocolTrace.record("from-pty", rawData);
    // Answer the program's startup color/DA1 query here, whether or not a pane
    // is attached: Codex waits only 250 ms for its startup probe, and a reply
    // that detours through the browser can miss it (see
    // terminal-query-reply.ts). The answered queries are stripped so a pane
    // does not answer them again, live or on replay.
    let data = rawData;
    if (Date.now() - session.createdAt < STARTUP_QUERY_REPLY_WINDOW_MS) {
      const { reply, rest } = splitStartupQueries(rawData, getSessionPalette(session.id));
      if (reply) ports.writeToPty(reply, Date.now());
      data = rest;
    }
    const chunk = Buffer.from(data, "utf8");
    // Capture follows RedrawNudge.shouldCapture (#3154): real output in a nudge
    // window is kept, the dip/repeat repaint is not. Listeners still get it live.
    // A chunk of only answered startup queries has nothing left to store/fan out.
    const pushedToScrollback = ports.redrawNudge.shouldCapture(chunk, ports.scrollbackBuffer);
    if (pushedToScrollback) ports.scrollbackBuffer.push(chunk);

    // Prepend any carry from the previous chunk so a `?1049h`/mouse-mode
    // DECSET split across two PTY reads is still recognized — detection
    // only, `data`/`chunk` above are untouched (see detectCarry's
    // docstring; feeding this into scrollback or the fan-out below would
    // duplicate the carried bytes in the replayed stream).
    // Fast path: a chunk with no ESC and no BEL, arriving with both detect
    // carries empty, cannot contain any sequence the detectors below look
    // for (alt-screen/mouse/bracketed-paste/OSC 7/title/notification/bell
    // all need an ESC or BEL byte) and cannot leave a carry behind, so every
    // detector would return its "nothing found" result — skip them.
    const plainChunk = ports.modes.carriesEmpty && !data.includes("\x1b") && !data.includes("\x07");
    let altScreenExited = false;
    if (!plainChunk) {
      const detectChunk = ports.modes.detectChunk(data);
      const altScreenSwitch = ports.modes.applyAltScreen(detectChunk);
      // #98: exiting alt-screen (a TUI/editor closing back to the shell
      // prompt) is itself an attention candidate — "done, awaiting input".
      // Only a genuine alt -> primary flip counts, never a chunk that
      // merely re-asserts a mode already tracked.
      if (altScreenSwitch !== null) {
        // Transition-guarded (issue #166): detectAltScreenSwitch reports the
        // switch a chunk landed on even when that's the same mode already
        // tracked (e.g. two back-to-back "enter alt" sequences with no exit
        // between them, or a chunk that happens to re-assert the current
        // mode) — only emit a status_change event on a genuine flip, so a
        // chatty program can't spam this session's 100-slot event ring
        // buffer with no-op repeats.
        if (altScreenSwitch.flipped) {
          altScreenExited = altScreenSwitch.exited;
          if (altScreenExited) {
            // Issue #1303 — endIndex is relative to detectChunk (this carry +
            // data); carryPartialEscape only ever carries an UNTERMINATED
            // prefix (no closing h/l byte), so the match's closing byte, and
            // therefore endIndex, always falls within `data` itself, never
            // inside the carry. Map back to a `data`-relative offset by
            // subtracting the carry's length, then measure everything before
            // that offset in bytes (not chars) since scrollbackBuffer tracks
            // byte offsets — `chunk` above is exactly `data` encoded as
            // UTF-8. The result: trailing real text sharing this PTY read
            // with the exit sequence stays after the watermark instead of
            // being excluded along with the whole chunk (issue #1296's
            // conservative chunk-boundary reading).
            //
            // Only meaningful when this chunk actually landed in the ring
            // (pushedToScrollback): if it didn't (a redraw-nudge suppression
            // window), there's no trailing text IN THE RING to preserve —
            // subtracting trailingBytes from totalBytesEverPushed() would
            // instead walk the watermark backward into bytes from an
            // EARLIER, already-pushed chunk (still alt-screen redraw, since
            // the TUI was up until this one), reopening #1296's bug.
            if (pushedToScrollback) {
              // Clamped rather than trusted outright: this line rests on the
              // implicit carryPartialEscape contract above never changing.
              // Without the clamp, a future violation would pass a NEGATIVE
              // end argument to data.slice() below, which JS reinterprets as
              // "count back from the end" — a silently wrong bytesBeforeOffset
              // rather than an obviously-wrong one. Clamping to 0 instead
              // degrades to treating this whole chunk as post-exit content
              // (trailingBytes = chunk.length), the same direction #1303's
              // own fix already treats real trailing text.
              const offsetInData = Math.max(
                0,
                altScreenSwitch.endIndex - ports.modes.detectCarryLength,
              );
              const bytesBeforeOffset = Buffer.byteLength(data.slice(0, offsetInData), "utf8");
              const trailingBytes = chunk.length - bytesBeforeOffset;
              session.altScreenExitedAtBytes =
                ports.scrollbackBuffer.totalBytesEverPushed() - trailingBytes;
            } else {
              session.altScreenExitedAtBytes = ports.scrollbackBuffer.totalBytesEverPushed();
            }
          }
          ports.emitEvent("status_change", { screen: altScreenSwitch.mode });
        }
      }
      ports.modes.applyInputModes(detectChunk);

      // Live cwd tracking (issue: sidebar worktree display) — its own carry
      // chunk since an OSC 7 payload (a full path) is long enough that a PTY
      // read boundary landing mid-path is a real possibility, unlike the
      // short fixed-shape CSI sequences detectCarry above tracks.
      const cwdChange = ports.modes.detectCwd(data);
      if (cwdChange !== null) session._liveCwd = cwdChange;
    }

    const now = Date.now();
    // A gap longer than STREAK_GAP_MS since the last chunk starts a new
    // activity streak — used to tell a single spawn-time prompt-draw burst
    // apart from sustained output (see toInfo()).
    if (session.lastActivityAt === null || now - session.lastActivityAt >= STREAK_GAP_MS) {
      session.activityStreakStart = now;
    }
    session.lastActivityAt = now;

    const signals = plainChunk ? NO_ATTENTION_SIGNALS : detectAttentionSignals(data);

    // #98: a working->idle TITLE transition ("program that was working
    // just became idle") is an attention candidate — only on an actual
    // title CHANGE (matches the de-dup below, and means a session that
    // never had a "working" title read to transition FROM can't false-fire
    // on its very first idle title).
    let titleWentIdle = false;
    if (signals.titleChange !== null) {
      const changed = signals.titleChange !== session.lastTitle;
      // The first live title after a restore is classified even when it
      // equals the restored one, which was never classified.
      if (changed || session.lastTitleRestored) {
        // A1: only the EVENT (ring buffer/DB/WS) is debounced here — the
        // idle/working classification just below always runs off this
        // raw, un-coalesced signal, on every tick, so the #98 attention
        // transition can never be delayed or missed by the coalescing.
        // See scheduleTitleChangeEvent()'s doc comment for the full split.
        if (changed) ports.scheduleTitleChangeEvent(signals.titleChange);
        const newTitleActivity = classifyActivityFromTitle(signals.titleChange, session.command);
        if (session.lastTitleActivity === "working" && newTitleActivity === "idle") {
          titleWentIdle = true;
        }
        if (newTitleActivity !== null) session.lastTitleActivity = newTitleActivity;
      }
      session.lastTitle = signals.titleChange;
      session.lastTitleRestored = false;
      if (changed) ports.markStateDirty();
    }

    // Attention state machine (issue #171/#98) — feed this chunk's
    // strongest candidate signal (or, if it carries none, its mere
    // arrival as plain output) through advanceAttention(). Priority when
    // more than one signal lands in the SAME chunk (rare but possible —
    // e.g. a TUI's alt-screen exit and its title flip to idle in one
    // read): the more deliberate, zero-threshold signals win over a bare
    // bell, the noisiest of the four and exactly what PENDING_ATTENTION's
    // debounce exists to tame (see attention-detect.ts).
    let candidateKind: AttentionSignalKind | null = null;
    if (altScreenExited) candidateKind = "altScreenExit";
    else if (titleWentIdle) candidateKind = "titleIdle";
    else if (signals.notification) candidateKind = "notification";
    else if (signals.bell) candidateKind = "bell";

    // A genuine candidate signal always feeds through, even during a
    // suppressed reattach repaint (see below) — those are real, deliberate
    // program transitions, not an artifact of the repaint itself. But the
    // bare "output" input — one of two things that can CLEAR a confirmed
    // attention flag, the other being a genuine "userInput" (see write()
    // and OUTPUT_IMMUNE_KINDS's doc comment in attention-detect.ts) — must
    // NOT be fed during requestRedraw()'s synthetic dip/restore repaint:
    // that repaint is output WE caused by resizing the pty, not the
    // program resuming work, and feeding it as `{type:"output"}` would
    // clear a "needs permission" flag the instant the user merely opens
    // the workspace tab. Reuses the same redrawNudge.suppressingOutput
    // flag that gates scrollback capture one guard above — see redraw-
    // nudge.ts's own docstring for why one flag deliberately serves both.
    // Real output confirming an actual resolution still arrives once the
    // grace window ends and clears normally for output-clearable kinds —
    // but follow-up to #275 (gap #3): for an OUTPUT_IMMUNE_KINDS-confirmed
    // flag (a hook's own "needs permission"/"blocked on a decision"
    // signal), output NEVER clears it, suppressed window or not — only a
    // real "userInput" or a superseding resolution does (see
    // advanceAttention's "attention" + "output" case).
    if (candidateKind !== null) {
      session.attention.applyAttentionTransition(
        advanceAttention(session.attention.state, { type: "signal", kind: candidateKind, now }),
      );
      // See the cancelDeferred() call below — a genuine candidate signal
      // is real program output by construction (a bell/OSC/title change
      // can't fire from nothing), so it counts too.
      session.attention.cancelDeferred("toolFailure");
      session.attention.cancelDeferred("apiError");
    } else if (!ports.redrawNudge.suppressingOutput) {
      session.attention.applyAttentionTransition(
        advanceAttention(session.attention.state, { type: "output", now }),
      );
      // Settle-window cancel (attention-tracker.ts's ATTENTION_SETTLE_MS):
      // for these two kinds specifically, the agent's own next output
      // chunk genuinely IS the resolution — "it recovered on its own
      // turn" (140/140 measured tool failures cleared this way) — unlike
      // permissionRequest/agentIdle, which need an explicit hook message
      // to cancel (see ATTENTION_SETTLE_MS's own comment for why those
      // two would be wrongly killed by this same gate). Gated on
      // !suppressingOutput for the identical reason the plain-output
      // `{type:"output"}` feed just above is: Mullion's own synthetic
      // resize repaint is not the agent doing anything.
      session.attention.cancelDeferred("toolFailure");
      session.attention.cancelDeferred("apiError");
    }

    // Not a delivered hook, so it does not prove the hook pipeline. Skipped
    // during our own redraw repaint: a restart's reattach repaints an old
    // Failed screen, which must not re-arm the grace window.
    const quota = ports.redrawNudge.suppressingOutput
      ? null
      : ports.mcodeRateLimit?.report(
          data,
          // A restored title is not a status (see Session.lastTitleRestored).
          session.lastTitleRestored ? null : session.lastTitle,
        );
    if (quota) session.emitHookEvent(quota, now, { provesHookPipeline: false });

    if (data !== "") {
      for (const listener of ports.dataListeners) {
        try {
          listener(chunk);
        } catch (err) {
          console.error(`[pty-manager] data listener threw for session ${session.id}:`, err);
        }
      }
    }
  });

  // Issue #1529 — emit/clean up at most once per pty instance. After the
  // first exit the session's current client is null, which the identity check below
  // lets through, so a duplicate exit callback would otherwise re-emit.
  let exitHandled = false;
  ptyProcess.onExit((e) => {
    if (exitHandled) return;
    exitHandled = true;
    // M2 — this handler captures the session, not the pty instance. If a later
    // respawn has already installed a NEWER attach-client, this is the old
    // one's late exit: nulling ptyProcess / cancelling the nudge / emitting
    // "exited" now would clobber the live client's state.
    if (ports.currentClient() !== null && ports.currentClient() !== ptyProcess) {
      // Not the current client dying, but its own small mystery (crash vs
      // teardown): keep it visible without claiming the session's client died.
      console.debug(
        `[pty-manager] session ${session.id} superseded attach client exited (code=${e.exitCode})`,
      );
      return;
    }
    // Attribution for "my session just vanished": `retired` is set only by
    // kill(), so retired=false means the attach client died on its own.
    // After the stale-client guard so a superseded client's late exit is
    // not logged as the current one dying.
    const signalName = e.signal ? (SIGNAL_NAMES.get(e.signal) ?? String(e.signal)) : "none";
    console.log(
      `[pty-manager] session ${session.id} attach client exited (code=${e.exitCode}, signal=${signalName}, retired=${ports.isRetired()})`,
    );
    session.incompatibleMaster = e.incompatible ?? null;
    if (e.incompatible) {
      console.warn(
        `[pty-manager] session ${session.id} cannot be attached: its pty-host master speaks protocol v${e.incompatible.masterVersion} (serves clients >= v${e.incompatible.minClient}), this build is incompatible; the session's process is still running`,
      );
    }
    ports.setClient(null);
    // Cancels any nudge timer still pending against this now-dead client —
    // not just for suppressingOutput tidiness, but because a stale
    // dip/restore timer left running would fire against whichever NEW
    // attach-client a later respawn creates (the closure captures the session,
    // not the pty instance), mis-resizing an unrelated process
    // incarnation. See redraw-nudge.ts's RedrawNudge.cancel() doc comment.
    ports.redrawNudge.cancel();
    // A1 (Hermes review, PR #593): kill()'s own flushTitleChangeEvent()
    // call only covers the EXPLICIT-detach path. A pty process can also
    // die on its own — a crash, or (very commonly) an agent program
    // exiting cleanly right after a final title rewrite, e.g. "Done" or
    // an error summary — and that path reaches this onExit handler
    // WITHOUT ever going through kill(). Without this call, a pending
    // debounced title_change would fire 3-15s later than it should:
    // landing after the "exited" status_change emitted just below
    // (inverting chronological order), and — if this same session is
    // reattached (getOrCreate -> spawn()) before that stale timer fires —
    // racing a brand-new incarnation's own fresh title_change events on
    // the same numeric session id. Same flush, same rationale as kill()'s
    // own call (see its doc comment); calling it again from kill()'s own
    // ptyProcess?.kill() -> onExit chain is a harmless no-op here, since
    // flushTitleChangeEvent() already cleared `pendingTitleChangeTitle`.
    ports.flushTitleChangeEvent();
    // Same reasoning as detectCarry's clear in kill() below — a client can
    // also die on its own (crash, not an explicit kill()), and this exit
    // handler is the only place that path passes through before a later
    // respawn's first chunk arrives.
    ports.modes.clearDetectCarry();
    // A settling permission/tool-failure/turn-end ping has nothing left
    // to settle for once the process is gone — drop it rather than let a
    // stray drainDeferred() tick fire it for a session that already
    // reported "exited" (or, if reattached, that a fresh incarnation's
    // own hooks will re-raise from scratch if still relevant).
    session.attention.clearDeferred();
    // Issue #4197 — no tool call outlives the process that reported it.
    session.toolInFlight = null;
    // Issue #166: mirrors terminal.ts's own onExit handler, which sends a
    // `{type:"exited"}` control message to every attached browser socket
    // on this exact same event regardless of whether the client died from
    // an explicit detach (kill()) or the program genuinely exiting on its
    // own — same "attach-client death is treated uniformly" posture, kept
    // consistent here rather than trying to discriminate the two causes.
    ports.emitEvent("status_change", {
      reason: e.incompatible ? "incompatible" : "exited",
    });
    // #4200 — a detach (retired) leaves the program and its subagents running.
    if (!ports.isRetired() && !e.incompatible) void session.interruptSubagentsIfProgramGone();
    for (const listener of ports.exitListeners) {
      try {
        listener();
      } catch (err) {
        console.error(`[pty-manager] exit listener threw for session ${session.id}:`, err);
      }
    }
  });

  ports.setClient(ptyProcess);
  // Force a real repaint on every fresh attach — see redraw-nudge.ts's
  // own header comment for why dtach's `-r winch` redraw request above
  // isn't enough on its own for an Ink-based TUI. Runs unconditionally,
  // regardless of whether the size actually changed, so a real resize
  // from the client still lands correctly on top of it. Deliberately NOT
  // suppressCapture: true here (unlike requestRedraw() below) — this is
  // the session's actual starting screen state and is exactly what a
  // later attach should see.
  ports.redrawNudge.trigger();
}
