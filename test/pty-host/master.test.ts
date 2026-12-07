// The master and attach client use real node-pty and sockets on both platforms.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ipcPath } from "../../src/cli/ipc-path.mjs";
import type * as IpcPath from "../../src/cli/ipc-path.mjs";
import { isServing, serve } from "../../src/pty-host/master.mjs";
import {
  createDeframer,
  encodeFrame,
  encodeHello,
  FRAME_DATA,
} from "../../src/pty-host/protocol.mjs";
import { attachPtyHost } from "../../src/services/pty-host-client.js";
import { writePtyHostToken } from "../../src/services/pty-host-token.js";
import { Session } from "../../src/services/pty-manager.js";

// Route the startup test through Session's Windows attach branch on Linux too,
// while keeping real sockets, framing, and node-pty on both platforms.
vi.mock("../../src/cli/ipc-path.mjs", async (importOriginal) => {
  const actual = await importOriginal<typeof IpcPath>();
  return {
    ...actual,
    isPipePath: (endpoint: string) =>
      actual.isPipePath(endpoint) || path.basename(endpoint) === "startup.sock",
  };
});

const TOKEN = "test-session-token";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pty-host-startup-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, endpoint: ipcPath(path.join(dir, "startup.sock")) };
}

function startMaster(endpoint: string, args: string[]) {
  const exitCodes: number[] = [];
  const master = serve(endpoint, process.execPath, args, {
    token: TOKEN,
    onExit: (code) => exitCodes.push(code),
  });
  cleanups.push(async () => {
    master.stop();
    await expect.poll(() => exitCodes, { timeout: 10_000 }).toHaveLength(1);
  });
  return exitCodes;
}

describe("serve — startup output", () => {
  it("writes each startup line once to Session scrollback and never replays them on reattach", async () => {
    const { dir, endpoint } = fixture();
    const marker = path.join(dir, "printed");
    startMaster(endpoint, [
      "-e",
      [
        "process.stdout.write('startup-first\\n');",
        "setTimeout(() => {",
        // Move both lines off the visible screen so a ConPTY resize cannot
        // supply them through repaint and mask a missing startup replay.
        "  process.stdout.write('startup-second\\n' + '\\n'.repeat(30));",
        "  require('node:fs').writeFileSync(process.argv[1], '');",
        "}, 1000);",
        "process.stdin.on('data', () => process.stdout.write('fresh-output\\n'));",
      ].join(""),
      marker,
    ]);
    await expect.poll(() => fs.existsSync(marker), { timeout: 10_000 }).toBe(true);

    // A bad HELLO after startup must neither see nor drain the pending prefix.
    const refused = attachPtyHost(endpoint, { cols: 80, rows: 24 }, "wrong");
    cleanups.push(() => refused.kill());
    const leaked: string[] = [];
    refused.onData((data) => leaked.push(data));
    const refusal = await new Promise((resolve) => refused.onExit(resolve));
    expect(refusal).toEqual({ exitCode: 1 });
    expect(leaked).toEqual([]);

    writePtyHostToken(dir, "1", TOKEN);
    const session = new Session({
      id: "1",
      cwd: dir,
      command: process.execPath,
      socketPath: endpoint,
      cols: 80,
      rows: 24,
      hookSocketPath: "",
      controlSocketPath: "",
      sessionsDir: dir,
      scope: {
        kind: "test",
        start: async () => {
          throw new Error("expected an already running master");
        },
        stop: async () => {},
        isAliveBatch: async () => ({}),
        listProcesses: async () => [],
      },
    });
    cleanups.push(() => session.kill());
    await session.spawn();
    const lines = () =>
      session
        .getScrollback()
        .toString()
        .match(/startup-(?:first|second)/g);
    await expect.poll(lines).toEqual(["startup-first", "startup-second"]);
    session.kill();

    // Send only HELLO on reattach to measure replay independently of resize.
    const socket = net.createConnection(endpoint);
    cleanups.push(() => void socket.destroy());
    let output = "";
    socket.on(
      "data",
      createDeframer((type, payload) => {
        if (type === FRAME_DATA) output += payload.toString();
      }),
    );
    socket.write(encodeHello(TOKEN));
    socket.write(encodeFrame(FRAME_DATA, Buffer.from("new\r")));
    await expect.poll(() => output).toContain("fresh-output");
    expect(output).not.toMatch(/startup-(?:first|second)/);
  }, 30_000);

  it("delivers output and exit status when the program exits before the first attach", async () => {
    const { endpoint } = fixture();
    startMaster(endpoint, [
      "-e",
      "process.stdout.write('printed-before-exit\\n'); process.exitCode = 7;",
    ]);
    await expect.poll(() => isServing(endpoint)).toBe(true);
    // Let the one-shot process exit and node-pty flush on Windows before attaching.
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    const client = attachPtyHost(endpoint, { cols: 80, rows: 24 }, TOKEN);
    cleanups.push(() => client.kill());
    let output = "";
    client.onData((data) => (output += data));
    await expect(new Promise((resolve) => client.onExit(resolve))).resolves.toEqual({
      exitCode: 7,
    });
    expect(output.match(/printed-before-exit/g)).toEqual(["printed-before-exit"]);
    expect(await isServing(endpoint)).toBe(false);
  }, 30_000);

  it("runs the command and closes the master even if no client connects", async () => {
    const { dir, endpoint } = fixture();
    const marker = path.join(dir, "ran");
    const exitCodes = startMaster(endpoint, [
      "-e",
      "require('node:fs').writeFileSync(process.argv[1], '');",
      marker,
    ]);
    await expect.poll(() => fs.existsSync(marker), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => exitCodes, { timeout: 10_000 }).toEqual([0]);
    expect(await isServing(endpoint)).toBe(false);
  }, 30_000);
});
