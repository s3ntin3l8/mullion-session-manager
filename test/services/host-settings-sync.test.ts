import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { hosts } from "../../src/db/schema.js";
import { registerConfigRoutes } from "../../src/routes/internal-config.js";
import { resolveAgentProjectsRootsPath } from "../../src/services/agent-projects-roots.js";
import { ensureHostProtocol, refreshRemoteHostAgents } from "../../src/services/host-agents.js";
import { revokeMachineIdentity } from "../../src/services/host-registry.js";
import {
  effectiveProjectsRoots,
  ownHostSettings,
  readHostSettings,
} from "../../src/services/host-settings.js";
import { changeHostSettings, syncHostSettings } from "../../src/services/host-settings-sync.js";
import { registerHookToken } from "../../src/services/hook-token-registry.js";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import type { HostSettingsState, HostValues } from "../../src/shared/types.js";
import { connectTestChannel } from "../helpers/hosts.js";
import {
  closers,
  listedHost,
  open,
  remoteHostId,
  useHostsRouteApps,
  type App,
} from "../helpers/hosts-routes.js";

// Issue #4988. The agent is a stand-in that serves the real config routes and
// keeps its file in the throwaway HOME that test/setup.ts gives this file.
process.env.MULLION_TEST_REAL_PROTOCOL = "1";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "host-settings-"));
const dir = (name: string) => {
  fs.mkdirSync(path.join(sandbox, name), { recursive: true });
  return path.join(sandbox, name);
};
const [envRoot, work, other] = ["env", "work", "other"].map(dir);

/** An agent host with this environment. A second one is the first, restarted. */
async function startAgent(env: Record<string, unknown> = {}, operations?: string[]) {
  const agent = Fastify();
  const config = {
    MULLION_ROLE: "agent",
    BROWSER_ENABLED: true,
    DEVICE_EMULATOR_GPU: "host",
    PROJECTS_ROOTS: envRoot,
    PROJECTS_ROOTS_LOCKED: false,
    SESSIONS_DIR: dir("sessions"),
    DATABASE_URL: "",
    CRS_CONFIG_DIR: "",
    MULLION_SSH_AUTH_SOCK: "",
    ...env,
  };
  agent.decorate("config", config as never);
  agent.decorate("pty", { sessionsDir: config.SESSIONS_DIR } as never);
  agent.decorate("browserEnabled", ownHostSettings(agent).browserEnabled);
  const sent: unknown[] = [];
  agent.addHook("preHandler", async (request) => {
    if (request.method === "PUT") sent.push(request.body);
  });
  const info = localProtocolInfo();
  agent.get("/internal/protocol", async () => ({
    ...info,
    operations: operations ?? info.operations,
  }));
  registerConfigRoutes(agent);
  await agent.ready();
  closers.push(() => agent.close());
  return { agent, sent };
}
type Agent = Awaited<ReturnType<typeof startAgent>>["agent"];

/** Connects the agent and reads its status, as every channel connect does. */
async function connect(app: App, agent: Agent, id: string) {
  const disconnect = connectTestChannel(app, agent, id);
  await refreshRemoteHostAgents(app, id);
  // Behind the exchange the status read started, in the same queue.
  if (app.hostAgentTracker!.get(id)?.protocol?.operations.includes("host-settings")) {
    await syncHostSettings(app, id);
  }
  return disconnect;
}
const put = (app: App, id: string, payload: HostValues, headers = {}) =>
  app.inject({ method: "PUT", url: `/api/hosts/${id}/settings`, payload, headers });
const state = async (app: App, id: string) =>
  (await listedHost(app, id))!.hostSettings as HostSettingsState;

let app: App;
let id: string;
describe("an agent host's settings", () => {
  useHostsRouteApps();
  beforeEach(async () => {
    fs.rmSync(resolveAgentProjectsRootsPath(), { force: true });
    app = await open();
    id = await remoteHostId(app, `h-${Math.random()}`);
  });

  it("takes the host's own values over once, and stores them from then on", async () => {
    // The home directory is a folder list the host's check refuses.
    const env = { PROJECTS_ROOTS: os.homedir() };
    const first = await startAgent(env);
    (await connect(app, first.agent, id))();
    const taken = { browserEnabled: true, emulatorGpu: "host", projectsRoots: [os.homedir()] };
    expect(readHostSettings(app, id)).toEqual(taken);
    expect(first.sent).toEqual([]);

    // A later change of the environment does not count.
    const second = await startAgent({
      BROWSER_ENABLED: false,
      DEVICE_EMULATOR_GPU: "auto",
      ...env,
    });
    await connect(app, second.agent, id);
    expect(readHostSettings(app, id)).toEqual(taken);
    expect(second.sent).toEqual([{ browserEnabled: true, emulatorGpu: "host" }]);
    expect(await state(app, id)).toMatchObject({ ...taken, restartNeeded: true, pending: false });

    // Saving the same list again is not a way around the check, nor an error.
    const again = await put(app, id, { projectsRoots: [os.homedir()] });
    expect(again.json()).toMatchObject({ projectsRoots: [os.homedir()], refused: {} });
    expect(ownHostSettings(second.agent).projectsRootsSource).toBe("env");
  });

  it("sends a change at once, and the host keeps it over its own restart", async () => {
    const { agent, sent } = await startAgent();
    await connect(app, agent, id);
    const res = await put(app, id, { projectsRoots: [`${work}/`], emulatorGpu: "guest" });
    expect(res.json()).toMatchObject({ projectsRoots: [work], emulatorGpu: "guest", refused: {} });
    expect(sent).toHaveLength(1);
    expect(effectiveProjectsRoots(agent)).toEqual([work]);
    const restarted = ownHostSettings((await startAgent()).agent);
    expect(restarted).toMatchObject({ projectsRoots: [work], emulatorGpu: "guest" });
    // What an agent that was rolled back reads.
    const file = JSON.parse(fs.readFileSync(resolveAgentProjectsRootsPath(), "utf8"));
    expect(file).toMatchObject({ version: 1, roots: [work] });
  });

  it("stores a change for an offline host and sends it when the host is back", async () => {
    const { agent, sent } = await startAgent();
    (await connect(app, agent, id))();
    const res = await put(app, id, { browserEnabled: false, projectsRoots: [work] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ browserEnabled: false, pending: true, refused: {} });
    expect(sent).toEqual([]);
    await connect(app, agent, id);
    expect(sent).toEqual([{ browserEnabled: false, projectsRoots: [work] }]);
    expect(await state(app, id)).toMatchObject({ pending: false, restartNeeded: true });
  });

  it("keeps the host's old list when the host refuses a wider one", async () => {
    const { agent } = await startAgent();
    await connect(app, agent, id);
    await put(app, id, { projectsRoots: [work] });
    const wider = [["/"], [os.homedir()], [path.dirname(os.homedir())], []];
    for (const projectsRoots of wider) {
      const res = await put(app, id, { projectsRoots, emulatorGpu: "auto" });
      expect(res.json()).toMatchObject({
        projectsRoots: [work],
        emulatorGpu: "auto",
        refused: { projectsRoots: expect.any(String) },
      });
      expect(effectiveProjectsRoots(agent)).toEqual([work]);
    }
    expect(readHostSettings(app, id).projectsRoots).toEqual([work]);
  });

  it("leaves the folders of a locked host alone, and still sends the rest", async () => {
    (await connect(app, (await startAgent()).agent, id))();
    await put(app, id, { projectsRoots: [work], emulatorGpu: "auto" });
    const { agent, sent } = await startAgent({ PROJECTS_ROOTS_LOCKED: true });
    await connect(app, agent, id);
    expect(sent).toEqual([{ emulatorGpu: "auto" }]);
    const res = await put(app, id, { projectsRoots: [other], browserEnabled: false });
    expect(res.json()).toMatchObject({
      projectsRoots: [envRoot],
      projectsRootsLocked: true,
      browserEnabled: false,
      refused: { projectsRoots: expect.stringMatching(/pinned/) },
    });
    expect(effectiveProjectsRoots(agent)).toEqual([envRoot]);
    const fresh = await remoteHostId(app, "locked-new");
    await connect(app, agent, fresh);
    expect(readHostSettings(app, fresh)).not.toHaveProperty("projectsRoots");
  });

  it("takes no folders over while the host cannot use its saved list", async () => {
    const gone = dir("gone");
    await connect(app, (await startAgent()).agent, id);
    await put(app, id, { projectsRoots: [gone] });
    fs.rmSync(gone, { recursive: true });
    // A restarted agent reads the file anew.
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(resolveAgentProjectsRootsPath(), later, later);
    const fresh = await remoteHostId(app, "missing-folder");
    await connect(app, (await startAgent()).agent, fresh);
    expect(readHostSettings(app, fresh)).toEqual({ browserEnabled: true, emulatorGpu: "host" });
  });

  it("leaves an agent of the previous release on its own values and says it needs an update", async () => {
    const operations = localProtocolInfo().operations.filter((op) => op !== "host-settings");
    const { agent, sent } = await startAgent({}, operations);
    await connect(app, agent, id);
    const res = await put(app, id, { browserEnabled: false });
    expect(res.statusCode).toBe(501);
    expect(sent).toEqual([]);
    expect(readHostSettings(app, id)).toEqual({});
    expect(await state(app, id)).toMatchObject({
      browserEnabled: true,
      projectsRoots: [envRoot],
      needsUpdate: true,
    });
  });

  it("neither reads nor sends anything without an approved, live identity", async () => {
    const { agent, sent } = await startAgent();
    connectTestChannel(app, agent, id);
    await ensureHostProtocol(app, id);
    await syncHostSettings(app, id);
    app.db.update(hosts).set({ settings: null, approvedAt: null }).where(eq(hosts.id, id)).run();
    await syncHostSettings(app, id);
    expect((await put(app, id, { browserEnabled: false })).statusCode).toBe(409);
    app.db.update(hosts).set({ approvedAt: new Date() }).where(eq(hosts.id, id)).run();
    revokeMachineIdentity(app, id);
    await syncHostSettings(app, id);
    await expect(changeHostSettings(app, id, { browserEnabled: false })).rejects.toThrow();
    expect(readHostSettings(app, id)).toEqual({});
    expect(sent).toEqual([]);
  });

  it("applies each usable value of a request on its own", async () => {
    const { agent } = await startAgent();
    const res = await agent.inject({
      method: "PUT",
      url: "/internal/host-settings",
      payload: { browserEnabled: "no", emulatorGpu: "a b", projectsRoots: [work] },
    });
    expect(res.json().results).toEqual({
      browserEnabled: { applied: false, error: expect.any(String) },
      emulatorGpu: { applied: false, error: expect.any(String) },
      projectsRoots: { applied: true },
    });
    expect(ownHostSettings(agent)).toMatchObject({ browserEnabled: true, projectsRoots: [work] });
  });

  it("changes this machine's values for a person only, keeping the other settings", async () => {
    await app.close();
    vi.stubEnv("MULLION_AUTH_TOKEN", "test-auth-token-0123456789");
    vi.stubEnv("MULLION_SESSION_SECRET", "test-session-secret-0123456789"); // pragma: allowlist secret
    const secured = await open();
    secured.db.update(hosts).set({ settings: '{"autoUpdateClis":["claude"]}' }).run();
    registerHookToken("session-token", "1");
    const change: HostValues = { projectsRoots: [], browserEnabled: true };
    const as = (token: string) =>
      put(secured, "local", change, { authorization: `Bearer ${token}` });
    expect((await as("session-token")).statusCode).toBe(401);
    expect(readHostSettings(secured, "local")).toEqual({ autoUpdateClis: ["claude"] });
    expect((await as("test-auth-token-0123456789")).json()).toMatchObject({
      ...change,
      restartNeeded: true,
    });
    expect(readHostSettings(secured, "local")).toEqual({ autoUpdateClis: ["claude"], ...change });
    // The old screen's word for "use the variable" is no graphics mode.
    change.emulatorGpu = "inherit";
    expect((await as("test-auth-token-0123456789")).statusCode).toBe(400);
    expect(ownHostSettings(secured).emulatorGpu).toBe("swiftshader_indirect");
  });
});
