import type { FastifyInstance } from "fastify";
import type { WebSocket as NodeWebSocket, RawData } from "ws";
import { getHostRow, isHostApproved } from "../services/host-registry.js";
import { refreshHostProtocolSoon } from "../services/host-agents.js";
import { checkMachineCredential, markChannelConnected } from "../services/host-registry.js";
import { createMuxConnection } from "../services/ssh-agent-mux.js";
import { bindChannelHost, unbindChannelHost } from "../services/agent-channel-tunnel.js";
import { AGENT_OPERATIONS, localProtocolInfo } from "../shared/agent-protocol.js";
import { appVersion } from "../services/app-version.js";
import { timingSafeTokenMatch } from "../services/crypto-utils.js";
import {
  AGENT_CHANNEL_HANDSHAKE_TIMEOUT_MS,
  AGENT_CHANNEL_MAX_BUFFERED_BYTES,
  AGENT_CHANNEL_MAX_CHANNELS,
  AGENT_CHANNEL_MAX_PREVIEW_CHANNELS,
  AGENT_CHANNEL_MAX_PREVIEW_WS_CHANNELS,
  AGENT_CHANNEL_MAX_STREAM_CHANNELS,
  AGENT_CHANNEL_CREDENTIAL_RECHECK_MS,
  AGENT_CHANNEL_MAX_HANDSHAKE_BYTES,
  AGENT_CHANNEL_PATH,
  AGENT_CHANNEL_SUPERSEDE_WARN_WINDOW_MS,
  AgentChannelCloseCode,
  carriedOperationsFor,
  parseAuthFrame,
  protocolMismatch,
  type AgentChannelErrorCode,
  type AgentChannelReadyFrame,
} from "../shared/agent-channel.js";
import type { ConnectedAgentChannel } from "../plugins/agent-channel.js";
import { syncBackgroundPool } from "../services/background-pool.js";

// Issue #2450 — the primary side of an execution agent's OUTBOUND channel.
// Modelled on routes/agent-bridge.ts (exempt from the normal auth gate, first
// JSON frame within a handshake timeout, then the mux), but authenticated by
// the host's machine credential (#2568) and bound to that host id. It carries
// request/response operations (#2451; streams follow in #2571). Contract:
// docs/agent-channel.md.

const CONNECT_RATE_LIMIT = { max: 30, timeWindow: "1 minute" };

function reject(
  app: FastifyInstance,
  socket: NodeWebSocket,
  code: AgentChannelErrorCode,
  message: string,
  hostId?: string,
): void {
  // hostId is peer-supplied and unauthenticated here: cap it before logging.
  app.log.warn({ hostId: hostId?.slice(0, 64), code }, "agent-channel handshake rejected");
  if (socket.readyState !== socket.OPEN) return;
  socket.send(JSON.stringify({ type: "error", code, message }));
  socket.close();
}

/** Closes the host's channel, if any. Used on revoke / delete. */
export function closeAgentChannel(app: FastifyInstance, hostId: string, code: number): void {
  if (code === AgentChannelCloseCode.Revoked) unbindChannelHost(app, hostId);
  app.agentChannels.get(hostId)?.close(code, "closed by primary");
}

/**
 * A renewal succeeded for this host: if it presented the credential the live
 * channel holds, the channel moves to the newly issued one (#4406). Without
 * this the second renewal evicts that credential and closes a healthy channel.
 * A renewal that presented any other credential leaves the entry alone, and a
 * superseded entry is no longer in the map.
 */
export function followCredentialRenewal(
  app: FastifyInstance,
  hostId: string,
  presented: string,
  issued: string,
): void {
  const entry = app.agentChannels.get(hostId);
  if (entry && timingSafeTokenMatch(presented, entry.credential)) entry.credential = issued;
}

/** Test seam: how often an open channel's credential is re-validated. */
let credentialRecheckMs = AGENT_CHANNEL_CREDENTIAL_RECHECK_MS;
export function overrideCredentialRecheckForTests(ms: number): () => void {
  const previous = credentialRecheckMs;
  credentialRecheckMs = ms;
  return () => {
    credentialRecheckMs = previous;
  };
}

export async function agentChannelRoute(app: FastifyInstance) {
  // When each host was last superseded, to spot two daemons on one credential.
  const lastSupersededAt = new Map<string, number>();
  app.get(
    AGENT_CHANNEL_PATH,
    {
      websocket: true,
      config: { rateLimit: CONNECT_RATE_LIMIT },
      // A non-101 answer (429, 403, 404) leaves no other trace.
      onResponse: (request, reply, done) => {
        if (reply.statusCode !== 101) {
          app.log.warn(
            { url: request.url.split("?")[0], statusCode: reply.statusCode },
            "agent-channel websocket upgrade rejected",
          );
        }
        done();
      },
    },
    (socket: NodeWebSocket) => {
      let handshakeDone = false;
      const timer = setTimeout(() => {
        if (!handshakeDone) socket.terminate();
      }, AGENT_CHANNEL_HANDSHAKE_TIMEOUT_MS);
      timer.unref?.();
      socket.once("close", () => clearTimeout(timer));

      function onFirstFrame(data: RawData, isBinary: boolean): void {
        socket.off("message", onFirstFrame);
        clearTimeout(timer);
        handshakeDone = true;
        if (isBinary) return reject(app, socket, "bad-handshake", "first frame must be JSON");
        const text = (
          Array.isArray(data)
            ? Buffer.concat(data)
            : data instanceof ArrayBuffer
              ? Buffer.from(data)
              : data
        ).toString("utf8");
        if (text.length > AGENT_CHANNEL_MAX_HANDSHAKE_BYTES) {
          return reject(app, socket, "bad-handshake", "handshake frame too large");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return reject(app, socket, "bad-handshake", "first frame must be valid JSON");
        }
        const auth = parseAuthFrame(parsed);
        if (!auth) {
          return reject(
            app,
            socket,
            "bad-handshake",
            "expected {type:'auth', hostId, credential, protocol}",
          );
        }

        // Credential first: an unauthenticated peer learns nothing about
        // protocol support.
        const check = checkMachineCredential(app, auth.hostId, auth.credential);
        if (check === "revoked") {
          return reject(app, socket, "revoked", "machine identity revoked", auth.hostId);
        }
        if (check !== "ok") {
          return reject(
            app,
            socket,
            "invalid-credential",
            "invalid or expired credential",
            auth.hostId,
          );
        }
        const mismatch = protocolMismatch(auth.protocol);
        if (mismatch) return reject(app, socket, "incompatible-protocol", mismatch, auth.hostId);

        const hostId = auth.hostId;
        const supported = new Set<string>(AGENT_OPERATIONS);
        const negotiated = auth.protocol.operations.filter((op) => supported.has(op));

        // A newer connection deterministically replaces the older one: the
        // old one is closed (and its channels, so in-flight work is
        // cancelled) BEFORE the new one is registered.
        const previous = app.agentChannels.get(hostId);
        if (previous) {
          const now = Date.now();
          const last = lastSupersededAt.get(hostId);
          if (last !== undefined && now - last <= AGENT_CHANNEL_SUPERSEDE_WARN_WINDOW_MS) {
            // Host id only: never the credential or peer-supplied detail.
            app.log.warn(
              { hostId },
              "[agent-channel] host superseded twice within 60s: two daemons appear to share one machine credential",
            );
          }
          lastSupersededAt.set(hostId, now);
          previous.close(AgentChannelCloseCode.Superseded, "superseded by a newer connection");
        }

        const mux = createMuxConnection(socket, {
          channelIdParity: "even",
          maxChannels: AGENT_CHANNEL_MAX_CHANNELS,
          maxStreamChannels: AGENT_CHANNEL_MAX_STREAM_CHANNELS,
          maxPreviewChannels: AGENT_CHANNEL_MAX_PREVIEW_CHANNELS,
          maxPreviewWsChannels: AGENT_CHANNEL_MAX_PREVIEW_WS_CHANNELS,
          maxBufferedBytes: AGENT_CHANNEL_MAX_BUFFERED_BYTES,
        });
        const carried = carriedOperationsFor(negotiated);
        const entry: ConnectedAgentChannel = {
          hostId,
          socket,
          mux,
          connectedAt: Date.now(),
          protocolVersion: auth.protocol.protocolVersion,
          negotiatedOperations: negotiated,
          carriedOperations: carried,
          terminal: null,
          credential: auth.credential,
          close: (code, reason) => {
            if (code === AgentChannelCloseCode.Revoked) entry.terminal = "revoked";
            else if (code === AgentChannelCloseCode.Expired) entry.terminal = "expired";
            // Our code first, then the mux teardown: mux.close() skips its
            // own plain socket.close() once the socket is no longer OPEN,
            // and cancels every channel (and so its in-flight work) now.
            if (socket.readyState === socket.OPEN) socket.close(code, reason);
            mux.close();
          },
        };
        // `ready` goes out BEFORE anything below can open a mux channel: the
        // stream fanouts may open one synchronously, and the agent only starts
        // its mux after reading this frame, so a binary open arriving first is
        // read as an unrecognized handshake reply and the connection is dropped.
        const ready: AgentChannelReadyFrame = {
          type: "ready",
          hostId,
          protocolVersion: localProtocolInfo().protocolVersion,
          negotiatedOperations: negotiated,
          carriedOperations: carried,
          primaryVersion: appVersion,
        };
        socket.send(JSON.stringify(ready));
        app.agentChannels.set(hostId, entry);
        markChannelConnected(app, hostId);
        // Request/response operations are carried (#2451) once negotiated;
        // the agent serves them, so a peer-initiated channel is refused.
        if (carried.length > 0) bindChannelHost(app, hostId, carried);
        else unbindChannelHost(app, hostId);
        // Streams (events, control relay, ssh-agent) of a bound host ride this
        // channel. An outbound-only host (#2636) can start them only now; a host
        // that also has an address skipped them while the channel was down (the
        // fanouts treat a bound host with its channel down as unreachable), so
        // they would otherwise wait out their backoff. Rebuild them now.
        {
          const opts = { forceReconnect: [hostId] };
          app.reconfigureRemoteEventSubscriptions?.(opts);
          app.reconfigureSshAgentFanout?.(opts);
          app.reconfigureControlRelayFanout?.(opts);
        }
        // Issue #4205 — a host that was offline or restarted catches up.
        void syncBackgroundPool(app, hostId);
        mux.onChannel((channel) => channel.close());

        // Re-validate this channel's credential (the one it authenticated with,
        // or what its agent has since renewed it to) while it is open (#2451):
        // connect-time only would let a channel outlive its 90-day expiry or the
        // end of the previous-credential grace window.
        // Revocation and host deletion close it directly (closeAgentChannel).
        const recheck = setInterval(() => {
          const result = checkMachineCredential(app, hostId, entry.credential);
          if (result === "ok") return;
          app.log.info({ hostId, result }, "agent channel credential no longer valid");
          if (result === "revoked") unbindChannelHost(app, hostId);
          entry.close(
            result === "revoked" ? AgentChannelCloseCode.Revoked : AgentChannelCloseCode.Expired,
            result === "revoked" ? "identity revoked" : "credential expired",
          );
        }, credentialRecheckMs);
        recheck.unref?.();
        mux.onClose((reason) => {
          clearInterval(recheck);
          // Only remove OUR entry: a superseding connection may already own the slot.
          if (app.agentChannels.get(hostId) === entry) app.agentChannels.delete(hostId);
          app.log.info({ hostId, reason }, "agent channel closed");
        });
        app.log.info({ hostId, protocolVersion: entry.protocolVersion }, "agent channel ready");
        // Issue #4881 — an agent that restarted before the heartbeat noticed
        // would otherwise keep its old CLI list until the TTL lapsed.
        if (isHostApproved(getHostRow(app, hostId)!)) refreshHostProtocolSoon(app, hostId);
      }
      socket.on("message", onFirstFrame);
    },
  );
}
