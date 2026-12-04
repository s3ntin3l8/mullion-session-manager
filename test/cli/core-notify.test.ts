import { describe, it, expect, afterEach } from "vitest";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { sendHookNotification, runCommand } from "../../src/cli/core.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

// ---------------------------------------------------------------------------
// notify — hook socket, real net server (same posture as client.test.ts)
// ---------------------------------------------------------------------------

describe("sendHookNotification", () => {
  let dir: string;
  let server: net.Server | null = null;

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("rejects with a clear message when hook socket env is not set", async () => {
    await expect(
      sendHookNotification({
        hookSocketPath: undefined,
        hookToken: undefined,
        title: "t",
        body: "b",
      }),
    ).rejects.toThrow(/MULLION_HOOK_SOCKET/);
  });

  it("writes the handshake and a notification message, then resolves", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-cli-notify-"));
    const socketPath = path.join(dir, "hooks.sock");
    const received: unknown[] = [];
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          received.push(JSON.parse(buffer.slice(0, idx)));
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
        }
      });
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, resolve));

    await sendHookNotification({
      hookSocketPath: socketPath,
      hookToken: "tok",
      title: "mullion",
      body: "hello",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(received).toEqual([
      { token: "tok" },
      { kind: "notification", title: "mullion", body: "hello" },
    ]);
  });
});

describe("runCommand", () => {
  describe("notify", () => {
    it("requires --message", async () => {
      const io = fakeIo();
      expect(await runCommand(["notify"], { client: fakeClient(), io })).toBe(2);
    });
  });
});
