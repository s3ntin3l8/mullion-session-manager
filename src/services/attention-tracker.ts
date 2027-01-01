// The stateful half of the attention state machine: its live state plus background-task
// tracking. The pure half (advanceAttention and its types) is attention-detect.ts. One instance
// per Session, which hands it callbacks so it never reaches into Session's own fields.

import type { NotificationEvent } from "../shared/types.js";
import type { BackgroundTask } from "./hook-protocol.js";
import { filterOutstandingBackgroundTasks } from "../shared/background-tasks.js";
import {
  ACK_BLOCKING_KINDS,
  advanceAttention,
  INITIAL_ATTENTION_STATE,
  type AttentionMachineState,
  type AttentionSignalKind,
  type AttentionTransition,
} from "./attention-detect.js";

/**
 * How long a hook-originated kind settles before it reaches the user. Not done through
 * ATTENTION_CONFIRM_MS: the machine has a single `pendingKind` slot, so one deferred kind would
 * displace another (Claude Code sends `hookNotification` alongside `permissionRequest`), and
 * output cancels a pending kind, which would kill `agentIdle` on the agent's own prompt redraw.
 * Measured over 7 days: auto-approved permissions resolve in 26ms on average, tool and API
 * errors on the next output chunk, and most `agentIdle` flaps within 3s. Every other kind fires
 * immediately.
 */
const ATTENTION_SETTLE_MS: Partial<Record<AttentionSignalKind, number>> = {
  permissionRequest: 2000,
  agentIdle: 3000,
  toolFailure: 2000,
  apiError: 2000,
};

/** An event to emit just before the "attention" event of a deferred signal. */
interface AlsoEmit {
  kind: NotificationEvent["kind"];
  payload: Record<string, unknown>;
}

interface DeferredEmit {
  extras: Record<string, unknown>;
  alsoEmit: AlsoEmit[];
  dueAt: number;
}

export interface AttentionTrackerHost {
  readonly sessionId: string;
  emitEvent(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void;
}

export class AttentionTracker {
  // `state.confirmedAt` is the session's public attentionAt.
  state: AttentionMachineState = INITIAL_ATTENTION_STATE;
  lastTurnEndedAt: number | null = null;
  // The last hook that showed the agent loop running (#4360). Never cleared: a reader compares
  // it against the time of a failure.
  turnResumedAt: number | null = null;
  // Whether that loop is still running (#4344): set with `turnResumedAt`, cleared by whatever
  // ends or cancels the turn. Not restored after a restart; `turnMayBeOpen` is.
  private open = false;
  turnMayBeOpen = false;
  get turnOpen(): boolean {
    return this.open;
  }
  set turnOpen(open: boolean) {
    this.open = this.turnMayBeOpen = open;
  }
  // Whether the main agent's current turn already ended, so a late `idle_prompt` does
  // not end it again. Released only by a new turn: unlike `turnOpen`, a background
  // subagent's `tool_done` does not touch it, and unlike `lastTurnEndedAt`, neither
  // does an acknowledge.
  turnEndHandled = false;
  // Who authored the current turn, as Claude Code's `UserPromptSubmit` reports it (`user`,
  // `sdk`, `system`, `loop_wakeup`, `schedule_wakeup`, `poll_event`). A turn end from a machine
  // wake looks identical to a human's, so turnEndMeansWorkFinished() needs this to tell whether
  // the work is done (#1735). `null` is unknown: done unless a wakeup is pending.
  turnPromptSource: string | null = null;

  // The last turn end that meant the agent's work is done (#1735). Unlike `lastTurnEndedAt` it
  // skips a machine-woken turn (a `/loop` wake, a scheduled fire) while another wakeup is
  // pending, because the session is about to continue. The reconciler's
  // `in_progress -> reviewing` gate reads this one, so a looping worker is not reviewed mid-work.
  workFinishedAt: number | null = null;
  backgroundTasks: BackgroundTask[] = [];
  backgroundTasksAt: number | null = null;
  // Whether the current turn end already sent its `agentIdle` ping, so a repeated report of
  // drained background tasks does not send a second. Reset wherever `lastTurnEndedAt` is set or
  // cleared.
  turnEndPingSent = false;

  // Kinds waiting out ATTENTION_SETTLE_MS. A map, so two kinds settling at once do not displace
  // each other.
  private deferred = new Map<AttentionSignalKind, DeferredEmit>();

  constructor(private readonly host: AttentionTrackerHost) {}

  /**
   * Adopts an advanceAttention() result, logs it and emits its events. `extras` is display
   * context the caller already has; it is merged onto a confirming emit only.
   */
  applyAttentionTransition(
    transition: AttentionTransition,
    extras?: Record<string, unknown>,
  ): void {
    for (const entry of transition.log) {
      // Log only real edges. Entering or cancelling "pending" is by far the most frequent
      // transition, and console.debug bypasses pino's level filter.
      const isPendingChurn =
        entry.to === "pending_attention" ||
        (entry.from === "pending_attention" && entry.to === "idle");
      if (isPendingChurn) continue;
      console.debug(
        `[pty-manager] session ${this.host.sessionId} attention: ${entry.from} -> ${entry.to}` +
          (entry.kind ? ` (${entry.kind})` : ""),
      );
    }
    this.state = transition.next;
    // Spread because AttentionEmit has no index signature.
    for (const emit of transition.emit) {
      this.host.emitEvent(
        "attention",
        emit.attention && extras ? { ...emit, ...extras } : { ...emit },
      );
    }
  }

  /**
   * Clears attention for a delivered decision, but only if `kind` is what is confirmed now: a
   * late decision must not dismiss a newer, unrelated flag. Also cancels a still-settling emit
   * of that kind, which is how an auto-approved permission produces no event at all.
   */
  clearIfConfirmedKind(kind: AttentionSignalKind, now: number = Date.now()): void {
    this.cancelDeferred(kind);
    if (this.state.state === "attention" && this.state.confirmedKind === kind) {
      this.applyAttentionTransition(advanceAttention(this.state, { type: "userInput", now }));
    }
  }

  /** Drops a settling emit without emitting anything. */
  cancelDeferred(kind: AttentionSignalKind): void {
    this.deferred.delete(kind);
  }

  /**
   * Clears whatever is confirmed or settling, for a signal as authoritative as a keystroke: a
   * new turn or an explicit acknowledge. Not gated on kind, because a hookNotification race can
   * leave a confirmed kind that nothing would ever match again.
   */
  clearAttention(now: number = Date.now()): void {
    this.deferred.clear();
    this.applyAttentionTransition(advanceAttention(this.state, { type: "userInput", now }));
  }

  /**
   * The user has seen this session (#1430). Returns false, with nothing changed, for
   * ACK_BLOCKING_KINDS: those need a real decision, not an acknowledge. Also clears the
   * `finished` latch, because `finished` outranks `needs_input` and the badge would keep
   * counting the session. Always emits, since clearing only the latch would otherwise tell
   * connected clients nothing.
   */
  acknowledgeAttention(): boolean {
    if (this.state.confirmedKind !== null && ACK_BLOCKING_KINDS.has(this.state.confirmedKind)) {
      return false;
    }
    this.clearAttention();
    this.lastTurnEndedAt = null;
    this.turnEndPingSent = false;
    this.host.emitEvent("attention", { attention: false });
    return true;
  }

  /**
   * Raises a hook-confirmed signal and always emits, even if attention was already confirmed:
   * each hook message carries distinct text the feed must show, unlike a second bell.
   */
  emitAttentionSignalWithExtras(
    kind: Extract<
      AttentionSignalKind,
      | "hookNotification"
      | "reviewGate"
      | "agentIdle"
      | "promoteRequest"
      | "permissionRequest"
      | "planReady"
      | "elicitation"
      | "question"
      | "toolFailure"
      | "apiError"
    >,
    extras: Record<string, unknown>,
    now: number = Date.now(),
  ): void {
    const transition = advanceAttention(this.state, {
      type: "signal",
      kind,
      now,
    });
    this.state = transition.next;
    this.host.emitEvent("attention", { attention: true, signal: kind, ...extras });
  }

  /**
   * Like emitAttentionSignalWithExtras, but only after the kind's ATTENTION_SETTLE_MS. Until
   * then nothing changes and nothing is emitted, so a signal resolved in time leaves no trace.
   * `alsoEmit` defers the caller's own event with it. The newest signal of a kind replaces the
   * earlier one; other kinds are untouched.
   */
  emitAttentionSignalDeferred(
    kind: Extract<
      AttentionSignalKind,
      "permissionRequest" | "agentIdle" | "toolFailure" | "apiError"
    >,
    extras: Record<string, unknown>,
    alsoEmit: AlsoEmit[] = [],
    // A parameter so callers and tests measure the window with one clock.
    now: number = Date.now(),
  ): void {
    const settleMs = ATTENTION_SETTLE_MS[kind] ?? 0;
    this.deferred.set(kind, { extras, alsoEmit, dueAt: now + settleMs });
  }

  /**
   * Emits every signal whose settle window has elapsed; called from Session.tick(). `alsoEmit`
   * goes first so the specific event precedes its "attention" event, and the state changes only
   * now, when the user is actually told.
   */
  drainDeferred(now: number): void {
    for (const [kind, entry] of this.deferred) {
      if (entry.dueAt > now) continue;
      this.deferred.delete(kind);
      for (const also of entry.alsoEmit) this.host.emitEvent(also.kind, also.payload);
      this.state = advanceAttention(this.state, { type: "signal", kind, now }).next;
      this.host.emitEvent("attention", { attention: true, signal: kind, ...entry.extras });
    }
  }

  /**
   * The only writer of `backgroundTasks`/`backgroundTasksAt`. Call it only when the message
   * carried the field: absent does not mean cleared. Every report with outstanding work
   * re-stamps the time, so the staleness sweep measures from the latest one.
   */
  setBackgroundTasks(tasks: BackgroundTask[], now: number = Date.now()): void {
    this.backgroundTasks = tasks;
    this.backgroundTasksAt = filterOutstandingBackgroundTasks(tasks).length > 0 ? now : null;
  }

  /**
   * Sends the "turn is over" ping once the turn has ended and no background task is outstanding
   * (#428), at most once per turn end. Safe to call after any `backgroundTasks` update. It
   * settles first because most turn ends are followed by more work within seconds.
   */
  resolveDeferredTurnEnd(now: number = Date.now()): void {
    if (this.lastTurnEndedAt === null) return;
    if (this.turnEndPingSent) return;
    if (filterOutstandingBackgroundTasks(this.backgroundTasks).length > 0) return;
    this.turnEndPingSent = true;
    this.emitAttentionSignalDeferred("agentIdle", {}, [], now);
  }

  /** Drops every settling emit silently, for a process that is gone or about to be replaced. */
  clearDeferred(): void {
    this.deferred.clear();
  }
}
