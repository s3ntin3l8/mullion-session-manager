import { describe, it, expect, afterEach } from "vitest";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Client, type VersionNegotiationOptions } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  CancelTaskResultV2Schema,
  CreateTaskResultV2Schema,
  GetTaskResultV2Schema,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import {
  ResponseReader,
  SERVER_PATH,
  fakeControlSocket,
  send,
  serverEnv,
  spawnServer,
} from "../helpers/mcp-server-process.js";

// Issue #3640 — the server speaks MCP 2026-07-28 next to 2025-11-25, from one
// stdio process, and picks the era from the opening exchange (protocol.mjs;
// the decision and transcripts are in docs/mcp-protocol.md). These tests spawn
// the real server.mjs, as server.test.ts does for the legacy era.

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

/** A reply as these tests read it: every field a test touches is declared, and
 * the ones only some results carry are typed as present for brevity. */
type Reply = {
  id: number;
  result?: {
    resultType?: string;
    isError?: boolean;
    instructions?: string;
    tools: Array<{ name: string }>;
    content: Array<{ text: string }>;
    inputRequests: Record<string, { method: string; params: { message: string } }>;
    requestState?: string;
    _meta?: Record<string, unknown>;
  };
  error?: { code: number; message: string; data?: unknown };
};

describe("mcp/server.mjs, MCP 2026-07-28 (issue #3640)", () => {
  let child: ChildProcessWithoutNullStreams | null = null;
  afterEach(() => {
    child?.kill();
    child = null;
  });

  function open(env: NodeJS.ProcessEnv = {}) {
    child = spawnServer(env);
    const reader = new ResponseReader(child);
    const proc = child;
    let nextId = 1;
    return {
      /** Sends a request and waits for its reply. */
      async call(method: string, params?: unknown): Promise<Reply> {
        const id = nextId++;
        send(proc, { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
        return (await reader.waitForId(id)) as Reply;
      },
      notify(method: string, params: unknown = {}) {
        send(proc, { jsonrpc: "2.0", method, params });
      },
    };
  }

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
      const control = await fakeControlSocket();
      try {
        const server = open({
          MULLION_SOCKET_PATH: control.sock,
          MULLION_HOOK_TOKEN: "t",
          MULLION_MCP_CONFIRM: "1",
        });
        let out = "";
        child!.stdout.on("data", (d: Buffer) => (out += d.toString()));
        await run(server, control.ops, () => out);
      } finally {
        control.close();
      }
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
        const requests = stdout()
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line))
          .filter((message) => message.method !== undefined && message.id !== undefined);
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
  let child: ChildProcessWithoutNullStreams | null = null;
  let control: Awaited<ReturnType<typeof fakeControlSocket>> | null = null;
  afterEach(() => {
    child?.kill();
    child = null;
    control?.close();
    control = null;
  });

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
    control = await fakeControlSocket(hold);
    child = spawnServer({
      MULLION_SOCKET_PATH: control.sock,
      MULLION_HOOK_TOKEN: "t",
      MULLION_MCP_HOST: "claude-code",
    });
    const reader = new ResponseReader(child);
    const proc = child;
    let nextId = 1;
    return {
      async call(method: string, params?: unknown): Promise<TaskReply> {
        const id = nextId++;
        send(proc, { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
        return (await reader.waitForId(id)) as TaskReply;
      },
    };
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
    await client.connect(transport);
    return { client, asked };
  }

  it("negotiates the modern era in auto mode, and lists the tools", async () => {
    const { client } = await connect({ mode: "auto" });
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(MODERN);
      expect(client.getServerVersion()?.name).toBe("mullion");
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("kill_child_session");
    } finally {
      await client.close();
    }
  });

  it("falls back to the 2025 handshake when the modern era is turned off", async () => {
    const { client } = await connect({ mode: "auto" }, { MULLION_MCP_PROTOCOL: "legacy" });
    try {
      expect(client.getNegotiatedProtocolVersion()).not.toBe(MODERN);
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(5);
    } finally {
      await client.close();
    }
  });

  it("serves a client that never probes, as before", async () => {
    const { client } = await connect(undefined);
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(5);
    } finally {
      await client.close();
    }
  });

  it("answers the confirmation the client's elicitation handler gives, on the modern era", async () => {
    const control = await fakeControlSocket();
    const env = {
      MULLION_SOCKET_PATH: control.sock,
      MULLION_HOOK_TOKEN: "t",
      MULLION_MCP_CONFIRM: "1",
    };
    try {
      const yes = await connect({ mode: "auto" }, env, () => "accept");
      try {
        expect(yes.client.getNegotiatedProtocolVersion()).toBe(MODERN);
        await yes.client.callTool({ name: "kill_child_session", arguments: { sessionId: "5" } });
        expect(yes.asked).toHaveLength(1);
        expect(control.ops).toContain("sessions.kill");
      } finally {
        await yes.client.close();
      }

      control.ops.length = 0;
      const no = await connect({ mode: "auto" }, env, () => "decline");
      try {
        const result = await no.client.callTool({
          name: "kill_child_session",
          arguments: { sessionId: "5" },
        });
        expect(no.asked).toHaveLength(1);
        expect(result.isError).toBe(true);
        expect(control.ops).not.toContain("sessions.kill");
      } finally {
        await no.client.close();
      }
    } finally {
      control.close();
    }
  });
});
