import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

const SERVER_PATH = fileURLToPath(new URL("../../src/mcp/server.mjs", import.meta.url));

function send(child: ChildProcessWithoutNullStreams, message: unknown) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

/** Reads newline-delimited JSON-RPC responses off stdout, resolving each
 * `waitForId` promise as its id arrives. */
class ResponseReader {
  private buffer = "";
  private byId = new Map<number, unknown>();
  private waiters = new Map<number, (value: unknown) => void>();

  constructor(child: ChildProcessWithoutNullStreams) {
    child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        idx = this.buffer.indexOf("\n");
        if (line.trim() === "") continue;
        const parsed = JSON.parse(line);
        if (typeof parsed.id === "number") {
          const waiter = this.waiters.get(parsed.id);
          if (waiter) {
            waiter(parsed);
            this.waiters.delete(parsed.id);
          } else {
            this.byId.set(parsed.id, parsed);
          }
        }
      }
    });
  }

  /** Whether a response for `id` has arrived and not been taken yet. */
  has(id: number): boolean {
    return this.byId.has(id);
  }

  waitForId(id: number): Promise<{
    jsonrpc: string;
    id: number;
    result?: unknown;
    error?: { code: number; message: string };
  }> {
    if (this.byId.has(id)) {
      const value = this.byId.get(id);
      this.byId.delete(id);
      return Promise.resolve(value as never);
    }
    return new Promise((resolve) => this.waiters.set(id, resolve as never));
  }
}

/**
 * Spawns the real server.mjs. Always strips MULLION_HOOK_SOCKET/
 * MULLION_HOOK_TOKEN from the inherited environment first — this test
 * process itself may be running inside a real Mullion session (with its
 * own real hook socket set), and an empty-string override (rather than a
 * true deletion) still satisfies MullionClient.isConfigured()'s
 * `typeof === "string"` check, causing a real `net.createConnection("")`
 * attempt instead of the clean "not configured" no-op path these tests
 * need. `env` supplies genuine overrides on top of that clean base.
 */
function spawnServer(env: NodeJS.ProcessEnv = {}): ChildProcessWithoutNullStreams {
  const base = { ...process.env };
  // No session credentials: the server must still start and serve, and report
  // that it cannot reach a Mullion session (issue #1783 — the user's own
  // personal mcode loads Mullion's plugin, so this IS the state it runs in).
  delete base.MULLION_HOOK_SOCKET;
  delete base.MULLION_HOOK_TOKEN;
  delete base.MULLION_SOCKET_PATH;
  return spawn(process.execPath, [SERVER_PATH], {
    // Fail fast: the default 30 s connect retry (#2271) would outlast the test.
    env: { ...base, MULLION_CONNECT_RETRY_MS: "0", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

describe("mcp/server.mjs (issue #271)", () => {
  let child: ChildProcessWithoutNullStreams | null = null;

  afterEach(() => {
    child?.kill();
    child = null;
  });

  it("responds to initialize with protocolVersion, tools capability, and serverInfo", async () => {
    child = spawnServer();
    const reader = new ResponseReader(child);
    send(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });

    const response = await reader.waitForId(1);
    expect(response.result).toMatchObject({
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "mullion" },
    });
  });

  it("omits instructions unless MULLION_BROWSER_ENABLED=1 (browser feature on)", async () => {
    child = spawnServer({ MULLION_BROWSER_ENABLED: "" });
    const reader = new ResponseReader(child);
    send(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });

    const response = await reader.waitForId(1);
    expect(response.result).not.toHaveProperty("instructions");
  });

  it("returns short instructions that route project browser work to use_browser", async () => {
    child = spawnServer({ MULLION_BROWSER_ENABLED: "1" });
    const reader = new ResponseReader(child);
    send(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });

    const { instructions } = (await reader.waitForId(1)).result as { instructions: string };
    expect(instructions).toContain("use_browser");
    // These ride in context every turn — guard against quiet growth.
    expect(instructions.length).toBeLessThan(800);
  });

  it("sends no response to notifications/initialized (a notification, no id)", async () => {
    child = spawnServer();
    const reader = new ResponseReader(child);
    send(child, { jsonrpc: "2.0", method: "notifications/initialized" });
    // Confirm the server is still alive/responsive afterward instead — a
    // hung or crashed process would fail this follow-up call.
    send(child, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const response = await reader.waitForId(2);
    expect(response.result).toBeDefined();
  });

  it("lists the full tool set via tools/list", async () => {
    child = spawnServer();
    const reader = new ResponseReader(child);
    send(child, { jsonrpc: "2.0", id: 1, method: "tools/list" });

    const response = await reader.waitForId(1);
    const tools = (response.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "promote_to_worktree",
      "report_status",
      "use_browser",
      "browser_action",
      "list_devices",
      "use_device",
      "device_action",
      "start_device",
      "stop_device",
      "delete_device",
      "list_sessions",
      "start_dock_session",
      "list_dock_controls",
      "get_dock_logs",
      "wait_for_dock_output",
      "switch_dock_branch",
      "spawn_child_session",
      "list_spawn_targets",
      "list_child_sessions",
      "wait_for_session",
      "wait_for_output",
      "prompt_session",
      "message_session",
      "get_message_status",
      "kill_child_session",
      "stop_dock_session",
      "get_dock_config",
      "set_dock_config",
      "get_setup_recipe",
      "set_setup_recipe",
      "get_scrollback",
      "get_session_transcript",
      "push_task_branch",
      "list_tasks",
      "get_task",
      "retry_task",
      "start_task",
      "close_task",
      "archive_task",
      "request_review",
      "review_status",
      "wait_for_review",
      "stop_review",
      "request_triage",
      "triage_status",
      "list_projects",
      "list_actions",
      "create_preview",
      "delete_preview",
      "list_previews",
      "get_project_tooling",
      "set_project_tooling",
    ]);
  });

  it("tools/call for promote_to_worktree with no hook socket configured returns a declined, non-error result", async () => {
    child = spawnServer();
    const reader = new ResponseReader(child);
    send(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "promote_to_worktree", arguments: { summary: "start work" } },
    });

    const response = await reader.waitForId(1);
    const result = response.result as {
      content: Array<{ type: string; text: string }>;
      isError: boolean;
    };
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain("Declined");
  });

  it("use_device screenshot yields an image block plus a scale text block (issue #2884)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-shot-"));
    const sock = path.join(dir, "c.sock");
    const requests: Array<{ op: string; body: Record<string, unknown> }> = [];
    const srv = net.createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d.toString();
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (msg.op !== "device.action") continue;
          requests.push(msg);
          c.write(
            `${JSON.stringify({
              id: msg.id,
              ok: true,
              status: 200,
              result: {
                screenshot: "/9j/AAA=",
                mimeType: "image/jpeg",
                width: 672,
                height: 1496,
                nativeWidth: 1344,
                nativeHeight: 2992,
              },
            })}\n`,
          );
        }
      });
    });
    await new Promise<void>((r) => srv.listen(sock, r));
    try {
      child = spawnServer({ MULLION_SOCKET_PATH: sock, MULLION_HOOK_TOKEN: "t" });
      const reader = new ResponseReader(child);
      send(child, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "use_device", arguments: { deviceId: "3", action: "screenshot" } },
      });
      const response = await reader.waitForId(1);
      const result = response.result as {
        content: Array<{ type: string; mimeType?: string; data?: string; text?: string }>;
        isError: boolean;
      };
      expect(result.isError).toBe(false);
      expect(result.content[0]).toEqual({
        type: "image",
        mimeType: "image/jpeg",
        data: "/9j/AAA=",
      });
      expect(result.content[1].text).toContain("672x1496 of native 1344x2992");
      expect(result.content[1].text).toContain("multiply image coordinates by 2");
      expect(requests[0].body).toMatchObject({ action: "screenshot", maxWidth: 720 });
    } finally {
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
      child = spawnServer({ MULLION_HOOK_SOCKET: sock, MULLION_HOOK_TOKEN: "t" });
      const reader = new ResponseReader(child);
      send(child, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "browser_action", arguments: { action: "screenshot" } },
      });
      const response = await reader.waitForId(1);
      const result = response.result as {
        content: Array<{ type: string; mimeType?: string; data?: string; text?: string }>;
        isError: boolean;
      };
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
    child = spawnServer();
    const reader = new ResponseReader(child);
    send(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "no_such_tool", arguments: {} },
    });

    const response = await reader.waitForId(1);
    const result = response.result as { content: Array<{ text: string }>; isError: boolean };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("no_such_tool");
  });

  it("responds with a JSON-RPC 'Method not found' error for an unsupported method", async () => {
    child = spawnServer();
    const reader = new ResponseReader(child);
    send(child, { jsonrpc: "2.0", id: 1, method: "resources/list" });

    const response = await reader.waitForId(1);
    expect(response.error).toMatchObject({ code: -32601 });
  });

  it("does not answer a client's response to a server request as an unknown method", async () => {
    child = spawnServer();
    const reader = new ResponseReader(child);
    const stdout: string[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk.toString("utf8")));
    // A response (id, no method) to a request this server never sent.
    send(child, { jsonrpc: "2.0", id: 41, result: { action: "accept" } });
    send(child, { jsonrpc: "2.0", id: 42, error: { code: -1, message: "x" } });
    // An id with neither a method nor a result/error is not a response: it
    // still gets an error reply.
    send(child, { jsonrpc: "2.0", id: 43 });
    expect((await reader.waitForId(43)).error).toBeDefined();
    send(child, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    await reader.waitForId(1);
    const ids = stdout
      .join("")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line).id);
    expect(ids).toEqual([43, 1]);
  });

  it("describes the wait tools for the launching CLI (MULLION_MCP_HOST)", async () => {
    child = spawnServer({ MULLION_MCP_HOST: "claude-code" });
    const reader = new ResponseReader(child);
    send(child, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (
      (await reader.waitForId(1)).result as { tools: Array<{ name: string; description: string }> }
    ).tools;
    const wait = tools.find((t) => t.name === "wait_for_session")!;
    expect(wait.description).toContain("moves to the background");
    // Every listed description is a plain string.
    for (const t of tools) expect(typeof t.description).toBe("string");
  });

  it("notifications/cancelled aborts an in-flight wait: its socket closes and no reply is sent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cancel-"));
    const sock = path.join(dir, "c.sock");
    let waitSeen!: () => void;
    const seen = new Promise<void>((r) => (waitSeen = r));
    let waitClosed!: () => void;
    const closed = new Promise<void>((r) => (waitClosed = r));
    const srv = net.createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d.toString();
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (msg.op !== "sessions.wait") continue;
          // Never answered: only the cancel can end this wait.
          c.on("close", () => waitClosed());
          waitSeen();
        }
      });
    });
    await new Promise<void>((r) => srv.listen(sock, r));
    try {
      child = spawnServer({ MULLION_SOCKET_PATH: sock, MULLION_HOOK_TOKEN: "t" });
      const reader = new ResponseReader(child);
      send(child, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "wait_for_session", arguments: { sessionId: "3", timeoutSeconds: 600 } },
      });
      await seen;
      send(child, {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 7, reason: "user stopped it" },
      });
      await closed;
      // The server is still serving, and never answered the cancelled call.
      send(child, { jsonrpc: "2.0", id: 8, method: "tools/list" });
      await reader.waitForId(8);
      expect(reader.has(7)).toBe(false);
    } finally {
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // MCP elicitation (src/mcp/confirm.mjs): the test is the MCP client here,
  // answering the server's own `elicitation/create` request on stdin; a fake
  // control socket records which ops actually ran.
  describe("confirming a destructive tool with the human (elicitation)", () => {
    async function runKill(answer: (params: Record<string, unknown>) => unknown) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-confirm-"));
      const sock = path.join(dir, "c.sock");
      const ops: string[] = [];
      const srv = net.createServer((c) => {
        let buf = "";
        c.on("data", (d) => {
          buf += d.toString();
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const msg = JSON.parse(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
            if (typeof msg.op !== "string") continue; // the handshake line
            ops.push(msg.op);
            const result =
              msg.op === "sessions.get"
                ? { id: 5, name: "worker", status: "active" }
                : { ok: true };
            c.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result })}\n`);
          }
        });
      });
      await new Promise<void>((r) => srv.listen(sock, r));
      try {
        child = spawnServer({
          MULLION_SOCKET_PATH: sock,
          MULLION_HOOK_TOKEN: "t",
          MULLION_MCP_CONFIRM: "1",
        });
        const reader = new ResponseReader(child);
        const proc = child;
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
        send(proc, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: { elicitation: { form: {} } },
            clientInfo: { name: "t", version: "1" },
          },
        });
        await reader.waitForId(1);
        send(proc, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "kill_child_session", arguments: { sessionId: "5" } },
        });
        const response = (await reader.waitForId(2)).result as {
          content: Array<{ text: string }>;
          isError: boolean;
        };
        return { response, ops, asked };
      } finally {
        srv.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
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
    child = spawnServer();
    const reader = new ResponseReader(child);
    child.stdin.write("not json at all\n");
    send(child, { jsonrpc: "2.0", id: 1, method: "tools/list" });

    const response = await reader.waitForId(1);
    expect(response.result).toBeDefined();
  });

  // Issue #1783 — Mullion's mcode PLUGIN declares this MCP server, so the
  // USER'S OWN personal mcode (not spawned by Mullion) starts it too, with no
  // session credentials in its environment. That must not break their
  // session: the server keeps serving, and every tool reports that it cannot
  // reach a Mullion session.
  it("stays alive and serving when it has no session credentials at all", async () => {
    // spawnServer() strips every credential var, so this IS the fully
    // credential-less case a personal mcode produces.
    child = spawnServer();
    const reader = new ResponseReader(child);

    // A tool call with no credentials comes back as a clean, tool-level
    // error — not a crash and not a protocol error.
    send(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_sessions", arguments: {} },
    });
    const first = await reader.waitForId(1);
    expect(first.result).toBeDefined();
    expect((first.result as { isError: boolean }).isError).toBe(true);

    // ...and the server is still there afterwards, so the agent's session is
    // not left with a dead MCP server.
    send(child, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const second = await reader.waitForId(2);
    expect(second.result).toBeDefined();
  });
});
