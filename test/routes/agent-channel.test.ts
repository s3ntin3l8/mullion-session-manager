import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { WebSocket as NodeWebSocket } from "ws";
import Fastify, { type FastifyInstance } from "fastify";
import { buildTestApp } from "../helpers/app.js";
import { closeDb } from "../../src/db/client.js";
import { eq } from "drizzle-orm";
import { hosts } from "../../src/db/schema.js";
import {
  createPairedHost,
  renewMachineCredential,
  revokeMachineIdentity,
} from "../../src/services/host-registry.js";
import { overrideCredentialRecheckForTests } from "../../src/routes/agent-channel.js";
import {
  AGENT_CHANNEL_MAX_CHANNELS,
  isChannelHostBound,
  serveChannelRequest,
} from "../../src/services/agent-channel-tunnel.js";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import { appVersion } from "../../src/services/app-version.js";
import { AgentChannelCloseCode } from "../../src/shared/agent-channel.js";
import { waitUntil } from "../helpers/wait-until.js";
import { detectedClis } from "../helpers/detected-clis.js";
import { createMuxConnection } from "../../src/services/ssh-agent-mux.js";

const tmpDb = path.join(os.tmpdir(), `agent-channel-test-${process.pid}.db`);

interface Reply {
  type: "ready" | "error";
  hostId?: string;
  code?: string;
  carriedOperations?: string[];
  negotiatedOperations?: string[];
  primaryVersion?: string;
}

const open: NodeWebSocket[] = [];
let app: FastifyInstance;
let port: number;

function dial(): NodeWebSocket {
  const ws = new NodeWebSocket(`ws://127.0.0.1:${port}/ws/agent-channel`);
  open.push(ws);
  return ws;
}
const opened = (ws: NodeWebSocket) => new Promise<void>((r) => ws.once("open", () => r()));
const reply = (ws: NodeWebSocket) =>
  new Promise<Reply>((r) => ws.once("message", (d) => r(JSON.parse(d.toString()) as Reply)));
const closed = (ws: NodeWebSocket) =>
  new Promise<number>((r) => ws.once("close", (code) => r(code)));

async function handshake(frame: unknown): Promise<{ ws: NodeWebSocket; reply: Reply }> {
  const ws = dial();
  await opened(ws);
  const replied = reply(ws);
  ws.send(JSON.stringify(frame));
  return { ws, reply: await replied };
}

function enroll(): { hostId: string; credential: string } {
  const reg = createPairedHost(app, {
    hostname: "laptop",
  });
  return { hostId: reg.hostId, credential: reg.machineCredential! };
}
const authFrame = (id: { hostId: string; credential: string }, protocol = localProtocolInfo()) => ({
  type: "auth",
  hostId: id.hostId,
  credential: id.credential,
  protocol,
});

describe("GET /ws/agent-channel (#2450)", () => {
  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  beforeEach(async () => {
    app = await buildTestApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.server.address() as { port: number }).port;
    // Channel-up now reconnects the streams of every bound host, so a host with
    // an address would dial real streams over this test's bare socket. The tests
    // that care about the reconnect install their own spies.
    app.reconfigureRemoteEventSubscriptions = vi.fn();
    app.reconfigureControlRelayFanout = vi.fn();
    app.reconfigureSshAgentFanout = vi.fn();
  });
  afterEach(() => {
    for (const ws of open.splice(0)) ws.terminate();
  });
  afterAll(async () => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  it("authenticates with the machine credential and binds to the host id", async () => {
    const id = enroll();
    const { reply: r } = await handshake(authFrame(id));
    expect(r.type).toBe("ready");
    expect(r.hostId).toBe(id.hostId);
    // Request/response operations ride the channel once both ends negotiate it.
    expect(r.carriedOperations).toEqual(["channel-requests", "channel-streams"]);
    expect(r.negotiatedOperations).toContain("sessions");
    // #2194: the agent persists it for `mullion-host status`'s update target.
    expect(r.primaryVersion).toBe(appVersion);
    expect(app.agentChannels.get(id.hostId)?.hostId).toBe(id.hostId);
  });

  it("reconnects the fan-outs when an outbound-only host's channel comes up (#2636)", async () => {
    const reg = createPairedHost(app, { hostname: "ob" });
    const events = vi.fn();
    const relay = vi.fn();
    const sshAgent = vi.fn();
    app.reconfigureRemoteEventSubscriptions = events;
    app.reconfigureControlRelayFanout = relay;
    app.reconfigureSshAgentFanout = sshAgent;
    const { reply: r } = await handshake(
      authFrame({ hostId: reg.hostId, credential: reg.machineCredential! }),
    );
    expect(r.type).toBe("ready");
    for (const spy of [events, relay, sshAgent]) {
      expect(spy).toHaveBeenCalledWith({ forceReconnect: [reg.hostId] });
    }
  });

  it("reconnects the streams of a host that has an address too, instead of waiting out their backoff", async () => {
    const id = enroll(); // enrolled with a baseUrl
    const events = vi.fn();
    const relay = vi.fn();
    const sshAgent = vi.fn();
    app.reconfigureRemoteEventSubscriptions = events;
    app.reconfigureControlRelayFanout = relay;
    app.reconfigureSshAgentFanout = sshAgent;
    const { reply: r } = await handshake(authFrame(id));
    expect(r.type).toBe("ready");
    for (const spy of [events, relay, sshAgent]) {
      expect(spy).toHaveBeenCalledWith({ forceReconnect: [id.hostId] });
    }
  });

  it("reports readiness on GET /api/hosts separately from credential state", async () => {
    const id = enroll();
    const list = async () =>
      (
        (await app.inject({ method: "GET", url: "/api/hosts" })).json() as Array<{
          id: string;
          hasMachineIdentity: boolean;
          channel: { ready: boolean; carriedOperations: string[] };
        }>
      ).find((h) => h.id === id.hostId)!;
    expect((await list()).channel.ready).toBe(false);
    expect((await list()).hasMachineIdentity).toBe(true);
    await handshake(authFrame(id));
    const after = await list();
    expect(after.channel.ready).toBe(true);
    expect(after.channel.carriedOperations).toEqual(["channel-requests", "channel-streams"]);
  });

  it("carries nothing for an agent that does not advertise the request transport", async () => {
    const id = enroll();
    const legacy = {
      ...localProtocolInfo(),
      operations: localProtocolInfo().operations.filter(
        (op) => op !== "channel-requests" && op !== "channel-streams",
      ),
    };
    const { reply: r } = await handshake(authFrame(id, legacy));
    expect(r.type).toBe("ready");
    expect(r.carriedOperations).toEqual([]);
  });

  it("carries only requests for an agent that predates the stream transport (#2571)", async () => {
    const id = enroll();
    const older = {
      ...localProtocolInfo(),
      operations: localProtocolInfo().operations.filter((op) => op !== "channel-streams"),
    };
    const { reply: r } = await handshake(authFrame(id, older));
    expect(r.type).toBe("ready");
    expect(r.carriedOperations).toEqual(["channel-requests"]);
  });

  it("closes an open channel when its credential expires, and says why (#2451)", async () => {
    const restore = overrideCredentialRecheckForTests(20);
    try {
      const id = enroll();
      const { ws } = await handshake(authFrame(id));
      const entry = app.agentChannels.get(id.hostId)!;
      const gone = closed(ws);
      app.db
        .update(hosts)
        .set({ machineCredentialExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(hosts.id, id.hostId))
        .run();
      expect(await gone).toBe(AgentChannelCloseCode.Expired);
      expect(entry.terminal).toBe("expired");
      await waitUntil(() => !app.agentChannels.has(id.hostId));
    } finally {
      restore();
    }
  });

  it("closes an open channel once the previous credential's grace window ends (#2451)", async () => {
    const restore = overrideCredentialRecheckForTests(20);
    try {
      const id = enroll();
      const { ws } = await handshake(authFrame(id));
      const gone = closed(ws);
      // The agent renewed: the channel's credential is now only the graced previous one.
      const renewed = renewMachineCredential(app, id.hostId, id.credential, {
        hostname: "laptop",
      });
      expect(renewed).toBeTruthy();
      // ...and the grace window ends.
      app.db
        .update(hosts)
        .set({ machineCredentialRotatedAt: new Date(Date.now() - 365 * 24 * 3600 * 1000) })
        .where(eq(hosts.id, id.hostId))
        .run();
      expect(await gone).toBe(AgentChannelCloseCode.Expired);
    } finally {
      restore();
    }
  });

  // Issue #4406 — the channel follows the renewals of the agent that owns it.
  async function renewOverHttp(hostId: string, credential: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/internal/register",
      payload: { hostId, machineCredential: credential, hostname: "laptop" },
    });
    expect(res.statusCode).toBe(200);
    return res.json<{ machine_credential: string }>().machine_credential;
  }

  /** A connected channel with a fast re-check, its close code recorded. */
  async function withChannel(
    run: (ctx: {
      id: { hostId: string; credential: string };
      gone: Promise<number>;
      /** Lets several re-checks run, then asserts the channel is still the same one. */
      staysOpen: () => Promise<void>;
    }) => Promise<void>,
  ): Promise<void> {
    const restore = overrideCredentialRecheckForTests(20);
    try {
      const id = enroll();
      const { ws } = await handshake(authFrame(id));
      const entry = app.agentChannels.get(id.hostId);
      const gone = closed(ws);
      const staysOpen = async () => {
        await new Promise((r) => setTimeout(r, 100));
        expect(ws.readyState).toBe(NodeWebSocket.OPEN);
        expect(app.agentChannels.get(id.hostId)).toBe(entry);
      };
      await run({ id, gone, staysOpen });
    } finally {
      restore();
    }
  }

  it("stays open across three consecutive renewals by the same agent (#4406)", async () => {
    await withChannel(async ({ id, staysOpen }) => {
      let credential = id.credential;
      for (let i = 0; i < 3; i++) {
        credential = await renewOverHttp(id.hostId, credential);
        await staysOpen();
      }
    });
  });

  it("advances on a retry through the previous credential (#4406)", async () => {
    await withChannel(async ({ id, staysOpen }) => {
      // The rotation the channel did not see, then the retry that presents the
      // channel's (now previous) credential.
      renewMachineCredential(app, id.hostId, id.credential, { hostname: "laptop" });
      const current = await renewOverHttp(id.hostId, id.credential);
      // Rotating again evicts the channel's original credential.
      await renewOverHttp(id.hostId, current);
      await staysOpen();
    });
  });

  it("still closes with 4002 on revocation after renewals (#4406)", async () => {
    await withChannel(async ({ id, gone }) => {
      await renewOverHttp(id.hostId, id.credential);
      revokeMachineIdentity(app, id.hostId);
      expect(await gone).toBe(AgentChannelCloseCode.Revoked);
    });
  });

  it("closes the old channel on a re-pair after renewals (#4406)", async () => {
    await withChannel(async ({ id, gone }) => {
      await renewOverHttp(id.hostId, id.credential);
      const minted = await app.inject({
        method: "POST",
        url: "/api/host-pairings",
        headers: { host: "primary.test:4000" },
        payload: { hostId: id.hostId },
      });
      const redeemed = await app.inject({
        method: "POST",
        url: "/api/internal/pair",
        payload: {
          code: minted.json<{ code: string }>().code,
          requestId: "repair-4406",
          hostname: "laptop",
        },
      });
      expect(redeemed.statusCode).toBe(200);
      expect(await gone).toBe(AgentChannelCloseCode.Expired);
      expect(app.agentChannels.has(id.hostId)).toBe(false);
    });
  });

  it("ignores renewals that did not present the channel's credential (#4406)", async () => {
    await withChannel(async ({ id, gone }) => {
      const other = renewMachineCredential(app, id.hostId, id.credential, { hostname: "laptop" });
      await renewOverHttp(id.hostId, other!.machineCredential!);
      expect(await gone).toBe(AgentChannelCloseCode.Expired);
    });
  });

  it("still closes with 4004 past the expiry date after renewals (#4406)", async () => {
    await withChannel(async ({ id, gone }) => {
      await renewOverHttp(id.hostId, id.credential);
      app.db
        .update(hosts)
        .set({ machineCredentialExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(hosts.id, id.hostId))
        .run();
      expect(await gone).toBe(AgentChannelCloseCode.Expired);
    });
  });

  it("closes an open channel and unbinds the host when its identity is revoked (#2622)", async () => {
    const restore = overrideCredentialRecheckForTests(20);
    try {
      const id = enroll();
      const { ws } = await handshake(authFrame(id));
      expect(isChannelHostBound(app, id.hostId)).toBe(true);
      const gone = closed(ws);
      revokeMachineIdentity(app, id.hostId);
      expect(await gone).toBe(AgentChannelCloseCode.Revoked);
      expect(isChannelHostBound(app, id.hostId)).toBe(false);
    } finally {
      restore();
    }
  });

  it("rejects a wrong credential and an unknown host without binding anything", async () => {
    const id = enroll();
    const bad = await handshake(authFrame({ ...id, credential: "x".repeat(64) }));
    expect(bad.reply).toMatchObject({ type: "error", code: "invalid-credential" });
    const unknown = await handshake(authFrame({ hostId: "nope", credential: id.credential }));
    expect(unknown.reply).toMatchObject({ type: "error", code: "invalid-credential" });
    expect(app.agentChannels.has(id.hostId)).toBe(false);
  });

  it("does not let one host's credential bind another host's channel", async () => {
    const a = enroll();
    const b = enroll();
    const { reply: r } = await handshake(authFrame({ hostId: b.hostId, credential: a.credential }));
    expect(r.code).toBe("invalid-credential");
    expect(app.agentChannels.has(b.hostId)).toBe(false);
  });

  it("rejects a revoked credential", async () => {
    const id = enroll();
    revokeMachineIdentity(app, id.hostId);
    const { reply: r } = await handshake(authFrame(id));
    expect(r).toMatchObject({ type: "error", code: "revoked" });
  });

  it("closes a live channel when the identity is revoked through the API", async () => {
    const id = enroll();
    const { ws } = await handshake(authFrame(id));
    const code = closed(ws);
    const res = await app.inject({ method: "POST", url: `/api/hosts/${id.hostId}/revoke` });
    expect(res.statusCode).toBe(204);
    expect(await code).toBe(AgentChannelCloseCode.Revoked);
    await waitUntil(() => !app.agentChannels.has(id.hostId));
  });

  it("rejects an incompatible protocol, after authenticating", async () => {
    const id = enroll();
    const { reply: r } = await handshake(
      authFrame(id, { ...localProtocolInfo(), protocolVersion: 99 }),
    );
    expect(r).toMatchObject({ type: "error", code: "incompatible-protocol" });
    // An unauthenticated peer learns nothing about protocol support.
    const probe = await handshake(
      authFrame(
        { ...id, credential: "y".repeat(64) },
        { ...localProtocolInfo(), protocolVersion: 99 },
      ),
    );
    expect(probe.reply.code).toBe("invalid-credential");
  });

  it("rejects malformed first frames", async () => {
    for (const frame of [{ type: "pair" }, { type: "auth", hostId: "h" }, "nope"]) {
      const { reply: r } = await handshake(frame);
      expect(r).toMatchObject({ type: "error", code: "bad-handshake" });
    }
  });

  it("a newer connection deterministically replaces the older one", async () => {
    const id = enroll();
    const first = await handshake(authFrame(id));
    const firstEntry = app.agentChannels.get(id.hostId);
    const firstClosed = closed(first.ws);
    const second = await handshake(authFrame(id));
    expect(second.reply.type).toBe("ready");
    expect(await firstClosed).toBe(AgentChannelCloseCode.Superseded);
    // The old connection's teardown must not evict the new one.
    await new Promise((r) => setTimeout(r, 50));
    const current = app.agentChannels.get(id.hostId);
    expect(current).toBeDefined();
    expect(current).not.toBe(firstEntry);
    expect(second.ws.readyState).toBe(NodeWebSocket.OPEN);
  });

  it("warns, naming only the host id, when a host is superseded twice within 60s", async () => {
    const id = enroll();
    const warn = vi.spyOn(app.log, "warn");
    await handshake(authFrame(id));
    await handshake(authFrame(id));
    const sharedWarnings = () =>
      warn.mock.calls.filter((c) => String(c[1]).includes("share one machine credential"));
    expect(sharedWarnings()).toHaveLength(0);
    await handshake(authFrame(id));
    expect(sharedWarnings()).toHaveLength(1);
    expect(JSON.stringify(sharedWarnings()[0])).not.toContain(id.credential);
    expect(sharedWarnings()[0][0]).toEqual({ hostId: id.hostId });
  });

  // Issue #4881 — an agent that restarts before the heartbeat notices.
  it("re-reads a host's CLIs when its channel is ready again", async () => {
    const id = enroll();
    let clis = detectedClis(["claude"]);
    const agent = Fastify();
    agent.get("/internal/agents", async () => clis);
    await agent.ready();
    const connect = async () => {
      const ws = dial();
      await opened(ws);
      // The mux attaches in the `ready` handler itself, so the primary's first
      // frames, which can arrive in the same packet, are not lost.
      ws.once("message", () => {
        const mux = createMuxConnection(ws as never, {
          channelIdParity: "odd",
          maxChannels: AGENT_CHANNEL_MAX_CHANNELS,
        });
        mux.onChannel((channel) => serveChannelRequest(agent, channel, "t"));
      });
      ws.send(JSON.stringify(authFrame(id)));
      await waitUntil(() => app.hostAgentTracker?.cliList(id.hostId).clis?.length === clis.length);
      return ws;
    };
    (await connect()).close();
    await waitUntil(() => !app.agentChannels.has(id.hostId));
    clis = detectedClis(["claude", "codex"]);
    await connect();
    await agent.close();
  });

  it("does not read the CLIs of a host awaiting approval", async () => {
    const id = enroll();
    app.db.update(hosts).set({ approvedAt: null }).where(eq(hosts.id, id.hostId)).run();
    await handshake(authFrame(id));
    expect(app.hostAgentTracker?.refreshing.has(id.hostId)).toBe(false);
  });

  it("drops the entry when the agent disconnects", async () => {
    const id = enroll();
    const { ws } = await handshake(authFrame(id));
    ws.close();
    await waitUntil(() => !app.agentChannels.has(id.hostId));
  });
});
