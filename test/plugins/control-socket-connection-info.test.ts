import { describe, it, expect, afterEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  connect,
  ask,
} from "../helpers/control-socket.js";

// `connection.info` — the scope a connection authenticated at. The MCP
// server's destructive-tool confirm (src/mcp/confirm.mjs) asks it before a
// full-scope-only tool, so it only bothers the human where the op can run.
const ptyMock = createControlSocketPtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");

describe("control socket: connection.info", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  afterEach(async () => {
    if (app) await app.close();
    app = null;
    ptyMock.spawnedPtys.length = 0;
    cleanupControlSocketEnv();
  });

  it("reports full scope for an auth-disabled handshake", async () => {
    app = await buildApp();
    await app.ready();
    const socket = await connect(app.pty.controlSocketPath);
    socket.write("{}\n");

    const reply = await ask(socket, "connection.info");
    expect(reply).toEqual({ id: 1, ok: true, status: 200, result: { scope: "full" } });
    socket.destroy();
  });

  it("reports session scope for a session's hook token", async () => {
    enableControlSocketAuthEnv();
    app = await buildApp();
    await app.ready();
    const session = app.pty.getOrCreate({
      id: "1",
      cwd: "/tmp",
      command: "bash",
      cols: 80,
      rows: 24,
    });

    const socket = await connect(app.pty.controlSocketPath);
    socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);

    const reply = await ask(socket, "connection.info");
    expect(reply).toEqual({ id: 1, ok: true, status: 200, result: { scope: "session" } });
    socket.destroy();
  });
});
