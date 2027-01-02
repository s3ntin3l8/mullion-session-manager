import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { hosts } from "../../src/db/schema.js";
import { getRemoteHostClient } from "../../src/services/remote-host-client.js";
import { connectTestChannel } from "../helpers/hosts.js";
import { closers, open, remoteHostId, useHostsRouteApps } from "../helpers/hosts-routes.js";
import { AGENT_CHANNEL_REQUESTS_OPERATION } from "../../src/shared/agent-channel.js";
import { heartbeatTiming } from "../../src/services/fixed-timing.js";

async function waitUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

/** An HTTP server answering `body` to everything, counting the requests it gets; closed after the test. */
async function countingServer(body: unknown) {
  let count = 0;
  const server = http.createServer((_req, res) => {
    count += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port: (server.address() as AddressInfo).port, requests: () => count };
}

useHostsRouteApps();

/** A connected test channel for `hostId`, disconnected after the test (before the app closes). */
function connect(...args: Parameters<typeof connectTestChannel>) {
  const disconnect = connectTestChannel(...args);
  closers.push(async () => disconnect());
}

describe("outbound-only host reachability (issue #3616)", () => {
  beforeAll(() => {
    process.env.MULLION_ROLE = "primary";
    heartbeatTiming.intervalSeconds = 1;
  });

  afterAll(() => {
    delete process.env.MULLION_ROLE;
    heartbeatTiming.intervalSeconds = 0;
  });

  it("never dials a host's stored base_url when no outbound channel is connected", async () => {
    const server = await countingServer({ ok: true });
    const app = await open();
    const hostId = await remoteHostId(
      app,
      "addressed-but-no-channel",
      `http://127.0.0.1:${server.port}`,
      "unused-token",
    );

    const discoverRes = await app.inject({
      method: "GET",
      url: `/api/projects/discover?hostId=${encodeURIComponent(hostId)}`,
    });
    expect(discoverRes.statusCode).toBe(503);

    const pingRes = await app.inject({
      method: "POST",
      url: `/api/hosts/${encodeURIComponent(hostId)}/ping`,
    });
    expect(pingRes.statusCode).toBe(200);
    expect(pingRes.json().online).toBe(false);

    expect(server.requests()).toBe(0);
  });

  it("heartbeat marks a host with a saved contact offline without a channel, then online once its channel connects", async () => {
    const server = await countingServer({ protocolVersion: 1, operations: [], launchOptions: [] });

    const agent = Fastify();
    agent.get("/internal/protocol", async () => ({
      protocolVersion: 1,
      operations: [],
      launchOptions: [],
    }));
    await agent.ready();
    closers.push(() => agent.close());

    const app = await open();
    const hostId = await remoteHostId(
      app,
      "heartbeat-channel-transition",
      `http://127.0.0.1:${server.port}`,
      "unused-token",
    );
    // Issue #3619 — no address to dial: a host with an identity and a saved
    // contact is what the sweep keeps current before its channel connects.
    app.db.update(hosts).set({ lastSeenAt: new Date() }).where(eq(hosts.id, hostId)).run();

    await app.ready();

    await waitUntil(() => app.hostHeartbeatTracker?.getHealth(hostId).status === "offline", 10000);
    expect(server.requests()).toBe(0);

    connect(app, agent, hostId);
    await waitUntil(() => app.hostHeartbeatTracker?.getHealth(hostId).status === "online", 10000);
    expect(server.requests()).toBe(0);
  }, 20000);

  it("errors with an update-the-agent message when a connected channel lacks channel-streams", async () => {
    const agent = Fastify();
    await agent.ready();
    closers.push(() => agent.close());

    const app = await open();
    const hostId = await remoteHostId(
      app,
      "old-agent-no-streams",
      "http://127.0.0.1:1",
      "unused-token",
    );

    connect(app, agent, hostId, { operations: [AGENT_CHANNEL_REQUESTS_OPERATION] });
    const client = getRemoteHostClient(app, hostId);
    expect(client).not.toBeNull();
    const ws = client!.streams.attach({
      id: "s1",
      cwd: "/tmp",
      command: "bash",
      cols: 80,
      rows: 24,
    });
    const err = await new Promise<Error>((resolve) => {
      ws.once("error", resolve);
    });
    expect(err.message).toMatch(/too old/i);
    expect(err.message).toMatch(/update the agent/i);
  });
});
