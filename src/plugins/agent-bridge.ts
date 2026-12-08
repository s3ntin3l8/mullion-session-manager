import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import type { WebSocket as NodeWebSocket } from "ws";
import type { MuxConnection } from "../services/ssh-agent-mux.js";

// Issue #820 — decorates `app.connectedBridges` (routes/agent-bridge.ts
// populates and reads it). A plain routes/ file's own `app.decorate()`
// call stays scoped to that file's own encapsulated registration context
// (Fastify/avvio's default) — this has to be a real plugin, wrapped in
// fastify-plugin, so the decoration is visible on the ROOT instance every
// other module (and the test suite) holds a reference to. See
// src/routes/internal.ts's own comment on the opposite, deliberate choice
// (staying scoped) for why "plain routes/ file" is the default to reach
// for, not this — this decoration specifically needs to be visible
// outside routes/agent-bridge.ts's own context, which is what makes it the
// exception. Registered before agentBridgeRoute in src/app.ts.
export const agentBridgePlugin = fp(async (app: FastifyInstance) => {
  app.decorate("connectedBridges", new Map<string, ConnectedBridge>());
});

/** A live, authenticated bridge connection — both the raw socket (identity
 * for the close-tracking dance in routes/agent-bridge.ts's `trackBridge`)
 * and the `MuxConnection` wrapping it (what ssh-agent-fanout.ts's
 * `pickBridge` calls `.openChannel()` on to pair an agent-side SSH-client
 * channel with one toward this bridge). Two fields, not just the
 * `MuxConnection` alone, because `trackBridge`'s own superseded-socket
 * check needs the raw socket identity — `MuxConnection` has no identity
 * of its own to compare against the `NodeWebSocket` a "close" listener
 * fires on. */
export interface ConnectedBridge {
  readonly socket: NodeWebSocket;
  readonly mux: MuxConnection;
  /** `Date.now()` at the moment this connection was tracked (PR5c). The
   * `bridges` table has no per-host scoping — any live bridge serves every
   * enrolled agent host — so when more than one is connected,
   * ssh-agent-fanout.ts's `pickBridge` needs a deterministic tiebreaker
   * (most recently connected wins) rather than relying on `Map` iteration
   * order, which reflects INSERTION order and does NOT move an existing
   * key to the end on a re-`set()` (trackBridge re-`set()`s the same
   * bridgeId key on every reconnect). */
  readonly connectedAt: number;
  /** The `bridges` row's own `priority` column at the moment this
   * connection was tracked (issue #1313) — a user-set tiebreak among
   * multiple enrolled bridges, consulted by ssh-agent-fanout.ts's
   * `pickBridge` within each of its health partitions. Stamped at connect
   * time (routes/agent-bridge.ts's `trackBridge`), the same "no DB read
   * inside the hot pickBridge path" shape as `connectedAt`/`lastPongAt` —
   * `pickBridge` runs on every SSH-agent channel open and must stay
   * synchronous and DB-free. A live reorder (PATCH /api/bridges/reorder)
   * updates this field on the live entry directly, in place, rather than
   * waiting for a reconnect to pick up the new value. */
  priority: number;
  /** `Date.now()` at the moment this bridge's MuxConnection last received
   * a PONG (issue #1051). `undefined` until the first PONG arrives — a
   * freshly-tracked bridge has never yet seen one (the first PING fires
   * up to `PING_INTERVAL_MS = 15s` after connect), and `pickBridge`
   * treats `undefined` as "no evidence of liveness, deprioritize but
   * don't exclude". Stamped by `routes/agent-bridge.ts`'s `trackBridge`
   * via `mux.onPong()` rather than read off `app.connectedBridges` here
   * so the wiring stays at the actual track-site. */
  lastPongAt: number | undefined;
  /** True when the last SSH-agent attempt on this bridge failed before a
   * usable reply (open error, early close, first-reply timeout, or
   * SSH_AGENT_FAILURE on REQUEST_IDENTITIES). Cleared on the next
   * successful reply or on reconnect. */
  agentFailed?: boolean;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Every currently-connected, authenticated bridge — keyed by
     * bridgeId. Populated by routes/agent-bridge.ts on a successful
     * handshake; entries are removed on socket close. Consumed by a later
     * PR's fan-out logic; nothing reads `.mux` yet besides this PR's own
     * tests. */
    connectedBridges: Map<string, ConnectedBridge>;
  }
}
