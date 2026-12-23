import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { buildTestApp } from "../helpers/app.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";
import { overrideDefaultRequestTimeoutForTests } from "../../src/services/remote-host-client-core.js";

// Exercises the real background timer wiring end-to-end (plugin -> service
// -> a genuine unreachable-host ping) — test/routes/hosts.test.ts covers
// the GET /api/hosts merge logic directly against the tracker, which is
// faster and doesn't depend on timer scheduling.
const { closeDb } = await import("../../src/db/client.js");
const { hosts } = await import("../../src/db/schema.js");

const tmpDb = path.join(os.tmpdir(), `host-heartbeat-plugin-test-${process.pid}.db`);

async function waitUntil(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition never became true");
}

describe("hostHeartbeatPlugin: real sweep wiring (issue #246)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_ROLE = "primary";
    process.env.HOST_HEARTBEAT_INTERVAL_SECONDS = "0.1";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_ROLE;
    delete process.env.HOST_HEARTBEAT_INTERVAL_SECONDS;
  });

  // Every test below used to wrap its assertions in try/finally around
  // app.close(): SESSIONS_DIR (and therefore hooksPlugin's hooks.sock) is
  // shared per vitest worker for this whole file (test/setup.ts), so a
  // waitUntil() that throws before an unguarded app.close() would leak a
  // still-listening socket into whichever test — in this file or a
  // completely unrelated one sharing the worker — runs next. buildTestApp()
  // (test/helpers/app.ts) now guarantees that close via onTestFinished, so
  // the try/finally is gone — this file is exactly the bug class it exists
  // to fix.

  it("degrades an unreachable host's health via the real background timer, with no manual ping", async () => {
    const app = await buildTestApp();
    const created = await seedHostResponse(app, {
      name: "unreachable",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const { id } = created.json();
    // Issue #3619 — only a host with an identity and a saved contact is swept
    // before its channel connects (no address to dial).
    app.db.update(hosts).set({ lastSeenAt: new Date() }).where(eq(hosts.id, id)).run();

    await waitUntil(() => app.hostHeartbeatTracker?.getHealth(id).status === "degraded");
  });

  it("sweeps immediately at boot, without waiting for the first interval tick (Hermes review, PR #524)", async () => {
    // A huge interval so the periodic timer alone could never fire within
    // this test's lifetime — isolates the immediate first-sweep behavior
    // from the periodic one entirely.
    process.env.HOST_HEARTBEAT_INTERVAL_SECONDS = "3600";
    try {
      const app = await buildTestApp();
      // dbPlugin decorates app.db synchronously during registration, so
      // it's available as soon as buildApp() resolves — before the app
      // (and hostHeartbeatPlugin's onReady hook) is actually readied.
      const [row] = app.db
        .insert(hosts)
        .values({
          id: "boot-sweep-host",
          name: "boot-sweep",
          machineCredentialEnc: "placeholder-credential",
          lastSeenAt: new Date(),
        })
        .returning()
        .all();

      await app.ready();

      await waitUntil(
        () => app.hostHeartbeatTracker?.getHealth(row.id).status === "degraded",
        8000,
      );
    } finally {
      process.env.HOST_HEARTBEAT_INTERVAL_SECONDS = "0.1";
    }
  });

  it("never pings a host with no baseUrl yet (#245's future pending-enrollment state)", async () => {
    const app = await buildTestApp();
    // onReady (which decorates app.hostHeartbeatTracker) only fires once
    // the app is actually readied — app.inject()/listen() trigger it
    // implicitly, a bare buildApp() does not.
    await app.ready();
    // Simulates a #245 enrollment-created row awaiting its first
    // registration call. Inserted directly — POST /api/hosts requires a
    // baseUrl today (routes/hosts.ts's schema), so this reaches straight
    // into the DB the way #245's future enrollHost() will.
    const [row] = app.db
      .insert(hosts)
      .values({ id: "pending-heartbeat-host", name: "pending-host" })
      .returning()
      .all();

    // Long enough for several real sweep ticks (0.1s interval) to have run.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(app.hostHeartbeatTracker?.getHealth(row.id).status).toBe("pending");
  });

  it("does not double-count a still-in-flight sweep as multiple misses (Hermes review, PR #524)", async () => {
    const slowAgent = Fastify();
    slowAgent.get("/internal/protocol", () => new Promise(() => {}));
    await slowAgent.ready();
    // The ping times out after 2s here and sweeps tick every 0.25s.
    const restoreTimeout = overrideDefaultRequestTimeoutForTests(2000);
    process.env.HOST_HEARTBEAT_INTERVAL_SECONDS = "0.25";
    try {
      const app = await buildTestApp();
      const created = await seedHostResponse(app, {
        name: "slow-host",
        token: "t",
      });
      const { id } = created.json();
      connectTestChannel(app, slowAgent, id);

      // Anchor on the first real result instead of a fixed absolute
      // sleep — less sensitive to scheduling jitter between test start
      // and the first tick firing. The first sweep's ping times out
      // after ~2s (the request timeout above), so this is the first miss.
      await waitUntil(() => app.hostHeartbeatTracker?.getHealth(id).status !== "pending", 8000);
      expect(app.hostHeartbeatTracker?.getHealth(id).status).toBe("degraded");

      // Without the guard, every 0.25s tick starts its own independent
      // ping, so a 2nd and 3rd miss land 0.25s and 0.5s after the first —
      // reaching "offline" within this wait. With the guard, only one
      // sweep runs at a time, so the next miss can't land until a full ~2s
      // ping cycle after this one, well outside this window.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(app.hostHeartbeatTracker?.getHealth(id).status).toBe("degraded");
    } finally {
      restoreTimeout();
      process.env.HOST_HEARTBEAT_INTERVAL_SECONDS = "0.1";
      await slowAgent.close();
    }
  }, 20000);
});

// Issue #1721 / roadmap 8.7 — the CAPACITY poll rides the sweep that
// already exists: no second timer, and its outcome NEVER touches the
// health verdict. These tests drive the real plugin and a real HTTP
// server standing in for an agent, because that is the only way the
// "same timer" claim can be checked at all — a unit test of the sweep
// function would not show which timer called it.
describe("hostHeartbeatPlugin: the capacity poll rides the health sweep (issue #1721)", () => {
  // This block needs its OWN environment: the block above deletes
  // DATABASE_URL and HOST_HEARTBEAT_INTERVAL_SECONDS in its afterAll, and
  // test/setup.ts's own file-wide default is "0" (the heartbeat OFF) — so
  // without this, the sweep would either run at the 30s schema default (and
  // every waitUntil below would time out) or, worse, with no DATABASE_URL at
  // all, the app would fall back to the DEFAULT ./data/app.db and write the
  // test's hosts into the checkout.
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_ROLE = "primary";
    process.env.HOST_HEARTBEAT_INTERVAL_SECONDS = "0.1";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_ROLE;
    delete process.env.HOST_HEARTBEAT_INTERVAL_SECONDS;
  });

  /** A fake agent: answers /health, and /internal/capacity as told. */
  async function startFakeAgent(capacityStatus: number, sampledAt?: string) {
    const hits = { health: 0, capacity: 0 };
    const agent = Fastify();
    agent.get("/internal/protocol", async () => {
      hits.health += 1;
      return { protocolVersion: 1, operations: [], launchOptions: [] };
    });
    agent.get("/internal/capacity", async (_req, reply) => {
      hits.capacity += 1;
      if (capacityStatus === 404) {
        return reply.code(404).send("not found");
      }
      if (capacityStatus >= 500) {
        return reply.code(capacityStatus).send("boom");
      }
      return {
        platform: "linux",
        logicalCores: 4,
        loadAverage1m: 0.5,
        memory: { totalBytes: 1024, freeBytes: 512 },
        sessions: { tracked: 2, alive: 1 },
        sampledAt: sampledAt ?? new Date().toISOString(),
      };
    });
    await agent.ready();
    return { server: agent, hits, baseUrl: "http://127.0.0.1:1" };
  }

  it("records the agent's capacity numbers, and polls them ON THE HEALTH SWEEP", async () => {
    const agent = await startFakeAgent(200);
    try {
      const app = await buildTestApp();
      const created = await seedHostResponse(app, {
        name: "capacity-host",
        baseUrl: agent.baseUrl,
        token: "t",
      });
      const { id } = created.json();
      connectTestChannel(app, agent.server, id);

      await waitUntil(() => app.hostCapacityTracker?.get(id) !== undefined, 8000);

      const entry = app.hostCapacityTracker?.get(id);
      expect(entry?.capacity.platform).toBe("linux");
      expect(entry?.capacity.logicalCores).toBe(4);
      expect(entry?.capacity.memory).toEqual({ totalBytes: 1024, freeBytes: 512 });
      expect(entry?.capacity.sessions).toEqual({ tracked: 2, alive: 1 });
      expect(entry?.sampledAt).toBeGreaterThan(0);

      // The SAME sweep: one health ping and one capacity call per tick.
      // A second timer would show up as a different ratio (or as capacity
      // calls with no health ping at all).
      expect(agent.hits.health).toBeGreaterThan(0);
      expect(agent.hits.capacity).toBeGreaterThan(0);
      expect(agent.hits.health).toBeGreaterThanOrEqual(agent.hits.capacity);
    } finally {
      agent.server.close();
    }
  }, 20000);

  it("survives a capacity report with an unparseable sampledAt", async () => {
    // The report comes from a REMOTE host, so its timestamp is untrusted
    // input: a body without a parseable one (a non-Mullion service behind
    // an admin-added baseUrl, a proxy, a future build) must not be able to
    // break GET /api/hosts for the WHOLE fleet with an Invalid time
    // value.
    const agent = await startFakeAgent(200, "not-a-timestamp");
    try {
      const app = await buildTestApp();
      const created = await seedHostResponse(app, {
        name: "bad-timestamp",
        baseUrl: agent.baseUrl,
        token: "t",
      });
      const { id } = created.json();
      connectTestChannel(app, agent.server, id);

      await waitUntil(() => app.hostCapacityTracker?.get(id) !== undefined, 8000);

      // The entry is stamped with a FINITE time, and the fleet list still
      // renders — for every host, not just this one.
      const entry = app.hostCapacityTracker?.get(id);
      expect(entry?.sampledAt).toBeGreaterThan(0);
      const res = await app.inject({ method: "GET", url: "/api/hosts" });
      expect(res.statusCode).toBe(200);
      const row = (res.json() as Array<Record<string, unknown>>).find((h) => h.id === id);
      expect(row?.capacity).toEqual(expect.objectContaining({ platform: "linux" }));
    } finally {
      agent.server.close();
    }
  }, 20000);

  it("does NOT flap the health dot when the agent has no capacity route (a 404)", async () => {
    // "This build does not report capacity" is NOT "this host is broken" —
    // the health verdict comes from the ping alone.
    const agent = await startFakeAgent(404);
    try {
      const app = await buildTestApp();
      const created = await seedHostResponse(app, {
        name: "old-agent",
        baseUrl: agent.baseUrl,
        token: "t",
      });
      const { id } = created.json();
      connectTestChannel(app, agent.server, id);

      await waitUntil(() => agent.hits.capacity > 0, 8000);
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(app.hostHeartbeatTracker?.getHealth(id).status).toBe("online");
      expect(app.hostCapacityTracker?.get(id)).toBeUndefined();
    } finally {
      agent.server.close();
    }
  }, 20000);

  it("does NOT flap the health dot when the capacity call itself fails", async () => {
    const agent = await startFakeAgent(500);
    try {
      const app = await buildTestApp();
      const created = await seedHostResponse(app, {
        name: "broken-capacity",
        baseUrl: agent.baseUrl,
        token: "t",
      });
      const { id } = created.json();
      connectTestChannel(app, agent.server, id);

      await waitUntil(() => agent.hits.capacity > 0, 8000);
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(app.hostHeartbeatTracker?.getHealth(id).status).toBe("online");
      expect(app.hostCapacityTracker?.get(id)).toBeUndefined();
    } finally {
      agent.server.close();
    }
  }, 20000);
});
