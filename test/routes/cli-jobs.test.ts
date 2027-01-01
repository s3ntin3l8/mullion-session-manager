// Must come first: see mock-pty.ts.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { createProject, insertSessionRow, mockSpawnModule } from "../helpers/sessions-routes.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { hosts, sessions } from "../../src/db/schema.js";
import { registerCliChangeRoute } from "../../src/routes/internal-cli-change.js";
import { registerHookToken } from "../../src/services/hook-token-registry.js";
import { localProtocolInfo } from "../../src/shared/agent-protocol.js";
import { MANAGED_CLIS } from "../../src/shared/agent-clis.js";
import type * as SessionBackendModule from "../../src/services/session-backend.js";
import type { CliJob, DetectedAgent } from "../../src/shared/types.js";
import { detectedClis } from "../helpers/detected-clis.js";
import { GET, POST } from "../helpers/inject.js";
import {
  connectedHost,
  open,
  remoteHostId,
  useHostsRouteApps,
  type App,
} from "../helpers/hosts-routes.js";

// Issue #4994. The command runner and the detection are faked on both sides: no
// test starts a CLI, a shell or a session. A remote agent is a Fastify stub on a
// channel, with the agent's real route.
process.env.MULLION_TEST_REAL_PROTOCOL = "1";
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: (...args: []) => ptyMock.spawn(...args) }));
vi.mock("node:child_process", async (importOriginal) => mockSpawnModule(await importOriginal()));
const runCliCommand = vi.fn<(command: string) => Promise<string | null>>();
vi.mock("../../src/services/cli-command.js", () => ({
  runCliCommand: (command: string) => runCliCommand(command),
}));
let installed: DetectedAgent[] = [];
vi.mock("../../src/services/agent-detect.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCachedAgents: async () => installed,
}));
const idle = { alive: true, activity: "idle", turnMayBeOpen: false };
const inTurn = { ...idle, turnMayBeOpen: true };
/** Every session's live state; null: its host does not answer. */
let live: object | null = idle;
const liveStatus = vi.fn(async (ids: string[], ..._rest: unknown[]) => {
  if (!live) throw new Error("host is unreachable");
  return Object.fromEntries(ids.map((id) => [id, live]));
});
vi.mock("../../src/services/session-backend.js", async (orig) => {
  const real = await orig<typeof SessionBackendModule>();
  return {
    ...real,
    resolveBackend: (...args: Parameters<typeof real.resolveBackend>) =>
      Object.assign(Object.create(real.resolveBackend(...args)), { liveStatus: liveStatus }),
  };
});

const has = (versions: Record<string, string>) =>
  (installed = detectedClis(Object.keys(versions), versions));
const change = (app: App, cli: string, action = "update", id = "local") =>
  POST(app, `/api/hosts/${id}/agents/${cli}/${action}`);
const status = async (app: App, cli: string, id = "local") =>
  (await GET(app, `/api/hosts/${id}/agents/jobs`)).json()[cli] as {
    job: CliJob | null;
    blocked: string | null;
  };
const ended = async (app: App, cli: string, id = "local") => {
  await vi.waitFor(async () =>
    expect((await status(app, cli, id)).job?.finishedAt).toEqual(expect.any(String)),
  );
  return (await status(app, cli, id)).job!;
};
/** The next command runs until the returned function ends it. */
function heldCommand() {
  let end!: (reason: string | null) => void;
  runCliCommand.mockReturnValueOnce(new Promise((resolve) => (end = resolve)));
  return (reason: string | null = null) => end(reason);
}
function fakeAgent(operations = localProtocolInfo().operations, route = registerCliChangeRoute) {
  const agent = Fastify();
  agent.get("/internal/protocol", async () => ({ ...localProtocolInfo(), operations }));
  route(agent);
  return agent;
}

describe("installing and updating a CLI on a host", () => {
  useHostsRouteApps();
  beforeEach(() => {
    has({ claude: "2.1.0", codex: "0.1.0" });
    live = idle;
    runCliCommand.mockReset().mockResolvedValue(null);
  });

  it("is done once the new version is found, here and on a remote host", async () => {
    const { app, id } = await connectedHost("far", fakeAgent());
    for (const host of ["local", id]) {
      has({ claude: "2.1.0" });
      runCliCommand.mockImplementationOnce(async () => (has({ claude: "2.1.1" }), null));
      const res = await change(app, "claude", "update", host);
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ hostId: host, cli: "claude", action: "update" });
      expect(await ended(app, "claude", host)).toMatchObject({
        state: "done",
        reason: null,
        version: "2.1.1",
      });
      expect(app.hostAgentTracker?.cliList(host)?.clis).toEqual(installed);
    }
    expect(runCliCommand.mock.calls).toEqual([["claude update"], ["claude update"]]);
  });

  it("installs with the built-in command", async () => {
    const app = await open();
    runCliCommand.mockImplementationOnce(async () => (has({ pi: "1.0.0" }), null));
    await change(app, "pi", "install");
    expect(await ended(app, "pi")).toMatchObject({ state: "done", version: "1.0.0" });
    expect(runCliCommand.mock.calls[0][0]).toBe(
      "npm install --global @earendil-works/pi-coding-agent@latest " +
        "--allow-scripts=@earendil-works/pi-coding-agent",
    );
  });

  it.each([
    ["the command's own", async () => "The command was stopped after 10 minutes", /stopped after/],
    ["an unchanged version", async () => null, /still version 2\.1\.0 after the update/],
    ["a CLI that is gone", async () => (has({}), null), /not found with a readable version/],
  ])("fails with a reason: %s", async (_name, run, reason) => {
    const app = await open();
    runCliCommand.mockImplementationOnce(run);
    await change(app, "claude");
    expect(await ended(app, "claude")).toMatchObject({
      state: "failed",
      reason: expect.stringMatching(reason),
    });
  });

  it("joins the running job, and queues another CLI of the same host only", async () => {
    const { app, id } = await connectedHost("far", fakeAgent());
    const end = heldCommand();
    await change(app, "claude");
    await vi.waitFor(() => expect(runCliCommand).toHaveBeenCalledTimes(1));
    expect((await change(app, "claude")).json()).toMatchObject({ state: "running" });
    expect((await change(app, "codex")).json()).toMatchObject({ state: "queued" });
    await change(app, "grok", "update", id);
    await ended(app, "grok", id);
    expect(runCliCommand.mock.calls).toEqual([["claude update"], ["grok update"]]);
    end();
    await ended(app, "codex");
    expect(runCliCommand).toHaveBeenCalledTimes(3);
  });

  it("refuses a host that is offline or of the previous release", async () => {
    const older = localProtocolInfo().operations.filter((op) => op !== "agent-change");
    const { app, id } = await connectedHost("older", fakeAgent(older));
    const gone = await remoteHostId(app, "gone");
    const refused = await change(app, "claude", "update", id);
    expect(refused.statusCode).toBe(501);
    expect(refused.json().message).toMatch(/^host older does not support .*update this host/);
    expect((await change(app, "claude", "update", gone)).statusCode).toBe(503);
    expect((await change(app, "claude", "update", "nope")).statusCode).toBe(404);
    expect((await GET(app, "/api/hosts/nope/agents/jobs")).statusCode).toBe(404);
    app.db.update(hosts).set({ machineCredentialEnc: null }).where(eq(hosts.id, gone)).run();
    expect((await change(app, "claude", "update", gone)).statusCode).toBe(409);
    expect(runCliCommand).not.toHaveBeenCalled();
  });

  it("fails on an agent that was rolled back, and names the host", async () => {
    const { app, id } = await connectedHost(
      "rolled-back",
      fakeAgent(undefined, () => {}),
    );
    await change(app, "claude", "update", id);
    expect((await ended(app, "claude", id)).reason).toMatch(/^host rolled-back does not support/);
  });

  it("takes a known CLI and action only, and nothing from a body", async () => {
    const app = await open();
    for (const [cli, action] of [
      ["bash", "update"],
      ["claude;id", "update"],
      ["claude", "remove"],
    ])
      expect((await change(app, encodeURIComponent(cli), action)).statusCode).toBe(400);
    expect(runCliCommand).not.toHaveBeenCalled();
    await POST(app, "/api/hosts/local/agents/claude/update", { command: "id", version: "1" });
    await ended(app, "claude");
    expect(runCliCommand.mock.calls).toEqual([["claude update"]]);
  });

  it("refuses a session's token", async () => {
    vi.stubEnv("MULLION_AUTH_TOKEN", "test-auth-token-0123456789");
    vi.stubEnv("MULLION_SESSION_SECRET", "test-session-secret-0123456789"); // pragma: allowlist secret
    const app = await open();
    registerHookToken("session-token", "1");
    for (const url of ["/api/hosts/local/agents/claude/update", "/internal/agents/claude/update"]) {
      const headers = { authorization: "Bearer session-token" };
      const res = await app.inject({ method: "POST", url, headers });
      expect([401, 404]).toContain(res.statusCode);
    }
    expect(runCliCommand).not.toHaveBeenCalled();
  });

  it("refuses while a session of the CLI is open where that is not known to be safe", async () => {
    const app = await open();
    const far = await remoteHostId(app, "mac");
    app.db.delete(sessions).run();
    app.db.update(hosts).set({ platform: "darwin" }).where(eq(hosts.id, far)).run();
    const projectId = await createProject(app);
    const row = (command: string, over = {}) =>
      insertSessionRow(app, { projectId, command, status: "active", ...over });
    for (const command of ["claude", "/usr/bin/pi", "opencode --model x/y"]) await row(command);
    for (const command of ["claude", "codex", "opencode"]) await row(command, { hostId: far });
    await row("grok", { status: "exited", hostId: far });

    const res = await change(app, "pi");
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/^Pi has 1 open session on this host, and open/);
    expect((await status(app, "claude")).blocked).toBeNull();
    expect((await status(app, "claude", far)).blocked).toMatch(/only on Linux is it known/);
    for (const cli of ["codex", "opencode"])
      expect((await status(app, cli, far)).blocked).toMatch(/has 1 open session on this host/);
    expect((await status(app, "grok", far)).blocked).toBeNull();

    // Mullion gives an opencode session a server of its own, but not these.
    expect((await status(app, "opencode")).blocked).toBeNull();
    for (const command of ["opencode --server http://x", "env opencode auth login"])
      await row(command);
    expect((await status(app, "opencode")).blocked).toMatch(/has 2 open sessions on the shared/);
  });

  it.each([
    ["an idle session", idle, null],
    ["a turn that prints nothing", inTurn, /^Codex is working in 2 sessions on this host, and the/],
    ["a running tool", { ...idle, toolInFlight: { tool: "x", startedAt: 1 } }, /is working in 2/],
    ["an agent host that does not say", { alive: true, activity: "idle" }, /may be working in 2/],
    ["a program that is not attached", { ...idle, alive: false }, /may be working in 2 sessions/],
    ["a host that does not answer", null, /may be working in 2 sessions that can't be checked/],
  ])("lets only a turn block Codex on Linux: %s", async (_name, state, reason) => {
    const app = await open();
    app.db.delete(sessions).run();
    const projectId = await createProject(app);
    await insertSessionRow(app, { projectId, command: "codex --model x", status: "active" });
    await insertSessionRow(app, { projectId, command: "codex", status: "active" });
    live = state;
    liveStatus.mockClear();
    const { blocked } = await status(app, "codex");
    if (reason) expect(blocked).toMatch(reason);
    else expect(blocked).toBeNull();
    // One request for all sessions; only a decision goes past the host's cache.
    const fresh = () => liveStatus.mock.calls.map(([ids, , , opts]) => [ids.length, opts]);
    expect(fresh()).toEqual([[2, { fresh: false }]]);
    expect((await change(app, "codex")).statusCode).toBe(reason ? 409 : 202);
    expect(fresh()[1]).toEqual([2, { fresh: true }]);
  });

  it("checks for a turn again when a waiting job starts, here and on a remote host", async () => {
    const { app, id } = await connectedHost("far", fakeAgent());
    app.db.delete(sessions).run();
    app.db.update(hosts).set({ platform: "linux" }).where(eq(hosts.id, id)).run();
    const projectId = await createProject(app);
    for (const hostId of ["local", id]) {
      await insertSessionRow(app, { projectId, command: "codex", status: "active", hostId });
      runCliCommand.mockClear();
      live = idle;
      const end = heldCommand();
      await change(app, "claude", "update", hostId);
      expect((await change(app, "codex", "update", hostId)).statusCode).toBe(202);
      await vi.waitFor(() => expect(runCliCommand).toHaveBeenCalledTimes(1));
      live = inTurn;
      end();
      expect(await ended(app, "codex", hostId)).toMatchObject({
        state: "failed",
        reason: expect.stringMatching(/^Codex is working in 1 session/),
      });
      expect(runCliCommand.mock.calls).toEqual([["claude update"]]);
    }
  });

  it("holds a launch of the CLI until the job ended, also when it failed", async () => {
    const app = await open();
    const projectId = await createProject(app);
    const end = heldCommand();
    await change(app, "claude");
    let launched = false;
    const launch = (command: string) => POST(app, "/api/sessions", { projectId, command });
    const waiting = launch("claude").then((res) => ((launched = true), res));
    expect((await launch("bash")).statusCode).toBe(201);
    expect(launched).toBe(false);
    end("The command ended with code 1");
    expect((await waiting).statusCode).toBe(201);
    expect((await status(app, "claude")).job?.state).toBe("failed");
  });

  it("knows how to install, update and sign in to every CLI, without sudo", () => {
    for (const cli of MANAGED_CLIS) {
      expect(cli.signIn).toMatch(new RegExp(`^${cli.bin}\\b`));
      for (const command of [cli.install.posix, cli.install.win32, cli.update])
        expect(command).not.toMatch(/\b(sudo|apt|brew|winget|choco)\b/);
    }
  });
});
