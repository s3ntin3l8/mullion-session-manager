import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import {
  closers,
  connectedHost,
  open,
  remoteHostId,
  useHostsRouteApps,
  type App,
} from "../helpers/hosts-routes.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";

// The stubs answer the handshake, so the suite's default protocol is off.
process.env.MULLION_TEST_REAL_PROTOCOL = "1";

// The services are mocked, not the binaries: a test must never start a CLI.
const listCodexModels = vi.fn<() => Promise<string[]>>();
vi.mock("../../src/services/opencode-models.js", () => ({
  listOpenCodeModels: vi.fn(),
  listAgyModels: vi.fn(),
  listGrokModels: vi.fn(),
  listCodexModels: () => listCodexModels(),
}));

function fakeAgent(models: () => string[], operations = localProtocolInfo().operations) {
  const agent = Fastify();
  agent.get("/internal/protocol", async () => ({ ...localProtocolInfo(), operations }));
  agent.get("/internal/models/:cli", async () => models());
  return agent;
}

async function addHost(app: App, name: string, agent: ReturnType<typeof fakeAgent>) {
  await agent.ready();
  closers.push(() => agent.close());
  const res = await seedHostResponse(app, { name, baseUrl: `http://${name}.test`, token: "t" });
  const id = res.json().id as string;
  connectTestChannel(app, agent, id);
  return id;
}

const get = (app: App, query = "") =>
  app.inject({ method: "GET", url: `/api/models/codex${query}` });

describe("GET /api/models/:cli", () => {
  useHostsRouteApps();
  beforeEach(() => {
    listCodexModels.mockReset().mockResolvedValue(["shared", "primary-only"]);
  });

  it("merges the hosts' lists, and asks an agent of the previous release for none", async () => {
    let asked = 0;
    const older = localProtocolInfo().operations.filter((op) => op !== "model-lists");
    const { app, id: mac } = await connectedHost(
      "mac",
      fakeAgent(() => ["shared", "mac-only"]),
    );
    const old = await addHost(
      app,
      "old",
      fakeAgent(() => [`never-${++asked}`], older),
    );
    const res = await get(app);
    expect(res.statusCode).toBe(200);
    expect(res.json().hosts.map((h: { id: string }) => h.id)).toEqual(["local", mac]);
    expect(res.json().models).toEqual([
      { id: "shared", hosts: ["local", mac] },
      { id: "primary-only", hosts: ["local"] },
      { id: "mac-only", hosts: [mac] },
    ]);
    expect(asked).toBe(0);
    expect((await get(app, `?host=${old}`)).json()).toEqual({ hosts: [], models: [] });
  });

  it("keeps the last good list of a host that fails or goes offline", async () => {
    let fail = false;
    let asked = 0;
    const { app, id } = await connectedHost(
      "flaky",
      fakeAgent(() => {
        asked++;
        if (fail) throw new Error("boom");
        return ["remote"];
      }),
    );
    const only = async () => (await get(app, `?host=${id}`)).json().models;
    expect(await only()).toEqual([{ id: "remote", hosts: [id] }]);
    fail = true;
    expect(await only()).toEqual([{ id: "remote", hosts: [id] }]);
    for (let i = 0; i < 10; i++) app.hostHeartbeatTracker?.recordFailure(id);
    expect(app.hostHeartbeatTracker?.getHealth(id).status).toBe("offline");
    expect(await only()).toEqual([{ id: "remote", hosts: [id] }]);
    expect(asked).toBe(2);
    expect(listCodexModels).not.toHaveBeenCalled();
  });

  it("answers the other hosts when one cannot be reached", async () => {
    const app = await open();
    await remoteHostId(app, "gone");
    expect((await get(app)).json().models.map((m: { id: string }) => m.id)).toEqual([
      "shared",
      "primary-only",
    ]);
  });

  it("refuses an unknown CLI or host", async () => {
    const app = await open();
    expect((await get(app, "?host=nope")).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/models/claude" })).statusCode).toBe(404);
  });
});
