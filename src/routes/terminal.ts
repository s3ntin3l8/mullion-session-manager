import type { FastifyInstance } from "fastify";
import { getProjectRow, getSessionRow, touchSessionAttached } from "../services/session-store.js";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import { resolveSessionHostId } from "../services/session-live-info.js";
import { attachParamsFromRow, type AttachSessionParams } from "../services/session-adopt.js";
import { getRemoteHostClient } from "../services/remote-host-client.js";
import { SocketChannel, type SocketLike } from "../services/socket-channel.js";
import { joinMicrophonePane, parseMicrophoneFrame } from "../services/microphone.js";
// The attach core and its backpressure bounds live in a service: the
// agent-side `/internal/ws/attach` path (services/internal-streams.ts) needs
// them too, and a service importing a route inverts the layering (issue
// #2413). Re-exported so every existing importer keeps its path.
import {
  attachSocketToSession,
  launchingSessionIds,
  BACKPRESSURE_MAX_BUFFERED_BYTES,
  RESYNC_DRAIN_BYTES,
  RESYNC_POLL_INTERVAL_MS,
  INPUT_QUEUE_MAX_BYTES,
  frameBytes,
} from "../services/session-attach.js";
export { attachSocketToSession };
// ResizeMessage/ExitedMessage physically live in src/shared/ws-protocol.ts
// (imported by the frontend from the same file too — see TerminalPane.tsx's
// own import) as TerminalWSMessage's two arms. ResizeMessage used to be a
// module-private (non-exported) `interface` declared here; ExitedMessage
// never had a named type at all — this was a bare `{ type: "exited" }`
// object literal. Both are now exported from here for the first time (no
// prior importer to preserve), purely so a reader of this file can jump
// straight to the canonical definition instead of one more hop through
// ws-protocol.ts.
import type {
  ResizeMessage,
  ExitedMessage,
  GeometryMessage,
  ResyncMessage,
  ResyncRequestMessage,
} from "../shared/ws-protocol.js";

import { unsettledHandoffSessionIds } from "../services/session-handoff-recovery.js";
export type { ResizeMessage, ExitedMessage, GeometryMessage, ResyncMessage, ResyncRequestMessage };

// Close code the remote proxy uses to make the browser reconnect (and so
// replay) after it dropped upstream output, when the agent can't resync in
// place (an older agent that never acks) — see proxyToRemoteAttach.
const WS_CLOSE_RESYNC = 4001;
// How long the proxy waits for the agent's {type:"resync"} ack after sending
// a resync-request before assuming an older agent and falling back.
const REMOTE_RESYNC_ACK_TIMEOUT_MS = 3000;

export type { AttachSessionParams };

/**
 * The remote counterpart to attachSocketToSession above: opens an upstream
 * WS to the owning agent's `/internal/ws/attach` and pipes bytes both ways
 * — not a free pass-through (issue #26's design plan §6):
 *   - browser→agent: forward every frame raw (binary input, JSON resize).
 *   - agent→browser: forward raw but replicate attachSocketToSession's own
 *     `bufferedAmount` backpressure drop, and keep reading the upstream
 *     socket regardless so a slow browser tab never stalls the agent.
 *   - close/error: agent side closing closes the browser (the frontend's
 *     own reconnect/backoff then takes over); browser closing closes the
 *     agent side; a failed upstream open closes the browser with a logged
 *     reason rather than hanging the upgrade.
 * The primary (not the agent, which has no DB) owns `lastAttachedAt` —
 * already written by the caller before this is invoked.
 */
export function proxyToRemoteAttach(
  app: FastifyInstance,
  browserSocket: SocketLike,
  hostId: string,
  opts: AttachSessionParams,
): void {
  const closeBrowser = () => {
    if (browserSocket.readyState === browserSocket.OPEN) browserSocket.close();
  };

  let upstream: ReturnType<ReturnType<typeof getRemoteHostClient>["streams"]["attach"]>;
  try {
    upstream = getRemoteHostClient(app, hostId).streams.attach(opts);
  } catch (err) {
    app.log.error({ err, hostId, sessionId: opts.id }, "failed to open remote terminal attach");
    closeBrowser();
    return;
  }

  const closeUpstream = () => {
    if (upstream.readyState === upstream.OPEN || upstream.readyState === upstream.CONNECTING) {
      upstream.close();
    }
  };

  // Registered unconditionally, not inside upstream's "open" handler: the
  // upstream connect can take up to REQUEST_TIMEOUT_MS, and gating these on
  // "open" meant keystrokes typed during that window were silently dropped
  // (the forwarding check below already no-ops until upstream is OPEN), and
  // a browser tab closed before the upstream even opened never registered
  // closeUpstream at all — leaking that connection. Same backpressure drop
  // as the agent->browser direction below, applied to this direction too —
  // a slow/misbehaving agent must not let this browser->agent buffer grow
  // unbounded.
  //
  // Frames arriving while upstream is still CONNECTING (including the
  // browser's first resize) are queued up to INPUT_QUEUE_MAX_BYTES and
  // flushed on "open" rather than dropped.
  const queued: Array<{ data: Parameters<typeof upstream.send>[0]; isBinary: boolean }> = [];
  let queuedBytes = 0;
  browserSocket.on("message", (data, isBinary) => {
    // Microphone frames end on the primary (services/microphone.ts).
    if (parseMicrophoneFrame(data, isBinary)) return;
    if (upstream.readyState === upstream.CONNECTING) {
      queuedBytes += frameBytes(data);
      if (queuedBytes <= INPUT_QUEUE_MAX_BYTES) queued.push({ data, isBinary });
      return;
    }
    if (upstream.readyState !== upstream.OPEN) return;
    if (upstream.bufferedAmount > BACKPRESSURE_MAX_BUFFERED_BYTES) return;
    upstream.send(data, { binary: isBinary });
  });
  browserSocket.on("close", closeUpstream);

  // Also unconditional (not nested in "open"): if the upstream socket
  // itself closes/errors before ever opening — a connection reset, the
  // agent dropping mid-handshake — closeBrowser must still run. Only the
  // "message" handler stays inside "open", since messages can't arrive
  // before that anyway.
  upstream.on("close", closeBrowser);
  upstream.on("error", (err) => {
    app.log.error({ err, hostId, sessionId: opts.id }, "remote terminal ws upstream error");
    closeBrowser();
  });

  // In-place resync (issue #1539). After the first dropped upstream chunk the
  // proxy is "dirty": binary output is discarded until the browser's buffer
  // drains, then a resync-request goes upstream ("awaiting") and output stays
  // discarded until the agent's {type:"resync"} frame — forwarded to the
  // browser as-is — marks the start of the replay. No ack within the timeout
  // means an older agent: fall back to closing for a reconnect-replay.
  let resyncState: "live" | "dirty" | "awaiting" = "live";
  let resyncTimer: ReturnType<typeof setInterval> | ReturnType<typeof setTimeout> | undefined;
  const clearResyncTimer = () => {
    if (resyncTimer) {
      clearInterval(resyncTimer);
      clearTimeout(resyncTimer);
    }
    resyncTimer = undefined;
  };
  const closeForReconnect = () => {
    clearResyncTimer();
    // A control-socket SocketChannel has no close-code or reconnect
    // semantics (its close() takes a `notify` flag, not a code): end the
    // stream plainly so the client sees {type:"closed"} and re-attaches.
    if (browserSocket instanceof SocketChannel) return closeBrowser();
    (browserSocket as { close(code?: number, reason?: string): void }).close(
      WS_CLOSE_RESYNC,
      "resync",
    );
  };
  const requestUpstreamResync = () => {
    if (upstream.readyState !== upstream.OPEN) return closeForReconnect();
    resyncState = "awaiting";
    const request: ResyncRequestMessage = { type: "resync-request" };
    upstream.send(JSON.stringify(request), { binary: false });
    resyncTimer = setTimeout(closeForReconnect, REMOTE_RESYNC_ACK_TIMEOUT_MS);
    resyncTimer.unref();
  };
  const startResyncDrainWatch = () => {
    resyncState = "dirty";
    resyncTimer = setInterval(() => {
      if (browserSocket.readyState !== browserSocket.OPEN) return clearResyncTimer();
      if (browserSocket.bufferedAmount > RESYNC_DRAIN_BYTES) return;
      clearResyncTimer();
      requestUpstreamResync();
    }, RESYNC_POLL_INTERVAL_MS);
    resyncTimer.unref();
  };
  const isResyncAck = (data: unknown): boolean => {
    try {
      return (JSON.parse(String(data)) as { type?: unknown } | null)?.type === "resync";
    } catch {
      return false;
    }
  };
  browserSocket.on("close", clearResyncTimer);
  upstream.on("close", clearResyncTimer);

  upstream.once("open", () => {
    // `resumed` (outbound channel only, #2571): the agent confirms this attach
    // re-establishes one the lost link carried; the scrollback replay on attach
    // is what resynchronizes the terminal.
    app.log.info(
      { hostId, sessionId: opts.id, resumed: (upstream as { resumed?: boolean }).resumed === true },
      "remote terminal ws attached",
    );
    for (const frame of queued.splice(0)) upstream.send(frame.data, { binary: frame.isBinary });

    upstream.on("message", (data, isBinary) => {
      if (browserSocket.readyState !== browserSocket.OPEN) return;
      if (resyncState === "awaiting" && !isBinary && isResyncAck(data)) {
        clearResyncTimer();
        resyncState = "live";
      } else if (resyncState !== "live") {
        // Control frames (exited, geometry) are tiny and must not be lost;
        // only the PTY bytes are discarded mid-resync.
        if (isBinary) return;
      } else if (isBinary && browserSocket.bufferedAmount > BACKPRESSURE_MAX_BUFFERED_BYTES) {
        startResyncDrainWatch();
        return;
      }
      browserSocket.send(data, { binary: isBinary });
    });
  });
  upstream.once("unexpected-response", (_req, res) => {
    app.log.error(
      { hostId, sessionId: opts.id, statusCode: res.statusCode },
      "agent rejected remote terminal attach",
    );
    closeBrowser();
  });
}

/** Why a session's launch is not settled yet, if it is not: retry later. */
function pendingLaunch(app: FastifyInstance, sessionId: number): string | undefined {
  if (launchingSessionIds(app).has(sessionId)) return "This session is still launching";
  // Issue #4152 — recovery owns a handoff launch nobody has confirmed.
  if (unsettledHandoffSessionIds(app).has(sessionId)) {
    return "This session's launch is still being confirmed on its host";
  }
  return undefined;
}

export interface AttachResult {
  ok: boolean;
  status?: number;
  error?: string;
}

/** The row of a session that can be attached to, or why it cannot. */
function findAttachableSession(app: FastifyInstance, sessionId: number) {
  // control-socket.ts's `sessions.attach` has no upgrade step to check this
  // first: a non-numeric id would otherwise 404 as "No session NaN".
  if (!Number.isInteger(sessionId)) {
    return { ok: false, status: 400, error: "sessionId must be an integer" } as const;
  }
  const row = getSessionRow(app.db, sessionId);
  if (!row) return { ok: false, status: 404, error: `No session ${sessionId}` } as const;
  if (row.status === "killed") {
    return { ok: false, status: 400, error: `Session ${sessionId} was killed` } as const;
  }
  // "exited" (session-reconciler.ts) means the program already ended on its
  // own and the master is gone — same reasoning as "killed": there
  // is no program left to connect to.
  if (row.status === "exited") {
    return { ok: false, status: 400, error: `Session ${sessionId} exited` } as const;
  }
  const pending = pendingLaunch(app, sessionId);
  if (pending) return { ok: false, status: 409, error: pending } as const;
  return { ok: true, row } as const;
}

/**
 * Phase 4 (#186) — the DB-aware counterpart to attachSocketToSession: does
 * the row/status lookup, `lastAttachedAt` write, and local-vs-remote host
 * dispatch in one call, returning a typed failure instead of throwing.
 *
 * Used by /ws/terminal's connection handler (after `preValidation` has
 * already run the same check, so a bad id fails the *upgrade* with a real HTTP
 * status) and by control-socket.ts's `sessions.attach`, for which this return
 * value is the only chance to report one.
 */
export function resolveAndAttach(
  app: FastifyInstance,
  socket: SocketLike,
  { sessionId, cols, rows }: { sessionId: number; cols: number; rows: number },
): AttachResult {
  const found = findAttachableSession(app, sessionId);
  if (!found.ok) return found;
  const { row } = found;

  const project = getProjectRow(app.db, row.projectId);
  // B9 — currently unreachable given the DB's notNull FK + `foreign_keys =
  // ON` (a session row always has a real project), but every sibling lookup
  // in this codebase (routes/sessions.ts) guards a possibly-empty select
  // before dereferencing it, and this function is also reached from
  // control-socket.ts's `sessions.attach` op with no preValidation at all —
  // defense-in-depth against an uncatchable TypeError inside a WS handler
  // after the upgrade has already completed, where there's no HTTP response
  // left to fail cleanly. Checked before the lastAttachedAt write below so a
  // request that's about to fail never mutates the row first.
  if (!project) {
    return { ok: false, status: 404, error: `No project ${row.projectId}` };
  }
  touchSessionAttached(app.db, sessionId);

  const attachOpts = attachParamsFromRow(app, row, project, { cols, rows });

  // Issue #1722 / roadmap 8.8 — the SESSION's host: attaching reaches for
  // the pty this session actually runs under, and a session placed on a
  // host of its own (the placement half, #1724) has its pty THERE. With
  // the host taken from the project, the attach would be proxied to the
  // machine that does not hold the session — and the local attach would
  // fail the same way the reconciler would.
  const sessionHostId = resolveSessionHostId(app, row);
  if (sessionHostId === LOCAL_HOST_ID) {
    attachSocketToSession(app, socket, attachOpts);
  } else {
    proxyToRemoteAttach(app, socket, sessionHostId, attachOpts);
  }
  return { ok: true };
}

export async function terminalRoute(app: FastifyInstance) {
  app.get(
    "/ws/terminal",
    {
      websocket: true,
      // Runs before the WS upgrade completes (@fastify/websocket respects
      // the normal Fastify request lifecycle up to onRequest/preValidation),
      // so an unknown or killed sessionId gets a real HTTP error response
      // instead of an upgrade that immediately closes.
      preValidation: async (request, reply) => {
        const query = request.query as Record<string, string | undefined>;
        const sessionId = Number(query.sessionId);
        if (!Number.isInteger(sessionId)) {
          return reply.badRequest("sessionId query param is required");
        }

        const found = findAttachableSession(app, sessionId);
        if (!found.ok) return reply.getHttpError(found.status, found.error);
      },
    },
    (socket, req) => {
      const query = req.query as Record<string, string | undefined>;
      const sessionId = Number(query.sessionId);
      const cols = Number(query.cols) || 80;
      const rows = Number(query.rows) || 24;

      // The upgrade has already completed, so a failure here (a race with
      // preValidation, e.g. a kill in between) can only close the socket.
      const result = resolveAndAttach(app, socket, { sessionId, cols, rows });
      if (!result.ok) {
        app.log.warn(
          { sessionId, status: result.status, error: result.error },
          "terminal ws attach failed after upgrade, closing",
        );
        socket.close();
        return;
      }
      // Here, not in resolveAndAttach: a control-socket client must not be
      // able to send audio.
      joinMicrophonePane(app, sessionId, socket);
    },
  );
}
