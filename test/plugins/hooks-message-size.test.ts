import { describe, it, expect, afterEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import net from "node:net";
import {
  closeHooksApp,
  fakeChildProcess,
  fakeNodePty,
  handshake,
  openSession,
  waitForClose,
} from "../helpers/hooks-socket.js";

// Issue #4444 — a turn end with a long final message must still arrive: the
// senders shorten their text, and the server limits one line, not one read.

vi.mock("node-pty", () => fakeNodePty());
vi.mock("node:child_process", async (actual) =>
  fakeChildProcess(await actual<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { buildForwarderMessage, boundMessage } = await import("../../src/hooks/forwarder-core.mjs");
const { deliverStop } = await import("../../src/hooks/forwarder-delivery.mjs");
const { MullionHookEmitter } = await import("../hooks/helpers/opencode-emitter.js");

let app: Awaited<ReturnType<typeof buildApp>> | null = null;

afterEach(async () => {
  await closeHooksApp(app);
  app = null;
});

async function boot() {
  app = await buildApp();
  await app.ready();
  return app;
}

const texts = {
  ascii: "a".repeat(200_000),
  "multi-byte and escaped": 'é€😀"\\\n\u0001'.repeat(25_000),
};

describe("long hook messages (issue #4444)", () => {
  it.each(Object.entries(texts))(
    "delivers a Stop with a 200,000 character message (%s) on the first attempt",
    async (_name, text) => {
      const session = openSession(await boot());
      const warn = vi.spyOn(app!.log, "warn");
      const message = buildForwarderMessage("claude-code", "Stop", {
        last_assistant_message: `start ${text} VERDICT end`,
      });

      expect(
        await deliverStop(app!.pty.hookSocketPath, session.hookToken, [message as object]),
      ).toBe(true);

      // A refused line is warned about on every attempt.
      expect(warn).not.toHaveBeenCalled();
      const info = session.toInfo();
      expect(info.lastTurnEndedAt).not.toBeNull();
      expect(info.lastAssistantMessage).toMatch(/^start .*shortened by Mullion.*VERDICT end$/s);
      expect(info.lastAssistantMessage!.isWellFormed()).toBe(true);
    },
  );

  it("dispatches several lines that together exceed the line limit", async () => {
    const session = openSession(await boot());
    const dispatched = vi.spyOn(session, "emitHookEvent");
    const line = `${JSON.stringify({ kind: "progress", phase: "done", lastAssistantMessage: "a".repeat(400_000) })}\n`;

    const socket = await handshake(app!, session.hookToken);
    socket.write(line.repeat(4));

    await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(4));
    expect(socket.destroyed).toBe(false);
    socket.destroy();
  });

  it("closes an authenticated connection on one unterminated line over the limit", async () => {
    const session = openSession(await boot());
    const warn = vi.spyOn(app!.log, "warn");

    const socket = await handshake(app!, session.hookToken);
    socket.on("error", () => {});
    socket.write("a".repeat(1_100_000));

    await waitForClose(socket);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "1" }),
      expect.stringContaining("oversized line without a terminator"),
    );
  });
});

describe("a refused delivery connection", () => {
  it("ignores what an unauthenticated peer goes on writing", async () => {
    await boot();
    const warn = vi.spyOn(app!.log, "warn");
    const socket = net.createConnection({ path: app!.pty.hookSocketPath, allowHalfOpen: true });
    socket.on("error", () => {});
    const refused = new Promise((resolve) => socket.once("end", resolve));
    socket.resume();
    const badHandshake = `${JSON.stringify({ token: "nope", deliveryId: "d" })}\n`;

    socket.write(badHandshake);
    await refused;
    await new Promise((resolve) => socket.write(badHandshake.repeat(1000), resolve));
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(warn).toHaveBeenCalledTimes(1);
    socket.destroy();
  });
});

describe("boundMessage", () => {
  const message = {
    kind: "progress",
    phase: "done",
    lastAssistantMessage: texts["multi-byte and escaped"],
    backgroundTasks: [{ id: "1", command: texts.ascii }],
    files: [{ file: "a.ts", additions: 1 }],
    short: "unchanged",
  };

  it("limits every string by its serialized bytes, and background tasks harder", () => {
    const bounded = boundMessage(message) as typeof message;
    const bytes = (text: string) => Buffer.byteLength(JSON.stringify(text));

    expect(bytes(bounded.lastAssistantMessage)).toBeLessThanOrEqual(128 * 1024);
    expect(bytes(bounded.backgroundTasks[0]!.command)).toBeLessThanOrEqual(2 * 1024);
    expect(bounded.files).toEqual(message.files);
    expect(bounded.short).toBe("unchanged");
  });

  it("is the same limit in the opencode plugin's own copy", () => {
    expect(MullionHookEmitter.boundMessage(message)).toEqual(boundMessage(message));
  });
});
