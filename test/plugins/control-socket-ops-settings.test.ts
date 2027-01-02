// Must come first: see mock-pty.ts.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { createProject, insertSessionRow, mockSpawnModule } from "../helpers/sessions-routes.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hosts as hostRows, sessionEvents } from "../../src/db/schema.js";
import { settingsOps } from "../../src/plugins/control-socket-ops-settings.js";
import { SETTINGS_TOOLS } from "../../src/mcp/tools-settings.mjs";
import { runCommand } from "../../src/cli/core.mjs";
import type * as UpdateApply from "../../src/services/update-apply.js";
import { detectedClis } from "../helpers/detected-clis.js";
import { fakeClient, fakeIo } from "../helpers/cli-core-fakes.js";
import { GET, PATCH, POST, PUT } from "../helpers/inject.js";
import { open, useHostsRouteApps, type App } from "../helpers/hosts-routes.js";

// Issue #5062. No test runs a CLI or an update.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: (...args: []) => ptyMock.spawn(...args) }));
vi.mock("node:child_process", async (importOriginal) => mockSpawnModule(await importOriginal()));
const runCliCommand = vi.fn<(command: string) => Promise<string | null>>();
vi.mock("../../src/services/cli-command.js", () => ({
  runCliCommand: (command: string) => runCliCommand(command),
}));
vi.mock("../../src/services/agent-detect.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCachedAgents: async () => detectedClis(["claude"], { claude: "2.1.0" }),
}));
const checkForUpdate = vi.fn();
vi.mock("../../src/services/update-checker.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  checkForUpdate: () => checkForUpdate(),
}));
const spawnSelfUpdate = vi.fn();
vi.mock("../../src/services/update-apply.js", async (orig) => ({
  ...(await orig<typeof UpdateApply>()),
  spawnSelfUpdate: (_app: unknown, body: unknown) => spawnSelfUpdate(body),
}));

interface Reply {
  ok: boolean;
  status?: number;
  result?: unknown;
  error?: string;
}

async function call(app: App, op: string, body: object = {}, sessionId = "7"): Promise<Reply> {
  let reply: Reply | undefined;
  await settingsOps[op].handler({
    app,
    conn: { scope: "session", sessionId } as never,
    id: 1,
    body: body as Record<string, unknown>,
    reply: (r) => (reply = r),
  });
  return reply!;
}

/** The MCP tool's answer, with its client wired to the real op. */
async function tool(app: App, name: string, args: Record<string, unknown>) {
  let reply: Reply | undefined;
  const client = {
    ownSessionId: "7",
    controlRequest: async (op: string, body: Record<string, unknown>) =>
      (reply = await call(app, op, body)),
  };
  await SETTINGS_TOOLS.find((t) => t.name === name)!.handler(args, client);
  return reply!;
}

const stored = async (app: App) => (await GET(app, "/api/settings")).json();

describe("settings and host software for agents", () => {
  useHostsRouteApps();
  beforeEach(() => {
    runCliCommand.mockReset().mockResolvedValue(null);
  });

  it("changes an allowed setting through the route and records who did", async () => {
    const app = await open();
    const emitSettingsChange = vi.fn();
    vi.spyOn(app.pty, "get").mockReturnValue({ emitSettingsChange } as never);
    const res = await tool(app, "set_setting", { key: "terminal.fontSize", value: 16 });
    expect(res.result).toEqual({ key: "terminal.fontSize", value: 16 });
    expect((await stored(app)).terminal.fontSize).toBe(16);
    expect(app.pty.get).toHaveBeenCalledWith("7");
    expect(emitSettingsChange).toHaveBeenCalledWith("terminal.fontSize");
    expect((await tool(app, "get_settings", { key: "terminal.fontSize" })).result).toEqual({
      key: "terminal.fontSize",
      value: 16,
    });
    const views = [{ name: 1 }];
    const route = await PATCH(app, "/api/settings", { taskBoard: { savedViews: views } });
    const refused = await call(app, "settings.set", { key: "taskBoard.savedViews", value: views });
    expect(refused).toMatchObject({ status: 400, error: route.json().message });
  });

  it("records the change of a session that runs elsewhere as a stored row", async () => {
    const app = await open();
    const project = await createProject(app);
    const { id } = await insertSessionRow(app, { projectId: project });
    await call(app, "settings.set", { key: "theme", value: "light" }, String(id));
    expect(app.db.select().from(sessionEvents).all()).toMatchObject([
      { sessionId: id, payload: JSON.stringify({ reason: "settings_changed", key: "theme" }) },
    ]);
  });

  it.each([
    ["taskMaster.skipPermissions", "on"],
    ["taskMaster", { skipPermissions: "on" }],
    ["launchers", { skipPermissionsAgents: ["claude"] }],
    ["taskMaster.nitSweep", { autoApprove: true }],
    ["mcpServers", { x: { enabled: true, command: "sh" } }],
    ["__proto__", { polluted: true }],
    [undefined, { taskMaster: { enabled: "on" } }],
  ])("refuses %s and stores nothing", async (key, value) => {
    const app = await open();
    const before = await stored(app);
    expect((await call(app, "settings.set", { key, value })).status).toBe(403);
    expect(await stored(app)).toEqual(before);
  });

  it.each([
    ["terminal.fontSize", 99, /from 10 to 20/],
    ["terminal.fontSize", "16", /from 10 to 20/],
    ["terminal.fontSize", null, /from 10 to 20/],
    ["launchers.defaultAgent", "pi", /one of claude/],
    ["theme", 1, /type string/],
    ["launchers.defaultAgent", "sh -c x", /one of claude/],
    ["layoutMode", "wide", /one of auto/],
    ["terminal.cursorBlink", { nested: true }, /type boolean/],
  ])("rejects %s = %j", async (key, value, error) => {
    const app = await open();
    const res = await call(app, "settings.set", { key, value });
    expect(res).toMatchObject({ status: 400, error: expect.stringMatching(error) });
  });

  it("installs and updates a CLI the same way by route and by tool", async () => {
    const app = await open();
    for (const [software, action] of [
      ["claude", "update"],
      ["pi", "install"],
    ]) {
      const route = await POST(app, `/api/hosts/local/agents/${software}/${action}`);
      const res = await tool(app, "update_host_software", { hostId: "local", software, action });
      // The tool's call finds the route's job, or starts one like it.
      expect(res.status).toBe(route.statusCode);
      expect(res.result).toMatchObject({ hostId: "local", cli: software, action });
    }
    const hosts = await tool(app, "list_hosts", { hostId: "local" });
    expect(hosts.result).toMatchObject([
      { id: "local", jobs: { claude: { job: { action: "update" } } } },
    ]);
  });

  it("updates Mullion with the release the update check names", async () => {
    const app = await open();
    const release = { assetUrl: "https://github.com/a", checksumUrl: "https://github.com/c" };
    checkForUpdate.mockResolvedValue({ updateAvailable: true, latestVersion: "9.9.9", ...release });
    spawnSelfUpdate.mockResolvedValue({ ok: true, status: 202, body: { phase: "downloading" } });
    const body = { version: "9.9.9", ...release };
    const route = await POST(app, "/api/updates/apply", body);
    const args = { hostId: "local", software: "mullion", action: "update" };
    const res = await tool(app, "update_host_software", args);
    expect(res).toMatchObject({ status: route.statusCode, result: route.json() });
    expect(spawnSelfUpdate.mock.calls).toEqual([[body], [body]]);
    checkForUpdate.mockResolvedValue({ updateAvailable: false });
    expect((await call(app, "hosts.change", args)).status).toBe(400);
  });

  it.each([
    [{ hostId: "..", software: "claude", action: "update" }, 404],
    [{ hostId: "local", software: "../x", action: "update" }, 400],
    [{ hostId: "local", software: "claude", action: "remove" }, 400],
    [{ hostId: "local", software: "mullion", action: "install" }, 400],
  ])("refuses the change %j", async (body, status) => {
    const app = await open();
    expect((await call(app, "hosts.change", body)).status).toBe(status);
  });

  it.each([
    ["browserEnabled", false],
    ["emulatorGpu", "swiftshader_indirect"],
  ])("sets a host's %s the same way by route and by tool", async (key, value) => {
    const app = await open();
    const emitSettingsChange = vi.fn();
    vi.spyOn(app.pty, "get").mockReturnValue({ emitSettingsChange } as never);
    const before = (await GET(app, "/api/hosts")).json()[0].hostSettings[key];
    expect((await PUT(app, "/api/hosts/local/settings", { [key]: value })).statusCode).toBe(200);
    const byRoute = (await GET(app, "/api/hosts")).json()[0].hostSettings;
    await PUT(app, "/api/hosts/local/settings", { [key]: before });
    const res = await tool(app, "set_host_setting", { hostId: "local", key, value });
    expect(res).toMatchObject({ status: 200, result: { hostId: "local", key, value } });
    const hosts = await tool(app, "list_hosts", {});
    expect(hosts.result).toMatchObject([{ id: "local", hostSettings: byRoute }]);
    expect(emitSettingsChange).toHaveBeenCalledWith(`hosts.local.${key}`);
  });

  it("turns a CLI's auto-update on and off the same way by route and by tool", async () => {
    const app = await open();
    const saved = () => app.db.select().from(hostRows).all()[0].settings;
    for (const on of [true, false]) {
      await PUT(app, "/api/hosts/local/agents/claude/auto-update", { on });
      const byRoute = saved();
      await PUT(app, "/api/hosts/local/agents/claude/auto-update", { on: !on });
      const args = { hostId: "local", key: "autoUpdate.claude", value: on };
      expect((await tool(app, "set_host_setting", args)).status).toBe(200);
      expect(saved()).toBe(byRoute);
    }
  });

  it.each([
    ["projectsRoots", ["/"], 403],
    ["autoUpdate.sh", true, 403],
    ["browserEnabled", null, 400],
    ["autoUpdate.claude", "true", 400],
    ["emulatorGpu", "-gpu x", 400],
  ])("refuses the host setting %s = %j and stores nothing", async (key, value, status) => {
    const app = await open();
    const saved = () => app.db.select().from(hostRows).all();
    const before = saved();
    const res = await tool(app, "set_host_setting", { hostId: "local", key, value });
    expect(res.status).toBe(status);
    expect(saved()).toEqual(before);
  });

  it("is what `mullion settings` and `mullion hosts` send", async () => {
    const client = fakeClient();
    const io = { ...fakeIo(), env: { MULLION_SESSION_ID: "7" } };
    await runCommand(["settings", "set", "theme", "light"], { client, io });
    await runCommand(["hosts", "update", "local", "claude"], { client, io });
    await runCommand(["hosts", "set", "local", "browserEnabled", "false"], { client, io });
    expect(vi.mocked(client.request as () => void).mock.calls).toEqual([
      ["settings.set", { key: "theme", value: "light", sessionId: "7" }],
      ["hosts.change", { hostId: "local", software: "claude", action: "update" }],
      ["hosts.set", { hostId: "local", key: "browserEnabled", value: false, sessionId: "7" }],
    ]);
  });
});
