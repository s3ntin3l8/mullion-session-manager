import { describe, it, expect, vi } from "vitest";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { runCommand } from "../../src/cli/core.mjs";
import {
  statusHookMessages as statusHookMessagesInferred,
  statusTruncationNote,
} from "../../src/cli/client.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

/**
 * client.mjs is plain JS, so statusHookMessages' return type is inferred
 * per branch — a union of arrays, or null — and the "done" branch's shape
 * (a single progress message carrying the truncated text) is invisible to
 * the type system. This is what it actually returns.
 */
type StatusHookMessage = {
  kind: string;
  phase?: string;
  title?: string;
  body?: string;
  lastAssistantMessage?: string;
};

const statusHookMessages = statusHookMessagesInferred as (
  state: string,
  message?: string,
) => StatusHookMessage[] | null;
describe("runCommand", () => {
  describe("status (issue #1623)", () => {
    it("rejects a missing or unknown state with a usage error", async () => {
      expect(await runCommand(["status"], { client: fakeClient(), io: fakeIo() })).toBe(2);
      expect(await runCommand(["status", "sleeping"], { client: fakeClient(), io: fakeIo() })).toBe(
        2,
      );
    });

    it("sends the mapped hook message over the session's hook socket", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "mullion-cli-status-"));
      const socketPath = path.join(dir, "hooks.sock");
      const received: unknown[] = [];
      const server = net.createServer((socket) => {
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
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      try {
        const io = fakeIo();
        io.env = { MULLION_HOOK_SOCKET: socketPath, MULLION_HOOK_TOKEN: "tok" };
        expect(
          await runCommand(["status", "done", "--message", "tests pass"], {
            client: fakeClient(),
            io,
          }),
        ).toBe(0);
        await vi.waitFor(() => expect(received).toHaveLength(2));
        expect(received).toEqual([
          { token: "tok" },
          { kind: "progress", phase: "done", lastAssistantMessage: "tests pass" },
        ]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails clearly outside a session (no hook socket env)", async () => {
      const io = fakeIo();
      io.env = {};
      expect(await runCommand(["status", "working"], { client: fakeClient(), io })).toBe(1);
    });
  });

  describe("statusHookMessages", () => {
    it("maps each state onto existing hook messages, in send order", () => {
      expect(statusHookMessages("working", "ignored")).toEqual([{ kind: "turn_start" }]);
      expect(statusHookMessages("done")).toEqual([{ kind: "progress", phase: "done" }]);
      // needs_input leads with turn_start so a latched `finished` from an
      // earlier `done` is cleared (finished outranks needs_input).
      expect(statusHookMessages("needs_input", "approve the deploy")).toEqual([
        { kind: "turn_start" },
        { kind: "notification", title: "mullion", body: "approve the deploy" },
      ]);
      expect(statusHookMessages("needs_input")).toMatchObject([
        { kind: "turn_start" },
        { body: "needs input" },
      ]);
      expect(statusHookMessages("nope")).toBeNull();
    });

    it("caps the message at 200 chars and says so", () => {
      // The "done" branch always returns an array; the `?? []` only covers
      // the inferred "or null" (the state is a literal here).
      const [msg] = statusHookMessages("done", "x".repeat(500)) ?? [];
      expect(msg.lastAssistantMessage).toHaveLength(200);
      expect(statusTruncationNote("x".repeat(500))).toContain("truncated to 200");
      expect(statusTruncationNote("short")).toBe("");
      expect(statusTruncationNote(undefined)).toBe("");
    });

    it("sendHookMessage refuses a non-object message instead of writing garbage", async () => {
      const { sendHookMessage } = await import("../../src/cli/client.mjs");
      await expect(
        sendHookMessage({ hookSocketPath: "/x", hookToken: "t", message: null, what: "t" }),
      ).rejects.toThrow(/invalid/);
    });
  });
});
