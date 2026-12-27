import type { StateCreator } from "zustand";
import { api, ApiError } from "../../api/index.js";
import { getReportedPalette } from "../../lib/reportedPalette.js";
import { connectEventsStream, type EventsClientHandle } from "../../eventsClient.js";
import {
  addEvent,
  applyLiveSeen,
  capDismissedEventKeys,
  eventKey,
  mergeCursorsFrame,
} from "../helpers.js";
import { readDismissedEventKeys, writeDismissedEventKeys } from "../../lib/persistedState.js";
import { EVENTS_REFRESH_THROTTLE_MS } from "../constants.js";
import { getSessionRefreshBlockedUntil } from "./sessions.js";
import type { DashboardState, EventsSlice } from "../types.js";
import type { NotificationEvent } from "../../api/index.js";

// Issue #673 — kinds that cannot move any SessionInfo-derived field AND
// dominate the /ws/events stream, so refreshing sessions on them would be
// pure waste. Deliberately a DENY-list, not an allow-list: any kind added to
// NotificationEvent's union later (src/shared/types.ts) defaults to
// triggering a refresh, which can only ever be too conservative, never
// stale. Measured over 24h of live traffic (1887 events): title_change
// (583) and file_change (333) together were 49% of all events, neither is
// read into SessionInfo by anything today, and title_change is separately
// already debounced at the source (pty-manager.ts's
// scheduleTitleChangeEvent) because it was once 93.6% of all rows on its
// own. Every other kind — including "todo"/"session_diff", which never
// appeared at all in that same 24h window — stays refresh-triggering.
const NON_STATUS_EVENT_KINDS = new Set<NotificationEvent["kind"]>(["title_change", "file_change"]);

export const createEventsSlice: StateCreator<DashboardState, [], [], EventsSlice> = (set, get) => {
  // Set once startEventsStream() connects (App.tsx's mount effect) — the
  // handle markEventSeen() below sends "seen" messages through. Stays null
  // until then (and after cleanup), matching eventsClient.ts's own
  // "no-op while disconnected" semantics rather than throwing.
  let eventsClientHandle: EventsClientHandle | null = null;

  // Issue #1427 — the bootId this connection last saw in a `cursors` frame
  // (PtyManager.bootId's own doc comment), for each independent boot
  // generation this tab has observed. Scoped alongside eventsClientHandle
  // (survives a stop()/start() cycle within the same page load, resets only
  // on an actual page reload — a fresh module init) so a reconnect can
  // compare against what THIS tab has already observed, not just whatever a
  // single connection's lifetime saw.
  //
  // Issue #1459 — a bare `let knownBootId: string | null` (this variable's
  // shape before this issue) assumed exactly one boot generation existed at
  // all: the primary's own. A multi-host `cursors` frame now carries a
  // `hostId` (undefined for the primary's own local frame), and each host's
  // process restarts entirely independently of any other — so this is now a
  // `Map<string, string>` keyed by `hostId ?? "local"`, one entry per boot
  // generation this tab has ever seen. A key absent from the map (including
  // "local" itself, on the very first cursors frame this page load has ever
  // received for that key) is never treated as a restart — there's nothing
  // to compare against, and a fresh page load's lastSeenSeq already starts
  // empty, so mergeCursorsFrame's normal path already adopts the server's
  // cursor wholesale for every session in that case.
  const knownBootIds = new Map<string, string>();

  // Issue #4425 — `seq` restarts at 0 with its host's process. Each session's
  // base is added to every seq the server sends from then on (and taken off
  // again on the way out), so the buffer, the read cursor and the notifier
  // only ever see numbers that grow. 0 stays 0: "nothing seen yet".
  const seqBase = new Map<number, number>();
  const baseOf = (sessionId: number) => seqBase.get(sessionId) ?? 0;
  const toClientSeq = (sessionId: number, seq: number) => (seq > 0 ? baseOf(sessionId) + seq : 0);

  // Issue #673 — fixed-window throttle (not the tasks.ts/github.ts precedent's
  // pure trailing debounce): refreshSessions() is called immediately on the
  // first status-bearing frame, then suppressed for EVENTS_REFRESH_THROTTLE_MS;
  // if another status-bearing frame arrived during that window, exactly one
  // more refresh fires at its end. A pure trailing debounce would delay every
  // transition by the full window (this feeds a latency-sensitive badge, see
  // documentBadge.ts) and can starve entirely under sustained traffic — a real
  // risk here given clearStaleBlockedIfOlderThan can emit up to 10
  // status_change frames per session in one sweep tick, and a reconnect
  // replays up to 500 frames (routes/events.ts's REPLAY_MAX_EVENTS) in one
  // burst. This shape bounds both at exactly 2 refreshSessions() calls.
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingDuringWindow = false;

  const scheduleRefresh = () => {
    // 429 backoff (issue #959): the live poll already established a
    // block window via sessionRefreshBlockedUntil (set when the
    // cascade's refreshSessions caught a RateLimitedError). A
    // status-bearing event from /ws/events would otherwise bypass that
    // backoff — the breaker in api/client.ts would still short-circuit
    // the actual fetch, but we'd still spin up the throw every event.
    // Skip the call entirely here. The push channel's own backoff
    // (EVENTS_REFRESH_THROTTLE_MS = 400ms) already handles the unrelated
    // case of "lots of status events arriving faster than refresh can
    // observe"; this guard handles the orthogonal case of "refresh is
    // rate-limited, don't pile on."
    if (Date.now() < getSessionRefreshBlockedUntil()) {
      return;
    }
    // refreshSessions() gained in-flight coalescing (issue #1008,
    // sessions.ts's refreshSessionsActiveRun/refreshSessionsQueuedRun) —
    // but deliberately NOT the bare "share the in-flight promise" shape
    // PR #477 warned against for a function five mutations
    // (createSession/renameSession/deleteSession/promoteSession/
    // declinePromote) await to observe their own write. A call arriving
    // here while one is already in flight gets queued behind it instead of
    // sharing it, so this call's own eventual fetch still starts strictly
    // after whatever was already running — see sessions.ts's own doc
    // comment for the full reasoning. In practice overlap is still rare:
    // on the live host, GET /api/sessions took 7-14ms for 66KB gzipped
    // (317 sessions) — far below this throttle window. refreshSessions()
    // also rethrows on failure, so .catch() here is required, not
    // stylistic — this call has no awaiting caller and would otherwise
    // surface as an unhandled rejection.
    void get()
      .refreshSessions()
      .catch(() => {});
  };

  const onStatusBearingEvent = () => {
    if (throttleTimer === null) {
      scheduleRefresh();
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (pendingDuringWindow) {
          pendingDuringWindow = false;
          onStatusBearingEvent();
        }
      }, EVENTS_REFRESH_THROTTLE_MS);
    } else {
      pendingDuringWindow = true;
    }
  };

  return {
    events: {},
    lastSeenSeq: {},
    // Issue #1427 — dismissals are purely local UI state (no server
    // counterpart), so they're read from localStorage synchronously at
    // slice-init the same way mutedSessionIds is (slices/ui.ts) — unlike
    // lastSeenSeq above, which starts empty and is populated from the
    // server's own `cursors` frame once startEventsStream connects (see
    // below), since it's now server-owned.
    dismissedEventKeys: readDismissedEventKeys(),

    startEventsStream: () => {
      const handle = connectEventsStream({
        onEvent: (event) => {
          const seq = toClientSeq(event.sessionId, event.seq);
          const local = seq === event.seq ? event : { ...event, seq, wireSeq: event.seq };
          set((state) => ({ events: addEvent(state.events, local) }));
          if (!NON_STATUS_EVENT_KINDS.has(event.kind)) onStatusBearingEvent();
        },
        // Issue #1427 — reconcile the local read cursor against the
        // server's own, per session. Arrives once per connection, before
        // any replayed event, so this always runs before addEvent above
        // has a chance to make lastSeenSeq's staleness visible as a wrong
        // unread count.
        //
        // A changed bootId (vs. the last cursors frame THIS tab saw for the
        // SAME hostKey — issue #1459) is a confirmed restart of that one
        // host's backend process: every session on that host, listed in the
        // frame or not, gets a new seq base above all this tab holds for it,
        // before any event from the new process arrives. `hostKey`
        // (`hostId ?? "local"`) is what keeps a remote host's own restart
        // from being conflated with the primary's own, or with a different
        // remote host's — each tracked entirely independently.
        //
        // Hermes review, PR #1493 — the `"local"` fallback here relies on
        // `"local"` staying reserved for the primary's own frame (never a
        // real remote host's own hostId): `LOCAL_HOST_ID` (backend
        // services/host-registry.ts) is exactly that reserved id, and every
        // remote host is registered under a different one. A remote host
        // that somehow ended up registered as `"local"` (a misconfigured
        // import, or a test fixture reusing the constant as a placeholder)
        // would have its own boot generation silently conflated with the
        // primary's here — this frontend module has no way to see or
        // enforce that invariant itself, since it never receives a
        // `hostId` for the primary's own local frame in the first place
        // (relayRemoteEventsHost, routes/events.ts, is what enforces it
        // server-side, by construction: it only ever tags a frame with the
        // REMOTE host's own hostId).
        onCursors: (bootId, cursors, hostId) => {
          const hostKey = hostId ?? "local";
          const restarted = knownBootIds.has(hostKey) && knownBootIds.get(hostKey) !== bootId;
          knownBootIds.set(hostKey, bootId);
          // #1339 — the primary's process-wide terminal palette is in memory,
          // so a restart forgets it while this dashboard stays open.
          const palette = getReportedPalette();
          if (restarted && hostId === undefined && palette) {
            void api.putTerminalPalette(palette).catch(() => {});
          }
          if (restarted) {
            const { sessions, events, lastSeenSeq } = get();
            for (const { id, resolvedHostId } of sessions) {
              if (resolvedHostId !== hostKey) continue;
              seqBase.set(id, Math.max(events[id]?.at(-1)?.seq ?? 0, lastSeenSeq[id] ?? 0));
            }
          }
          const shifted = Object.fromEntries(
            Object.entries(cursors).map(([id, { seen, head }]) => [
              id,
              // `head` is shifted even at 0: nothing this tab read is above it.
              { seen: toClientSeq(Number(id), seen), head: baseOf(Number(id)) + head },
            ]),
          );
          set((state) => ({ lastSeenSeq: mergeCursorsFrame(state.lastSeenSeq, shifted) }));
        },
        // Issue #1427 — another connection (this tab, another tab, another
        // device) just advanced this session's cursor. Deliberately does
        // NOT go through markEventSeen/sendSeen below — the server already
        // knows; this only needs to update local state to match.
        onSeen: (sessionId, seq) => {
          const local = toClientSeq(sessionId, seq);
          set((state) => ({ lastSeenSeq: applyLiveSeen(state.lastSeenSeq, sessionId, local) }));
        },
      });
      eventsClientHandle = handle;
      return () => {
        handle.close();
        if (eventsClientHandle === handle) eventsClientHandle = null;
        if (throttleTimer !== null) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        pendingDuringWindow = false;
      };
    },

    markEventSeen: (sessionId, seq) => {
      set((state) => {
        const current = state.lastSeenSeq[sessionId] ?? 0;
        if (seq <= current) return state;
        return { lastSeenSeq: { ...state.lastSeenSeq, [sessionId]: seq } };
      });
      // At or below the base is from before a restart: the server has no such seq.
      const wireSeq = seq - baseOf(sessionId);
      if (wireSeq > 0) eventsClientHandle?.sendSeen(sessionId, wireSeq);
    },

    markSessionRead: (sessionId) => {
      const events = get().events[sessionId];
      if (!events || events.length === 0) return;
      // addEvent (below) keeps each session's list sorted ascending by seq,
      // so the last entry is always the highest — same invariant
      // PaneTab.tsx's own mark-seen effect relies on.
      get().markEventSeen(sessionId, events[events.length - 1].seq);
    },

    dismissEvent: (sessionId, seq) => {
      // ts comes from the buffered event itself (eventKey's own doc
      // comment — needed to disambiguate a (sessionId, seq) pair that
      // repeats across a backend restart). Every real call site dismisses
      // an event it's currently rendering, i.e. one still present in
      // `events`, so this should always find it. The Date.now() fallback
      // below is NOT a "still works, just less precisely" degrade — every
      // real lookup of dismissedEventKeys (NotificationBell.tsx,
      // SessionTimeline.tsx) keys off the actual event's own ts, which a
      // synthesized Date.now() will essentially never match — so this path
      // writes an inert, orphaned entry rather than actually dismissing
      // anything. It exists purely so a seq this store doesn't (or no
      // longer) recognizes can't throw or corrupt state; it is not
      // expected to be exercised by any real caller.
      const event = get().events[sessionId]?.find((e) => e.seq === seq);
      const key = eventKey(sessionId, event?.wireSeq ?? seq, event?.ts ?? Date.now());
      // Hermes review, PR #1460 — an already-dismissed key is a no-op
      // re-set (dismissEvent's own doc comment/contract), but without this
      // check every re-click (e.g. a double Dismiss click, or a folded row
      // whose action fires more than once) still spread a fresh
      // dismissedEventKeys object, ran it through capDismissedEventKeys,
      // and wrote the identical content to localStorage again — a wasted
      // write, mirrored after refreshSessions' own no-op identity check.
      if (get().dismissedEventKeys[key] === true) return;
      set((state) => {
        const dismissedEventKeys = capDismissedEventKeys({
          ...state.dismissedEventKeys,
          [key]: true,
        });
        writeDismissedEventKeys(dismissedEventKeys);
        return { dismissedEventKeys };
      });
    },

    dismissEvents: (sessionId, seqs) => {
      if (seqs.length === 0) return;
      const bySeq = new Map(get().events[sessionId]?.map((e) => [e.seq, e]));
      const current = get().dismissedEventKeys;
      const keys = seqs.map((seq) => {
        const event = bySeq.get(seq);
        return eventKey(sessionId, event?.wireSeq ?? seq, event?.ts ?? Date.now());
      });
      // Same no-op short-circuit as dismissEvent above — every key already
      // dismissed (e.g. re-clicking a folded row's Dismiss after it's
      // already gone through, or an empty intersection after filtering
      // elsewhere) skips the write entirely.
      if (keys.every((key) => current[key] === true)) return;
      set((state) => {
        let dismissedEventKeys = { ...state.dismissedEventKeys };
        for (const key of keys) dismissedEventKeys[key] = true;
        dismissedEventKeys = capDismissedEventKeys(dismissedEventKeys);
        writeDismissedEventKeys(dismissedEventKeys);
        return { dismissedEventKeys };
      });
    },

    // Issue #1430 — server-side "acknowledge": clears NON-blocking
    // attention (POST /api/sessions/:id/attention/ack, refused with a 409
    // for a still-blocking kind or a session this process doesn't locally
    // track — see AttentionTracker.acknowledgeAttention's own doc comment
    // on the backend for the exact semantics). Deliberately its own
    // action, not folded into markSessionRead/markEventSeen above (see
    // EventsSlice's own doc comment on markSessionRead for why): a passive
    // view advancing the read cursor is not the same as a user's explicit
    // action, so every EXPLICIT read call site (row open, Mark read, Read
    // all, Dismiss — NotificationBell.tsx, useSessionDeepLink.ts,
    // useOpenSessionRequest.ts, App.tsx's push-open path) calls this
    // alongside its own markSessionRead/markEventSeen/dismissEvents call,
    // not instead of it. Fire-and-forget either way — the read-cursor side
    // of the action already succeeded locally regardless of whether the
    // server-side ack landed — but a 409 is distinguished from every other
    // failure: it's an EXPECTED outcome (nothing useful for the UI to
    // surface), while a genuine failure (network error, 500, ...) is
    // logged rather than silently swallowed identically, so a real bug
    // here doesn't vanish without a trace the way an expected refusal
    // should.
    ackAttention: (sessionId) => {
      void api.ackAttention(sessionId).catch((err: unknown) => {
        if (err instanceof ApiError && err.statusCode === 409) return;
        console.error("ackAttention failed", err);
      });
    },
  };
};
