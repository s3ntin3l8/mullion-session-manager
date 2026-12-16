/**
 * Event-stream ops from the control-socket `OPS` table (move-only slice, issue #3889).
 */
import { attachAggregatedEventsSocket, attachLocalEventsSocket } from "../routes/events.js";
import { SocketChannel } from "../services/socket-channel.js";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import {
  sessionRowIsActive,
  childSessionIds,
  ownAndChildSessionFilter,
  resolveEventsSessionFilter,
} from "../services/control-session-authority.js";
import type { OpSpec } from "./control-socket-core.js";
import {
  STREAM_UNAVAILABLE,
  buildQueryUrl,
  owned,
  requireChannel,
  routeOp,
  streamSlotError,
} from "./control-socket-core.js";
import { childHostId } from "./control-socket-support.js";

export const eventOps: Record<string, OpSpec> = {
  // Phase 4 (#188) — opens a multiplexed notification-events stream on this
  // connection, keyed by this request's own `id`, exactly the same
  // multiplexing shape as sessions.attach above. Unlike sessions.attach,
  // this DOES send an explicit `{ok:true}` ack: attachLocalEventsSocket's
  // replay batch (routes/events.ts) can genuinely be empty (an idle system
  // with nothing buffered yet), unlike getScrollback()'s unconditionally
  // non-empty preamble — so there is no data frame guaranteed to arrive
  // that could serve as an implicit success signal the way it does for PTY
  // attach. The ack is sent AFTER attaching (which synchronously flushes
  // any replay events first), so a client can rely on: anything received
  // before the ack is replay, anything after is live.
  "events.subscribe": {
    scopes: ["full", "session"],
    handler: ({ app, conn, id, body, reply }) => {
      if (conn.socket === null) {
        reply(STREAM_UNAVAILABLE);
        return;
      }
      const slotError = streamSlotError(conn, id);
      if (slotError) {
        reply(slotError);
        return;
      }
      const channel = new SocketChannel(conn.socket, id);
      if (conn.scope === "session") {
        // Always a LOCAL session — a session-scoped connection's pin can
        // only ever resolve against this process's own PtyManager (see
        // attachAggregatedEventsSocket's own doc comment) — so there is no
        // multi-host aggregation to open here, only a same-process filter.
        if (body?.includeChildren === true) {
          // Opt-in: self plus the caller's own children. Like the other
          // owned ops, the caller's own row must be active when subscribing;
          // the stream then lives until the socket closes (unlike
          // events.query, which re-checks per request).
          if (!sessionRowIsActive(app, conn.sessionId!)) {
            reply({ ok: false, status: 403, error: "this session is no longer active" });
            return;
          }
          const ownId = Number(conn.sessionId);
          attachLocalEventsSocket(app, channel, {
            sessionFilter: ownAndChildSessionFilter(app, ownId),
            // Receiving a child's events is not writing its read cursor.
            seenFilter: (sessionId) => sessionId === ownId,
            // Issue #2125 — the session and its children may live on another host.
            includeRemote: true,
            remoteReplayIds: [ownId, ...childSessionIds(app, ownId)].filter(
              (sessionId) => childHostId(app, String(sessionId)) !== LOCAL_HOST_ID,
            ),
          });
        } else {
          attachLocalEventsSocket(app, channel, {
            sessionIdFilter: conn.sessionId!,
            includeRemote: true,
            remoteReplayIds:
              childHostId(app, conn.sessionId!) !== LOCAL_HOST_ID ? [Number(conn.sessionId)] : [],
          });
        }
      } else {
        attachAggregatedEventsSocket(app, channel);
      }
      conn.openChannels.set(id, channel);
      channel.on("close", () => {
        conn.openChannels.delete(id);
      });
      reply({ ok: true, status: 200 });
    },
  },
  // Forwards a "seen" cursor update on an already-open events.subscribe
  // stream — delivered as attachLocalEventsSocket's own
  // `{"type":"seen",...}` text control frame (routes/events.ts), the exact
  // same message a real /ws/events browser connection sends, so the cursor
  // logic itself lives in exactly one place. Deliberately silent on success
  // (no reply), same posture as sessions.input/resize; errors still reply.
  // A session-scoped connection naming a different session's id is
  // silently ignored by attachLocalEventsSocket's own filter (not rejected
  // with an error here) — matching how a session-scoped events.subscribe
  // never received that other session's events in the first place, so
  // there is nothing for this op to have corrupted.
  "events.seen": {
    scopes: ["full", "session"],
    handler: ({ conn, id, body, reply }) => {
      const channel = requireChannel(conn, id, reply);
      if (!channel) return;
      const sessionId = body?.sessionId;
      const seq = body?.seq;
      if (
        typeof sessionId !== "number" ||
        typeof seq !== "number" ||
        !Number.isFinite(sessionId) ||
        !Number.isFinite(seq)
      ) {
        reply({ ok: false, status: 400, error: "'sessionId' and 'seq' must be finite numbers" });
        return;
      }
      channel.emitMessage(Buffer.from(JSON.stringify({ type: "seen", sessionId, seq })), false);
    },
  },
  // Ends one events stream without affecting the connection or any other
  // stream multiplexed on it — same shape as sessions.detach.
  "events.unsubscribe": {
    scopes: ["full", "session"],
    handler: ({ conn, id, reply }) => {
      const channel = requireChannel(conn, id, reply);
      if (!channel) return;
      channel.close(false);
      reply({ ok: true, status: 200 });
    },
  },
  // Issue #213 (roadmap 4.7) — request/response, not a stream: unlike
  // events.subscribe (a live push feed), this queries the persisted
  // `session_events` history (src/plugins/event-store.ts) via GET
  // /api/events, one shot, same shape as sessions.list. Full scope may
  // query any session (or omit `sessionId` for every session); session
  // scope may query its own pinned session or one of its children — see
  // resolveEventsSessionFilter / resolveOwnedSessionId. Unlike
  // events.subscribe's `includeChildren`, the caller's row is re-checked on
  // every request.
  "events.query": routeOp(
    ["full", "session"],
    owned(({ app, conn, body }) => {
      const resolved = resolveEventsSessionFilter(app, conn, body);
      if (!resolved.ok) return resolved.reply;
      const queryBody: Record<string, unknown> = { ...body };
      if (resolved.sessionId !== undefined) queryBody.sessionId = resolved.sessionId;
      else delete queryBody.sessionId;
      return { method: "GET", url: buildQueryUrl("/api/events", queryBody) };
    }),
  ),
};
