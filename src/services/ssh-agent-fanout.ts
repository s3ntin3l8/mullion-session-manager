import type { FastifyInstance } from "fastify";
import {
  hasReachablePath,
  isStreamChannelDown,
  isStreamUnsupported,
} from "./agent-channel-tunnel.js";
import type { WebSocket as NodeWebSocket } from "ws";
import { listHosts } from "./host-registry.js";
import { getRemoteHostClient } from "./remote-host-client.js";
import { createMuxConnection, PONG_TIMEOUT_MS, type MuxConnection } from "./ssh-agent-mux.js";
import { pipeFilteredChannelToChannel } from "./ssh-agent-relay.js";
import { noteHostReachable, warnHostThrottled } from "./host-warn-throttle.js";

// Issue #820 — the primary-side subscriber that finally CONNECTS the two
// ends PR5a (relay + local socket) and PR5b (agent route + connectedBridges
// mux wrapping) only made CAPABLE. One `/internal/ws/ssh-agent` connection
// per enrolled, non-local agent host, opened only while at least one
// bridge is connected — see connect()'s own guard, which is the load-
// bearing invariant routes/internal.ts's `/internal/ws/ssh-agent` doc
// comment documents from the agent side: dialing for any OTHER reason
// (health check, eager connect) would defeat that route's local socket's
// fail-fast "no bridge reachable" behavior.
//
// Structurally mirrors remote-event-subscriber.ts (reconnect/backoff,
// fresh-client-per-attempt, connect timeout) — see that module's own doc
// comments for the reasoning behind each of those, not repeated here.
// Diverges in one respect: remote-event-subscriber's desired set is a
// plain filter over `listHosts()`; this one is that same filter CROSSED
// with "is any bridge currently connected" (`app.connectedBridges.size >
// 0`), because the `bridges` table has no per-host scoping — any live
// bridge serves every enrolled agent host (see `pickBridge` below) — so
// the desired set collapses to empty the instant the last bridge
// disconnects, not just when a host is removed.

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

// A sustained fan-out failure streak must stay visible in the logs for its
// entire duration, not just its first second (issue #1247: a lone
// ECONNREFUSED logged at the very start of a real, hours-long outage read
// as a brief, resolved blip during a live investigation — there was no way
// to tell from the logs alone that the connection had kept failing ever
// since). Re-log every Nth consecutive failure rather than once, ever, per
// streak — still throttled, not logged on every single ~1s-to-30s retry,
// same "streak, not call count" shape `hasLoggedBridgeAmbiguity` already
// uses elsewhere in this file for a different, shorter-lived streak.
const FAILURE_RELOG_INTERVAL = 5;

// streams.sshAgent() has no connect timeout of its own (same documented
// gap as streams.events() — remote-host-client.ts) — bounded here so a
// half-open handshake can't stall this host's fan-out indefinitely.
const CONNECT_TIMEOUT_MESSAGE = "[ssh-agent-fanout] connect timed out, terminating and retrying";
const CONNECT_TIMEOUT_MS = 10_000;

const UNSUPPORTED_RETRY_MS = 10 * 60_000;

interface HostFanout {
  hostId: string;
  stopped: boolean;
  socket: NodeWebSocket | null;
  mux: MuxConnection | null;
  attempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  connectTimeoutTimer: ReturnType<typeof setTimeout> | null;
  /** Consecutive "error" events since the last successful "open" — drives
   * the periodic re-log in the "error" handler below (see
   * FAILURE_RELOG_INTERVAL's own comment). Reset to 0 on a successful
   * open, not merely decremented, so a later streak logs its own first
   * failure immediately rather than picking up mid-interval. */
  consecutiveFailureCount: number;
  unsupported: boolean;
}

export interface SshAgentFanoutHandle {
  /**
   * Reconciles open per-host fan-out connections against the current
   * `hosts` table AND `app.connectedBridges`: opens one for every
   * newly-enrolled non-local host once at least one bridge is connected,
   * closes every one the instant the LAST bridge disconnects (even though
   * no host was removed — the desired set depends on bridge state, not
   * just host enrollment), and leaves an already-open, still-desired
   * connection untouched.
   *
   * Idempotent and cheap to call often — from the boot `onReady` hook, and
   * explicitly from routes/agent-bridge.ts (bridge connect/disconnect) and
   * routes/hosts.ts / routes/enrollment.ts (host enrollment mutations),
   * mirroring startRemoteEventSubscriber's own call-site convention.
   *
   * `forceReconnect` tears a host's fan-out down and reopens it immediately
   * even though it is still desired — the same escape hatch the events
   * subscriber has. Issue #1719 (roadmap 8.5) is the reason it is needed
   * here now: a host that went to sleep leaves its socket HALF-OPEN (the
   * network vanished without a FIN), and the host-heartbeat notices the host
   * came back and forces the reconnect.
   *
   * Note this fan-out is NOT strictly dependent on it: the mux
   * (ssh-agent-mux.ts) PINGs every 15s and terminates a connection whose
   * PONG does not arrive within 10s, so a half-open socket here is torn
   * down and reconnected by this module's own machinery within ~25s. The
   * force-reconnect recovers sooner and does not rely on that detection.
   */
  reconcile: (opts?: { forceReconnect?: Iterable<string> }) => void;
  /** Closes every open/pending fan-out connection and stops all reconnect
   * attempts. Call from the plugin's `onClose` hook. */
  stop: () => void;
}

/**
 * Picks which connected bridge a freshly-opened agent channel should be
 * routed to. The `bridges` table has no `hostId` (bridge-registry.ts) — a
 * bridge isn't scoped to one agent host, so ANY live bridge serves EVERY
 * enrolled agent host.
 *
 * Issue #1051 — selection is health-aware: a bridge whose underlying
 * WebSocket has gone half-open (laptop sleep, network drop without a
 * clean FIN) reports OPEN until the mux's own PING/PONG timeout fires up
 * to `PONG_TIMEOUT_MS` after the next ping. Without a health check here,
 * pickBridge could choose such a bridge, the `openChannel()` call below
 * would stall against it, and the SSH client on the far end would hang
 * for the same window — defeating the no-bridge-reachable fail-fast path
 * in routes/internal.ts's `/internal/ws/ssh-agent` handler. So we
 * partition the candidates into "healthy" (lastPongAt within
 * `PONG_TIMEOUT_MS` of now) and "stale" (no PONG yet, or last PONG older
 * than the window), prefer any healthy bridge over any stale one, and
 * fall back to the stale partition only when no healthy bridge is
 * connected — never return `null` when at least one bridge entry exists,
 * even if every entry is stale.
 *
 * Issue #1313 — within EACH partition, a user-set `priority` (lower wins,
 * `bridges.priority`, stamped onto the live entry at connect time by
 * routes/agent-bridge.ts's `trackBridge` and kept current by PATCH
 * /api/bridges/reorder) is now the PRIMARY sort key, with the
 * partition's own liveness signal as the tiebreak: most-recent PONG (then
 * `connectedAt`) within "healthy", `connectedAt` alone within "stale" —
 * exactly the ordering each partition used before priority existed, just
 * demoted to tiebreaker. Priority is deliberately never allowed to reach
 * ACROSS partitions — a healthy low-priority bridge still beats a stale
 * high-priority one, otherwise a locked laptop pinned at priority 0 would
 * reproduce the exact stall #1051 fixed.
 *
 * Deliberately pure/stateless — no logging here. The ambiguous-pick log
 * (onChannel below) is throttled per-fanout-instance, which needs state
 * this function has no natural place to hold without becoming a stateful
 * singleton every caller (including this module's own tests) would share.
 */
export function pickBridge(app: FastifyInstance): { bridgeId: string; mux: MuxConnection } | null {
  const healthCutoff = Date.now() - PONG_TIMEOUT_MS;
  let bestHealthy: {
    bridgeId: string;
    connectedAt: number;
    mux: MuxConnection;
    lastPongAt: number;
    priority: number;
  } | null = null;
  let bestAny: {
    bridgeId: string;
    connectedAt: number;
    mux: MuxConnection;
    priority: number;
  } | null = null;
  for (const [bridgeId, bridge] of app.connectedBridges) {
    // `priority` defaults to 0 (undefined) for any entry a test's fake app
    // doesn't set it on — same default as the `bridges.priority` DB
    // column, so an unset priority behaves exactly like an explicit 0.
    const priority = bridge.priority ?? 0;
    // A PONG within the health window makes the bridge demonstrably live;
    // an undefined lastPongAt (just tracked, first PING not yet due) or a
    // PONG older than the window leaves it in the "stale" partition.
    const lastPongAt = bridge.lastPongAt;
    if (
      bestAny === null ||
      priority < bestAny.priority ||
      (priority === bestAny.priority && bridge.connectedAt > bestAny.connectedAt)
    ) {
      // connectedAt is the only liveness signal we have for the all-stale
      // fallback (lastPongAt is either undefined or older than the health
      // window for every entry in that partition), so it's what we sort
      // on here once priority ties.
      bestAny = { bridgeId, connectedAt: bridge.connectedAt, mux: bridge.mux, priority };
    }
    if (lastPongAt !== undefined && lastPongAt >= healthCutoff) {
      // Within the healthy set, priority wins first; a priority tie falls
      // back to the most-recent PONG (the actual liveness signal — a
      // bridge that just responded to our last PING is the best bet that
      // the next channel open will round-trip), and a PONG tie falls back
      // to connectedAt for a deterministic choice.
      //
      // Note the asymmetry with bestAny above: the healthy partition's
      // tiebreak sorts on PONG freshness because we have one; the
      // all-stale fallback's tiebreak sorts on connectedAt because it
      // doesn't, and connectedAt is the best available signal there (more
      // recent = more likely to recover than a long-idle bridge). This is
      // intentional, not an oversight.
      if (
        bestHealthy === null ||
        priority < bestHealthy.priority ||
        (priority === bestHealthy.priority &&
          (lastPongAt > bestHealthy.lastPongAt ||
            (lastPongAt === bestHealthy.lastPongAt &&
              bridge.connectedAt > bestHealthy.connectedAt)))
      ) {
        bestHealthy = {
          bridgeId,
          connectedAt: bridge.connectedAt,
          mux: bridge.mux,
          lastPongAt,
          priority,
        };
      }
    }
  }
  // Healthy wins; otherwise fall back to the most-recently-connected
  // among ALL bridges (never return null when a bridge entry exists —
  // ssh hangs on SSH_AUTH_SOCK until either this resolves or the
  // connection drops, so a "no good options, give up" outcome is the
  // exact stall we're trying to avoid).
  return bestHealthy ?? bestAny;
}

export function startSshAgentFanout(app: FastifyInstance): SshAgentFanoutHandle {
  const fanouts = new Map<string, HostFanout>();
  let stopped = false;
  // Throttles the "multiple bridges connected" info log to once per
  // ambiguity streak (Hermes review, PR #864) — without this, sustained
  // channel-open traffic (an `ansible --forks=N`-style fan-out, or just a
  // busy `ssh` user) with two paired machines would log on every single
  // channel open. Reset the moment a channel opens while unambiguous
  // again, so a LATER ambiguity streak still logs — same "streak, not
  // call count" shape as remote-event-subscriber.ts's own
  // hasLoggedFailure.
  let hasLoggedBridgeAmbiguity = false;

  function closeFanout(f: HostFanout): void {
    f.stopped = true;
    if (f.reconnectTimer !== null) clearTimeout(f.reconnectTimer);
    if (f.connectTimeoutTimer !== null) clearTimeout(f.connectTimeoutTimer);
    f.reconnectTimer = null;
    f.connectTimeoutTimer = null;
    // MuxConnection.close() closes every open channel on this connection
    // AND the underlying socket — a bare socket.close() would leave any
    // already-paired agent<->bridge channels dangling with no onClose ever
    // firing for their own cleanup (same reasoning as trackBridge's own
    // supersede path, routes/agent-bridge.ts).
    if (f.mux) f.mux.close();
    f.mux = null;
    const socket = f.socket;
    f.socket = null;
    if (socket && (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING)) {
      socket.close();
    }
  }

  function scheduleReconnect(f: HostFanout): void {
    if (f.stopped || stopped) return;
    const delay = f.unsupported
      ? UNSUPPORTED_RETRY_MS
      : RECONNECT_DELAYS_MS[Math.min(f.attempt, RECONNECT_DELAYS_MS.length - 1)];
    if (!f.unsupported) f.attempt++;
    f.reconnectTimer = setTimeout(() => {
      f.reconnectTimer = null;
      connect(f);
    }, delay);
    f.reconnectTimer.unref();
  }

  // Plain, synchronous function — same reasoning as remote-event-
  // subscriber.ts's own connect(): every step here is synchronous with no
  // await point, so `f`/`stopped` can't change mid-call.
  function connect(f: HostFanout): void {
    if (f.stopped || stopped) return;
    // The load-bearing invariant (see this module's own header comment):
    // only dial when a bridge is ACTUALLY connected right now, checked
    // fresh on every attempt (not just at the reconcile() call that
    // created this HostFanout) — a bridge that disconnects between
    // scheduling a reconnect and this attempt firing must not dial in
    // anyway just because it looked live a few seconds ago.
    if (app.connectedBridges.size === 0) return;
    // A bound host whose channel is down can only fail this stream; wait for
    // the channel-up reconcile (routes/agent-channel.ts) rather than retry.
    if (isStreamChannelDown(app, f.hostId)) {
      app.log.debug(
        { hostId: f.hostId },
        "[ssh-agent-fanout] channel down, waiting for it to come up",
      );
      return;
    }
    if (isStreamUnsupported(app, f.hostId)) {
      if (!f.unsupported) {
        f.unsupported = true;
        app.log.info(
          { hostId: f.hostId },
          "[ssh-agent-fanout] this agent does not support channel streams (update it); ssh-agent forwarding unavailable",
        );
      }
      scheduleReconnect(f);
      return;
    }

    let socket: NodeWebSocket;
    try {
      // Fetched fresh on EVERY attempt — never cached across reconnects,
      // same hazard-4 reasoning as remote-event-subscriber.ts's own
      // connect(): a rotated agent token only takes effect on a fresh
      // getRemoteHostClient() call.
      socket = getRemoteHostClient(app, f.hostId).streams.sshAgent();
    } catch (err) {
      app.log.warn(
        { err, hostId: f.hostId },
        "[ssh-agent-fanout] failed to open ssh-agent stream, will retry",
      );
      scheduleReconnect(f);
      return;
    }
    f.socket = socket;

    f.connectTimeoutTimer = setTimeout(() => {
      warnHostThrottled(app.log, f.hostId, {}, CONNECT_TIMEOUT_MESSAGE);
      socket.terminate();
    }, CONNECT_TIMEOUT_MS);
    f.connectTimeoutTimer.unref();

    socket.on("open", () => {
      if (f.connectTimeoutTimer !== null) clearTimeout(f.connectTimeoutTimer);
      noteHostReachable(app.log, f.hostId, CONNECT_TIMEOUT_MESSAGE);
      f.connectTimeoutTimer = null;
      f.attempt = 0; // reset backoff on a successful connect
      f.consecutiveFailureCount = 0;
      f.unsupported = false;

      // Primary dials OUT here — "odd" to match the agent's own "even" pin
      // (routes/internal.ts's `/internal/ws/ssh-agent` handler, PR5b). A
      // mismatch would be a silent misroute, not an error — see that
      // route's own comment on why the two connections' parity pairings
      // are independent (this one vs. /ws/agent-bridge's).
      const mux = createMuxConnection(socket, { channelIdParity: "odd" });
      f.mux = mux;

      // Fired once per agent-accepted local SSH client connection
      // (ssh-agent-socket.ts, PR5a) — pair it with a fresh channel toward
      // whichever bridge is currently live.
      mux.onChannel((agentChannel) => {
        // Same defensive posture as remote-event-subscriber.ts's own
        // message handler (Hermes review, PR #564 round 4): a channel-open
        // can in principle arrive in the narrow window between this
        // HostFanout (or the whole subscriber) being torn down and this
        // listener actually being removed — `f.mux.close()` closing the
        // underlying connection normally prevents further onChannel firing
        // on its own, but this guard doesn't rely on that being airtight.
        if (f.stopped || stopped) {
          agentChannel.close();
          return;
        }
        const bridge = pickBridge(app);
        if (bridge === null) {
          // Raced with the last bridge disconnecting between the agent's
          // Open frame arriving and this handler running — the agent
          // channel is already open (OpenAck already sent, MuxConnection's
          // own doc), so it must be closed immediately rather than left
          // dangling: the SSH client on the far end blocks on its agent
          // socket until this resolves one way or the other.
          agentChannel.close();
          return;
        }
        if (app.connectedBridges.size > 1) {
          if (!hasLoggedBridgeAmbiguity) {
            app.log.info(
              { bridgeId: bridge.bridgeId, connectedBridgeCount: app.connectedBridges.size },
              "[ssh-agent-fanout] multiple bridges connected, routing to the most recently connected",
            );
            hasLoggedBridgeAmbiguity = true;
          }
        } else {
          hasLoggedBridgeAmbiguity = false;
        }
        bridge.mux
          .openChannel({ stream: true })
          .then((bridgeChannel) => {
            // Re-checked after the await: stopped (or the agent channel
            // itself closed) while this was pending is a real possibility
            // for the same reason the guard above exists — piping a
            // freshly-opened bridge channel into an already-dead pairing
            // would just leak it.
            if (f.stopped || stopped || agentChannel.closed) {
              bridgeChannel.close();
              agentChannel.close();
              return;
            }
            pipeFilteredChannelToChannel(agentChannel, bridgeChannel, app.log);
          })
          .catch((err: unknown) => {
            // The bridge's own connection cap, or it died mid-open — same
            // "must not leave the agent channel dangling" reasoning as the
            // no-bridge-connected case above.
            app.log.warn(
              { err, hostId: f.hostId, bridgeId: bridge.bridgeId },
              "[ssh-agent-fanout] failed to open a matching bridge channel",
            );
            agentChannel.close();
          });
      });
    });

    socket.on("error", (err) => {
      f.consecutiveFailureCount++;
      if (
        f.consecutiveFailureCount === 1 ||
        f.consecutiveFailureCount % FAILURE_RELOG_INTERVAL === 0
      ) {
        app.log.warn(
          { err, hostId: f.hostId, consecutiveFailureCount: f.consecutiveFailureCount },
          "[ssh-agent-fanout] ws error",
        );
      }
      // "close" always follows "error" for a ws client socket — reconnect
      // is scheduled from the "close" handler below, not duplicated here.
    });

    socket.on("close", () => {
      if (f.connectTimeoutTimer !== null) clearTimeout(f.connectTimeoutTimer);
      f.connectTimeoutTimer = null;
      f.socket = null;
      // The connection's own teardown already cascaded a closeLocally()
      // to every channel opened on it (ssh-agent-mux.ts) — no channel
      // bookkeeping to clear here, and a fresh connect() below builds an
      // entirely new MuxConnection, so nothing from this one can be
      // resurrected.
      f.mux = null;
      scheduleReconnect(f);
    });
  }

  function reconcile(opts?: { forceReconnect?: Iterable<string> }): void {
    if (stopped) return;

    const desiredIds =
      app.connectedBridges.size > 0
        ? new Set(
            listHosts(app)
              .filter((h) => !h.isLocal && !h.approvalPending && hasReachablePath(app, h))
              .map((h) => h.id),
          )
        : new Set<string>();

    // Issue #1719 (roadmap 8.5) — a host whose socket was severed by a
    // suspend is half-open, so its "close" event may never arrive and the
    // reconnect below is never scheduled on its own. Forcing its teardown
    // here makes the normal "open a fan-out for every desired host" pass
    // below reconnect it with a fresh socket. (The mux's own PING/PONG
    // detection usually gets there first — see reconcile()'s doc comment.)
    const forceReconnect = new Set(opts?.forceReconnect ?? []);

    for (const [hostId, f] of fanouts) {
      if (!desiredIds.has(hostId) || forceReconnect.has(hostId)) {
        closeFanout(f);
        fanouts.delete(hostId);
      }
    }

    for (const hostId of desiredIds) {
      if (fanouts.has(hostId)) continue;
      const f: HostFanout = {
        hostId,
        stopped: false,
        socket: null,
        mux: null,
        attempt: 0,
        reconnectTimer: null,
        connectTimeoutTimer: null,
        consecutiveFailureCount: 0,
        unsupported: false,
      };
      fanouts.set(hostId, f);
      connect(f);
    }
  }

  function stop(): void {
    stopped = true;
    for (const f of fanouts.values()) closeFanout(f);
    fanouts.clear();
  }

  return { reconcile, stop };
}
