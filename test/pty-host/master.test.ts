// The master and attach client use real sockets on both platforms.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type * as NodePty from "node-pty";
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

function startMaster(
  endpoint: string,
  args: string[],
  opts: Partial<Parameters<typeof serve>[3]> = {},
) {
  const exitCodes: number[] = [];
  const master = serve(endpoint, process.execPath, args, {
    token: TOKEN,
    onExit: (code) => exitCodes.push(code),
    ...opts,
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
        // Scroll both lines off-screen. A ConPTY resize can still repaint the
        // visible screen, but these markers must come from startup replay.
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
    // Watch the real terminal: attach only once node-pty has reported the exit,
    // which on Windows is over a second after the program is gone.
    const pty: typeof NodePty = createRequire(import.meta.url)("node-pty");
    const realSpawn = pty.spawn;
    let exited = false;
    const spawn = vi.spyOn(pty, "spawn").mockImplementation((file, args, options) => {
      const term = realSpawn(file, args, options);
      term.onExit(() => (exited = true));
      return term;
    });
    cleanups.push(() => {
      spawn.mockRestore();
    });
    startMaster(endpoint, [
      "-e",
      "process.stdout.write('printed-before-exit\\n'); process.exitCode = 7;",
    ]);
    await expect.poll(() => exited, { timeout: 20_000 }).toBe(true);

    const client = attachPtyHost(endpoint, { cols: 80, rows: 24 }, TOKEN);
    cleanups.push(() => client.kill());
    let output = "";
    client.onData((data) => (output += data));
    const exit = await new Promise((resolve) => client.onExit(resolve));
    expect(exit, `program output: ${JSON.stringify(output)}`).toEqual({ exitCode: 7 });
    expect(output.match(/printed-before-exit/g)).toEqual(["printed-before-exit"]);
    expect(await isServing(endpoint)).toBe(false);
  }, 30_000);

  it("keeps a client that resizes after the program died but before node-pty says so", async () => {
    const { endpoint } = fixture();
    const events = new EventEmitter();
    // What node-pty's ConPTY terminal does in that window: resize() throws.
    const resize = vi.fn(() => {
      throw new Error("Cannot resize a pty that has already exited");
    });
    const term = {
      onData: (listener: (data: string) => void) => events.on("data", listener),
      onExit: (listener: (exit: { exitCode: number }) => void) => events.on("exit", listener),
      resize,
      kill: () => events.emit("exit", { exitCode: 0 }),
    };
    const pty: { spawn: () => typeof term } = createRequire(import.meta.url)("node-pty");
    const spawn = vi.spyOn(pty, "spawn").mockReturnValue(term);
    cleanups.push(() => {
      spawn.mockRestore();
    });
    startMaster(endpoint, []);
    await expect.poll(() => isServing(endpoint)).toBe(true);
    events.emit("data", "last words");

    const client = attachPtyHost(endpoint, { cols: 80, rows: 24 }, TOKEN);
    cleanups.push(() => client.kill());
    let output = "";
    client.onData((data) => (output += data));
    const exited = new Promise((resolve) => client.onExit(resolve));
    await expect.poll(() => resize.mock.calls).toHaveLength(1);
    events.emit("exit", { exitCode: 7 });

    await expect(exited).resolves.toEqual({ exitCode: 7 });
    expect(output).toBe("last words");
  }, 30_000);

  it("holds a resize until the terminal is ready, and survives it throwing then", async () => {
    const { endpoint } = fixture();
    const events = new EventEmitter();
    let ready = false;
    const resize = vi.fn((_cols: number, _rows: number) => {
      // node-pty would only queue this call, and a later throw would be uncaught.
      expect(ready).toBe(true);
      throw new Error("Cannot resize a pty that has already exited");
    });
    const write = vi.fn();
    const term = {
      onData: (listener: (data: string) => void) => events.on("data", listener),
      onExit: (listener: (exit: { exitCode: number }) => void) => events.on("exit", listener),
      resize,
      write,
      kill: () => events.emit("exit", { exitCode: 0 }),
    };
    const pty: { spawn: () => typeof term } = createRequire(import.meta.url)("node-pty");
    const spawn = vi.spyOn(pty, "spawn").mockReturnValue(term);
    cleanups.push(() => {
      spawn.mockRestore();
    });
    const logs: string[] = [];
    startMaster(endpoint, [], { platform: "win32", log: (line) => logs.push(line) });
    await expect.poll(() => isServing(endpoint)).toBe(true);
    // Like node-pty, become ready in a listener added after the master's own.
    events.once("data", () => (ready = true));

    const client = attachPtyHost(endpoint, { cols: 80, rows: 24 }, TOKEN);
    cleanups.push(() => client.kill());
    let output = "";
    client.onData((data) => (output += data));
    const exited = new Promise((resolve) => client.onExit(resolve));
    client.resize(100, 30);
    client.resize(120, 40);
    client.write("after the resizes");
    await expect.poll(() => write.mock.calls).toHaveLength(1);
    expect(resize).not.toHaveBeenCalled();

    events.emit("data", "first output");
    await expect.poll(() => output).toBe("first output");
    expect(resize.mock.calls).toEqual([[120, 40]]);
    expect(logs).toEqual(["pty-host: cannot resize: Cannot resize a pty that has already exited"]);

    events.emit("exit", { exitCode: 7 });
    await expect(exited).resolves.toEqual({ exitCode: 7 });
  }, 30_000);

  it("keeps a contiguous startup prefix when the next frame would exceed the cap", async () => {
    const { endpoint } = fixture();
    const events = new EventEmitter();
    const term = {
      onData: (listener: (data: string) => void) => events.on("data", listener),
      onExit: (listener: (exit: { exitCode: number }) => void) => events.on("exit", listener),
      kill: () => events.emit("exit", { exitCode: 0 }),
    };
    // Control the read boundaries while exercising the real master and attach protocol.
    const pty: { spawn: () => typeof term } = createRequire(import.meta.url)("node-pty");
    const spawn = vi.spyOn(pty, "spawn").mockReturnValue(term);
    cleanups.push(() => {
      spawn.mockRestore();
    });
    const exitCodes = startMaster(endpoint, []);
    await expect.poll(() => isServing(endpoint)).toBe(true);

    const prefix = "a".repeat(256 * 1024 - 64);
    events.emit("data", prefix);
    // These payloads would fit exactly without frame headers. The final
    // smaller frame would still fit on its own, but it comes after a gap.
    events.emit("data", "b".repeat(64));
    events.emit("data", "tail");
    events.emit("exit", { exitCode: 7 });

    const client = attachPtyHost(endpoint, { cols: 80, rows: 24 }, TOKEN);
    cleanups.push(() => client.kill());
    let output = "";
    client.onData((data) => (output += data));
    await expect(new Promise((resolve) => client.onExit(resolve))).resolves.toEqual({
      exitCode: 7,
    });
    expect(output).toHaveLength(prefix.length);
    expect(output).toBe(prefix);
    await expect.poll(() => exitCodes).toEqual([0]);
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
