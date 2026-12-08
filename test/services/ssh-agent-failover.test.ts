import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { createMuxConnection, type MuxChannel } from "../../src/services/ssh-agent-mux.js";
import {
  BRIDGE_FIRST_REPLY_TIMEOUT_MS,
  TOTAL_FAILOVER_WAIT_MS,
  openPrimaryBridgeChannel,
  pipeFilteredChannelWithFailover,
  resetBridgeFailoverWarnThrottle,
} from "../../src/services/ssh-agent-failover.js";
import {
  SSH_AGENTC_ADD_IDENTITY,
  SSH_AGENTC_REQUEST_IDENTITIES,
  SSH_AGENTC_SIGN_REQUEST,
  SSH_AGENT_FAILURE_FRAME,
} from "../../src/services/ssh-agent-filter.js";
import { materializeSshAgentSocket } from "../../src/services/ssh-agent-socket.js";
import type { ConnectedBridge } from "../../src/plugins/agent-bridge.js";
import { buildTestApp } from "../helpers/app.js";

class FakeWs extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly OPEN = FakeWs.OPEN;
  readyState = FakeWs.OPEN;
  peer: FakeWs | null = null;

  send(data: Buffer): void {
    if (this.readyState !== FakeWs.OPEN || !this.peer || this.peer.readyState !== FakeWs.OPEN) {
      return;
    }
    const copy = Buffer.from(data);
    queueMicrotask(() => {
      if (this.peer?.readyState === FakeWs.OPEN) this.peer.emit("message", copy, true);
    });
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === FakeWs.CLOSED) return;
    this.readyState = FakeWs.CLOSED;
    this.emit("close", code, Buffer.from(reason));
    if (this.peer && this.peer.readyState !== FakeWs.CLOSED) {
      this.peer.readyState = FakeWs.CLOSED;
      this.peer.emit("close", code, Buffer.from(reason));
    }
  }

  terminate(): void {
    this.close(1006, "terminated");
  }
}

function createMuxPair(parityA: "even" | "odd" = "even", parityB: "even" | "odd" = "odd") {
  const a = new FakeWs();
  const b = new FakeWs();
  a.peer = b;
  b.peer = a;
  return {
    local: createMuxConnection(a as never, { channelIdParity: parityA }),
    remote: createMuxConnection(b as never, { channelIdParity: parityB }),
  };
}

function agentFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const buf = Buffer.alloc(4 + 1 + payload.length);
  buf.writeUInt32BE(1 + payload.length, 0);
  buf.writeUInt8(type, 4);
  payload.copy(buf, 5);
  return buf;
}

const REQUEST_IDENTITIES = agentFrame(SSH_AGENTC_REQUEST_IDENTITIES);
const IDENTITIES_ANSWER = agentFrame(12, Buffer.from([0, 0, 0, 0]));
const SIGN_REQUEST = agentFrame(SSH_AGENTC_SIGN_REQUEST, Buffer.from("sign-payload"));
const SIGN_ANSWER = agentFrame(14, Buffer.from("sig-ok"));
const ADD_IDENTITY = agentFrame(SSH_AGENTC_ADD_IDENTITY, Buffer.from("key-data"));

function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("waitUntil: timed out"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

function makeFakeApp(
  bridges: Array<[string, ConnectedBridge]>,
  warnSpy = vi.fn(),
): FastifyInstance {
  return {
    connectedBridges: new Map(bridges),
    log: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    },
  } as unknown as FastifyInstance;
}

function makeBridgeEntry(mux: ConnectedBridge["mux"], priority: number): ConnectedBridge {
  return {
    socket: {} as never,
    mux,
    connectedAt: 1000,
    priority,
    lastPongAt: Date.now(),
    agentFailed: false,
  };
}

describe("ssh-agent-failover", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    resetBridgeFailoverWarnThrottle();
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("primary socket: fails over from bridge 0 (closes at once) to bridge 1 for REQUEST_IDENTITIES", async () => {
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
    );

    b0.remote.onChannel((ch) => ch.close());
    b1.remote.onChannel((ch) => {
      ch.onData(() => ch.send(IDENTITIES_ANSWER));
    });

    const warnSpy = vi.fn();
    const app = makeFakeApp(
      [
        ["bridge-0", makeBridgeEntry(b0.local, 0)],
        ["bridge-1", makeBridgeEntry(b1.local, 1)],
      ],
      warnSpy,
    );

    const sockPath = path.join(os.tmpdir(), `failover-primary-${process.pid}-${Date.now()}.sock`);
    const handle = await materializeSshAgentSocket({
      socketPath: sockPath,
      openChannel: () => Promise.resolve(openPrimaryBridgeChannel(app)),
    });
    cleanups.push(() => handle.close());

    const client = net.createConnection(sockPath);
    cleanups.push(() => {
      client.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });

    const received: Buffer[] = [];
    client.on("data", (chunk: Buffer) => received.push(chunk));
    client.write(REQUEST_IDENTITIES);

    await waitUntil(() => Buffer.concat(received).equals(IDENTITIES_ANSWER));
    expect(app.connectedBridges.get("bridge-0")?.agentFailed).toBe(true);
    expect(app.connectedBridges.get("bridge-1")?.agentFailed).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatchObject({ bridgeId: "bridge-0" });
  });

  it("fanout: fails over from bridge 0 (closes at once or returns SSH_AGENT_FAILURE) to bridge 1 and filters replayed bytes", async () => {
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    const agentPair = createMuxPair("odd", "even");
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
      () => agentPair.local.close(),
    );

    const b0Received: Buffer[] = [];
    const b1Received: Buffer[] = [];
    b0.remote.onChannel((ch) => {
      ch.onData((chunk) => {
        b0Received.push(chunk);
        ch.send(SSH_AGENT_FAILURE_FRAME);
      });
    });
    b1.remote.onChannel((ch) => {
      ch.onData((chunk) => {
        b1Received.push(chunk);
        ch.send(IDENTITIES_ANSWER);
      });
    });

    const app = makeFakeApp([
      ["bridge-0", makeBridgeEntry(b0.local, 0)],
      ["bridge-1", makeBridgeEntry(b1.local, 1)],
    ]);
    agentPair.local.onChannel((agentChannel) => {
      pipeFilteredChannelWithFailover(app, agentChannel);
    });

    const clientCh = await agentPair.remote.openChannel({ stream: true });
    const replies: Buffer[] = [];
    clientCh.onData((chunk) => replies.push(chunk));

    // Send a blocked ADD_IDENTITY followed by REQUEST_IDENTITIES:
    // ADD_IDENTITY must be rejected once locally and never reach either bridge.
    clientCh.send(Buffer.concat([ADD_IDENTITY, REQUEST_IDENTITIES]));

    await waitUntil(() =>
      Buffer.concat(replies).equals(Buffer.concat([SSH_AGENT_FAILURE_FRAME, IDENTITIES_ANSWER])),
    );
    expect(Buffer.concat(b0Received).equals(REQUEST_IDENTITIES)).toBe(true);
    expect(Buffer.concat(b1Received).equals(REQUEST_IDENTITIES)).toBe(true);
    expect(app.connectedBridges.get("bridge-0")?.agentFailed).toBe(true);
    expect(app.connectedBridges.get("bridge-1")?.agentFailed).toBe(false);
  });

  it("never replays SIGN_REQUEST after a timeout, but fails over REQUEST_IDENTITIES after first-reply timeout", async () => {
    vi.useFakeTimers();
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    const agentPair = createMuxPair("odd", "even");
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
      () => agentPair.local.close(),
    );

    const b0Channels: MuxChannel[] = [];
    const b1Channels: MuxChannel[] = [];
    b0.remote.onChannel((ch) => {
      b0Channels.push(ch);
      // Never reply on bridge 0
    });
    b1.remote.onChannel((ch) => {
      b1Channels.push(ch);
      ch.onData(() => ch.send(IDENTITIES_ANSWER));
    });

    const app = makeFakeApp([
      ["bridge-0", makeBridgeEntry(b0.local, 0)],
      ["bridge-1", makeBridgeEntry(b1.local, 1)],
    ]);
    agentPair.local.onChannel((agentChannel) => {
      pipeFilteredChannelWithFailover(app, agentChannel);
    });

    // 1. REQUEST_IDENTITIES times out on bridge 0 -> fails over to bridge 1
    const idCh = await agentPair.remote.openChannel({ stream: true });
    const idReplies: Buffer[] = [];
    idCh.onData((c) => idReplies.push(c));
    idCh.send(REQUEST_IDENTITIES);

    await vi.advanceTimersByTimeAsync(BRIDGE_FIRST_REPLY_TIMEOUT_MS + 10);
    expect(Buffer.concat(idReplies).equals(IDENTITIES_ANSWER)).toBe(true);
    expect(b0Channels[0].closed).toBe(true); // abandoned channel was closed
    expect(b1Channels).toHaveLength(1);

    // 2. SIGN_REQUEST waits on bridge 0 -> must NOT be sent to bridge 1 or aborted on total wait timer
    const signCh = await agentPair.remote.openChannel({ stream: true });
    let signClosed = false;
    const signReplies: Buffer[] = [];
    signCh.onData((c) => signReplies.push(c));
    signCh.onClose(() => {
      signClosed = true;
    });
    signCh.send(SIGN_REQUEST);

    await vi.advanceTimersByTimeAsync(TOTAL_FAILOVER_WAIT_MS + 10);
    expect(signClosed).toBe(false);
    expect(b1Channels).toHaveLength(1); // bridge 1 never received a channel for SIGN_REQUEST

    // Bridge 0 can still reply after human approval beyond TOTAL_FAILOVER_WAIT_MS
    b0Channels[1].send(SIGN_ANSWER);
    await vi.advanceTimersByTimeAsync(10);
    expect(Buffer.concat(signReplies).equals(SIGN_ANSWER)).toBe(true);
  });

  it("does not replay when bridge 0 replies and then closes", async () => {
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    const agentPair = createMuxPair("odd", "even");
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
      () => agentPair.local.close(),
    );

    let b1Opened = false;
    b0.remote.onChannel((ch) => {
      ch.onData(() => {
        ch.send(SIGN_ANSWER);
        setTimeout(() => ch.close(), 10);
      });
    });
    b1.remote.onChannel(() => {
      b1Opened = true;
    });

    const app = makeFakeApp([
      ["bridge-0", makeBridgeEntry(b0.local, 0)],
      ["bridge-1", makeBridgeEntry(b1.local, 1)],
    ]);
    agentPair.local.onChannel((agentChannel) => {
      pipeFilteredChannelWithFailover(app, agentChannel);
    });

    const clientCh = await agentPair.remote.openChannel({ stream: true });
    const replies: Buffer[] = [];
    let closed = false;
    clientCh.onData((c) => replies.push(c));
    clientCh.onClose(() => {
      closed = true;
    });
    clientCh.send(SIGN_REQUEST);

    await waitUntil(() => closed);
    expect(Buffer.concat(replies).equals(SIGN_ANSWER)).toBe(true);
    expect(b1Opened).toBe(false);
  });

  it("closes the client connection when all bridges fail, and throttles skip warnings", async () => {
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    const agentPair = createMuxPair("odd", "even");
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
      () => agentPair.local.close(),
    );

    b0.remote.onChannel((ch) => ch.close());
    b1.remote.onChannel((ch) => ch.close());

    const warnSpy = vi.fn();
    const app = makeFakeApp(
      [
        ["bridge-0", makeBridgeEntry(b0.local, 0)],
        ["bridge-1", makeBridgeEntry(b1.local, 1)],
      ],
      warnSpy,
    );
    agentPair.local.onChannel((agentChannel) => {
      pipeFilteredChannelWithFailover(app, agentChannel);
    });

    for (let i = 0; i < 2; i++) {
      const ch = await agentPair.remote.openChannel({ stream: true });
      ch.send(REQUEST_IDENTITIES);
      await waitUntil(() => ch.closed);
    }

    // One throttled warning per failing bridge across both attempts
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(app.connectedBridges.get("bridge-0")?.agentFailed).toBe(true);
    expect(app.connectedBridges.get("bridge-1")?.agentFailed).toBe(true);
  });

  it("bounds replay buffer and does not replay oversized unacknowledged streams", async () => {
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    const agentPair = createMuxPair("odd", "even");
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
      () => agentPair.local.close(),
    );

    let b0Ch: MuxChannel | null = null;
    let b1Opened = false;
    b0.remote.onChannel((ch) => {
      b0Ch = ch;
    });
    b1.remote.onChannel(() => {
      b1Opened = true;
    });

    const app = makeFakeApp([
      ["bridge-0", makeBridgeEntry(b0.local, 0)],
      ["bridge-1", makeBridgeEntry(b1.local, 1)],
    ]);
    agentPair.local.onChannel((agentChannel) => {
      pipeFilteredChannelWithFailover(app, agentChannel);
    });

    const ch = await agentPair.remote.openChannel({ stream: true });
    await waitUntil(() => b0Ch !== null);
    // Send three valid sign frames totaling > MAX_REPLAY_BUFFER_BYTES, respecting sendWindow
    const chunkPayload = Buffer.alloc(90_000, 0x41);
    const bigSign = agentFrame(SSH_AGENTC_SIGN_REQUEST, chunkPayload);
    for (let i = 0; i < 3; i++) {
      await waitUntil(() => ch.sendWindow >= bigSign.length);
      ch.send(bigSign);
    }
    await new Promise((r) => setTimeout(r, 20));
    b0Ch!.close();

    await waitUntil(() => ch.closed);
    expect(b1Opened).toBe(false);
  });

  it("GET /api/bridges reports agentFailed after a failed attempt and clears it after a success", async () => {
    const app = await buildTestApp();
    const b0 = createMuxPair();
    cleanups.push(() => b0.local.close());

    // Insert a bridge row and track its live mux in connectedBridges
    const pairRes = await app.inject({ method: "POST", url: "/api/bridges" });
    const bridgeId = pairRes.json().bridge_id as string;
    app.connectedBridges.set(bridgeId, makeBridgeEntry(b0.local, 0));

    let shouldFail = true;
    b0.remote.onChannel((ch) => {
      ch.onData(() => {
        if (shouldFail) {
          ch.close();
        } else {
          ch.send(IDENTITIES_ANSWER);
        }
      });
    });

    const agentPair = createMuxPair("odd", "even");
    cleanups.push(() => agentPair.local.close());
    agentPair.local.onChannel((agentChannel) => {
      pipeFilteredChannelWithFailover(app, agentChannel);
    });

    // 1. Failed attempt sets agentFailed: true in GET /api/bridges
    const ch1 = await agentPair.remote.openChannel({ stream: true });
    let ch1Closed = false;
    ch1.onClose(() => {
      ch1Closed = true;
    });
    ch1.send(REQUEST_IDENTITIES);
    await waitUntil(() => ch1Closed);

    const listAfterFail = await app.inject({ method: "GET", url: "/api/bridges" });
    const entryAfterFail = listAfterFail.json().find((b: { id: string }) => b.id === bridgeId);
    expect(entryAfterFail.agentFailed).toBe(true);

    // 2. Successful attempt clears agentFailed: false in GET /api/bridges
    shouldFail = false;
    const ch2 = await agentPair.remote.openChannel({ stream: true });
    const replies: Buffer[] = [];
    ch2.onData((c) => replies.push(c));
    ch2.send(REQUEST_IDENTITIES);
    await waitUntil(() => Buffer.concat(replies).equals(IDENTITIES_ANSWER));

    const listAfterOk = await app.inject({ method: "GET", url: "/api/bridges" });
    const entryAfterOk = listAfterOk.json().find((b: { id: string }) => b.id === bridgeId);
    expect(entryAfterOk.agentFailed).toBe(false);
  });

  it("acknowledges request bytes only when sent to bridge, and never double-acknowledges on replay", async () => {
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
    );

    let b0Ch: MuxChannel | null = null;
    b0.remote.onChannel((ch) => {
      b0Ch = ch;
    });
    b1.remote.onChannel((ch) => {
      ch.onData(() => {
        ch.send(IDENTITIES_ANSWER);
      });
    });

    const app = makeFakeApp([
      ["bridge-0", makeBridgeEntry(b0.local, 0)],
      ["bridge-1", makeBridgeEntry(b1.local, 1)],
    ]);

    // Use a lightweight MuxChannel stub on the agent side so we can observe exact acknowledgeConsumed calls
    let dataCb: ((chunk: Buffer) => void) | null = null;
    let ackedBytes = 0;
    let agentClosed = false;
    const sentReplies: Buffer[] = [];
    const agentChannel: MuxChannel = {
      id: 1,
      sendWindow: 65536,
      get closed() {
        return agentClosed;
      },
      send(chunk) {
        sentReplies.push(chunk);
      },
      eof() {},
      close() {
        agentClosed = true;
      },
      onData(cb) {
        dataCb = cb;
      },
      onEof() {},
      onClose() {},
      onDrain() {},
      acknowledgeConsumed(n) {
        ackedBytes += n;
      },
    };

    pipeFilteredChannelWithFailover(app, agentChannel);

    // Send before bridge 0's channel has finished opening: must NOT be acknowledged yet
    dataCb!(REQUEST_IDENTITIES);
    expect(ackedBytes).toBe(0);

    // Once bridge 0 opens and flushes, it is acknowledged exactly once
    await waitUntil(() => b0Ch !== null && ackedBytes === REQUEST_IDENTITIES.length);
    expect(ackedBytes).toBe(REQUEST_IDENTITIES.length);

    // Bridge 0 closes early -> fails over and replays to bridge 1: must NOT double-acknowledge
    b0Ch!.close();
    await waitUntil(() => Buffer.concat(sentReplies).equals(IDENTITIES_ANSWER));
    expect(ackedBytes).toBe(REQUEST_IDENTITIES.length);
  });

  it("never replays a pipelined SIGN_REQUEST buffered behind an unanswered REQUEST_IDENTITIES on timeout", async () => {
    vi.useFakeTimers();
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    const agentPair = createMuxPair("odd", "even");
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
      () => agentPair.local.close(),
    );

    const b0Channels: MuxChannel[] = [];
    const b1Channels: MuxChannel[] = [];
    b0.remote.onChannel((ch) => {
      // Never reply on bridge 0 immediately (simulating a human approval prompt)
      b0Channels.push(ch);
    });
    b1.remote.onChannel((ch) => {
      b1Channels.push(ch);
      ch.onData(() => ch.send(IDENTITIES_ANSWER));
    });

    const app = makeFakeApp([
      ["bridge-0", makeBridgeEntry(b0.local, 0)],
      ["bridge-1", makeBridgeEntry(b1.local, 1)],
    ]);
    agentPair.local.onChannel((agentChannel) => {
      pipeFilteredChannelWithFailover(app, agentChannel);
    });

    const ch = await agentPair.remote.openChannel({ stream: true });
    let closed = false;
    const replies: Buffer[] = [];
    ch.onData((c) => replies.push(c));
    ch.onClose(() => {
      closed = true;
    });
    ch.send(Buffer.concat([REQUEST_IDENTITIES, SIGN_REQUEST]));

    await vi.advanceTimersByTimeAsync(TOTAL_FAILOVER_WAIT_MS + 10);
    expect(closed).toBe(false);
    expect(b1Channels).toHaveLength(0);

    // Bridge 0 can still reply after TOTAL_FAILOVER_WAIT_MS (e.g. after human approval)
    b0Channels[0].send(SIGN_ANSWER);
    await vi.advanceTimersByTimeAsync(10);
    expect(Buffer.concat(replies).equals(SIGN_ANSWER)).toBe(true);
  });

  it("does not fail over a pipelined SIGN_REQUEST when bridge 0 answers REQUEST_IDENTITIES with SSH_AGENT_FAILURE", async () => {
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    const agentPair = createMuxPair("odd", "even");
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
      () => agentPair.local.close(),
    );

    const b1Channels: MuxChannel[] = [];
    let b0Replied = false;
    b0.remote.onChannel((ch) => {
      ch.onData(() => {
        if (!b0Replied) {
          b0Replied = true;
          ch.send(SSH_AGENT_FAILURE_FRAME);
        }
      });
    });
    b1.remote.onChannel((ch) => {
      b1Channels.push(ch);
    });

    const app = makeFakeApp([
      ["bridge-0", makeBridgeEntry(b0.local, 0)],
      ["bridge-1", makeBridgeEntry(b1.local, 1)],
    ]);
    agentPair.local.onChannel((agentChannel) => {
      pipeFilteredChannelWithFailover(app, agentChannel);
    });

    const ch = await agentPair.remote.openChannel({ stream: true });
    const replies: Buffer[] = [];
    ch.onData((c) => replies.push(c));
    ch.send(Buffer.concat([REQUEST_IDENTITIES, SIGN_REQUEST]));

    await waitUntil(() => Buffer.concat(replies).equals(SSH_AGENT_FAILURE_FRAME));
    expect(b1Channels).toHaveLength(0);
  });

  it("fails over across three bridges within TOTAL_FAILOVER_WAIT_MS when the first two hang", async () => {
    vi.useFakeTimers();
    const b0 = createMuxPair();
    const b1 = createMuxPair();
    const b2 = createMuxPair();
    const agentPair = createMuxPair("odd", "even");
    cleanups.push(
      () => b0.local.close(),
      () => b1.local.close(),
      () => b2.local.close(),
      () => agentPair.local.close(),
    );

    const b0Channels: MuxChannel[] = [];
    const b1Channels: MuxChannel[] = [];
    b0.remote.onChannel((ch) => {
      b0Channels.push(ch);
    });
    b1.remote.onChannel((ch) => {
      b1Channels.push(ch);
    });
    b2.remote.onChannel((ch) => {
      ch.onData(() => ch.send(IDENTITIES_ANSWER));
    });

    const app = makeFakeApp([
      ["bridge-0", makeBridgeEntry(b0.local, 0)],
      ["bridge-1", makeBridgeEntry(b1.local, 1)],
      ["bridge-2", makeBridgeEntry(b2.local, 2)],
    ]);
    agentPair.local.onChannel((agentChannel) => {
      pipeFilteredChannelWithFailover(app, agentChannel);
    });

    const ch = await agentPair.remote.openChannel({ stream: true });
    const replies: Buffer[] = [];
    ch.onData((c) => replies.push(c));
    ch.send(REQUEST_IDENTITIES);

    await vi.advanceTimersByTimeAsync(TOTAL_FAILOVER_WAIT_MS - 100);
    expect(Buffer.concat(replies).equals(IDENTITIES_ANSWER)).toBe(true);
    expect(b0Channels).toHaveLength(1);
    expect(b0Channels[0].closed).toBe(true);
    expect(b1Channels).toHaveLength(1);
    expect(b1Channels[0].closed).toBe(true);
  });
});
