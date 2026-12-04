import { describe, it, expect, vi } from "vitest";
import { runCommand } from "../../src/cli/core.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

describe("runCommand", () => {
  describe("config", () => {
    it("reports socket path, token source, reachability, and scope", async () => {
      const client = fakeClient({
        request: vi.fn(async (op: string) => {
          if (op === "ping") return { pong: true };
          if (op === "projects.list") return [];
          throw new Error("unexpected op");
        }),
      });
      client.socketPath = "/tmp/mullion.sock";
      const io = fakeIo();
      await runCommand(["config"], { client, io });
      const text = io.written.join("");
      expect(text).toContain("/tmp/mullion.sock");
      expect(text).toContain("MULLION_AUTH_TOKEN");
      expect(text).toContain("scope:   full");
    });

    it("surfaces MULLION_SESSION_ID when present, since pty-manager.ts injects it into every session's env", async () => {
      const client = fakeClient({
        request: vi.fn(async (op: string) => {
          if (op === "ping") return { pong: true };
          if (op === "projects.list") return [];
          throw new Error("unexpected op");
        }),
      });
      const io = fakeIo();
      io.env = { MULLION_SESSION_ID: "7" };
      await runCommand(["config"], { client, io });
      expect(io.written.join("")).toContain("session: 7");
    });

    it("omits the session line entirely when MULLION_SESSION_ID is absent (run outside a session)", async () => {
      const client = fakeClient({
        request: vi.fn(async (op: string) => {
          if (op === "ping") return { pong: true };
          if (op === "projects.list") return [];
          throw new Error("unexpected op");
        }),
      });
      const io = fakeIo();
      await runCommand(["config"], { client, io });
      expect(io.written.join("")).not.toContain("session:");
    });

    it("reports session scope when projects.list 403s", async () => {
      const client = fakeClient({
        request: vi.fn(async (op: string) => {
          if (op === "ping") return { pong: true };
          throw new MullionSocketError(403, "not permitted for this connection's scope");
        }),
      });
      const io = fakeIo();
      await runCommand(["config"], { client, io });
      expect(io.written.join("")).toContain("scope:   session");
    });

    it("reports unreachable when ping itself fails", async () => {
      const client = fakeClient({
        request: vi.fn(async () => {
          throw new Error("ECONNREFUSED");
        }),
      });
      const io = fakeIo();
      await runCommand(["config"], { client, io });
      expect(io.written.join("")).toContain("reachable: false");
    });
  });
});
