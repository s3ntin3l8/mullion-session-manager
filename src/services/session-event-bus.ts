// A Session's own notification-event ring buffer and fan-out (issue #166),
// split out of pty-manager.ts's Session class (#2403) and composed back into
// it, the same way ScrollbackBuffer and AttentionTracker are. This is the
// SESSION side of the event stream; the WebSocket side (replay, the "seen"
// broadcast, cursors) is session-events.ts, which this does not touch.

import type { NotificationEvent } from "../shared/types.js";

export type EventListener = (event: NotificationEvent) => void;

// Ring-buffer cap per session (issue #166), by count rather than bytes.
export const EVENTS_MAX = 100;

export class SessionEventBus {
  private readonly listeners = new Set<EventListener>();
  // This session's own notification-event ring buffer (issue #166) — same
  // FIFO-eviction shape as scrollback, capped by count (EVENTS_MAX)
  // rather than bytes. `seq` is monotonic per-session, never reset or
  // reused, so a client's read cursor (lastSeenSeq below) only ever needs to
  // compare against it, never worry about wraparound within a session's
  // lifetime.
  private readonly events: NotificationEvent[] = [];
  private seq = 0;
  // The read cursor for this session's event stream (issue #166's shared
  // read/unread primitive future PRs — 1.3's tab badges, 1.4's event feed —
  // both reuse): unread = events with seq > lastSeenSeq. Advanced only via
  // markEventsSeen(), driven by a client's "seen" WS message
  // (services/session-events.ts). Starts at 0 so every event a session has ever
  // produced is initially unread.
  private lastSeenSeq = 0;

  /**
   * @param sessionId the session's string id, for the listener-error log line.
   * @param numericId the session's numeric id, stamped onto every event.
   * @param afterEmit runs after every emit's fan-out — the Session's debounced
   *   state-file write (issue #323).
   */
  constructor(
    private readonly sessionId: string,
    private readonly numericId: number,
    private readonly afterEmit: () => void,
  ) {}

  /**
   * Record a notification event into the ring buffer and fan it out to live
   * subscribers (mirrors scrollbackBuffer's own FIFO-eviction shape — see
   * ScrollbackBuffer.push() in scrollback-buffer.ts — and dataListeners'
   * fan-out shape respectively). Only ever called from genuinely byte-driven
   * (or exit-driven) transitions or from the attention state machine's own
   * time-based confirmations — never from a plain poll, so callers don't
   * need their own dedup: each call site already only calls this when its
   * own tracked state actually changed.
   */
  emit(kind: NotificationEvent["kind"], payload: Record<string, unknown>): void {
    this.seq += 1;
    const event: NotificationEvent = {
      seq: this.seq,
      sessionId: this.numericId,
      kind,
      ts: Date.now(),
      payload,
    };
    this.events.push(event);
    if (this.events.length > EVENTS_MAX) this.events.shift();
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.error(`[pty-manager] event listener threw for session ${this.sessionId}:`, err);
      }
    }
    // Issue #323: persist state to disk so it survives server restarts.
    // Every state change flows through emit (directly or via
    // emitHookEvent), so this is the single funnel point for scheduling a
    // debounced write.
    this.afterEmit();
  }

  /** Subscribe to events as they're emitted; returns an unsubscribe closure. */
  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Everything currently buffered, oldest first (a copy). */
  getEvents(): NotificationEvent[] {
    return [...this.events];
  }

  /** The highest seq ever emitted — the head of the event log. */
  get head(): number {
    return this.seq;
  }

  /** The read cursor. */
  get seen(): number {
    return this.lastSeenSeq;
  }

  /** Advance the read cursor to `seq`; a no-op if `seq` is not ahead of it.
   * Returns whether the cursor actually advanced. */
  markEventsSeen(seq: number): boolean {
    if (seq > this.lastSeenSeq) {
      this.lastSeenSeq = seq;
      return true;
    }
    return false;
  }
}
