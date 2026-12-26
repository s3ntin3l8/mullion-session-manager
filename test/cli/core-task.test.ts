import { describe, it, expect, vi } from "vitest";
import { runCommand } from "../../src/cli/core.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

describe("runCommand", () => {
  describe("task push (issue #2102)", () => {
    it("requests tasks.push for the caller's own session and reports the PR", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({ ok: true, prUrl: "https://github.com/o/r/pull/9" })),
      });
      const io = fakeIo();
      await runCommand(["task", "push"], { client, io });
      expect(client.request).toHaveBeenCalledWith("tasks.push", {});
      // Outlasts the slowest server-side push path.
      expect((client as { requestTimeoutMs?: number }).requestTimeoutMs).toBe(240_000);
    });

    it("targets an explicit --session", async () => {
      const client = fakeClient({ request: vi.fn(async () => ({ ok: true, prUrl: "u" })) });
      const io = fakeIo();
      await runCommand(["--session", "7", "task", "push"], { client, io });
      expect(client.request).toHaveBeenCalledWith("tasks.push", { sessionId: "7" });
    });
  });

  describe("task stop / done (issue #4620)", () => {
    it("sends the kind and note, and done nothing", async () => {
      const client = fakeClient({ request: vi.fn(async () => ({ ok: true })) });
      const io = fakeIo();
      await runCommand(["task", "stop", "--kind", "plan", "--note", "read it"], { client, io });
      expect(client.request).toHaveBeenCalledWith("tasks.stop", { kind: "plan", note: "read it" });
      await runCommand(["task", "done"], { client, io });
      expect(client.request).toHaveBeenCalledWith("tasks.done", {});
    });

    it("targets an explicit --session", async () => {
      const client = fakeClient({ request: vi.fn(async () => ({ ok: true })) });
      const io = fakeIo();
      await runCommand(["--session", "7", "task", "stop"], { client, io });
      expect(client.request).toHaveBeenCalledWith("tasks.stop", { sessionId: "7" });
      await runCommand(["--session", "7", "task", "done"], { client, io });
      expect(client.request).toHaveBeenCalledWith("tasks.done", { sessionId: "7" });
    });
  });
});
