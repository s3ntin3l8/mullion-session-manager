import { describe, it, expect, afterEach } from "vitest";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, type VersionNegotiationOptions } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  CancelTaskResultV2Schema,
  CreateTaskResultV2Schema,
  GetTaskResultV2Schema,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import {
  SERVER_PATH,
  fakeControlSocket,
  openServer,
  send,
  serverEnv,
} from "../helpers/mcp-server-process.js";
import { TOOLS } from "../../src/mcp/tools.mjs";

const INITIALIZE = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "t", version: "1" },
};

// Issue #271 — integration test for the real server.mjs subprocess entry
// point (the thin JSON-RPC/stdio shim that tools.test.ts/client.test.ts
// can't reach), mirroring test/hooks/forwarder.test.ts's "spawn the real
// child process" posture. Deliberately runs with the hook-socket env vars
// UNSET (or pointed at a nonexistent path) — this file must never
// accidentally connect to a real Mullion instance's own hook socket if one
// happens to be set in the ambient environment (see the header comment on
// why this matters: a real listener that doesn't understand
// `promote_request` would hang the tools/call response until this client's
// own timeout, not a fast, deterministic test).

let child: ChildProcessWithoutNullStreams | null = null;
const controls: Array<Awaited<ReturnType<typeof fakeControlSocket>>> = [];
afterEach(() => {
  child?.kill();
  child = null;
  for (const control of controls.splice(0)) control.close();
});

/** A fake control socket, closed after the test. */
async function controlSocket(hold?: string[]) {
  const control = await fakeControlSocket(hold);
  controls.push(control);
  return control;
}

function open(env: NodeJS.ProcessEnv = {}) {
  const server = openServer(env);
  child = server.child;
  return server;
}

/** Every JSON message the server wrote to stdout. */
const stdoutMessages = (stdout: string) =>
  stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));

describe("mcp/server.mjs (issue #271)", () => {
  it("responds to initialize with protocolVersion, tools capability, and serverInfo", async () => {
    const server = open();
    const response = await server.call("initialize", INITIALIZE);
    expect(response.result).toMatchObject({
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "mullion" },
    });
  });

  it("omits instructions unless MULLION_BROWSER_ENABLED=1 (browser feature on)", async () => {
    const server = open({ MULLION_BROWSER_ENABLED: "" });
    const response = await server.call("initialize", INITIALIZE);
    expect(response.result).not.toHaveProperty("instructions");
  });

  it("returns short instructions that route project browser work to use_browser", async () => {
    const server = open({ MULLION_BROWSER_ENABLED: "1" });
    const instructions = (await server.call("initialize", INITIALIZE)).result!.instructions!;
    expect(instructions).toContain("use_browser");
    // These ride in context every turn — guard against quiet growth.
    expect(instructions.length).toBeLessThan(800);
  });

  it("sends no response to notifications/initialized (a notification, no id)", async () => {
    const { child: proc, reader } = open();
    send(proc, { jsonrpc: "2.0", method: "notifications/initialized" });
    // Confirm the server is still alive/responsive afterward instead — a
    // hung or crashed process would fail this follow-up call.
    send(proc, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const response = await reader.waitForId(2);
    expect(response.result).toBeDefined();
  });

  it("lists the full tool set via tools/list", async () => {
    const server = open();

    const response = await server.call("tools/list");
    const tools = response.result!.tools;
    // The order and the names themselves are pinned in tools.test.ts; this
    // proves the server advertises exactly the registry.
    expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t: { name: string }) => t.name));
  });

  it("tools/call for promote_to_worktree with no hook socket configured returns a declined, non-error result", async () => {
    const server = open();
    const response = await server.call("tools/call", {
      name: "promote_to_worktree",
      arguments: { summary: "start work" },
    });
    const result = response.result!;
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain("Declined");
  });

  it("use_device screenshot yields an image block plus a scale text block (issue #2884)", async () => {
    const control = await controlSocket(["device.action"]);
    const server = open({ MULLION_SOCKET_PATH: control.sock, MULLION_HOOK_TOKEN: "t" });
    const reply = server.call("tools/call", {
      name: "use_device",
      arguments: { deviceId: "3", action: "screenshot" },
    });
    const request = await control.nextHeld();
    request.answer({
      screenshot: "/9j/AAA=",
      mimeType: "image/jpeg",
      width: 672,
      height: 1496,
      nativeWidth: 1344,
      nativeHeight: 2992,
    });
    const response = await reply;
    const result = response.result!;
    expect(result.isError).toBe(false);
    expect(result.content[0]).toEqual({
      type: "image",
      mimeType: "image/jpeg",
      data: "/9j/AAA=",
    });
    expect(result.content[1].text).toContain("672x1496 of native 1344x2992");
    expect(result.content[1].text).toContain("multiply image coordinates by 2");
    expect(request.body).toMatchObject({ action: "screenshot", maxWidth: 720 });
  });

  it("browser_action screenshot yields an image block, not a base64 text blob (issue #2899)", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-browser-shot-"));
    const sock = path.join(dir, "h.sock");
    const requests: Array<Record<string, unknown>> = [];
    const srv = net.createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d.toString();
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (msg.kind !== "browser_action") continue;
          requests.push(msg);
          c.write(
            `${JSON.stringify({
              ok: true,
              url: "http://localhost:5173/",
              title: "App",
              screenshot: png,
              snapshot: [{ ref: "e1", role: "button", name: "Save" }],
            })}\n`,
          );
        }
      });
    });
    await new Promise<void>((r) => srv.listen(sock, r));
    try {
      const server = open({ MULLION_HOOK_SOCKET: sock, MULLION_HOOK_TOKEN: "t" });
      const response = await server.call("tools/call", {
        name: "browser_action",
        arguments: { action: "screenshot" },
      });
      const result = response.result!;
      expect(result.isError).toBe(false);
      expect(result.content[0]).toEqual({ type: "image", mimeType: "image/png", data: png });
      expect(result.content[1].text).toContain("1x1 CSS pixels");
      expect(result.content[1].text).toContain("e1");
      expect(result.content[1].text).not.toContain(png);
      expect(requests[0]).toMatchObject({ kind: "browser_action", action: "screenshot" });
    } finally {
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tools/call for an unknown tool returns isError: true, not a protocol error", async () => {
    const server = open();
    const response = await server.call("tools/call", { name: "no_such_tool", arguments: {} });
    const result = response.result!;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("no_such_tool");
  });

  it("responds with a JSON-RPC 'Method not found' error for an unsupported method", async () => {
    const server = open();

    const response = await server.call("resources/list");
    expect(response.error).toMatchObject({ code: -32601 });
  });

  it("does not answer a client's response to a server request as an unknown method", async () => {
    const { child: proc, reader } = open();
    const stdout: string[] = [];
    proc.stdout.on("data", (chunk: Buffer) => stdout.push(chunk.toString("utf8")));
    // A response (id, no method) to a request this server never sent.
    send(proc, { jsonrpc: "2.0", id: 41, result: { action: "accept" } });
    send(proc, { jsonrpc: "2.0", id: 42, error: { code: -1, message: "x" } });
    // An id with neither a method nor a result/error is not a response: it
    // still gets an error reply.
    send(proc, { jsonrpc: "2.0", id: 43 });
    expect((await reader.waitForId(43)).error).toBeDefined();
    send(proc, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    await reader.waitForId(1);
    expect(stdoutMessages(stdout.join("")).map((message) => message.id)).toEqual([43, 1]);
  });

  it("describes the wait tools for the launching CLI (MULLION_MCP_HOST)", async () => {
    const server = open({ MULLION_MCP_HOST: "claude-code" });
    const tools = (await server.call("tools/list")).result!.tools;
    const wait = tools.find((t) => t.name === "wait_for_session")!;
    expect(wait.description).toContain("moves to the background");
    // Every listed description is a plain string.
    for (const t of tools) expect(typeof t.description).toBe("string");
  });

  it("notifications/cancelled aborts an in-flight wait: its socket closes and no reply is sent", async () => {
    // `sessions.wait` is held, never answered: only the cancel can end it.
    const control = await controlSocket(["sessions.wait"]);
    const { child: proc, reader } = open({
      MULLION_SOCKET_PATH: control.sock,
      MULLION_HOOK_TOKEN: "t",
    });
    send(proc, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "wait_for_session", arguments: { sessionId: "3", timeoutSeconds: 600 } },
    });
    const wait = await control.nextHeld();
    send(proc, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 7, reason: "user stopped it" },
    });
    await wait.closed;
    // The server is still serving, and never answered the cancelled call.
    send(proc, { jsonrpc: "2.0", id: 8, method: "tools/list" });
    await reader.waitForId(8);
    expect(reader.has(7)).toBe(false);
  });

  // MCP elicitation (src/mcp/confirm.mjs): the test is the MCP client here,
  // answering the server's own `elicitation/create` request on stdin; a fake
  // control socket records which ops actually ran.
  describe("confirming a destructive tool with the human (elicitation)", () => {
    async function runKill(answer: (params: Record<string, unknown>) => unknown) {
      const control = await controlSocket();
      const server = open({
        MULLION_SOCKET_PATH: control.sock,
        MULLION_HOOK_TOKEN: "t",
        MULLION_MCP_CONFIRM: "1",
      });
      const proc = server.child;
      // Answer the server's elicitation request the moment it appears.
      const asked: Array<Record<string, unknown>> = [];
      let pending = "";
      proc.stdout.on("data", (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        let idx;
        while ((idx = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, idx);
          pending = pending.slice(idx + 1);
          if (line.trim() === "") continue;
          const msg = JSON.parse(line);
          if (msg.method !== "elicitation/create") continue;
          asked.push(msg.params);
          send(proc, { jsonrpc: "2.0", id: msg.id, result: answer(msg.params) });
        }
      });
      await server.call("initialize", {
        ...INITIALIZE,
        capabilities: { elicitation: { form: {} } },
      });
      const response = (
        await server.call("tools/call", {
          name: "kill_child_session",
          arguments: { sessionId: "5" },
        })
      ).result!;
      return { response, ops: control.ops, asked };
    }

    it("kills the child once the human accepts, naming it in the question", async () => {
      const { response, ops, asked } = await runKill(() => ({
        action: "accept",
        content: { confirm: true },
      }));
      expect(response.isError).toBe(false);
      expect(ops).toEqual(["sessions.get", "sessions.kill"]);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        mode: "form",
        requestedSchema: { type: "object", required: ["confirm"] },
      });
      expect(asked[0].message).toContain('child session 5 "worker" (active)');
    });

    it("does not kill when the human declines", async () => {
      const { response, ops } = await runKill(() => ({ action: "decline" }));
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain("The human declined killing session 5");
      expect(ops).not.toContain("sessions.kill");
    });

    it("does not kill when the dialog is cancelled", async () => {
      const { response, ops } = await runKill(() => ({ action: "cancel" }));
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain("do not retry it");
      expect(ops).not.toContain("sessions.kill");
    });
  });

  it("ignores a malformed (non-JSON) line without crashing, and keeps responding to later requests", async () => {
    const server = open();
    server.child.stdin.write("not json at all\n");
    const response = await server.call("tools/list");
    expect(response.result).toBeDefined();
  });

  // Issue #1783 — Mullion's mcode PLUGIN declares this MCP server, so the
  // USER'S OWN personal mcode (not spawned by Mullion) starts it too, with no
  // session credentials in its environment. That must not break their
  // session: the server keeps serving, and every tool reports that it cannot
  // reach a Mullion session.
  it("stays alive and serving when it has no session credentials at all", async () => {
    // open() spawns through spawnServer(), which strips every credential
    // var, so this IS the fully credential-less case a personal mcode
    // produces.
    const server = open();

    // A tool call with no credentials comes back as a clean, tool-level
    // error — not a crash and not a protocol error.
    const first = await server.call("tools/call", { name: "list_sessions", arguments: {} });
    expect(first.result).toBeDefined();
    expect(first.result!.isError).toBe(true);

    // ...and the server is still there afterwards, so the agent's session is
    // not left with a dead MCP server.
    const second = await server.call("tools/list");
    expect(second.result).toBeDefined();
  });
});

// Issue #3640 — the server speaks MCP 2026-07-28 next to 2025-11-25, from one
// stdio process, and picks the era from the opening exchange (protocol.mjs;
// the decision and transcripts are in docs/mcp-protocol.md). These tests spawn
// the real server.mjs, as the issue #271 block above does for the legacy era.

const MODERN = "2026-07-28";
const META_KEY = "io.modelcontextprotocol";
const FORM_CLIENT = { elicitation: { form: {} } };

/** The `_meta` envelope a modern client puts on every request. */
function meta(capabilities: object = {}) {
  return {
    [`${META_KEY}/protocolVersion`]: MODERN,
    [`${META_KEY}/clientInfo`]: { name: "t", version: "1" },
    [`${META_KEY}/clientCapabilities`]: capabilities,
  };
}

describe("mcp/server.mjs, MCP 2026-07-28 (issue #3640)", () => {
  describe("server/discover", () => {
    it("answers with the version, capabilities, identity and caching hints", async () => {
      const server = open();
      const reply = await server.call("server/discover", { _meta: meta() });
      expect(reply.result).toMatchObject({
        resultType: "complete",
        supportedVersions: [MODERN],
        capabilities: { tools: {}, extensions: { [`${META_KEY}/tasks`]: {} } },
        ttlMs: 0,
        cacheScope: "private",
        _meta: { [`${META_KEY}/serverInfo`]: { name: "mullion" } },
      });
    });

    it("carries the browser instructions when the feature is on", async () => {
      const server = open({ MULLION_BROWSER_ENABLED: "1" });
      const reply = await server.call("server/discover", { _meta: meta() });
      expect(reply.result?.instructions).toEqual(expect.stringContaining("use_browser"));
    });

    it("rejects a version it does not serve with -32022 and the supported list", async () => {
      const server = open();
      const reply = await server.call("server/discover", {
        _meta: { ...meta(), [`${META_KEY}/protocolVersion`]: "2099-01-01" },
      });
      expect(reply.error).toMatchObject({
        code: -32022,
        data: { supported: [MODERN], requested: "2099-01-01" },
      });
    });
  });

  describe("opening exchanges", () => {
    it("serves a client that probes, then falls back to initialize, as legacy", async () => {
      const server = open();
      expect((await server.call("server/discover", { _meta: meta() })).result).toBeDefined();
      const init = await server.call("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex", version: "1" },
      });
      // Codex asks for 2025-06-18, and gets what it asked for.
      expect(init.result).toMatchObject({ protocolVersion: "2025-06-18" });
      const list = await server.call("tools/list");
      expect(list.result?.tools).toBeInstanceOf(Array);
      // A legacy result is not dressed for the modern era.
      expect(list.result).not.toHaveProperty("resultType");
    });

    it("answers a late initialize on a modern connection with -32022", async () => {
      const server = open();
      expect((await server.call("tools/list", { _meta: meta() })).result).toBeDefined();
      const reply = await server.call("initialize", { protocolVersion: "2025-11-25" });
      expect(reply.error).toMatchObject({
        code: -32022,
        data: { supported: [MODERN], requested: "2025-11-25" },
      });
    });

    it("answers initialize with the newest legacy version when the client asks for another", async () => {
      const server = open();
      const reply = await server.call("initialize", { protocolVersion: "2024-11-05" });
      expect(reply.result).toMatchObject({ protocolVersion: "2025-11-25" });
    });

    it("ignores a removed notification on a modern connection (agy sends one)", async () => {
      const server = open();
      await server.call("server/discover", { _meta: meta() });
      server.notify("notifications/roots/list_changed");
      server.notify("notifications/initialized");
      const reply = await server.call("tools/list", { _meta: meta() });
      expect(reply.result?.tools).toBeInstanceOf(Array);
    });

    it("lets a notification pin nothing: initialize still works after one", async () => {
      const server = open();
      server.notify("notifications/cancelled", { requestId: 99 });
      const reply = await server.call("initialize", { protocolVersion: "2025-11-25" });
      expect(reply.result).toMatchObject({ protocolVersion: "2025-11-25" });
    });
  });

  describe("modern results", () => {
    it("stamps tools/list with resultType and caching hints (opencode needs them)", async () => {
      const server = open();
      const reply = await server.call("tools/list", { _meta: meta() });
      expect(reply.result).toMatchObject({
        resultType: "complete",
        ttlMs: 0,
        cacheScope: "private",
        _meta: { [`${META_KEY}/serverInfo`]: { name: "mullion" } },
      });
      expect(reply.result?.tools.length).toBeGreaterThan(5);
    });

    it("stamps every tools/call result, errors included", async () => {
      const server = open();
      const unknown = await server.call("tools/call", {
        name: "no_such_tool",
        arguments: {},
        _meta: meta(),
      });
      expect(unknown.result).toMatchObject({ isError: true, resultType: "complete" });
      // No session credentials: the tool fails cleanly, and is still stamped.
      const failed = await server.call("tools/call", {
        name: "list_sessions",
        arguments: {},
        _meta: meta(),
      });
      expect(failed.result).toMatchObject({ isError: true, resultType: "complete" });
      expect(failed.result?._meta).toHaveProperty(`${META_KEY}/serverInfo`);
    });

    it("rejects a request with no claim once the connection is modern", async () => {
      const server = open();
      await server.call("tools/list", { _meta: meta() });
      const reply = await server.call("tools/list");
      expect(reply.error).toMatchObject({ code: -32602 });
    });

    it("keeps unknown methods a -32601", async () => {
      const server = open();
      const reply = await server.call("resources/list", { _meta: meta() });
      expect(reply.error).toMatchObject({ code: -32601 });
    });
  });

  describe("with MULLION_MCP_PROTOCOL=legacy", () => {
    it("does not know server/discover, so a probing client falls back", async () => {
      const server = open({ MULLION_MCP_PROTOCOL: "legacy" });
      const probe = await server.call("server/discover", { _meta: meta() });
      expect(probe.error).toMatchObject({ code: -32601 });
      const init = await server.call("initialize", { protocolVersion: "2025-11-25" });
      expect(init.result).toMatchObject({ protocolVersion: "2025-11-25" });
    });

    it("refuses a modern request instead of serving it unstamped", async () => {
      const server = open({ MULLION_MCP_PROTOCOL: "legacy" });
      const reply = await server.call("tools/list", { _meta: meta() });
      expect(reply.error).toMatchObject({ code: -32022 });
    });
  });

  // The modern way to ask the human (confirm.mjs): the tool call ends with an
  // `input_required` result, the client retries it with the answer, and the
  // server never writes a request to stdout.
  describe("confirming a destructive tool (input_required)", () => {
    const killParams = (
      extra: Record<string, unknown> = {},
      capabilities: object = FORM_CLIENT,
    ) => ({
      name: "kill_child_session",
      arguments: { sessionId: "5" },
      _meta: meta(capabilities),
      ...extra,
    });
    const yes = { action: "accept", content: { confirm: true } };

    async function withControlSocket(
      run: (server: ReturnType<typeof open>, ops: string[], stdout: () => string) => Promise<void>,
    ) {
      const control = await controlSocket();
      const server = open({
        MULLION_SOCKET_PATH: control.sock,
        MULLION_HOOK_TOKEN: "t",
        MULLION_MCP_CONFIRM: "1",
      });
      let out = "";
      child!.stdout.on("data", (d: Buffer) => (out += d.toString()));
      await run(server, control.ops, () => out);
    }

    it("asks first, and kills only after the retry carries a yes", async () => {
      await withControlSocket(async (server, ops, stdout) => {
        const first = await server.call("tools/call", killParams());
        expect(first.result).toMatchObject({ resultType: "input_required" });
        expect(first.result).not.toHaveProperty("ttlMs");
        const asked = first.result?.inputRequests.confirm;
        expect(asked?.method).toBe("elicitation/create");
        expect(asked?.params).toMatchObject({
          mode: "form",
          requestedSchema: { type: "object", required: ["confirm"] },
        });
        expect(asked?.params.message).toContain('child session 5 "worker" (active)');
        // Asking did nothing to the child, and wrote no request to stdout.
        expect(ops).toEqual(["sessions.get"]);
        const requests = stdoutMessages(stdout()).filter(
          (message) => message.method !== undefined && message.id !== undefined,
        );
        expect(requests).toEqual([]);

        const retry = await server.call(
          "tools/call",
          killParams({
            inputResponses: { confirm: yes },
            requestState: first.result?.requestState,
          }),
        );
        expect(retry.result).toMatchObject({ resultType: "complete", isError: false });
        expect(ops).toContain("sessions.kill");
      });
    });

    it.each([
      ["a decline", { action: "decline" }],
      ["a cancel", { action: "cancel" }],
    ])("does not kill after %s", async (_label, answer) => {
      await withControlSocket(async (server, ops) => {
        const first = await server.call("tools/call", killParams());
        const retry = await server.call(
          "tools/call",
          killParams({
            inputResponses: { confirm: answer },
            requestState: first.result?.requestState,
          }),
        );
        expect(retry.result).toMatchObject({ isError: true, resultType: "complete" });
        expect(retry.result?.content[0].text).toContain("The human declined killing session 5");
        expect(ops).not.toContain("sessions.kill");
      });
    });

    it("asks again rather than killing on an answer with a missing or forged state", async () => {
      await withControlSocket(async (server, ops) => {
        for (const requestState of [undefined, "1.forged"]) {
          const reply = await server.call(
            "tools/call",
            killParams({ inputResponses: { confirm: yes }, requestState }),
          );
          expect(reply.result).toMatchObject({ resultType: "input_required" });
        }
        expect(ops).not.toContain("sessions.kill");
      });
    });

    it("does not let a replayed retry kill again without asking", async () => {
      await withControlSocket(async (server, ops) => {
        const first = await server.call("tools/call", killParams());
        const answered = killParams({
          inputResponses: { confirm: yes },
          requestState: first.result?.requestState,
        });
        expect((await server.call("tools/call", answered)).result?.isError).toBe(false);
        const replay = await server.call("tools/call", answered);
        expect(replay.result).toMatchObject({ resultType: "input_required" });
        expect(ops.filter((op) => op === "sessions.kill")).toHaveLength(1);
      });
    });

    it("does not let an answer to one call kill a different child", async () => {
      await withControlSocket(async (server, ops) => {
        const first = await server.call("tools/call", killParams());
        const other = await server.call(
          "tools/call",
          killParams({
            arguments: { sessionId: "6" },
            inputResponses: { confirm: yes },
            requestState: first.result?.requestState,
          }),
        );
        expect(other.result).toMatchObject({ resultType: "input_required" });
        expect(ops).not.toContain("sessions.kill");
      });
    });

    it("does not ask a client that did not declare form elicitation", async () => {
      await withControlSocket(async (server, ops) => {
        const reply = await server.call("tools/call", killParams({}, {}));
        expect(reply.result).toMatchObject({ resultType: "complete", isError: false });
        expect(ops).toEqual(["sessions.kill"]);
      });
    });
  });
});

// The SDK's own client as a second, independent implementation of the wire
// protocol (docs/mcp-protocol.md: a devDependency only, never shipped).
describe("mcp/server.mjs, the tasks extension (issue #3641)", () => {
  let control: Awaited<ReturnType<typeof fakeControlSocket>> | null = null;

  type TaskReply = {
    id: number;
    result?: {
      resultType?: string;
      taskId: string;
      status?: string;
      isError?: boolean;
      content: Array<{ text: string }>;
      result?: { resultType?: string; isError?: boolean; content: Array<{ text: string }> };
    };
    error?: { code: number; message: string };
  };

  const TASKS = { extensions: { [`${META_KEY}/tasks`]: {} } };

  async function open(hold: string[] = ["sessions.wait"]) {
    control = await controlSocket(hold);
    const server = openServer<TaskReply>({
      MULLION_SOCKET_PATH: control.sock,
      MULLION_HOOK_TOKEN: "t",
      MULLION_MCP_HOST: "claude-code",
    });
    child = server.child;
    return server;
  }

  const waitCall = (capabilities: object = TASKS) => ({
    name: "wait_for_session",
    arguments: { sessionId: "5", afterSeq: 7 },
    _meta: meta(capabilities),
  });

  it("hands out a task for a long wait, and completes it from the one held wait", async () => {
    const server = await open();
    const created = await server.call("tools/call", waitCall());
    expect(created.result).toMatchObject({
      resultType: "task",
      status: "working",
      pollIntervalMs: 10_000,
      ttlMs: null,
    });
    expect(CreateTaskResultV2Schema.safeParse(created.result).success).toBe(true);
    const taskId = created.result!.taskId;
    // Claude Code refuses a longer id as a malformed handle.
    expect(taskId.length).toBeLessThanOrEqual(128);
    const wait = await control!.nextHeld();
    // The task's whole default (Claude Code's 900 s), not a per-poll slice.
    expect(wait.body).toMatchObject({ sessionId: "5", afterSeq: 7, timeoutMs: 900_000 });

    const working = await server.call("tasks/get", { taskId, _meta: meta(TASKS) });
    expect(working.result).toMatchObject({ resultType: "complete", status: "working", taskId });
    expect(GetTaskResultV2Schema.safeParse(working.result).success).toBe(true);

    wait.answer({ status: "finished", severity: "done", timedOut: false });
    const done = await server.call("tasks/get", { taskId, _meta: meta(TASKS) });
    expect(done.result).toMatchObject({
      status: "completed",
      result: { resultType: "complete", isError: false },
    });
    expect(JSON.parse(done.result!.result!.content[0].text)).toMatchObject({ status: "finished" });
    expect(GetTaskResultV2Schema.safeParse(done.result).success).toBe(true);
    // Polling never started another backend wait.
    expect(control!.ops.filter((op) => op === "sessions.wait")).toHaveLength(1);
  }, 20_000);

  it("cancels the waiting only: the held connection closes, nothing is killed", async () => {
    const server = await open();
    const created = await server.call("tools/call", waitCall());
    const taskId = created.result!.taskId;
    const wait = await control!.nextHeld();
    const cancelled = await server.call("tasks/cancel", { taskId, _meta: meta(TASKS) });
    expect(cancelled.result).toMatchObject({ resultType: "complete" });
    expect(CancelTaskResultV2Schema.safeParse(cancelled.result).success).toBe(true);
    await wait.closed;
    expect(control!.ops).toEqual(["sessions.wait"]);
    const after = await server.call("tasks/get", { taskId, _meta: meta(TASKS) });
    expect(after.result).toMatchObject({ status: "cancelled" });
  });

  it("answers directly, with no task, when the wait settles at once", async () => {
    const server = await open([]);
    const reply = await server.call("tools/call", waitCall());
    expect(reply.result).toMatchObject({ resultType: "complete", isError: false });
    expect(reply.result).not.toHaveProperty("taskId");
  });

  it("keeps the blocking wait for a client that does not declare tasks", async () => {
    const server = await open();
    const reply = server.call("tools/call", waitCall({}));
    const wait = await control!.nextHeld();
    wait.answer({ status: "finished", timedOut: false });
    expect((await reply).result).toMatchObject({ resultType: "complete", isError: false });
  });

  it("refuses a task id it cannot read with -32602", async () => {
    const server = await open();
    const reply = await server.call("tasks/get", { taskId: "mt1.garbled", _meta: meta(TASKS) });
    expect(reply.error).toMatchObject({ code: -32602 });
  });

  it("does not know tasks/* on the legacy era", async () => {
    const server = await open();
    await server.call("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    const reply = await server.call("tasks/get", { taskId: "mt1.x" });
    expect(reply.error).toMatchObject({ code: -32601 });
  });
});

describe("mcp/server.mjs against the SDK client (issue #3640)", () => {
  const clients: Client[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  });

  async function connect(
    versionNegotiation: VersionNegotiationOptions | undefined,
    env: NodeJS.ProcessEnv = {},
    answer?: (message: string) => "accept" | "decline",
  ) {
    const client = new Client(
      { name: "sdk-test", version: "1.0.0" },
      {
        capabilities: answer ? { elicitation: { form: {} } } : {},
        versionNegotiation,
      },
    );
    const asked: string[] = [];
    if (answer) {
      client.setRequestHandler("elicitation/create", async (request) => {
        const message = (request.params as { message: string }).message;
        asked.push(message);
        return answer(message) === "accept"
          ? { action: "accept", content: { confirm: true } }
          : { action: "decline" };
      });
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env: Object.fromEntries(
        Object.entries(serverEnv(env)).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      stderr: "ignore",
    });
    clients.push(client);
    await client.connect(transport);
    return { client, asked };
  }

  it("negotiates the modern era in auto mode, and lists the tools", async () => {
    const { client } = await connect({ mode: "auto" });
    expect(client.getNegotiatedProtocolVersion()).toBe(MODERN);
    expect(client.getServerVersion()?.name).toBe("mullion");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("kill_child_session");
  });

  it("falls back to the 2025 handshake when the modern era is turned off", async () => {
    const { client } = await connect({ mode: "auto" }, { MULLION_MCP_PROTOCOL: "legacy" });
    expect(client.getNegotiatedProtocolVersion()).not.toBe(MODERN);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(5);
  });

  it("serves a client that never probes, as before", async () => {
    const { client } = await connect(undefined);
    expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(5);
  });

  it("answers the confirmation the client's elicitation handler gives, on the modern era", async () => {
    const control = await controlSocket();
    const env = {
      MULLION_SOCKET_PATH: control.sock,
      MULLION_HOOK_TOKEN: "t",
      MULLION_MCP_CONFIRM: "1",
    };
    const yes = await connect({ mode: "auto" }, env, () => "accept");
    expect(yes.client.getNegotiatedProtocolVersion()).toBe(MODERN);
    await yes.client.callTool({ name: "kill_child_session", arguments: { sessionId: "5" } });
    expect(yes.asked).toHaveLength(1);
    expect(control.ops).toContain("sessions.kill");

    control.ops.length = 0;
    const no = await connect({ mode: "auto" }, env, () => "decline");
    const result = await no.client.callTool({
      name: "kill_child_session",
      arguments: { sessionId: "5" },
    });
    expect(no.asked).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(control.ops).not.toContain("sessions.kill");
  });
});
