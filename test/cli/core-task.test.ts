import { Readable } from "node:stream";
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

  describe("task parts / part-push (issue #4621)", () => {
    it("lists the parts, stores a plan from stdin, and pushes a part", async () => {
      const part = { key: "api", state: "working", sessionId: 3, prUrl: null, title: "The API" };
      const parts = [part, { ...part, key: "ui", model: "high" }];
      const client = fakeClient({ request: vi.fn(async () => ({ prUrl: "u", parts })) });
      const io = fakeIo();
      await runCommand(["task", "parts"], { client, io });
      expect(client.request).toHaveBeenCalledWith("tasks.parts", {});
      expect(String(Buffer.concat(io.written))).toBe(
        "api\tworking\t3\tThe API\nui\tworking\t3\tThe API\thigh\n",
      );

      const set = (text: string) => {
        const stdin = Readable.from([text]);
        return runCommand(["--session", "7", "task", "parts", "set"], {
          client,
          io: { ...io, stdin },
        });
      };
      await set('[{"key":"api"}]');
      const body = { sessionId: "7", parts: [{ key: "api" }] };
      expect(client.request).toHaveBeenLastCalledWith("tasks.parts_set", body);
      expect(await set("not json")).not.toBe(0);
      expect(await runCommand(["task", "parts", "get"], { client, io })).not.toBe(0);

      const push = ["--session", "7", "task", "part-push", "--title", "feat: api"];
      await runCommand(push, { client, io });
      const pushed = { sessionId: "7", title: "feat: api" };
      expect(client.request).toHaveBeenLastCalledWith("tasks.part_push", pushed);
    });
  });
});
