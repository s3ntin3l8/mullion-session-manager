import { describe, it, expect, afterEach, vi } from "vitest";
import type net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { MullionClient } from "../../src/mcp/client.mjs";
import { MullionSocketClient } from "../../src/cli/client.mjs";
import {
  listen,
  serveControlRequests,
  type ClientWithOptionalOptions,
  type ControlRequest,
} from "../helpers/mcp-client-harness.js";

// Issue #271 — mirrors test/hooks/forwarder.test.ts's "real socket, real
// client" posture for MullionClient.promoteRequest, the transport half of
// the `mullion mcp` server's `promote_to_worktree` tool.

describe("MullionClient (issue #271)", () => {
  let dir: string;
  let server: net.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  describe("reportStatus (issue #1623)", () => {
    it("writes the handshake and the mapped hook message to the hook socket", async () => {
      dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-status-"));
      const socketPath = path.join(dir, "hooks.sock");
      server = await listen(socketPath);
      const received: string[] = [];
      server.on("connection", (socket) => {
        let buffer = "";
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          received.splice(0, received.length, ...buffer.split("\n").filter(Boolean));
        });
      });
      const client = new MullionClient({
        MULLION_HOOK_SOCKET: socketPath,
        MULLION_HOOK_TOKEN: "tok",
      });
      await client.reportStatus("working");
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received.map((l) => JSON.parse(l))).toEqual([
        { token: "tok" },
        { kind: "turn_start" },
      ]);
    });

    it("rejects when not running inside a session", async () => {
      await expect(new MullionClient({}).reportStatus("done")).rejects.toThrow(/MULLION_HOOK/);
    });
  });

  describe("isConfigured", () => {
    it("is false when the hook socket env vars are absent", () => {
      expect(new MullionClient({}).isConfigured()).toBe(false);
    });

    it("is true when both hook socket env vars are present", () => {
      expect(
        new MullionClient({
          MULLION_HOOK_SOCKET: "/tmp/x.sock",
          MULLION_HOOK_TOKEN: "tok",
        }).isConfigured(),
      ).toBe(true);
    });

    it("is false when either var is an empty string, not just absent", () => {
      expect(
        new MullionClient({ MULLION_HOOK_SOCKET: "", MULLION_HOOK_TOKEN: "tok" }).isConfigured(),
      ).toBe(false);
      expect(
        new MullionClient({
          MULLION_HOOK_SOCKET: "/tmp/x.sock",
          MULLION_HOOK_TOKEN: "",
        }).isConfigured(),
      ).toBe(false);
    });
  });

  describe("promoteRequest", () => {
    it("resolves declined without connecting anywhere when not configured", async () => {
      const client = new MullionClient({});
      const result = await client.promoteRequest("summary", undefined);
      expect(result.decision).toBe("declined");
      expect(result.reason).toContain("MULLION_HOOK_SOCKET");
    });

    it("handshakes, sends a promote_request message, and resolves an accepted decision", async () => {
      dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-client-"));
      const socketPath = path.join(dir, "hooks.sock");
      server = await listen(socketPath);

      server.once("connection", (socket) => {
        let buffer = "";
        let lines = 0;
        socket.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          while (buffer.includes("\n")) {
            const idx = buffer.indexOf("\n");
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            lines++;
            if (lines === 1) expect(JSON.parse(line)).toEqual({ token: "tok-123" });
            if (lines === 2) {
              expect(JSON.parse(line)).toEqual({
                kind: "promote_request",
                summary: "start work",
                suggestedBaseRef: "main",
              });
              socket.write(
                `${JSON.stringify({
                  decision: "accepted",
                  worktreePath: "/tmp/.mullion-worktrees/foo",
                  newSessionId: 7,
                })}\n`,
              );
            }
          }
        });
      });

      const client = new MullionClient({
        MULLION_HOOK_SOCKET: socketPath,
        MULLION_HOOK_TOKEN: "tok-123",
      });
      const result = await client.promoteRequest("start work", "main");
      expect(result).toEqual({
        decision: "accepted",
        worktreePath: "/tmp/.mullion-worktrees/foo",
        newSessionId: 7,
      });
    });

    it("resolves declined with the server's reason", async () => {
      dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-client-decline-"));
      const socketPath = path.join(dir, "hooks.sock");
      server = await listen(socketPath);

      server.once("connection", (socket) => {
        let buffer = "";
        let lines = 0;
        socket.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          while (buffer.includes("\n")) {
            const idx = buffer.indexOf("\n");
            buffer = buffer.slice(idx + 1);
            lines++;
            if (lines === 2) {
              socket.write(`${JSON.stringify({ decision: "declined", reason: "not now" })}\n`);
            }
          }
        });
      });

      const client = new MullionClient({
        MULLION_HOOK_SOCKET: socketPath,
        MULLION_HOOK_TOKEN: "tok-123",
      });
      const result = await client.promoteRequest("start work", undefined);
      expect(result).toEqual({ decision: "declined", reason: "not now" });
    });

    it("resolves declined (never rejects) when the connection closes before any reply", async () => {
      dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-client-close-"));
      const socketPath = path.join(dir, "hooks.sock");
      server = await listen(socketPath);

      server.once("connection", (socket) => {
        let buffer = "";
        let lines = 0;
        socket.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          while (buffer.includes("\n")) {
            const idx = buffer.indexOf("\n");
            buffer = buffer.slice(idx + 1);
            lines++;
            if (lines === 2) socket.destroy();
          }
        });
      });

      const client = new MullionClient({
        MULLION_HOOK_SOCKET: socketPath,
        MULLION_HOOK_TOKEN: "tok-123",
      });
      const result = await client.promoteRequest("start work", undefined);
      expect(result.decision).toBe("declined");
    });

    it("resolves declined (never rejects) when the socket path doesn't exist", async () => {
      dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-client-noexist-"));
      const client = new MullionClient({
        MULLION_HOOK_SOCKET: path.join(dir, "no-such.sock"),
        MULLION_HOOK_TOKEN: "tok",
      });
      const result = await client.promoteRequest("start work", undefined);
      expect(result.decision).toBe("declined");
    });

    it("resolves declined on a reply that isn't valid JSON", async () => {
      dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-client-malformed-"));
      const socketPath = path.join(dir, "hooks.sock");
      server = await listen(socketPath);

      server.once("connection", (socket) => {
        let buffer = "";
        let lines = 0;
        socket.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          while (buffer.includes("\n")) {
            const idx = buffer.indexOf("\n");
            buffer = buffer.slice(idx + 1);
            lines++;
            if (lines === 2) socket.write("not json at all\n");
          }
        });
      });

      const client = new MullionClient({
        MULLION_HOOK_SOCKET: socketPath,
        MULLION_HOOK_TOKEN: "tok-123",
      });
      const result = await client.promoteRequest("start work", undefined);
      expect(result.decision).toBe("declined");
    });
  });

  describe("control-socket ops (issue #134 part 2)", () => {
    async function startControlServer(
      onRequest: (msg: ControlRequest, socket: net.Socket) => void,
    ) {
      dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-control-"));
      const socketPath = path.join(dir, "mullion.sock");
      server = await listen(socketPath);
      serveControlRequests(server, onRequest);
      return socketPath;
    }

    it("listSessions sends sessions.list with the given filters and returns the result", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.list");
        expect(msg.body).toEqual({ projectId: "3", kind: "dock" });
        socket.write(
          `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [{ id: 1 }] })}\n`,
        );
      });
      const client = new MullionClient({
        MULLION_SOCKET_PATH: socketPath,
        MULLION_HOOK_TOKEN: "tok",
      });
      const result = await client.listSessions({ projectId: "3", kind: "dock" });
      expect(result).toEqual([{ id: 1 }]);
    });

    it("listProjects sends projects.list with an empty body", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("projects.list");
        expect(msg.body).toEqual({});
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [] })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      expect(await client.listProjects()).toEqual([]);
    });

    it("listActions omits projectId from the body when not given", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("projects.actions");
        expect(msg.body).toEqual({});
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [] })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.listActions(undefined);
    });

    it("getScrollback omits sessionId from the body when not given", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.scrollback");
        expect(msg.body).toEqual({});
        socket.write(
          `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { b64: "" } })}\n`,
        );
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      expect(await client.getScrollback(undefined)).toEqual({ b64: "" });
    });

    it('getScrollback sends mode "rendered" only when asked (issue #2112)', async () => {
      const bodies: unknown[] = [];
      const socketPath = await startControlServer((msg, socket) => {
        bodies.push(msg.body);
        socket.write(
          `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { text: "screen" } })}\n`,
        );
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      expect(await client.getScrollback("7", "rendered")).toEqual({ text: "screen" });
      await client.getScrollback("7", "raw");
      expect(bodies).toEqual([{ sessionId: "7", mode: "rendered" }, { sessionId: "7" }]);
    });

    it("getSessionTranscript sends the query and falls back to the own session id (issue #2268)", async () => {
      const bodies: unknown[] = [];
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.transcript");
        bodies.push(msg.body);
        const missing = (msg.body as { sessionId?: string }).sessionId === undefined;
        socket.write(
          `${JSON.stringify(
            missing
              ? { id: msg.id, ok: false, status: 400, error: "'sessionId' is required" }
              : {
                  id: msg.id,
                  ok: true,
                  status: 200,
                  result: { entries: [], nextSeq: 1, more: false },
                },
          )}\n`,
        );
      });
      const client = new MullionClient({
        MULLION_SOCKET_PATH: socketPath,
        MULLION_SESSION_ID: "12",
      });
      expect(await client.getSessionTranscript("7", { afterSeq: 5 })).toEqual({
        entries: [],
        nextSeq: 1,
        more: false,
      });
      await client.getSessionTranscript(undefined, { limit: 3 });
      expect(bodies).toEqual([
        { sessionId: "7", afterSeq: 5 },
        { limit: 3 },
        { sessionId: "12", limit: 3 },
      ]);
    });

    it("messageSession and messageStatus send the right ops, and a wait extends the socket timeout (#2270)", async () => {
      const seen: Array<{ op: string; body: unknown }> = [];
      const socketPath = await startControlServer((msg, socket) => {
        seen.push({ op: msg.op as string, body: msg.body });
        socket.write(
          `${JSON.stringify({ id: msg.id, ok: true, status: 202, result: { messageId: "m-1", status: "queued" } })}\n`,
        );
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.messageSession({ sessionId: "9", text: "hi", ttlSeconds: 30, wait: true });
      await client.messageSession({ sessionId: "9", text: "hi" });
      await client.messageStatus("m-1");
      expect(seen).toEqual([
        {
          op: "sessions.message",
          body: { sessionId: "9", text: "hi", ttlSeconds: 30, wait: true },
        },
        { op: "sessions.message", body: { sessionId: "9", text: "hi" } },
        { op: "sessions.message_status", body: { messageId: "m-1" } },
      ]);
    });

    it("listChildSessions sends sessions.children, with the given parent id when supplied", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.children");
        expect(msg.body).toEqual({ sessionId: "3" });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [] })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      expect(await client.listChildSessions("3")).toEqual([]);
    });

    it("listChildSessions sends the given filters and leaves out the unset ones", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.body).toEqual({ view: "compact", alive: true, sessionId: "3" });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [] })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      expect(
        await client.listChildSessions("3", { view: "compact", alive: true, status: undefined }),
      ).toEqual([]);
    });

    it("listChildSessions retries with MULLION_SESSION_ID after the direct attempt 400s, and rethrows otherwise", async () => {
      let calls = 0;
      const socketPath = await startControlServer((msg, socket) => {
        calls += 1;
        if (calls === 1) {
          expect(msg.body).toEqual({});
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: false, status: 400, error: "'sessionId' is required" })}\n`,
          );
          return;
        }
        expect(msg.body).toEqual({ sessionId: "42" });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [] })}\n`);
      });
      const withEnv = new MullionClient({
        MULLION_SOCKET_PATH: socketPath,
        MULLION_SESSION_ID: "42",
      });
      expect(await withEnv.listChildSessions()).toEqual([]);
      expect(calls).toBe(2);

      calls = 0;
      const noEnv = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await expect(noEnv.listChildSessions()).rejects.toThrow("'sessionId' is required");
    });

    it("waitForSession stretches the socket request timeout to outlast the wait (+15 s), defaulting to the server's 10 min", async () => {
      const seen: number[] = [];
      const original = MullionSocketClient.prototype.request;
      const spy = vi.spyOn(MullionSocketClient.prototype, "request").mockImplementation(function (
        this: MullionSocketClient,
        op: string,
        body: unknown,
      ) {
        seen.push(this.requestTimeoutMs);
        return original.call(this, op, body);
      });
      try {
        const socketPath = await startControlServer((msg, socket) => {
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { timedOut: false } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
        }) as ClientWithOptionalOptions;
        await client.waitForSession({ sessionId: "5", timeoutMs: 2_000 });
        await client.waitForSession({ sessionId: "5" });
        expect(seen).toEqual([17_000, 615_000]);
      } finally {
        spy.mockRestore();
      }
    });

    it("promptSession sends sessions.prompt; the socket timeout only stretches when waiting", async () => {
      const seen: number[] = [];
      const bodies: unknown[] = [];
      const original = MullionSocketClient.prototype.request;
      const spy = vi.spyOn(MullionSocketClient.prototype, "request").mockImplementation(function (
        this: MullionSocketClient,
        op: string,
        body: unknown,
      ) {
        seen.push(this.requestTimeoutMs);
        return original.call(this, op, body);
      });
      try {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("sessions.prompt");
          bodies.push(msg.body);
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { delivered: true } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
        }) as ClientWithOptionalOptions;
        await client.promptSession({ sessionId: "5", text: "go" });
        await client.promptSession({
          sessionId: "5",
          text: "go",
          submit: true,
          wait: { until: ["done"], timeoutMs: 2_000 },
        });
        await client.promptSession({ sessionId: "5", text: "go", wait: {} });
        expect(bodies).toEqual([
          { sessionId: "5", text: "go" },
          { sessionId: "5", text: "go", submit: true, wait: { until: ["done"], timeoutMs: 2_000 } },
          { sessionId: "5", text: "go", wait: {} },
        ]);
        expect(seen).toEqual([30_000, 17_000, 615_000]);
      } finally {
        spy.mockRestore();
      }
    });

    it("waitForSession sends sessions.wait with only the options given", async () => {
      const bodies: unknown[] = [];
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.wait");
        bodies.push(msg.body);
        socket.write(
          `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { timedOut: false } })}\n`,
        );
      });
      const client = new MullionClient({
        MULLION_SOCKET_PATH: socketPath,
      }) as ClientWithOptionalOptions;
      await client.waitForSession({ sessionId: "5" });
      await client.waitForSession({
        sessionId: "5",
        until: ["done"],
        timeoutMs: 2_000,
        afterSeq: 9,
      });
      expect(bodies).toEqual([
        { sessionId: "5" },
        { sessionId: "5", until: ["done"], timeoutMs: 2_000, afterSeq: 9 },
      ]);
    });

    it("killChildSession sends sessions.kill with just the sessionId", async () => {
      const bodies: unknown[] = [];
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.kill");
        bodies.push(msg.body);
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 204, result: "" })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.killChildSession("9");
      expect(bodies).toEqual([{ sessionId: "9" }]);
    });

    // Phase 5 (Track B, issue #193 5.3b).
    it("spawnChildSession sends sessions.spawn_child with only the given fields", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.spawn_child");
        expect(msg.body).toEqual({ command: "bash" });
        socket.write(
          `${JSON.stringify({ id: msg.id, ok: true, status: 201, result: { id: 5 } })}\n`,
        );
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      expect(await client.spawnChildSession({ command: "bash" })).toEqual({ id: 5 });
    });

    it("spawnChildSession forwards optional fields including an explicit parentSessionId", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.spawn_child");
        expect(msg.body).toEqual({
          command: "claude",
          name: "reviewer",
          cwd: "/tmp/proj",
          kind: "terminal",
          skipPermissions: true,
          parentSessionId: "9",
        });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 201 })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.spawnChildSession({
        command: "claude",
        name: "reviewer",
        cwd: "/tmp/proj",
        kind: "terminal",
        skipPermissions: true,
        parentSessionId: "9",
      });
    });

    // Issue #2110 — `project` goes over the wire as `project` (the socket op
    // resolves it), never as `projectId`, which the op deliberately ignores.
    it("spawnChildSession sends `project` as `project` (#2110)", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.spawn_child");
        expect(msg.body).toEqual({ command: "claude", project: "runway" });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 201 })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.spawnChildSession({ command: "claude", project: "runway" });
    });

    it("listSpawnTargets names an explicit session as parentSessionId, and falls back to its own", async () => {
      const bodies: unknown[] = [];
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("projects.spawn_targets");
        bodies.push(msg.body);
        const missing = Object.keys(msg.body as object).length === 0;
        socket.write(
          `${JSON.stringify(
            missing
              ? { id: msg.id, ok: false, status: 400, error: "'parentSessionId' is required" }
              : { id: msg.id, ok: true, status: 200, result: [{ id: 2 }] },
          )}\n`,
        );
      });
      const client = new MullionClient({
        MULLION_SOCKET_PATH: socketPath,
        MULLION_SESSION_ID: "42",
      });
      expect(await client.listSpawnTargets("9")).toEqual([{ id: 2 }]);
      expect(await client.listSpawnTargets()).toEqual([{ id: 2 }]);
      expect(bodies).toEqual([{ parentSessionId: "9" }, {}, { parentSessionId: "42" }]);
    });

    // Issue #1951 — `host`/`platform` are the agent-facing names; the wire
    // fields (POST /api/sessions) are `targetHostId`/`targetPlatform`.
    it("spawnChildSession sends host/platform/isolate as targetHostId/targetPlatform/isolate", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.spawn_child");
        expect(msg.body).toEqual({
          command: "claude",
          targetHostId: "mac-1",
          targetPlatform: "darwin",
          isolate: true,
        });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 201 })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.spawnChildSession({
        command: "claude",
        host: "mac-1",
        platform: "darwin",
        isolate: true,
      });
    });

    // Root-cause fix for the opencode `command`-embedded-prompt trap. Sent
    // over the wire as `seedPrompt`, not `initialPrompt` — POST
    // /api/sessions' own field name for this (routes/sessions.ts's
    // createSessionSchema), which the route handler translates into a real
    // argv turn only when the target command's hook adapter supports it.
    it("spawnChildSession sends an initialPrompt arg as seedPrompt on the wire", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("sessions.spawn_child");
        expect(msg.body).toEqual({ command: "opencode", seedPrompt: "do the thing" });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 201 })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.spawnChildSession({ command: "opencode", initialPrompt: "do the thing" });
    });

    it("createPreview sends kind:project when projectId is given", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("previews.create");
        expect(msg.body).toEqual({ kind: "project", projectId: "3" });
        socket.write(
          `${JSON.stringify({ id: msg.id, ok: true, status: 201, result: { slug: "abc" } })}\n`,
        );
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      expect(await client.createPreview({ projectId: "3", url: undefined })).toEqual({
        slug: "abc",
      });
    });

    it("createPreview sends kind:external when url is given", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("previews.create");
        expect(msg.body).toEqual({ kind: "external", url: "http://example.com" });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 201, result: {} })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.createPreview({ projectId: undefined, url: "http://example.com" });
    });

    it("createPreview throws when neither projectId nor url is given, without connecting anywhere", async () => {
      const client = new MullionClient({ MULLION_SOCKET_PATH: "/nonexistent.sock" });
      await expect(client.createPreview({ projectId: undefined, url: undefined })).rejects.toThrow(
        "one of projectId or url is required",
      );
    });

    it("createPreview throws when both projectId and url are given, without connecting anywhere", async () => {
      const client = new MullionClient({ MULLION_SOCKET_PATH: "/nonexistent.sock" });
      await expect(
        client.createPreview({ projectId: "3", url: "http://example.com" }),
      ).rejects.toThrow("projectId and url are mutually exclusive");
    });

    it("deletePreview sends previews.delete with the given slug", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("previews.delete");
        expect(msg.body).toEqual({ slug: "abc" });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200 })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.deletePreview("abc");
    });

    it("listPreviews sends previews.list with an empty body", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("previews.list");
        expect(msg.body).toEqual({});
        socket.write(
          `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [{ slug: "abc" }] })}\n`,
        );
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      expect(await client.listPreviews()).toEqual([{ slug: "abc" }]);
    });

    it("propagates a control-socket error (e.g. scope 403) to the caller", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        socket.write(
          `${JSON.stringify({
            id: msg.id,
            ok: false,
            status: 403,
            error: "not permitted for this connection's scope",
          })}\n`,
        );
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await expect(client.listSessions()).rejects.toMatchObject({
        status: 403,
        message: "not permitted for this connection's scope",
      });
    });

    it("getProjectTooling sends projects.get_tooling with the given projectId", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("projects.get_tooling");
        expect(msg.body).toEqual({ projectId: "3" });
        socket.write(
          `${JSON.stringify({
            id: msg.id,
            ok: true,
            status: 200,
            result: { briefing: "hi", skill: null, reviewerAgent: null },
          })}\n`,
        );
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      expect(await client.getProjectTooling("3")).toEqual({
        briefing: "hi",
        skill: null,
        reviewerAgent: null,
      });
    });

    it("getProjectTooling omits projectId from the body when not given", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("projects.get_tooling");
        expect(msg.body).toEqual({ projectId: undefined });
        socket.write(
          `${JSON.stringify({
            id: msg.id,
            ok: true,
            status: 200,
            result: { briefing: null, skill: null, reviewerAgent: null },
          })}\n`,
        );
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.getProjectTooling(undefined);
    });

    it("setProjectTooling sends only the provided fields", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("projects.set_tooling");
        expect(msg.body).toEqual({ projectId: "3", briefing: "x" });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200 })}\n`);
      });
      const client = new MullionClient({
        MULLION_SOCKET_PATH: socketPath,
      }) as ClientWithOptionalOptions;
      await client.setProjectTooling({ projectId: "3", briefing: "x" });
    });

    it("setProjectTooling forwards all three fields when all are provided", async () => {
      const socketPath = await startControlServer((msg, socket) => {
        expect(msg.op).toBe("projects.set_tooling");
        expect(msg.body).toEqual({
          projectId: "3",
          briefing: "b",
          skill: "s",
          reviewerAgent: "r",
        });
        socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200 })}\n`);
      });
      const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
      await client.setProjectTooling({
        projectId: "3",
        briefing: "b",
        skill: "s",
        reviewerAgent: "r",
      });
    });

    it("setProjectTooling rejects on ok:false (the control client surfaces that as a generic error)", async () => {
      // The control client's _route rejects on `ok: false` so the MCP
      // tool sees a MullionSocketError; the per-field results that the
      // control-socket op attaches for partial-failure diagnostics are
      // intentionally NOT exposed through the MCP client (that pathway
      // is exercised at the control-socket layer instead). This is the
      // MCP-client contract; if a caller needs per-field detail, the
      // CLI is the right surface.
      const socketPath = await startControlServer((msg, socket) => {
        socket.write(
          `${JSON.stringify({
            id: msg.id,
            ok: false,
            status: 400,
            error: "validation failed",
          })}\n`,
        );
      });
      const client = new MullionClient({
        MULLION_SOCKET_PATH: socketPath,
      }) as ClientWithOptionalOptions;
      await expect(
        client.setProjectTooling({ projectId: "3", briefing: "x" }),
      ).rejects.toMatchObject({ status: 400, message: "validation failed" });
    });
  });
});

describe("MullionClient in a shared config with no session token", () => {
  it("refuses a control request instead of using the default socket", async () => {
    const client = new MullionClient({ MULLION_MCP_HOST: "agy" });
    await expect(client.controlRequest("sessions.list", {})).rejects.toThrow(
      "not running inside a Mullion session",
    );
  });
});
