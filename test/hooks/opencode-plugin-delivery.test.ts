import { describe, it, expect, afterEach, beforeEach } from "vitest";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { createFakeCtx } from "./helpers/opencode-ctx.js";
import { MullionHookEmitter, ev } from "./helpers/opencode-emitter.js";

// Issue #4445 — the order and retry behaviour of a turn end, against a
// scripted stand-in for the hook socket. The real server's side of a restart
// is test/plugins/hooks-opencode-restart.test.ts.

describe("opencode-plugin.js turn-end delivery", () => {
  let dir: string;
  let server: net.Server;
  let sockets: net.Socket[];
  /** The last message's final text, to check what was actually written. */
  let finalText: string | undefined;
  /** Every non-handshake line the server took, in arrival order. */
  let received: string[];
  let attempts: number;
  let refuse: number;
  /** Turn ends to take and then close without any reply. */
  let unanswered: number;
  let deliveryIds: string[];
  let cleanup: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-delivery-"));
    sockets = [];
    received = [];
    attempts = 0;
    refuse = 0;
    unanswered = 0;
    deliveryIds = [];
    finalText = undefined;
    server = net.createServer((socket) => {
      sockets.push(socket);
      let buffer = "";
      let delivery = false;
      socket.setEncoding("utf8");
      socket.on("error", () => {});
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const message = JSON.parse(line) as {
            token?: string;
            deliveryId?: string;
            kind?: string;
            lastAssistantMessage?: string;
          };
          if (message.token) {
            delivery = message.deliveryId !== undefined;
            if (!delivery) continue;
            attempts += 1;
            deliveryIds.push(message.deliveryId!);
            if (unanswered > 0) {
              unanswered -= 1;
              socket.end();
              return;
            }
            if (refuse > 0) {
              refuse -= 1;
              socket.end(`${JSON.stringify({ ack: "refused" })}\n`);
              return;
            }
            socket.write(`${JSON.stringify({ ack: "accepted" })}\n`);
          } else {
            received.push(message.kind ?? "");
            finalText ??= message.lastAssistantMessage;
            if (delivery) socket.write(`${JSON.stringify({ ack: "delivered" })}\n`);
          }
        }
      });
    });
    const socketPath = path.join(dir, "hooks.sock");
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok";
  });

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    delete process.env.MULLION_HOOK_SOCKET;
    delete process.env.MULLION_HOOK_TOKEN;
    delete process.env.MULLION_FORWARDER_STOP_RETRY_DELAYS_MS;
  });

  async function start() {
    const fake = createFakeCtx();
    cleanup = (await MullionHookEmitter.setup(fake.ctx)) as () => Promise<void>;
    return fake;
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("retries a refused turn end until it is accepted", async () => {
    process.env.MULLION_FORWARDER_STOP_RETRY_DELAYS_MS = "10,10,10,10";
    refuse = 2;
    const fake = await start();
    fake.push(ev("session.execution.succeeded", { sessionID: "1" }));
    await expect.poll(() => received).toEqual(["progress", "agent_session"]);
    expect(attempts).toBe(3);
  });

  it("retries an unanswered turn end with the same delivery id", async () => {
    process.env.MULLION_FORWARDER_STOP_RETRY_DELAYS_MS = "10,10";
    unanswered = 1;
    const fake = await start();
    fake.push(ev("session.execution.succeeded", { sessionID: "1" }));
    await expect.poll(() => received).toEqual(["progress", "agent_session"]);
    expect(deliveryIds).toEqual([deliveryIds[0], deliveryIds[0]]);
  });

  it("shortens an oversized final message in a delivered turn end", async () => {
    const fake = await start();
    const text = "x".repeat(2 * 1024 * 1024);
    fake.push(
      ev("session.text.ended", {
        sessionID: "1",
        assistantMessageID: "msg_a",
        ordinal: 0,
        text,
      }),
    );
    fake.push(ev("session.execution.succeeded", { sessionID: "1" }));
    await expect.poll(() => finalText).toContain("shortened by Mullion");
    expect(Buffer.byteLength(JSON.stringify(finalText))).toBeLessThanOrEqual(128 * 1024);
  });

  it("drops a pending retry when a newer turn starts", async () => {
    process.env.MULLION_FORWARDER_STOP_RETRY_DELAYS_MS = "100,100";
    refuse = 1;
    const fake = await start();
    fake.push(ev("session.execution.succeeded", { sessionID: "1" }));
    await expect.poll(() => attempts).toBe(1);
    fake.push(ev("session.execution.started", { sessionID: "1" }));
    await expect.poll(() => received).toEqual(["turn_start", "progress"]);
    await pause(300);
    expect(attempts).toBe(1);
    expect(received).toEqual(["turn_start", "progress"]);
  });

  it("sends a new turn's messages only after the older turn end in flight", async () => {
    const fake = await start();
    fake.push(ev("session.execution.succeeded", { sessionID: "1" }));
    fake.push(ev("session.execution.started", { sessionID: "1" }));
    await expect.poll(() => received).toHaveLength(4);
    expect(received).toEqual(["progress", "agent_session", "turn_start", "progress"]);
  });

  it("stops retrying on teardown", async () => {
    process.env.MULLION_FORWARDER_STOP_RETRY_DELAYS_MS = "100,100";
    refuse = 1;
    const fake = await start();
    fake.push(ev("session.execution.failed", { sessionID: "1", error: { message: "x" } }));
    await expect.poll(() => attempts).toBe(1);
    await cleanup?.();
    cleanup = undefined;
    await pause(300);
    expect(attempts).toBe(1);
    expect(received).toEqual([]);
  });
});
