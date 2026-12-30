import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DetectedAgent } from "../../src/shared/api-types/agents.js";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import { detectedClis } from "../helpers/detected-clis.js";
import {
  closers,
  connectedHost,
  open,
  remoteHostId,
  useHostsRouteApps,
} from "../helpers/hosts-routes.js";

// Issue #4881 — POST /api/hosts/:id/agents/refresh. Local detection is stubbed
// (it would spawn login shells); a remote agent is a Fastify stub on a channel.
// The stubs answer the handshake, so the suite's default protocol is off.
process.env.MULLION_TEST_REAL_PROTOCOL = "1";
const getCachedAgents = vi.fn<(force?: boolean) => Promise<DetectedAgent[]>>();
vi.mock("../../src/services/agent-detect.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCachedAgents: (force?: boolean) => getCachedAgents(force),
}));

const refresh = (app: Awaited<ReturnType<typeof open>>, id: string) =>
  app.inject({ method: "POST", url: `/api/hosts/${id}/agents/refresh` });

function fakeAgent(clis: DetectedAgent[], operations = localProtocolInfo().operations) {
  const agent = Fastify();
  agent.get("/internal/protocol", async () => ({ ...localProtocolInfo(), operations }));
  agent.post("/internal/agents/refresh", async () => clis);
  return agent;
}

describe("POST /api/hosts/:id/agents/refresh", () => {
  useHostsRouteApps();
  beforeEach(() => {
    getCachedAgents.mockReset().mockResolvedValue(detectedClis(["claude"]));
  });

  it("detects the local host's CLIs again and lists them", async () => {
    const app = await open();
    const res = await refresh(app, "local");
    expect(res.statusCode).toBe(200);
    expect(getCachedAgents).toHaveBeenCalledWith(true);
    expect(res.json().clis).toEqual(detectedClis(["claude"]));
    expect(Date.parse(res.json().agentsCheckedAt)).toBeGreaterThan(0);
  });

  it("records a remote host's new CLI, so placement stops excluding it", async () => {
    const { app, id } = await connectedHost("fresh", fakeAgent(detectedClis(["claude", "codex"])));
    app.hostHeartbeatTracker?.recordSuccess(id);
    app.hostCapacityTracker?.record(id, {
      platform: "linux",
      logicalCores: 8,
      loadAverage1m: 0,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    app.hostAgentTracker?.record(id, {
      clis: detectedClis(["claude"]),
      capabilities: null,
      mullionVersion: null,
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agents-refresh-"));
    closers.push(async () => fs.rmSync(cwd, { recursive: true, force: true }));
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        name: "r",
        cwd,
        placement: "auto",
        hostCwds: { [id]: "/x" },
      },
    });
    const excluded = async () => {
      const res = await app.inject({
        method: "GET",
        url: `/api/projects/${project.json().id}/placement-preview?command=codex`,
      });
      return (res.json().excluded as Array<{ hostId: string }>).filter((e) => e.hostId === id);
    };
    expect(await excluded()).toEqual([{ hostId: id, reason: "this host has no codex CLI" }]);

    const res = await refresh(app, id);
    expect(res.statusCode).toBe(200);
    expect(res.json().clis).toEqual(detectedClis(["claude", "codex"]));
    expect(await excluded()).toEqual([]);
  });

  it("refuses an agent without the operation", async () => {
    const operations = localProtocolInfo().operations.filter((op) => op !== "agent-refresh");
    const { app, id } = await connectedHost("older", fakeAgent([], operations));
    const res = await refresh(app, id);
    expect(res.statusCode).toBe(501);
    expect(res.json().message).toMatch(
      /^host older does not support agent-refresh — .*update this host/,
    );
  });

  it("says to update an agent that advertises the operation but lacks the route", async () => {
    const agent = Fastify();
    agent.get("/internal/protocol", async () => localProtocolInfo());
    const { app, id } = await connectedHost("rolled-back", agent);
    const res = await refresh(app, id);
    expect(res.statusCode).toBe(501);
    expect(res.json().message).toMatch(/^host rolled-back does not support .*update this host/);
  });

  it("refuses an unreachable host and keeps its last list", async () => {
    const app = await open();
    const id = await remoteHostId(app, "gone");
    app.hostAgentTracker?.record(
      id,
      {
        clis: detectedClis(["claude"]),
        capabilities: null,
        mullionVersion: null,
        protocol: { ...localProtocolInfo(), legacy: false },
      },
      1_000,
    );
    // Forcing a re-read must not lose when the list was read.
    app.hostAgentTracker?.markProtocolStale(id);
    const res = await refresh(app, id);
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe("Host gone is unreachable");
    expect(app.hostAgentTracker?.cliList(id)).toEqual({
      clis: detectedClis(["claude"]),
      agentsCheckedAt: new Date(1_000).toISOString(),
    });
  });

  it("counts the rate limit per host, not for all hosts together", async () => {
    const app = await open();
    const id = await remoteHostId(app, "other");
    for (let i = 0; i < 10; i++) expect((await refresh(app, "local")).statusCode).toBe(200);
    expect((await refresh(app, "local")).statusCode).toBe(429);
    expect((await refresh(app, id)).statusCode).toBe(503);
  });

  it("answers 404 for an unknown host", async () => {
    const app = await open();
    expect((await refresh(app, "nope")).statusCode).toBe(404);
  });
});
