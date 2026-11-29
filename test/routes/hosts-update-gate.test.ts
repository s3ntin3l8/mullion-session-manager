import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Fastify from "fastify";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";

const tmpDb = path.join(os.tmpdir(), `hosts-update-gate-${process.pid}.db`);

// Issue #2569 — the update probe asks the negotiated protocol before it asks
// the host: an agent that never listed "updates" is not updatable from here.
describe("per-host update probe, gated on negotiated support (issue #2569)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  it("reports updatable: false without asking a host that did not negotiate updates", async () => {
    const hits: string[] = [];
    const agent = Fastify();
    agent.get("/internal/config", async () => ({
      role: "agent",
      version: "0.0.1",
      projectsRoots: [],
      sessionsDir: "/x",
    }));
    agent.addHook("onRequest", async (req) => {
      hits.push(req.url);
    });
    await agent.ready();
    const app = await buildApp();
    try {
      const created = await seedHostResponse(app, {
        name: "legacy-protocol-agent",
        token: "t",
      });
      const { id } = created.json();
      connectTestChannel(app, agent, id);
      app.hostAgentTracker?.record(id, {
        agents: null,
        capabilities: null,
        mullionVersion: null,
        protocol: { protocolVersion: 0, legacy: true, operations: ["sessions"], launchOptions: [] },
      });

      const res = await app.inject({ method: "GET", url: `/api/hosts/${id}/update` });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ updatable: false, status: { phase: "unavailable" } });
      expect(hits).not.toContain("/internal/updates/status");
      await app.close();
    } finally {
      await agent.close();
    }
  });
});
