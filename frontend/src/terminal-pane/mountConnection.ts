// Closure body moved out of TerminalPane's mount effect (issue #2406).
// The effect calls this factory at the declaration site and binds the
// returned functions to the same local names. Construction, the WebGL
// atlas sequence, OSC 10/11/12 registration, and the cleanup list stayed
// in the effect. Shared mutable locals are the explicit MountBag, not refs.

import type { Terminal } from "@xterm/xterm";
import type { Dispatch, SetStateAction } from "react";
import type {
  GeometryMessage,
  MicrophoneStateMessage,
  TerminalWSMessage,
} from "../../../src/shared/ws-protocol.js";
import type { AppSettings } from "../api/types.js";
import { useDashboardStore } from "../store/index.js";
import type { MountBag } from "./mountBag.js";

/** Mirrors TerminalPane's ConnectionStatus. Kept here to avoid an import cycle. */
type ConnectionStatus = "connecting" | "open" | "reconnecting" | "failed" | "ended";

export interface MountConnectionDeps {
  term: Terminal;
  onGeometry: (geo: GeometryMessage) => void;
  setStatus: Dispatch<SetStateAction<ConnectionStatus>>;
  setReconnectAttempt: Dispatch<SetStateAction<number>>;
  setAttachIncompatible: Dispatch<SetStateAction<boolean>>;
  wsRef: { current: WebSocket | null };
  pendingOscRef: { current: string | null };
  prefsRef: { readonly current: AppSettings["terminal"] };
  props: { params: { sessionId: number } };
  isGeometryMessage: (value: unknown) => value is GeometryMessage;
  onMicrophoneState: (state: MicrophoneStateMessage["state"]) => void;
  /** The session exited or the socket closed: sharing the microphone ends. */
  stopMicrophone: () => void;
}

export function attachMountConnection(bag: MountBag, deps: MountConnectionDeps) {
  const {
    term,
    onGeometry,
    setStatus,
    setReconnectAttempt,
    setAttachIncompatible,
    wsRef,
    pendingOscRef,
    prefsRef,
    props,
    isGeometryMessage,
    onMicrophoneState,
    stopMicrophone,
  } = deps;

  // Reconnects on any drop (network blip, backend redeploy, laptop sleep)
  // with capped exponential backoff — up to prefs.reconnect.maxAttempts,
  // unless auto-reconnect is disabled entirely — then gives up and shows a
  // "failed" state rather than retrying forever against a session that may
  // genuinely be gone. A successful reconnect needs no special handling to
  // restore output: the server always replays its scrollback buffer to a
  // newly-attaching client (see terminal.ts), so the same catch-up path
  // used for "reopen a detached panel" also covers "the WS silently
  // dropped and came back."
  const RECONNECT_BASE_DELAY_MS = 500;
  const RECONNECT_MAX_DELAY_MS = 8000;
  function connect(): void {
    if (bag.destroyed) return;
    setStatus(bag.reconnectAttempt === 0 ? "connecting" : "reconnecting");
    setReconnectAttempt(bag.reconnectAttempt);
    setAttachIncompatible(false);
    // This connection's own identity for the replay guard in TerminalPane.tsx
    // — see connectionGeneration's comment there for why generation comparison
    // (rather than a shared boolean reset at some point in time) is what
    // makes the guard correct regardless of xterm's write-queue timing.
    // `sawGeometry` is deliberately a plain local here, not hoisted to
    // effect scope: closing over one fresh copy per connect() call is
    // exactly "has THIS connection seen its own first geometry frame yet",
    // with no manual reset needed.
    bag.connectionGeneration += 1;
    const myGeneration = bag.connectionGeneration;
    let sawGeometry = false;
    // No size is sent until the first geometry says who else is attached.
    bag.serverGrid = null;
    bag.owns = false;
    bag.sent = [];

    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${location.host}/ws/terminal?sessionId=${props.params.sessionId}&cols=${term.cols}&rows=${term.rows}`;
    const socket = new WebSocket(wsUrl);
    socket.binaryType = "arraybuffer";
    bag.ws = socket;
    wsRef.current = socket;

    socket.addEventListener("open", () => {
      setStatus("open");
      // Drain any OSC color push that was queued while the socket was
      // not OPEN (theme toggle during a reconnect).  The running program
      // always sees the latest theme once the connection is restored.
      const pending = pendingOscRef.current;
      if (pending) {
        socket.send(new TextEncoder().encode(pending));
        pendingOscRef.current = null;
      }
    });

    socket.addEventListener("message", (event) => {
      // Not on "open": an attach the server cannot complete yet opens and then
      // closes without a frame, and must keep backing off.
      bag.reconnectAttempt = 0;
      if (typeof event.data !== "string") {
        term.write(new Uint8Array(event.data as ArrayBuffer));
        return;
      }
      // The JSON control frames of TerminalWSMessage (ws-protocol.ts).
      let message: TerminalWSMessage | null;
      try {
        message = JSON.parse(event.data) as TerminalWSMessage | null;
      } catch {
        return;
      }
      switch (message?.type) {
        // P13 — terminal.ts's onExit handler sends this the instant the PTY
        // process exits, independent of whether the underlying WS connection
        // itself ever closes (killing a session doesn't force-close an
        // already-open browser socket — see that route's own "kept alive"
        // comment). This is the earliest, most direct "this session is
        // genuinely gone" signal available — well before any close event
        // might eventually follow, possibly never for an already-open
        // connection.
        case "exited":
          // Issue #2168: a live session this build cannot attach to (started
          // by a release with an incompatible pty-host protocol) - say so,
          // rather than letting it read as the program having exited.
          setAttachIncompatible(message.reason === "incompatible");
          bag.sessionExited = true;
          if (bag.reconnectTimer) clearTimeout(bag.reconnectTimer);
          setStatus("ended");
          stopMicrophone();
          return;
        // Issue #1520 — the server dropped output for this connection under
        // backpressure; what's on screen may be garbled. Reset xterm and
        // re-arm the replay guards: the next binary frame is a fresh full
        // replay followed by a geometry frame, same as the initial attach.
        case "resync":
          term.reset();
          sawGeometry = false;
          bag.replayCompleteGeneration = 0;
          return;
        case "microphone":
          onMicrophoneState(message.state);
          return;
        case "geometry":
          if (!isGeometryMessage(message)) return;
          // The first "geometry" frame on this connection is sent
          // unconditionally right after the (optional) scrollback backlog —
          // see connectionGeneration's comment in TerminalPane.tsx — so it's a
          // reliable end-of-replay sentinel even for a fresh spawn with no
          // backlog at all. term.write() queues in FIFO order and only
          // invokes its callback once that write is fully parsed, so queuing
          // a no-op write here guarantees this fires only once any OSC 52
          // earlier in the backlog has already been (harmlessly) swallowed
          // by the handler below — advancing replayCompleteGeneration
          // synchronously here instead would race an unparsed backlog still
          // sitting in xterm's write queue. The `myGeneration ===
          // connectionGeneration` check discards this callback if a later
          // connect() has since superseded it (see connectionGeneration's
          // own comment for why that can happen even though this callback
          // was queued first).
          if (!sawGeometry) {
            sawGeometry = true;
            term.write(new Uint8Array(0), () => {
              if (myGeneration === bag.connectionGeneration)
                bag.replayCompleteGeneration = myGeneration;
            });
          }
          onGeometry(message);
      }
    });

    socket.addEventListener("close", () => {
      if (bag.destroyed) return;
      stopMicrophone();
      // P13 — distinguishes "this session is genuinely gone" (no retry;
      // show "Session ended") from an ordinary network blip (keep the
      // existing backoff-and-retry behavior). The close event's own
      // code/reason carry no usable signal for the specific case this
      // exists to catch: a reconnect attempt against an already-killed
      // session fails at the WS opening handshake itself
      // (routes/terminal.ts's preValidation returns 400 for a killed/
      // exited row before the upgrade ever completes), and per the
      // WebSocket spec every browser reports a failed opening handshake as
      // code 1006 with an empty reason — indistinguishable from a genuine
      // abnormal closure (verified by reading terminal.ts; there is no
      // custom close code anywhere in this backend). The two signals that
      // DO work: (a) `sessionExited`, set above the moment an "exited"
      // control message arrives on a connection that was already open,
      // and (b) cross-checking `store.sessions` — a reconnect attempt only
      // lands here because a PRIOR attempt already failed, so by the time
      // this fires, whatever kill/exit caused that has normally long since
      // reached the store (an explicit kill's own store.deleteSession
      // awaits refreshSessions() before resolving; a session killed from
      // elsewhere reaches this store within one 4s live-refresh tick).
      //
      // `!stored` is only trustworthy as "gone" once the store has loaded
      // at least once (`sessionsLoaded`) — the "prior attempt" premise
      // above assumes this is a RECONNECT, but a pane can also hit its
      // very first close before `refreshSessions()`'s first response ever
      // lands (e.g. restored by dockview racing a backend restart), where
      // `sessions` is still `[]` for every live session, not just dead
      // ones. Gating on `sessionsLoaded` keeps that initial-load race from
      // being misread as "ended" for a session that's actually still
      // live (Hermes review, PR #592).
      const { sessions: liveSessions, sessionsLoaded } = useDashboardStore.getState();
      const stored = liveSessions.find((s) => s.id === props.params.sessionId);
      const sessionGone =
        bag.sessionExited ||
        (sessionsLoaded && !stored) ||
        stored?.status === "killed" ||
        stored?.status === "exited";
      if (sessionGone) {
        setStatus("ended");
        return;
      }
      const reconnectPrefs = prefsRef.current.reconnect;
      if (!reconnectPrefs.enabled || bag.reconnectAttempt >= reconnectPrefs.maxAttempts) {
        setStatus("failed");
        return;
      }
      const delay = Math.min(
        RECONNECT_BASE_DELAY_MS * 2 ** bag.reconnectAttempt,
        RECONNECT_MAX_DELAY_MS,
      );
      bag.reconnectAttempt += 1;
      bag.reconnectTimer = setTimeout(connect, delay);
    });
  }

  return { connect };
}
