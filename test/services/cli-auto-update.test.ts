// Must come first: see mock-pty.ts.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { createProject, insertSessionRow, mockSpawnModule } from "../helpers/sessions-routes.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { cliReleases, hosts, projects, sessions } from "../../src/db/schema.js";
import { CLI_AUTOMATION_INTERVAL_MS, cliAutomationTick } from "../../src/plugins/cli-automation.js";
import { registerCliChangeRoute } from "../../src/routes/internal-cli-change.js";
import { refreshHostClis } from "../../src/services/host-agents.js";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import { registerHookToken } from "../../src/services/hook-token-registry.js";
import type * as SessionBackendModule from "../../src/services/session-backend.js";
import type { CliJobStatus, DetectedAgent } from "../../src/shared/types.js";
import { detectedClis } from "../helpers/detected-clis.js";
import { GET, POST } from "../helpers/inject.js";
import {
  connectedHost,
  open,
  remoteHostId,
  useHostsRouteApps,
  type App,
} from "../helpers/hosts-routes.js";

// Issue #4998. The command runner, the detection and the sessions' live state
// are faked: no test starts a CLI or a shell.
process.env.MULLION_TEST_REAL_PROTOCOL = "1";
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: (...args: []) => ptyMock.spawn(...args) }));
vi.mock("node:child_process", async (importOriginal) => mockSpawnModule(await importOriginal()));
const runCliCommand = vi.fn<(command: string) => Promise<string | null>>();
vi.mock("../../src/services/cli-command.js", () => ({
  runCliCommand: (command: string) => runCliCommand(command),
}));
let installed: DetectedAgent[] = [];
const detect = vi.fn(async () => installed);
vi.mock("../../src/services/agent-detect.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCachedAgents: () => detect(),
}));
let live: Record<string, unknown> | null = null;
/** What the next reads for a decision answer instead, one each. */
let reads: Record<string, unknown>[] = [];
const liveStatus = vi.fn(
  async (ids: string[], _idleMs: number, _projects: unknown, opts?: object) => {
    const decides = (opts as { fresh?: boolean } | undefined)?.fresh;
    const info = decides && reads.length > 0 ? reads.shift() : live;
    return Object.fromEntries(ids.map((id) => [id, info]));
  },
);
vi.mock("../../src/services/session-backend.js", async (orig) => {
  const real = await orig<typeof SessionBackendModule>();
  return {
    ...real,
    resolveBackend: (...args: Parameters<typeof real.resolveBackend>) =>
      Object.assign(Object.create(real.resolveBackend(...args)), { liveStatus: liveStatus }),
  };
});

const HOUR = 60 * 60 * 1000;

const release = (app: App, hoursAgo: number, bin = "claude") => {
  const row = { version: "2.1.1", releasedAt: new Date(Date.now() - hoursAgo * HOUR) };
  app.db
    .insert(cliReleases)
    .values({ bin, ...row })
    .onConflictDoUpdate({ target: cliReleases.bin, set: row })
    .run();
};
const auto = (app: App, on: boolean, headers = {}, host = "local", bin = "claude") =>
  app.inject({
    method: "PUT",
    url: `/api/hosts/${host}/agents/${bin}/auto-update`,
    payload: { on },
    headers,
  });
const status = async (app: App, bin = "claude") =>
  (await GET(app, "/api/hosts/local/agents/jobs")).json()[bin] as CliJobStatus;
const ended = (app: App, bin = "claude") =>
  vi.waitFor(async () =>
    expect((await status(app, bin)).job?.finishedAt).toEqual(expect.any(String)),
  );

describe("automatic CLI updates and sign-in", () => {
  useHostsRouteApps();
  beforeEach(() => {
    installed = detectedClis(["claude", "codex"], { claude: "2.1.0", codex: "0.1.0" });
    live = null;
    reads = [];
    detect.mockClear();
    runCliCommand.mockReset().mockResolvedValue("The command ended with code 1");
    // The vendors' version lists are never asked.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  });

  // One database per test file, so what an earlier test left is removed.
  async function fresh() {
    const app = await open();
    app.db.delete(sessions).run();
    app.db.delete(projects).run();
    app.db.delete(cliReleases).run();
    app.db.update(hosts).set({ settings: null }).run();
    await app.ready();
    return app;
  }

  async function ready() {
    const app = await fresh();
    app.hostAgentTracker?.recordClis("local", installed);
    release(app, 25);
    return app;
  }

  it("updates only with the switch on, a day-old release and no session in a turn", async () => {
    const app = await ready();
    const projectId = await createProject(app);
    await cliAutomationTick(app);
    expect((await auto(app, true)).statusCode).toBe(204);
    release(app, 1);
    await cliAutomationTick(app);
    release(app, 25);
    await insertSessionRow(app, { projectId, command: "claude", status: "active" });
    const silentTurn = { alive: true, activity: "idle", turnMayBeOpen: true };
    for (const busy of [null, { alive: true, activity: "working" }, silentTurn]) {
      live = busy;
      await cliAutomationTick(app);
    }
    expect(runCliCommand).not.toHaveBeenCalled();

    live = { alive: true, activity: "idle", subagentCount: 0, turnMayBeOpen: false };
    await cliAutomationTick(app);
    await ended(app);
    expect(runCliCommand.mock.calls).toEqual([["claude update"]]);
  });

  it("tries a release twice, then says so, and never installs a missing CLI", async () => {
    const app = await ready();
    await auto(app, true);
    for (let i = 0; i < 3; i++) {
      await cliAutomationTick(app);
      await ended(app);
    }
    expect(runCliCommand).toHaveBeenCalledTimes(2);
    expect(await status(app)).toMatchObject({ autoUpdate: true, gaveUp: true });

    app.hostAgentTracker?.recordClis("local", detectedClis([], {}));
    release(app, 25);
    await cliAutomationTick(app);
    expect(runCliCommand).toHaveBeenCalledTimes(2);
  });

  it("spends no try on an update that a new turn stops", async () => {
    const app = await ready();
    release(app, 25, "codex");
    await auto(app, true, {}, "local", "codex");
    const projectId = await createProject(app);
    await insertSessionRow(app, { projectId, command: "codex", status: "active" });
    const idle = { alive: true, activity: "idle", turnMayBeOpen: false };
    for (let i = 0; i < 3; i++) {
      // Idle for the tick's two looks and when the job is made; in a turn after that.
      live = { ...idle, turnMayBeOpen: true };
      reads = [idle, idle, idle];
      await cliAutomationTick(app);
      await ended(app, "codex");
      expect((await status(app, "codex")).job?.reason).toMatch(/^Codex is working in 1 session/);
    }
    expect(runCliCommand).not.toHaveBeenCalled();
    live = idle;
    await cliAutomationTick(app);
    await vi.waitFor(() => expect(runCliCommand.mock.calls).toEqual([["codex update"]]));
    await ended(app, "codex");
  });

  it("does not queue behind another change on the host", async () => {
    const app = await ready();
    await auto(app, true);
    let finish = (_: string) => {};
    runCliCommand.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await POST(app, "/api/hosts/local/agents/codex/update");
    await vi.waitFor(() => expect(runCliCommand).toHaveBeenCalledTimes(1));
    await cliAutomationTick(app);
    expect((await status(app)).job).toBeNull();
    finish("The command ended with code 1");
    await vi.waitFor(async () => {
      await cliAutomationTick(app);
      expect((await status(app)).job).not.toBeNull();
    });
    await ended(app);
  });

  it("is blocked by an open sign-in session, and does not ask the host each tick", async () => {
    const app = await ready();
    const projectId = await createProject(app);
    await insertSessionRow(app, {
      projectId,
      command: "env codex login --device-auth",
      status: "active",
    });
    const res = await POST(app, "/api/hosts/local/agents/codex/update");
    expect(res.statusCode).toBe(409);
    release(app, 25, "codex");
    await auto(app, true, {}, "local", "codex");
    liveStatus.mockClear();
    await cliAutomationTick(app);
    expect(liveStatus).not.toHaveBeenCalled();
    expect((await status(app, "codex")).job).toBeNull();
  });

  it("updates a remote host through its agent, and spends no try on an unreachable one", async () => {
    const agent = Fastify();
    agent.get("/internal/protocol", async () => localProtocolInfo());
    agent.post("/internal/agents/refresh", async () => installed);
    registerCliChangeRoute(agent);
    const { app, id } = await connectedHost("far", agent);
    release(app, 25);
    const gone = await remoteHostId(app, "gone");
    for (const host of [id, gone]) {
      app.hostAgentTracker?.recordClis(host, installed);
      await auto(app, true, {}, host);
    }
    await cliAutomationTick(app);
    await vi.waitFor(() => expect(runCliCommand).toHaveBeenCalledTimes(1));
    const jobs = await GET(app, `/api/hosts/${gone}/agents/jobs`);
    expect(jobs.json().claude.job).toBeNull();

    installed = detectedClis(["claude"], { claude: "2.1.1" });
    await refreshHostClis(app, id);
    expect(app.hostAgentTracker?.cliList(id).clis).toEqual(installed);
  });

  it("ticks on a timer that closing the app stops", async () => {
    const started = vi.spyOn(globalThis, "setInterval");
    const stopped = vi.spyOn(globalThis, "clearInterval");
    const app = await open();
    await app.ready();
    const at = started.mock.calls.findIndex(([, ms]) => ms === CLI_AUTOMATION_INTERVAL_MS);
    expect(at).toBeGreaterThanOrEqual(0);
    await app.close();
    expect(stopped).toHaveBeenCalledWith(started.mock.results[at]!.value);
    vi.restoreAllMocks();
  });

  it("keeps the host's other settings, and takes no session's token", async () => {
    vi.stubEnv("MULLION_AUTH_TOKEN", "test-auth-token-0123456789");
    vi.stubEnv("MULLION_SESSION_SECRET", "test-session-secret-0123456789"); // pragma: allowlist secret
    const app = await fresh();
    const stored = () =>
      JSON.parse(app.db.select().from(hosts).where(eq(hosts.id, "local")).get()!.settings!);
    app.db.update(hosts).set({ settings: '{"later":1}' }).where(eq(hosts.id, "local")).run();
    registerHookToken("session-token", "1");
    expect((await auto(app, true, { authorization: "Bearer session-token" })).statusCode).toBe(401);
    const person = { authorization: "Bearer test-auth-token-0123456789" };
    await auto(app, true, person);
    expect(stored()).toEqual({ later: 1, autoUpdateClis: ["claude"] });
    await auto(app, false, person);
    expect(stored()).toEqual({ later: 1, autoUpdateClis: [] });
  });

  it("opens one sign-in session with the built-in command, and checks when it ends", async () => {
    const app = await fresh();
    const signIn = () => POST(app, "/api/hosts/local/agents/codex/sign-in", { command: "id" });
    expect((await signIn()).json().message).toMatch(/Add a project on this host/);
    await createProject(app);
    const [first, second] = await Promise.all([signIn(), signIn()]);
    const { sessionId } = first.json();
    expect(second.json()).toEqual({ sessionId });
    const rows = app.db.select().from(sessions).all();
    expect(rows.map((r) => [r.command, r.name])).toEqual([
      ["env codex login --device-auth", "Sign in to Codex"],
    ]);

    detect.mockClear();
    await cliAutomationTick(app);
    expect(detect).not.toHaveBeenCalled();
    app.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, sessionId)).run();
    await cliAutomationTick(app);
    expect(detect).toHaveBeenCalledWith();
  });
});
