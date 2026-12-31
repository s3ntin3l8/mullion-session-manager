import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import { waitUntil } from "../helpers/wait-until.js";

// sessions.confirmDestructiveMcpTools, end to end through a real spawn: the
// primary resolves it ONCE into the Session's `mcpConfirm` (what the hook
// adapters turn into MULLION_MCP_CONFIRM), with Task Master sessions and
// agent-spawned children excluded. Same "real spawn, real DB, assert on the
// resulting Session" posture as session-lifecycle-inject-mullion-bundle.test.ts.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const { spawn: childSpawn } = await import("node:child_process");
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { createSessionRecord } = await import("../../src/services/session-lifecycle.js");

const tmpDb = path.join(os.tmpdir(), `session-lifecycle-mcp-confirm-test-${process.pid}.db`);

describe("session-lifecycle.ts — sessions.confirmDestructiveMcpTools → Session.mcpConfirm", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  type App = Awaited<ReturnType<typeof buildApp>>;

  async function createProject(app: App, name: string) {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name, cwd: projectDir },
    });
    return res.json().id as number;
  }

  async function spawn(app: App, payload: Record<string, unknown>) {
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload });
    expect(res.statusCode).toBe(201);
    const sessionId = String(res.json().id);
    await waitUntil(() => app.pty.get(sessionId)?.isAlive === true);
    return sessionId;
  }

  // The argv of the latest dtach-master launch: it carries the agent command.
  // Never the options argument, which holds the whole environment.
  function masterArgv() {
    const launches = vi.mocked(childSpawn).mock.calls.map(([, args]) => JSON.stringify(args));
    return launches.filter((argv) => argv.includes("claude ")).at(-1);
  }

  it("is on for a manual top-level session by default", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, "mcp-confirm-default");
    const id = await spawn(app, { projectId, command: "bash" });
    expect(app.pty.get(id)?.mcpConfirm).toBe(true);
    await app.close();
  });

  it("is off for an agent-spawned child session, even with the setting on", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, "mcp-confirm-child");
    const parent = await spawn(app, { projectId, command: "bash" });
    const child = await spawn(app, {
      projectId,
      command: "bash",
      parentSessionId: Number(parent),
    });
    expect(app.pty.get(parent)?.mcpConfirm).toBe(true);
    expect(app.pty.get(child)?.mcpConfirm).toBe(false);
    await app.close();
  });

  it("is off for a Task Master session (taskId set), even with the setting on", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, "mcp-confirm-task");
    const created = await createSessionRecord(app, { projectId, command: "bash", taskId: 0 });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = String(created.row.id);
    await waitUntil(() => app.pty.get(id)?.isAlive === true);
    expect(app.pty.get(id)?.mcpConfirm).toBe(false);
    await app.close();
  });

  it("is off when the setting is turned off", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, "mcp-confirm-off");
    const patch = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { sessions: { confirmDestructiveMcpTools: false } },
    });
    expect(patch.statusCode).toBe(200);
    const id = await spawn(app, { projectId, command: "bash" });
    expect(app.pty.get(id)?.mcpConfirm).toBe(false);
    await app.close();
  });

  // Same spawn harness, the other primary-resolved flag. Also the settings
  // round trip: PATCH, read back, and applied to the next session.
  it("resolves sessions.claudeNoChrome onto the spawned session", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, "claude-no-chrome");
    // A `claude` command, so the launch plan reaches the Claude Code adapter.
    const off = await spawn(app, { projectId, command: "claude" });
    expect(app.pty.get(off)?.claudeNoChrome).toBe(false);
    expect(masterArgv()).toContain("--mcp-config");
    expect(masterArgv()).not.toContain("--no-chrome");

    const patch = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { sessions: { claudeNoChrome: true } },
    });
    expect(patch.statusCode).toBe(200);
    const read = await app.inject({ method: "GET", url: "/api/settings" });
    expect(read.json().sessions.claudeNoChrome).toBe(true);

    const on = await spawn(app, { projectId, command: "claude" });
    expect(app.pty.get(on)?.claudeNoChrome).toBe(true);
    expect(masterArgv()).toContain("--no-chrome");
    await app.close();
  });

  // Issue #1117 — the same primary-resolved shape, carried in the session env.
  it("marks a new session's env while terminal.voice.hostMicrophone is on", async () => {
    const app = await buildApp();
    const projectId = await createProject(app, "host-microphone");
    const launchEnv = () => vi.mocked(childSpawn).mock.calls.at(-1)?.[2]?.env;
    await spawn(app, { projectId, command: "bash" });
    expect(launchEnv()?.MULLION_HOST_MICROPHONE).toBeUndefined();

    const patch = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { terminal: { voice: { hostMicrophone: true } } },
    });
    expect(patch.statusCode).toBe(200);
    await spawn(app, { projectId, command: "bash" });
    expect(launchEnv()?.MULLION_HOST_MICROPHONE).toBe("1");
    await app.close();
  });
});
