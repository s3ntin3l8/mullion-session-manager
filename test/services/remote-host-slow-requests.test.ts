import { describe, it, expect, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { WebSocketServer, WebSocket } from "ws";
import { createMuxConnection } from "../../src/services/ssh-agent-mux.js";
import {
  AGENT_CHANNEL_MAX_CHANNELS,
  serveChannelRequest,
} from "../../src/services/agent-channel-tunnel.js";
import { RemoteHostClient } from "../../src/services/remote-host-client.js";
import {
  HostOutcomeUnknownError,
  HostUnreachableError,
  hostUnreachableText,
  isOutcomeUnknown,
  unknownOutcomeDetail,
  unknownOutcomeText,
} from "../../src/services/remote-host-errors.js";
import type { ConnectedAgentChannel } from "../../src/plugins/agent-channel.js";

// #4328 — a host that is connected but slow, through the real channel: a
// Fastify "agent" on the far end of a loopback mux. Only setTimeout and Date are
// faked, so the socket traffic stays real.

const TOKEN = "t".repeat(64);
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of closers.splice(0).reverse()) await c();
});

/** A route that answers only when the test lets it. */
function gate() {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((r) => (arrive = r));
  const released = new Promise<void>((r) => (release = r));
  const hits = vi.fn();
  const handler = async () => {
    hits();
    arrive();
    await released;
    return { ok: true };
  };
  return { handler, arrived, release, hits };
}

async function rig(routes: (agent: FastifyInstance) => void) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  const port = (wss.address() as { port: number }).port;
  const serverSide = new Promise<WebSocket>((r) => wss.once("connection", r));
  const agentSocket = new WebSocket(`ws://127.0.0.1:${port}`);
  const primarySocket = await serverSide;
  await new Promise((r) => agentSocket.once("open", r));
  const mux = (socket: unknown, channelIdParity: "even" | "odd") =>
    createMuxConnection(socket as never, {
      channelIdParity,
      maxChannels: AGENT_CHANNEL_MAX_CHANNELS,
    });
  const primaryMux = mux(primarySocket, "even");
  const agentMux = mux(agentSocket, "odd");
  const agent = Fastify();
  routes(agent);
  await agent.ready();
  agentMux.onChannel((channel) => serveChannelRequest(agent, channel, TOKEN));
  const entry = {
    hostId: "h1",
    mux: primaryMux,
    terminal: null,
  } as unknown as ConnectedAgentChannel;
  const log = { info: vi.fn(), warn: vi.fn() };
  const client = new RemoteHostClient({
    hostId: "h1",
    resolveTransport: () => ({ kind: "channel", channel: entry }),
    channelApp: { log } as unknown as FastifyInstance,
  });
  closers.push(async () => {
    primaryMux.close();
    agentMux.close();
    primarySocket.terminate();
    agentSocket.terminate();
    wss.close();
    await agent.close();
  });
  return { client, log, drop: () => agentSocket.terminate() };
}

const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
const failure = (p: Promise<unknown>) => p.then(() => undefined).catch((e: unknown) => e);

describe("a slow host on an open channel (#4328)", () => {
  it("lets a terminate that answers after 6 s succeed, and logs it", async () => {
    const g = gate();
    const r = await rig((agent) => agent.post("/internal/sessions/:id/terminate", g.handler));
    fakeClock();
    const done = r.client.sessions.terminate("7");
    await g.arrived;
    await vi.advanceTimersByTimeAsync(6_000);
    g.release();
    await expect(done).resolves.toBeUndefined();
    expect(r.log.warn).not.toHaveBeenCalled();
    expect(r.log.info.mock.calls).toEqual([
      [
        {
          hostId: "h1",
          method: "POST",
          path: "/internal/sessions/7/terminate",
          limitMs: 75_000,
          durationMs: 6_000,
          outcome: "ok",
        },
        "slow host channel request",
      ],
    ]);
  });

  it("says a timed-out read was not answered, and logs it without the query", async () => {
    const g = gate();
    const r = await rig((agent) => agent.get("/internal/git-branch", g.handler));
    fakeClock();
    const pending = failure(r.client.git.branch("/secret/checkout"));
    await g.arrived;
    await vi.advanceTimersByTimeAsync(5_000);
    const err = (await pending) as HostUnreachableError;
    g.release();

    expect(err).toBeInstanceOf(HostUnreachableError);
    expect(err).not.toBeInstanceOf(HostOutcomeUnknownError);
    expect(err.timedOut).toBe(true);
    expect(err.message).toBe("Host h1 is connected but did not answer within 5 s");
    expect(hostUnreachableText("h1", err)).toBe(err.message);
    expect(r.log.warn).toHaveBeenCalledTimes(1);
    expect(r.log.warn.mock.calls[0]![0]).toMatchObject({
      path: "/internal/git-branch",
      limitMs: 5_000,
      outcome: "timed out",
    });
    expect(JSON.stringify(r.log.warn.mock.calls)).not.toContain("secret");
  });

  it("keeps a timed-out mutation an unknown outcome, sent once", async () => {
    const g = gate();
    const r = await rig((agent) => agent.post("/internal/sessions/:id/terminate", g.handler));
    fakeClock();
    const pending = failure(r.client.sessions.terminate("7"));
    await g.arrived;
    await vi.advanceTimersByTimeAsync(75_000);
    const err = (await pending) as HostOutcomeUnknownError;
    g.release();

    expect(err).toBeInstanceOf(HostOutcomeUnknownError);
    expect(isOutcomeUnknown(err)).toBe(true);
    expect(err.timedOut).toBe(true);
    const text = unknownOutcomeText("the kill", unknownOutcomeDetail(err));
    expect(text).toBe(
      "Host h1 was slow to answer: the kill may still have completed; check the state on the host before retrying",
    );
    expect(err.message).not.toContain("lost the outbound connection");
    expect(g.hits).toHaveBeenCalledTimes(1);
  });

  it("waits 6 minutes for a slow worktree create, and 15 for a silent agent (#4783)", async () => {
    let g = gate();
    const r = await rig((agent) => agent.post("/internal/git-worktree", () => g.handler()));
    fakeClock();
    const slow = r.client.git.createWorktree("/x", "main", "seed");
    await g.arrived;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    g.release();
    await expect(slow).resolves.toEqual({ ok: true });

    g = gate();
    const silent = failure(r.client.git.createWorktree("/x", "main", "seed"));
    await g.arrived;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    const err = (await silent) as HostUnreachableError;
    g.release();
    // A create is a POST, so the timeout is worded as an unknown outcome.
    expect(err).toBeInstanceOf(HostOutcomeUnknownError);
    expect(err.timedOutAfterMs).toBe(15 * 60_000);
    expect(err.message).toContain("Host h1 was slow to answer");
  });

  it("keeps the old wording when the channel really closes", async () => {
    const g = gate();
    const r = await rig((agent) => agent.post("/internal/sessions/:id/terminate", g.handler));
    const pending = failure(r.client.sessions.terminate("7"));
    await g.arrived;
    r.drop();
    const err = (await pending) as HostOutcomeUnknownError;
    g.release();

    expect(err.timedOut).toBe(false);
    expect(err.message).toContain("lost the outbound connection mid-request");
    expect(unknownOutcomeText("the kill", unknownOutcomeDetail(err))).toContain(
      "Host connection lost mid-request",
    );
    expect(hostUnreachableText("h1", err)).toBe("Host h1 is unreachable");
    // Over in well under the 3 s a log line needs.
    expect(r.log.warn).not.toHaveBeenCalled();
  });
});
