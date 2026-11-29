import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { createMuxConnection, type MuxChannel } from "../../src/services/ssh-agent-mux.js";
import type { ConnectedBridge } from "../../src/plugins/agent-bridge.js";
import { bindChannelHost } from "../../src/services/agent-channel-tunnel.js";
import { SSH_AGENTC_SIGN_REQUEST } from "../../src/services/ssh-agent-filter.js";

// Two complementary test styles, mirroring the two closest existing
// precedents in this repo:
//  - "connection lifecycle" below mirrors remote-event-subscriber.test.ts's
//    MockSocket + mocked getRemoteHostClient/listHosts approach — fast,
//    fake-timer-driven tests of reconnect/backoff/gating logic that don't
//    need real mux framing.
//  - "channel fan-out" further down mirrors ssh-agent-relay.test.ts's
//    FakeSocket + link() approach — real MuxConnections on both ends, to
//    verify actual channel pairing/closing behavior, not just mocked call
//    counts.

class MockSocket extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = MockSocket.CONNECTING;
  readonly OPEN = MockSocket.OPEN;
  readonly CLOSING = MockSocket.CLOSING;
  readonly CLOSED = MockSocket.CLOSED;

  readyState = MockSocket.CONNECTING;
  sendSpy = vi.fn();
  closeSpy = vi.fn();
  terminateSpy = vi.fn();

  send(data: unknown, opts?: unknown) {
    this.sendSpy(data, opts);
  }

  close() {
    this.closeSpy();
    this.readyState = MockSocket.CLOSED;
    this.emit("close");
  }

  terminate() {
    this.terminateSpy();
    this.readyState = MockSocket.CLOSED;
    this.emit("close");
  }

  open() {
    this.readyState = MockSocket.OPEN;
    this.emit("open");
  }
}

const openSshAgentStreamMock = vi.fn();
const getRemoteHostClientMock = vi.fn(() => ({ streams: { sshAgent: openSshAgentStreamMock } }));
vi.mock("../../src/services/remote-host-client.js", () => ({
  getRemoteHostClient: (...args: unknown[]) => getRemoteHostClientMock(...(args as [])),
}));

const listHostsMock = vi.fn();
vi.mock("../../src/services/host-registry.js", () => ({
  listHosts: (...args: unknown[]) => listHostsMock(...(args as [])),
}));

const { startSshAgentFanout, pickBridge } = await import("../../src/services/ssh-agent-fanout.js");

function fakeHost(
  id: string,
  overrides: Partial<{ isLocal: boolean; baseUrl: string | null }> = {},
) {
  return {
    id,
    name: id,
    baseUrl: overrides.baseUrl !== undefined ? overrides.baseUrl : `http://${id}.example`,
    isLocal: overrides.isLocal ?? false,
    hasToken: true,
    createdAt: new Date(0),
    origin: "manual" as const,
  };
}

// A tracked bridge, for the selection/gating tests.
//
// The bridge's `socket` and `mux` are OPAQUE to the module under test:
// `pickBridge` reads only `connectedAt`, `lastPongAt` and `priority` (the
// channel fan-out tests further down use real MuxConnections). The two
// opaque members are therefore cast ONCE, here, with the reason — rather
// than at every one of the twenty call sites, where a `WebSocket` double
// would otherwise be missing thirty-nine members.
function bridgeDouble(extra: Partial<ConnectedBridge> = {}): ConnectedBridge {
  return {
    socket: {} as unknown as ConnectedBridge["socket"],
    mux: {} as unknown as ConnectedBridge["mux"],
    connectedAt: 0,
    // Both are REQUIRED members of the interface (not optional), so the
    // double has to carry them: `priority` defaults to 0 (the value
    // "unset" means), and `lastPongAt` to undefined ("no PONG yet").
    priority: 0,
    lastPongAt: undefined,
    ...extra,
  };
}

function fakeApp(connectedBridgeCount = 1): FastifyInstance {
  const ready = { carriedOperations: ["channel-requests", "channel-streams"] };
  const connectedBridges = new Map();
  for (let i = 0; i < connectedBridgeCount; i++) {
    connectedBridges.set(`bridge-${i}`, {
      socket: {},
      // Never resolves — these lifecycle/pickBridge tests only care about
      // selection/gating, not the channel-pairing outcome (covered
      // separately, with real MuxConnections, in the "channel fan-out"
      // tests below). A never-resolving Promise avoids a "cannot read
      // properties of undefined" throw if a test's onChannel handler ever
      // reaches `.then()` on it.
      mux: { openChannel: vi.fn(() => new Promise(() => {})) },
      connectedAt: i,
    });
  }
  return {
    log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    connectedBridges,
    agentChannels: new Map([
      ["agent-a", ready],
      ["agent-b", ready],
    ]),
  } as unknown as FastifyInstance;
}

describe("startSshAgentFanout — connection lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    openSshAgentStreamMock.mockReset();
    getRemoteHostClientMock.mockClear();
    listHostsMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not dial any host when no bridge is connected", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    const app = fakeApp(0); // no bridges

    startSshAgentFanout(app).reconcile();

    expect(getRemoteHostClientMock).not.toHaveBeenCalled();
  });

  it("opens one connection per non-local host once a bridge is connected, none for the local host", () => {
    listHostsMock.mockReturnValue([fakeHost("local", { isLocal: true }), fakeHost("agent-a")]);
    openSshAgentStreamMock.mockImplementation(() => new MockSocket());
    const app = fakeApp(1);

    startSshAgentFanout(app).reconcile();

    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(1);
    expect(getRemoteHostClientMock).toHaveBeenCalledWith(app, "agent-a");
  });

  it("does not attempt a connection for a non-local host with no baseUrl", () => {
    listHostsMock.mockReturnValue([fakeHost("pending-enrolled", { baseUrl: null })]);
    const app = fakeApp(1);

    startSshAgentFanout(app).reconcile();

    expect(getRemoteHostClientMock).not.toHaveBeenCalled();
  });

  it("connects to an outbound-only host with a live channel and skips it without one (#2636)", () => {
    listHostsMock.mockReturnValue([fakeHost("outbound", { baseUrl: null })]);
    openSshAgentStreamMock.mockImplementation(() => new MockSocket());
    const channels = new Map<string, unknown>();
    const app = Object.assign(fakeApp(1), { agentChannels: channels });
    const fanout = startSshAgentFanout(app);
    fanout.reconcile();
    expect(getRemoteHostClientMock).not.toHaveBeenCalled();
    channels.set("outbound", { carriedOperations: ["channel-streams"] });
    fanout.reconcile();
    expect(getRemoteHostClientMock).toHaveBeenCalledWith(app, "outbound");
  });

  it("closes every open connection the instant the LAST bridge disconnects, even though no host was removed", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    const socket = new MockSocket();
    openSshAgentStreamMock.mockReturnValue(socket);
    const app = fakeApp(1);

    const handle = startSshAgentFanout(app);
    handle.reconcile();
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(1);

    app.connectedBridges.clear(); // the last bridge disconnected
    handle.reconcile();

    expect(socket.closeSpy).toHaveBeenCalledTimes(1);
  });

  // Issue #1719 (roadmap 8.5) — a host that went to sleep leaves its socket
  // HALF-OPEN (the network vanished without a FIN), so the "close" handler
  // that schedules the reconnect never fires and the fan-out stays wedged on
  // a dead socket. The heartbeat notices the host came back and forces the
  // reconnect through this option.
  it("forceReconnect tears a host's fan-out down and reopens it, even though it is still desired", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a"), fakeHost("agent-b")]);
    const sockets = [new MockSocket(), new MockSocket(), new MockSocket()];
    let i = 0;
    openSshAgentStreamMock.mockImplementation(() => sockets[i++]);
    const app = fakeApp(1);

    const handle = startSshAgentFanout(app);
    handle.reconcile();
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(2);

    handle.reconcile({ forceReconnect: ["agent-a"] });

    // agent-a's old socket was closed…
    expect(sockets[0].closeSpy).toHaveBeenCalledTimes(1);
    // …and a FRESH one was opened for it, because it is still a desired host.
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(3);
    expect(getRemoteHostClientMock).toHaveBeenLastCalledWith(app, "agent-a");
    // agent-b was left alone.
    expect(sockets[1].closeSpy).not.toHaveBeenCalled();
  });

  it("skips a bound host whose channel is down, without a warning, and resumes on forceReconnect once it is up", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    openSshAgentStreamMock.mockImplementation(() => new MockSocket());
    const app = fakeApp(1);
    app.agentChannels.delete("agent-a");
    // Bound to the channel (streams negotiated) but no connected channel.
    bindChannelHost(app, "agent-a", ["channel-requests", "channel-streams"]);

    const handle = startSshAgentFanout(app);
    handle.reconcile();
    expect(getRemoteHostClientMock).not.toHaveBeenCalled();
    expect(app.log.warn).not.toHaveBeenCalled();
    expect(app.log.debug).toHaveBeenCalled();

    // Channel up: the route's reconcile forces the reconnect straight away.
    app.agentChannels.set("agent-a", {
      carriedOperations: ["channel-requests", "channel-streams"],
    } as never);
    handle.reconcile({ forceReconnect: ["agent-a"] });
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(1);
  });

  it("forceReconnect does not disturb a host that is not named", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a"), fakeHost("agent-b")]);
    // Three sockets: one per host on the first reconcile, and a replacement
    // for agent-a on the forced one.
    const sockets = [new MockSocket(), new MockSocket(), new MockSocket()];
    let i = 0;
    openSshAgentStreamMock.mockImplementation(() => sockets[i++]);
    const app = fakeApp(1);

    const handle = startSshAgentFanout(app);
    handle.reconcile();

    handle.reconcile({ forceReconnect: ["agent-a"] });

    expect(sockets[1].closeSpy).not.toHaveBeenCalled();
    // Only agent-a was redialed.
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(3);
    expect(getRemoteHostClientMock).toHaveBeenLastCalledWith(app, "agent-a");
  });

  it("does not dial a SCHEDULED reconnect if the bridge disconnected while it was waiting — checked fresh on every attempt, not just when the HostFanout was created", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    const socket = new MockSocket();
    openSshAgentStreamMock.mockReturnValue(socket);
    const app = fakeApp(1);

    startSshAgentFanout(app).reconcile();
    socket.emit("close"); // schedules a reconnect in 1s
    app.connectedBridges.clear(); // bridge drops mid-backoff

    vi.advanceTimersByTime(1_000);

    // Only the original attempt — the scheduled retry must have bailed out
    // without dialing, per the "no bridge, no dial" invariant.
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(1);
  });

  it("reconnects with the established backoff shape after the socket closes, and resets on a successful open", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    const sockets = [new MockSocket(), new MockSocket(), new MockSocket()];
    let i = 0;
    openSshAgentStreamMock.mockImplementation(() => sockets[i++]);
    const app = fakeApp(1);

    startSshAgentFanout(app).reconcile();
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(1);

    sockets[0].emit("close"); // first reconnect delay: 1s
    vi.advanceTimersByTime(999);
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(2);

    sockets[1].emit("close"); // second attempt also failed: 2s delay next
    vi.advanceTimersByTime(1999);
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(3);
  });

  it("re-logs a sustained ws-error failure streak periodically instead of only ever logging its first failure (regression: #1247)", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    const sockets = Array.from({ length: 6 }, () => new MockSocket());
    let i = 0;
    openSshAgentStreamMock.mockImplementation(() => sockets[i++]);
    const app = fakeApp(1);

    startSshAgentFanout(app).reconcile();

    // Five consecutive failures, backing off between each — a real outage
    // that never resolves, not a single blip. Advances by RECONNECT_DELAYS_MS's
    // own steps exactly (mirrors the "established backoff shape" test above)
    // rather than a flat overshoot: overshooting past CONNECT_TIMEOUT_MS
    // would let the freshly-reconnected socket's own connect-timeout timer
    // fire within the same advance, terminating it and cascading into extra,
    // untested reconnects.
    const backoffStepsMs = [1_000, 2_000, 5_000, 10_000, 30_000];
    for (let n = 0; n < 5; n++) {
      sockets[n].emit("error", new Error("boom"));
      sockets[n].emit("close");
      vi.advanceTimersByTime(backoffStepsMs[n]);
    }

    const wsErrorCalls = (app.log.warn as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([, msg]) => msg === "[ssh-agent-fanout] ws error",
    );
    // FAILURE_RELOG_INTERVAL is 5 — logged on the 1st and 5th failure, not
    // just the 1st, and not on every single one of the 5.
    expect(wsErrorCalls).toHaveLength(2);
    expect(wsErrorCalls[0][0]).toMatchObject({ consecutiveFailureCount: 1 });
    expect(wsErrorCalls[1][0]).toMatchObject({ consecutiveFailureCount: 5 });

    // A successful open resets the streak — the next failure logs
    // immediately again rather than waiting out the rest of an interval
    // from the PREVIOUS, now-resolved streak.
    sockets[5].open();
    sockets[5].emit("error", new Error("boom-again"));

    const wsErrorCallsAfterReset = (app.log.warn as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([, msg]) => msg === "[ssh-agent-fanout] ws error",
    );
    expect(wsErrorCallsAfterReset).toHaveLength(3);
    expect(wsErrorCallsAfterReset[2][0]).toMatchObject({ consecutiveFailureCount: 1 });
  });

  it("fetches getRemoteHostClient fresh on every reconnect attempt rather than caching the client", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    const first = new MockSocket();
    const second = new MockSocket();
    openSshAgentStreamMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const app = fakeApp(1);

    startSshAgentFanout(app).reconcile();
    first.emit("close");
    vi.advanceTimersByTime(1_000);

    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(2);
  });

  it("terminates and retries a connection that never opens within the connect timeout", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    const socket = new MockSocket();
    openSshAgentStreamMock.mockReturnValueOnce(socket).mockReturnValueOnce(new MockSocket());
    const app = fakeApp(1);

    startSshAgentFanout(app).reconcile();
    vi.advanceTimersByTime(10_000); // CONNECT_TIMEOUT_MS

    expect(socket.terminateSpy).toHaveBeenCalledTimes(1);
  });

  it("stop() closes every open connection and halts reconnects", () => {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    const socket = new MockSocket();
    openSshAgentStreamMock.mockReturnValue(socket);
    const app = fakeApp(1);

    const handle = startSshAgentFanout(app);
    handle.reconcile();
    socket.open();
    handle.stop();

    expect(socket.closeSpy).toHaveBeenCalledTimes(1);

    socket.emit("close");
    vi.advanceTimersByTime(60_000);
    expect(getRemoteHostClientMock).toHaveBeenCalledTimes(1); // no reconnect after stop()
  });
});

describe("pickBridge", () => {
  it("returns null when no bridge is connected", () => {
    const app = fakeApp(0);
    expect(pickBridge(app)).toBeNull();
  });

  it("returns the sole connected bridge", () => {
    const app = fakeApp(1);
    const picked = pickBridge(app);
    expect(picked?.bridgeId).toBe("bridge-0");
  });

  it("picks the MOST RECENTLY connected bridge when several are connected, not Map insertion/iteration order", () => {
    const app = fakeApp(0);
    // Inserted oldest-first, but "bridge-old" carries the LARGER
    // connectedAt — Map iteration order alone (oldest-first) would pick
    // "bridge-new" wrongly if this module used `.values().next()` instead
    // of comparing connectedAt.
    app.connectedBridges.set("bridge-new", bridgeDouble({ connectedAt: 1 }));
    app.connectedBridges.set("bridge-old", bridgeDouble({ connectedAt: 2 }));

    const picked = pickBridge(app);
    expect(picked?.bridgeId).toBe("bridge-old");
  });

  // Issue #1051 — a bridge whose laptop has gone to sleep reports OPEN
  // indefinitely until the mux's own ping/pong timeout fires; prefer a
  // bridge with a recent PONG so this pick isn't the thing that
  // introduces a multi-second stall. Health window mirrors the mux's
  // own PONG_TIMEOUT_MS = 10s — anything we wouldn't have torn down
  // ourselves yet is still "trustworthy".
  const now = Date.now();

  it("prefers a bridge with a recent PONG over one without, regardless of connectedAt", () => {
    const app = fakeApp(0);
    // Stale-by-construction: never seen a PONG, so lastPongAt is
    // undefined / null. This simulates a brand-new bridge that hasn't
    // completed its first PING/PONG round trip yet (PING_INTERVAL_MS =
    // 15s), or any bridge that just connected within the last 15s.
    app.connectedBridges.set("bridge-stale", bridgeDouble({ connectedAt: 100 }));
    // Recent PONG: bridge-saw-pong is the one we should pick, even
    // though it's NOT the most-recently-connected.
    app.connectedBridges.set(
      "bridge-saw-pong",
      bridgeDouble({
        connectedAt: 50, // older than bridge-stale
        lastPongAt: now, // but answered a PONG just now
      }),
    );

    const picked = pickBridge(app);
    expect(picked?.bridgeId).toBe("bridge-saw-pong");
  });

  it("prefers the bridge with the MORE RECENT PONG between two bridges that both have PONG timestamps", () => {
    const app = fakeApp(0);
    app.connectedBridges.set(
      "bridge-older-pong",
      bridgeDouble({
        connectedAt: 100,
        lastPongAt: now - 3_000,
      }),
    );
    app.connectedBridges.set(
      "bridge-newer-pong",
      bridgeDouble({
        connectedAt: 100, // same connectedAt
        lastPongAt: now - 1_000, // but PONG'd more recently
      }),
    );

    const picked = pickBridge(app);
    expect(picked?.bridgeId).toBe("bridge-newer-pong");
  });

  it("falls back to connectedAt ordering when no bridge has a recent PONG — must still pick a bridge rather than return null", () => {
    const app = fakeApp(0);
    // Neither bridge has answered a PONG in the health window — both
    // lastPongAt values are older than PONG_TIMEOUT_MS. The pre-#1051
    // behavior (most-recently connected wins) must still apply so the
    // call site is never blocked on a bridge that exists.
    app.connectedBridges.set(
      "bridge-stale-a",
      bridgeDouble({
        connectedAt: 1,
        lastPongAt: now - 30_000, // well past the 10s window
      }),
    );
    app.connectedBridges.set(
      "bridge-stale-b",
      bridgeDouble({
        connectedAt: 2,
        lastPongAt: now - 20_000, // also stale
      }),
    );

    const picked = pickBridge(app);
    expect(picked?.bridgeId).toBe("bridge-stale-b");
  });

  it("prefers the SOLE healthy bridge over multiple stale ones — does not require staleness ties to be broken by connectedAt", () => {
    const app = fakeApp(0);
    app.connectedBridges.set(
      "bridge-stale",
      bridgeDouble({
        connectedAt: 999, // most-recently connected — but stale
        lastPongAt: now - 30_000,
      }),
    );
    app.connectedBridges.set(
      "bridge-healthy",
      bridgeDouble({
        connectedAt: 1, // ancient connection
        lastPongAt: now, // just answered a PONG
      }),
    );

    const picked = pickBridge(app);
    expect(picked?.bridgeId).toBe("bridge-healthy");
  });

  // Issue #1313 — priority as a tiebreak within each health partition.
  describe("priority tiebreak (issue #1313)", () => {
    it("still breaks a priority TIE by liveness — unchanged pre-#1313 behavior", () => {
      const app = fakeApp(0);
      app.connectedBridges.set(
        "bridge-older-pong",
        bridgeDouble({
          connectedAt: 100,
          lastPongAt: now - 3_000,
          priority: 0,
        }),
      );
      app.connectedBridges.set(
        "bridge-newer-pong",
        bridgeDouble({
          connectedAt: 100,
          lastPongAt: now - 1_000,
          priority: 0,
        }),
      );

      const picked = pickBridge(app);
      expect(picked?.bridgeId).toBe("bridge-newer-pong");
    });

    // The `priority ?? 0` fallback (this module's own comment on why an
    // absent priority must behave exactly like an explicit 0) is only
    // exercised here by a MIXED pair — every other case in this describe
    // block sets `priority` on every entry, so a future refactor that
    // drops the stamp on one `trackBridge` call path (leaving that entry's
    // `priority` field undefined instead of 0) would pass every existing
    // test here. connectedAt is set so a broken fallback (e.g. reading
    // `bridge.priority` directly and getting `undefined`, which compares
    // as neither `<` nor `===` in the numeric comparisons above) picks the
    // wrong bridge.
    it("treats an entry with no priority field the same as an explicit priority: 0", () => {
      const app = fakeApp(0);
      app.connectedBridges.set(
        "bridge-explicit-5",
        bridgeDouble({
          connectedAt: 999, // more recently connected — must not win anyway
          lastPongAt: now,
          priority: 5,
        }),
      );
      // `priority` is a REQUIRED member of the interface, but the runtime
      // reads it defensively (`bridge.priority ?? 0`) — so this case builds
      // the bridge WITHOUT it, which is the shape that fallback exists for.
      // The cast is the POINT of the test, not a shortcut around it: a
      // double that supplied 0 by default would silently delete the
      // coverage this test exists to give.
      app.connectedBridges.set("bridge-no-priority", {
        socket: {} as unknown as ConnectedBridge["socket"],
        mux: {} as unknown as ConnectedBridge["mux"],
        connectedAt: 1,
        lastPongAt: now,
      } as unknown as ConnectedBridge);

      const picked = pickBridge(app);
      expect(picked?.bridgeId).toBe("bridge-no-priority");
    });

    it("prefers the lower-priority (higher-precedence) bridge among two otherwise-equal healthy bridges", () => {
      const app = fakeApp(0);
      app.connectedBridges.set(
        "bridge-low-priority",
        bridgeDouble({
          connectedAt: 1,
          lastPongAt: now, // both healthy, both just PONG'd
          priority: 0,
        }),
      );
      app.connectedBridges.set(
        "bridge-high-priority",
        bridgeDouble({
          connectedAt: 999, // more recently connected — must not win anyway
          lastPongAt: now,
          priority: 5,
        }),
      );

      const picked = pickBridge(app);
      expect(picked?.bridgeId).toBe("bridge-low-priority");
    });

    // The load-bearing constraint from the Design section of issue #1313:
    // priority is a tiebreak WITHIN a partition, never an override of the
    // healthy/stale partitioning itself — a locked laptop pinned at
    // priority 0 must not reproduce the exact stall #1051 fixed.
    it("still prefers a healthy LOW-priority bridge over a stale HIGH-priority one", () => {
      const app = fakeApp(0);
      app.connectedBridges.set(
        "bridge-stale-top-priority",
        bridgeDouble({
          connectedAt: 999,
          lastPongAt: now - 30_000, // stale — well past PONG_TIMEOUT_MS
          priority: 0, // "tried first" — but must NOT win over a healthy bridge
        }),
      );
      app.connectedBridges.set(
        "bridge-healthy-low-priority",
        bridgeDouble({
          connectedAt: 1,
          lastPongAt: now, // healthy
          priority: 9,
        }),
      );

      const picked = pickBridge(app);
      expect(picked?.bridgeId).toBe("bridge-healthy-low-priority");
    });

    it("applies the same priority-then-connectedAt ordering within the all-stale fallback partition", () => {
      const app = fakeApp(0);
      app.connectedBridges.set(
        "bridge-stale-low-priority",
        bridgeDouble({
          connectedAt: 1, // older connection — would lose on connectedAt alone
          lastPongAt: now - 30_000,
          priority: 0,
        }),
      );
      app.connectedBridges.set(
        "bridge-stale-high-priority",
        bridgeDouble({
          connectedAt: 999, // more recently connected
          lastPongAt: now - 30_000,
          priority: 5,
        }),
      );

      const picked = pickBridge(app);
      expect(picked?.bridgeId).toBe("bridge-stale-low-priority");
    });
  });
});

// --- channel fan-out: real MuxConnections on every leg ---

class FakeSocket {
  readyState = 1;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  peer: FakeSocket | null = null;
  private listeners = new Map<string, Array<(...args: never[]) => void>>();

  on(event: string, listener: (...args: never[]) => void): void {
    const arr = this.listeners.get(event) ?? [];
    arr.push(listener);
    this.listeners.set(event, arr);
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      (listener as (...a: unknown[]) => void)(...args);
    }
  }

  send(data: Buffer): void {
    this.peer?.receive(data);
  }

  receive(data: Buffer, isBinary = true): void {
    this.emit("message", data, isBinary);
  }

  open(): void {
    this.readyState = this.OPEN;
    this.emit("open");
  }

  close(): void {
    if (this.readyState === this.CLOSED) return;
    this.readyState = this.CLOSED;
    this.emit("close");
    this.peer?.peerClosed();
  }

  peerClosed(): void {
    if (this.readyState === this.CLOSED) return;
    this.readyState = this.CLOSED;
    this.emit("close");
  }

  terminate(): void {
    this.close();
  }
}

function link(a: FakeSocket, b: FakeSocket): void {
  a.peer = b;
  b.peer = a;
}

function frame(type: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const out = Buffer.alloc(4 + 1 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out.writeUInt8(type, 4);
  body.copy(out, 5);
  return out;
}

describe("startSshAgentFanout — channel fan-out", () => {
  beforeEach(() => {
    openSshAgentStreamMock.mockReset();
    getRemoteHostClientMock.mockClear();
    listHostsMock.mockReset();
  });

  /** Wires a fresh HostFanout's primary-side MuxConnection to a simulated
   * agent's own MuxConnection (mirroring what routes/internal.ts's real
   * `/internal/ws/ssh-agent` handler does — "even" parity, since the agent
   * accepts). Returns the agent-side connection so a test can call
   * `.openChannel()` on it to simulate a locally-accepted SSH client
   * (ssh-agent-socket.ts). */
  async function setupPrimaryAndAgent(app: FastifyInstance) {
    listHostsMock.mockReturnValue([fakeHost("agent-a")]);
    const wsPrimary = new FakeSocket();
    const wsAgent = new FakeSocket();
    link(wsPrimary, wsAgent);
    openSshAgentStreamMock.mockReturnValue(wsPrimary);

    const handle = startSshAgentFanout(app);
    handle.reconcile();
    wsPrimary.open(); // fires ssh-agent-fanout.ts's own socket.on("open", ...) handler

    const agentConn = createMuxConnection(wsAgent as never, { channelIdParity: "even" });
    return { agentConn, wsPrimary };
  }

  it("pairs an agent-opened channel with the connected bridge's channel and relays an allowed frame", async () => {
    const app = fakeApp(1);
    // Real channel on the "far end" of the bridge connection so a real
    // Data frame can actually be observed arriving there.
    const wsBridgePrimary = new FakeSocket();
    const wsBridgeHelper = new FakeSocket();
    link(wsBridgePrimary, wsBridgeHelper);
    const realBridgeMux = createMuxConnection(wsBridgePrimary as never, {
      channelIdParity: "even",
    });
    const helperMux = createMuxConnection(wsBridgeHelper as never, { channelIdParity: "odd" });
    app.connectedBridges.set(
      "bridge-0",
      bridgeDouble({
        // The mux here is REAL (paired with a FakeSocket above); only the
        // socket field is a placeholder, because the mux was built from
        // the pair rather than from this field.
        mux: realBridgeMux,
        connectedAt: Date.now(),
      }),
    );

    const atHelper: MuxChannel[] = [];
    helperMux.onChannel((ch) => atHelper.push(ch));

    const { agentConn } = await setupPrimaryAndAgent(app);
    const agentChannel = await agentConn.openChannel();

    // The pairing is async (bridge.mux.openChannel() + pipeFilteredChannelToChannel) —
    // give the microtask queue a turn.
    await new Promise((resolve) => setImmediate(resolve));
    expect(atHelper).toHaveLength(1);

    const atHelperData: Buffer[] = [];
    atHelper[0].onData((chunk) => atHelperData.push(chunk));
    agentChannel.send(frame(SSH_AGENTC_SIGN_REQUEST, Buffer.from("digest")));
    expect(atHelperData).toHaveLength(1);
    expect(atHelperData[0]).toEqual(frame(SSH_AGENTC_SIGN_REQUEST, Buffer.from("digest")));
  });

  it("relays data written on the agent channel before the bridge-side openChannel() promise has resolved — reproduces the exact race behind the dropped-request bug (regression: a raw SSH-agent REQUEST_IDENTITIES frame written immediately after connect to a real agent host's ssh-agent.sock was silently dropped on every attempt; the identical frame written after any delay, even a few ms, was relayed correctly every time)", async () => {
    // A manually-controlled bridge mux, not a second real MuxConnection
    // pair: with two REAL, synchronously-delivering FakeSockets on both
    // hops, `bridge.mux.openChannel()`'s own `.then()` callback (attached
    // deep inside the synchronous Open/OpenAck cascade triggered by this
    // test's own `agentConn.openChannel()` call, before that call even
    // returns) is scheduled as a microtask BEFORE the test's own `await`
    // continuation — so it always wins the race in that setup, the
    // opposite of what happens for real over an actual network. Holding
    // the bridge-side promise open under direct control is what actually
    // lets this test put a write on the wire while `agentChannel.onData`
    // is still unattached, exactly as ssh's own request beats the
    // primary<->laptop round trip in production.
    let resolveBridgeChannel!: (ch: MuxChannel) => void;
    const bridgeOpenChannel = vi.fn(
      () => new Promise<MuxChannel>((resolve) => (resolveBridgeChannel = resolve)),
    );
    const app = fakeApp(0);
    app.connectedBridges.set(
      "bridge-0",
      bridgeDouble({
        mux: { openChannel: bridgeOpenChannel } as unknown as ConnectedBridge["mux"],
        connectedAt: Date.now(),
      }),
    );

    const { agentConn } = await setupPrimaryAndAgent(app);
    const agentChannel = await agentConn.openChannel();

    // bridge.mux.openChannel() (our mock) has been called by
    // ssh-agent-fanout.ts's onChannel handler but is still pending — its
    // `.then()` has not run, so `agentChannel.onData` has not been
    // attached yet. This is the exact window the bug lives in.
    expect(bridgeOpenChannel).toHaveBeenCalledOnce();
    // The fanout's bridge channel is a stream: it must count against the stream cap.
    expect(bridgeOpenChannel).toHaveBeenCalledWith({ stream: true });
    agentChannel.send(frame(SSH_AGENTC_SIGN_REQUEST, Buffer.from("digest")));

    // Now let the bridge-side open resolve and its `.then()` actually run.
    const fakeBridgeChannel: MuxChannel = {
      id: 2,
      sendWindow: 1024 * 1024,
      closed: false,
      send: vi.fn(),
      eof: vi.fn(),
      close: vi.fn(),
      onData: vi.fn(),
      onEof: vi.fn(),
      onClose: vi.fn(),
      onDrain: vi.fn(),
      acknowledgeConsumed: vi.fn(),
    };
    resolveBridgeChannel(fakeBridgeChannel);
    await new Promise((resolve) => setImmediate(resolve));

    // Without the pre-listener buffering fix, the Data frame sent above
    // was dropped the instant it arrived at agentChannel.handleData() with
    // zero dataListeners attached — pipeFilteredChannelToChannel's later
    // onData attach would then see nothing. With the fix, the buffered
    // frame is replayed the moment onData is finally attached.
    expect(fakeBridgeChannel.send).toHaveBeenCalledOnce();
    const sent = (fakeBridgeChannel.send as ReturnType<typeof vi.fn>).mock.calls[0][0] as Buffer;
    expect(sent).toEqual(frame(SSH_AGENTC_SIGN_REQUEST, Buffer.from("digest")));
  });

  it("closes the agent channel immediately when the bridge disconnects in the narrow window between the primary<->agent connection staying alive and reconcile() tearing it down — must not leave the SSH client hanging", async () => {
    // Start WITH a bridge connected so the primary<->agent connection
    // (f.mux) actually gets established — the real race Hermes flagged
    // (PR5b review) is an agent channel opening on an ALREADY-LIVE f.mux
    // at the exact instant `app.connectedBridges` has just gone empty, not
    // "was the fan-out subscriber ever dialing at all." Directly clearing
    // connectedBridges WITHOUT calling reconcile() again isolates exactly
    // that window, independent of how quickly reconcile()'s own teardown
    // (covered by a separate lifecycle test above) would otherwise close
    // f.mux itself.
    const app = fakeApp(1);
    const { agentConn } = await setupPrimaryAndAgent(app);
    app.connectedBridges.clear();

    const agentChannel = await agentConn.openChannel();
    await new Promise((resolve) => setImmediate(resolve));

    expect(agentChannel.closed).toBe(true);
  });

  it("closes the agent channel when the bridge's own openChannel() rejects (connection already closed)", async () => {
    const app = fakeApp(1);
    const bridgeEntry = app.connectedBridges.get("bridge-0")!;
    // Force a real rejection path: MuxConnection.openChannel() rejects
    // synchronously-wrapped when the connection is already closed.
    const wsBridge = new FakeSocket();
    const realBridgeMux = createMuxConnection(wsBridge as never, { channelIdParity: "even" });
    realBridgeMux.close();
    app.connectedBridges.set("bridge-0", { ...bridgeEntry, mux: realBridgeMux });

    const { agentConn } = await setupPrimaryAndAgent(app);
    const agentChannel = await agentConn.openChannel();
    await new Promise((resolve) => setImmediate(resolve));

    expect(agentChannel.closed).toBe(true);
  });

  it("throttles the 'multiple bridges connected' log to once per ambiguity streak, resetting once back to a single bridge", async () => {
    const app = fakeApp(2); // ambiguous from the start
    const { agentConn } = await setupPrimaryAndAgent(app);

    await agentConn.openChannel();
    await new Promise((resolve) => setImmediate(resolve));
    expect(app.log.info).toHaveBeenCalledTimes(1);

    await agentConn.openChannel(); // still ambiguous — must NOT log again
    await new Promise((resolve) => setImmediate(resolve));
    expect(app.log.info).toHaveBeenCalledTimes(1);

    app.connectedBridges.delete("bridge-1"); // back to a single bridge
    await agentConn.openChannel();
    await new Promise((resolve) => setImmediate(resolve));
    expect(app.log.info).toHaveBeenCalledTimes(1); // unambiguous now — no new log

    app.connectedBridges.set(
      "bridge-1",
      bridgeDouble({
        mux: {
          openChannel: vi.fn(() => new Promise(() => {})),
        } as unknown as ConnectedBridge["mux"],
        connectedAt: 99,
      }),
    );
    await agentConn.openChannel(); // ambiguous again — a fresh streak logs once more
    await new Promise((resolve) => setImmediate(resolve));
    expect(app.log.info).toHaveBeenCalledTimes(2);
  });
});
