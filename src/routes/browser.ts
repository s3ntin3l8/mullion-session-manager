import { STATUS_CODES } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import { CHANNEL_FAILURE_TOO_LARGE, ChannelStreamFailure } from "../services/channel-socket.js";
import {
  AGENT_CHANNEL_MAX_STREAM_MESSAGE_BYTES,
  formatByteLimit,
} from "../shared/agent-channel.js";
import { getSessionRow, type SessionRow } from "../services/browser-store.js";
import type { BrowserTarget } from "../services/browser-manager.js";
import { resolveSessionBrowserTarget } from "../services/browser-target.js";
import { beginBrowserAttach, recordBindingOrRelease } from "../services/session-browsers.js";
import { getRemoteHostClient } from "../services/remote-host-client.js";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import {
  attachSocketToBrowser,
  BACKPRESSURE_MAX_BUFFERED_BYTES,
  type AttachBrowserParams,
} from "../services/browser-attach.js";
import { isSafeNavigationUrl } from "../services/url-guard.js";

export { attachSocketToBrowser, isSafeNavigationUrl };
export type { AttachBrowserParams };

// Phase 3, issue #180 — streams a project's Playwright-controlled Chromium
// page to the frontend BrowserPane (#181) as binary JPEG frames over
// WebSocket, and proxies mouse/keyboard/navigation input back. Modeled on
// src/services/session-attach.ts's attachSocketToSession: preValidation rejects a
// bad request before the upgrade, backpressure drops frames rather than
// queuing them, and per-connection state is torn down on socket close.
//
// Keyed by :sessionId (matching #180's own route shape) but resolves to the
// session's *execution target* browser (issue #2448) — BrowserManager pools
// one Chromium instance per target (project + host + checkout), not per
// session, so sessions sharing a checkout share a browser and a session on
// another host or worktree gets its own. The target is resolved through the
// shared execution-context resolver and bound when the panel opens.
//
// Frame capture is per-connection, not fanned out from a single shared
// capture loop: simpler and correct for the common case (one viewer per
// project), at the cost of duplicate screenshot() calls if multiple
// sessions in the same project open a BrowserPane simultaneously. Worth
// revisiting (a shared per-project broadcaster) if that turns out to matter
// in practice.

// How long a remote agent has to open the browser WebSocket upstream before the
// attach is given up (and its in-flight claim on the target released).
export const REMOTE_BROWSER_OPEN_TIMEOUT_MS = 15_000;

// `clipboard`/`copy`/`cut` flow through this proxy unchanged, like every
// other control message: it forwards opaque JSON bytes in both directions
// with no per-type handling. The one caveat is the backpressure drop each
// direction already has below — a control frame sent while the buffered
// bytes exceed BACKPRESSURE_MAX_BUFFERED_BYTES is silently dropped just like
// a JPEG frame would be, so delivery isn't guaranteed under sustained
// backpressure (pre-existing behavior, not new to these message types).
export function proxyToRemoteBrowser(
  app: FastifyInstance,
  browserSocket: WebSocket,
  sessionId: number,
  target: BrowserTarget,
): void {
  const { hostId } = target;
  // The binding is recorded only once the upstream is open, so a failed
  // upstream leaves none; until then the attach is in flight, which keeps a
  // session ending meanwhile from closing the target.
  const attachDone = beginBrowserAttach(target);
  const closeBrowser = () => {
    attachDone();
    if (browserSocket.readyState === browserSocket.OPEN) browserSocket.close();
  };
  // A failure once the upstream is open is a dropped stream, not a refusal:
  // without the code the pane reconnects.
  let opened = false;
  const fail = (message: string): void => {
    attachDone();
    if (browserSocket.readyState === browserSocket.OPEN) {
      const code = opened ? undefined : "attach_refused";
      browserSocket.send(JSON.stringify({ type: "error", code, message }));
      browserSocket.close();
    }
  };

  let upstream: ReturnType<ReturnType<typeof getRemoteHostClient>["browser"]["openSocket"]>;
  try {
    upstream = getRemoteHostClient(app, hostId).browser.openSocket(sessionId, target);
  } catch (err) {
    app.log.error({ err, hostId, sessionId }, "failed to open remote browser WS upgrade");
    fail(err instanceof Error && err.message ? err.message : `Host ${hostId} is unreachable`);
    return;
  }

  const closeUpstream = () => {
    if (upstream.readyState === upstream.OPEN || upstream.readyState === upstream.CONNECTING) {
      upstream.close();
    }
  };

  browserSocket.on("message", (data, isBinary) => {
    if (upstream.readyState !== upstream.OPEN) return;
    if (upstream.bufferedAmount > BACKPRESSURE_MAX_BUFFERED_BYTES) return;
    upstream.send(data, { binary: isBinary });
  });
  browserSocket.on("close", closeUpstream);
  // A socket error must not escape as an uncaught exception; the close that
  // follows tears everything down.
  browserSocket.on("error", (err) => {
    app.log.warn({ err, hostId, sessionId }, "browser socket error");
  });

  // An upstream that neither opens nor fails would keep the attach window (and
  // so the target) pinned forever.
  const openTimer = setTimeout(() => {
    app.log.warn({ hostId, sessionId }, "remote browser ws upstream did not open in time");
    fail(`Host ${hostId} did not answer in time`);
    closeUpstream();
  }, REMOTE_BROWSER_OPEN_TIMEOUT_MS);
  openTimer.unref();

  let refused = false;
  upstream.on("close", () => {
    clearTimeout(openTimer);
    closeBrowser();
  });
  upstream.on("error", (err) => {
    clearTimeout(openTimer);
    if (refused) return;
    if (err instanceof ChannelStreamFailure && err.code === CHANNEL_FAILURE_TOO_LARGE) {
      app.log.error(
        { err, hostId, sessionId, maxBytes: AGENT_CHANNEL_MAX_STREAM_MESSAGE_BYTES },
        "remote browser stream exceeds the outbound channel's message limit",
      );
      fail(
        `Host ${hostId}'s browser stream exceeded the ${formatByteLimit(
          AGENT_CHANNEL_MAX_STREAM_MESSAGE_BYTES,
        )} limit of the outbound channel to this host`,
      );
      return;
    }
    app.log.error({ err, hostId, sessionId }, "remote browser ws upstream error");
    fail(err instanceof Error && err.message ? err.message : `Host ${hostId} is unreachable`);
  });
  upstream.once("unexpected-response", (_req, res) => {
    refused = true;
    clearTimeout(openTimer);
    (res as { resume?: () => void }).resume?.();
    if (res.statusCode === 404) {
      app.log.warn(
        { hostId, sessionId, statusCode: res.statusCode },
        "remote browser ws route missing on agent",
      );
      fail(`Host ${hostId} does not support the browser socket — update its agent`);
    } else {
      const reason = (res.statusMessage ?? "").trim();
      const usable = reason !== "" && reason !== STATUS_CODES[res.statusCode ?? 0] ? reason : "";
      const message = `Host ${hostId} did not accept the browser socket${usable === "" ? "" : `: ${usable}`}`;
      app.log.warn(
        { hostId, sessionId, status: res.statusCode, message },
        "remote browser ws upstream refused the socket",
      );
      fail(message);
    }
    closeUpstream();
  });
  upstream.on("open", () => {
    opened = true;
    clearTimeout(openTimer);
    // A viewer that left while the upstream was connecting binds nothing.
    if (browserSocket.readyState !== browserSocket.OPEN) {
      attachDone();
      closeUpstream();
      return;
    }
    if (!recordBindingOrRelease(app, sessionId, target, attachDone)) {
      const message = "Could not bind this session to its browser";
      browserSocket.send(JSON.stringify({ type: "error", code: "attach_refused", message }));
      closeUpstream();
      browserSocket.close();
    }
  });
  upstream.on("message", (data, isBinary) => {
    if (browserSocket.readyState !== browserSocket.OPEN) return;
    if (browserSocket.bufferedAmount > BACKPRESSURE_MAX_BUFFERED_BYTES) return;
    browserSocket.send(data, { binary: isBinary });
  });
}

export async function browserRoute(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { sessionId: string } }>(
    "/ws/browser/:sessionId",
    {
      websocket: true,
      // Same "reject before upgrade" posture as terminal.ts's route.
      preValidation: async (request, reply) => {
        if (!app.browserEnabled) {
          return reply.badRequest(
            "Browser feature is disabled — turn it on in Settings → Browser (or set BROWSER_ENABLED=true), then restart the Mullion server.",
          );
        }

        const sessionId = Number(request.params.sessionId);
        if (!Number.isInteger(sessionId)) {
          return reply.badRequest("sessionId path param is required");
        }

        const row = getSessionRow(app, sessionId);
        if (!row) return reply.notFound(`No session ${sessionId}`);
        if (row.status === "killed") return reply.badRequest(`Session ${sessionId} was killed`);
        if (row.status === "exited") return reply.badRequest(`Session ${sessionId} exited`);
      },
    },
    (socket, req) => {
      // preValidation above already confirmed this session exists.
      const sessionId = Number(req.params.sessionId);
      const row = getSessionRow(app, sessionId) as SessionRow; // confirmed by preValidation
      // The session's own host and checkout, resolved once when the panel
      // opens: the socket keeps this target for its whole life, and a refused
      // target is reported, never replaced by the project's.
      void resolveSessionBrowserTarget(app, row.projectId, sessionId)
        .then((resolved) => {
          if (!resolved.ok) {
            app.log.warn({ sessionId, reason: resolved.message }, "browser target unavailable");
            if (socket.readyState === socket.OPEN) {
              socket.send(
                JSON.stringify({
                  type: "error",
                  message: resolved.message,
                  code: resolved.code ?? "attach_refused",
                }),
              );
              socket.close();
            }
            return;
          }
          const { target } = resolved;
          if (target.hostId !== LOCAL_HOST_ID) {
            proxyToRemoteBrowser(app, socket, sessionId, target);
          } else {
            return attachSocketToBrowser(app, socket, { sessionId, target });
          }
        })
        .catch((err) => {
          app.log.error({ err, sessionId }, "failed to attach browser socket");
          if (socket.readyState === socket.OPEN) socket.close();
        });
    },
  );
}
