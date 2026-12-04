import { describe, it, expect, afterEach, beforeEach } from "vitest";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { createFakeCtx } from "./helpers/opencode-ctx.js";
import { MullionHookEmitter, promoteRequest, ev } from "./helpers/opencode-emitter.js";

// The requests the plugin holds open on Mullion's hook socket until Mullion
// answers: the promote request (promoteRequest) and the permission review
// gates (reviewGateRequest).
//
// Split out of opencode-plugin.test.ts (#3704); see its header for how the
// plugin is exercised in-process. The typed view of the plugin's helpers is
// helpers/opencode-emitter.ts.

describe("promoteRequest (issue #271)", () => {
  let dir: string;
  let server: net.Server | null = null;
  let openSockets: net.Socket[] = [];

  afterEach(async () => {
    for (const socket of openSockets) socket.destroy();
    openSockets = [];
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    delete process.env.MULLION_HOOK_SOCKET;
    delete process.env.MULLION_HOOK_TOKEN;
  });

  /** Creates a server that collects both incoming lines and then answers
   * with `reply`. Returns a promise for the incoming lines so the test can
   * verify the handshake and promote_request were sent correctly. */
  function acceptingServer(reply: object): Promise<string[]> {
    return new Promise((resolve) => {
      server = net.createServer((socket) => {
        openSockets.push(socket);
        let buffer = "";
        const lines: string[] = [];
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          let idx = buffer.indexOf("\n");
          while (idx !== -1) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            idx = buffer.indexOf("\n");
            lines.push(line);
            // Once both handshake + promote_request are received, reply
            if (lines.length === 2) {
              socket.write(`${JSON.stringify(reply)}\n`);
              resolve(lines);
            }
          }
        });
      });
    });
  }

  it("returns declined when MULLION_HOOK_SOCKET is not set", async () => {
    delete process.env.MULLION_HOOK_SOCKET;
    process.env.MULLION_HOOK_TOKEN = "tok";
    const result = await promoteRequest("test summary", "main");
    expect(result).toContain("Declined");
    expect(result).toContain("MULLION_HOOK_SOCKET");
    expect(result).not.toContain("MULLION_HOOK_TOKEN");
  });

  it("returns declined when MULLION_HOOK_TOKEN is not set", async () => {
    process.env.MULLION_HOOK_SOCKET = "/tmp/nonexistent.sock";
    delete process.env.MULLION_HOOK_TOKEN;
    const result = await promoteRequest("test summary", "main");
    expect(result).toContain("Declined");
    expect(result).toContain("MULLION_HOOK_TOKEN");
    expect(result).not.toContain("MULLION_HOOK_SOCKET");
  });

  it("returns an approval message on accepted decision", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "hooks.sock");
    const incomingPromise = acceptingServer({
      decision: "accepted",
      worktreePath: "/tmp/mullion-wt",
      newSessionId: 42,
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok-promote";

    const [result, incoming] = await Promise.all([
      promoteRequest("test summary", "main"),
      incomingPromise,
    ]);

    expect(JSON.parse(incoming[0])).toEqual({ token: "tok-promote" });
    expect(JSON.parse(incoming[1])).toEqual({
      kind: "promote_request",
      summary: "test summary",
      suggestedBaseRef: "main",
    });
    expect(result).toContain("Approved");
    expect(result).toContain("/tmp/mullion-wt");
    expect(result).toContain("session 42");
    expect(result).toContain("This session is ending");
  });

  it("returns an approval message when newSessionId is null", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "hooks.sock");
    const incomingPromise = acceptingServer({
      decision: "accepted",
      worktreePath: "/tmp/wt",
      newSessionId: null,
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok-promote";

    const [result] = await Promise.all([promoteRequest("test summary", "main"), incomingPromise]);

    expect(result).toContain("Approved");
    expect(result).not.toContain("session null");
  });

  it("returns declined message on declined decision", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "hooks.sock");
    const incomingPromise = acceptingServer({
      decision: "declined",
      reason: "not ready yet",
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok-promote";

    const [result] = await Promise.all([promoteRequest("test summary", "main"), incomingPromise]);

    expect(result).toContain("Declined");
    expect(result).toContain("not ready yet");
  });

  it("returns declined message on declined decision without reason", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "hooks.sock");
    const incomingPromise = acceptingServer({ decision: "declined" });
    await new Promise<void>((resolve) => server?.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok-promote";

    const [result] = await Promise.all([
      promoteRequest("test summary", undefined),
      incomingPromise,
    ]);

    expect(result).toBe("Declined. Continue on the current checkout.");
  });

  it("returns declined on connection error", async () => {
    // Point at a socket that nothing is listening on
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "no-server.sock");
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok-promote";

    const result = await promoteRequest("test summary", "main");
    expect(result).toContain("Declined");
    expect(result).toContain("connection error");
  });

  it("returns declined on malformed response", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "hooks.sock");
    server = net.createServer((socket) => {
      openSockets.push(socket);
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        // Both handshake + promote_request lines received
        if ((buffer.match(/\n/g) || []).length >= 2) {
          socket.write("not-json\n");
        }
      });
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok-promote";

    const result = await promoteRequest("test summary", "main");
    expect(result).toContain("Declined");
    expect(result).toContain("malformed response");
  });

  it("returns declined when server closes without sending data", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "hooks.sock");
    server = net.createServer((socket) => {
      openSockets.push(socket);
      // Accept the connection, read both lines, then close without replying
      socket.on("data", () => {
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok-promote";

    const result = await promoteRequest("test summary", "main");
    expect(result).toContain("Declined");
    expect(result).toContain("connection closed");
  });

  it("sends promote_request without suggestedBaseRef when undefined", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "hooks.sock");
    const incomingPromise = acceptingServer({ decision: "declined" });
    await new Promise<void>((resolve) => server?.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok-promote";

    const [, incoming] = await Promise.all([promoteRequest("only summary"), incomingPromise]);

    const msg = JSON.parse(incoming[1]);
    expect(msg.kind).toBe("promote_request");
    expect(msg.summary).toBe("only summary");
    expect(msg.suggestedBaseRef).toBeUndefined();
  });
});

describe("promoteRequest abort signal", () => {
  let dir: string;
  let server: net.Server | null = null;
  let openSockets: net.Socket[] = [];

  afterEach(async () => {
    for (const socket of openSockets) socket.destroy();
    openSockets = [];
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    delete process.env.MULLION_HOOK_SOCKET;
    delete process.env.MULLION_HOOK_TOKEN;
  });

  it("resolves as declined when the signal aborts while waiting for a decision", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "hooks.sock");
    server = net.createServer((socket) => openSockets.push(socket));
    await new Promise<void>((resolve) => server?.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok";

    const abort = new AbortController();
    const resultPromise = promoteRequest("summary", undefined, abort.signal);
    await new Promise<void>((resolve) => server?.once("connection", () => resolve()));
    abort.abort();
    await expect(resultPromise).resolves.toBe("Declined: aborted");
  });
});

describe("permission review gates (issue #1594)", () => {
  let dir: string;
  let server: net.Server;
  let sockets: net.Socket[] = [];
  let cleanup: (() => Promise<void> | void) | undefined;
  /** Every JSON line the plugin sent on a gate connection (not the shared sender). */
  let gateConnections: Array<{ socket: net.Socket; lines: Array<Record<string, unknown>> }> = [];
  let closedGateConnections = 0;
  const allConnections: Array<{ lines: Array<Record<string, unknown>> }> = [];
  const allLines = () => allConnections.flatMap((c) => c.lines);

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-gate-"));
    const socketPath = path.join(dir, "hooks.sock");
    server = net.createServer((socket) => {
      sockets.push(socket);
      const conn = { socket, lines: [] as Array<Record<string, unknown>> };
      allConnections.push(conn);
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          conn.lines.push(JSON.parse(buffer.slice(0, idx)));
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
        }
        if (conn.lines.some((l) => l.kind === "review_gate") && !gateConnections.includes(conn)) {
          gateConnections.push(conn);
        }
      });
      socket.on("close", () => {
        if (gateConnections.includes(conn)) closedGateConnections++;
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = "tok-gate";
  });

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    for (const s of sockets) s.destroy();
    sockets = [];
    gateConnections = [];
    allConnections.length = 0;
    closedGateConnections = 0;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    delete process.env.MULLION_HOOK_SOCKET;
    delete process.env.MULLION_HOOK_TOKEN;
  });

  async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(cond()).toBe(true);
  }

  const asked = (id: string) =>
    ev("permission.asked", { id, sessionID: "s", action: "shell", resources: ["rm -rf build"] });

  async function boot() {
    const fake = createFakeCtx();
    cleanup = (await MullionHookEmitter.setup(fake.ctx)) as typeof cleanup;
    return fake;
  }

  it("opens a review_gate carrying the opencode request id and the action + resource", async () => {
    const fake = await boot();
    fake.push(asked("per_1"));
    await until(() => gateConnections.length === 1);
    const lines = gateConnections[0].lines;
    expect(lines[0]).toEqual({ token: "tok-gate" });
    expect(lines.find((l) => l.kind === "review_gate")).toEqual({
      kind: "review_gate",
      state: "waiting",
      prompt: "shell rm -rf build",
      gateId: "per_1",
    });
  });

  it("an approved decision answers the pending request with reply 'once'", async () => {
    const fake = await boot();
    fake.push(asked("per_1"));
    await until(() => gateConnections.length === 1);
    gateConnections[0].socket.write(JSON.stringify({ decision: "approved" }) + "\n");
    await until(() => fake.permissionReplies.length === 1);
    expect(fake.permissionReplies[0]).toEqual({
      sessionID: "s",
      requestID: "per_1",
      decision: "once",
    });
  });

  it("a denied decision rejects with the reason as the message", async () => {
    const fake = await boot();
    fake.push(asked("per_2"));
    await until(() => gateConnections.length === 1);
    gateConnections[0].socket.write(
      JSON.stringify({ decision: "denied", reason: "too risky" }) + "\n",
    );
    await until(() => fake.permissionReplies.length === 1);
    expect(fake.permissionReplies[0]).toEqual({
      sessionID: "s",
      requestID: "per_2",
      decision: "reject",
      message: "too risky",
    });
  });

  it("a denied decision without a reason rejects with no message", async () => {
    const fake = await boot();
    fake.push(asked("per_3"));
    await until(() => gateConnections.length === 1);
    gateConnections[0].socket.write(JSON.stringify({ decision: "denied" }) + "\n");
    await until(() => fake.permissionReplies.length === 1);
    expect(fake.permissionReplies[0]).toEqual({
      sessionID: "s",
      requestID: "per_3",
      decision: "reject",
    });
  });

  it("no_response leaves opencode's own dock in charge (no reply is sent)", async () => {
    const fake = await boot();
    fake.push(asked("per_4"));
    await until(() => gateConnections.length === 1);
    gateConnections[0].socket.write(JSON.stringify({ decision: "no_response" }) + "\n");
    await new Promise((r) => setTimeout(r, 60));
    expect(fake.permissionReplies).toHaveLength(0);
  });

  it("an answer given in the TUI (permission.replied) closes the gate connection", async () => {
    const fake = await boot();
    fake.push(asked("per_5"));
    await until(() => gateConnections.length === 1);
    fake.push(ev("permission.replied", { sessionID: "s", requestID: "per_5", reply: "once" }));
    await until(() => closedGateConnections === 1);
    expect(fake.permissionReplies).toHaveLength(0);
  });

  it("a duplicate permission.asked for the same request opens only one gate", async () => {
    const fake = await boot();
    fake.push(asked("per_6"));
    fake.push(asked("per_6"));
    await until(() => gateConnections.length === 1);
    await new Promise((r) => setTimeout(r, 60));
    expect(gateConnections).toHaveLength(1);
  });

  it("ignores a permission.asked without a session id (it could not be answered)", async () => {
    const fake = await boot();
    fake.push(ev("permission.asked", { id: "per_x", action: "shell", resources: ["ls"] }));
    await new Promise((r) => setTimeout(r, 60));
    expect(gateConnections).toHaveLength(0);
  });

  it("ignores a permission.asked without a request id", async () => {
    const fake = await boot();
    fake.push(ev("permission.asked", { action: "shell", resources: ["ls"] }));
    await new Promise((r) => setTimeout(r, 60));
    expect(gateConnections).toHaveLength(0);
  });

  it("a reject that opencode cascades to the session's other pending requests closes their gates too", async () => {
    const fake = await boot();
    fake.push(asked("per_a"));
    fake.push(asked("per_b"));
    await until(() => gateConnections.length === 2);
    gateConnections[0].socket.write(JSON.stringify({ decision: "denied" }) + "\n");
    await until(() => fake.permissionReplies.length === 1);
    // opencode publishes permission.replied for the sibling it also rejected
    fake.push(ev("permission.replied", { sessionID: "s", requestID: "per_b", reply: "reject" }));
    await until(() => closedGateConnections === 2);
  });

  it("sends no observational permission_request while a gate carries the attention signal", async () => {
    const fake = await boot();
    fake.push(asked("per_n"));
    await until(() => gateConnections.length === 1);
    await new Promise((r) => setTimeout(r, 60));
    expect(allLines().some((l) => l.kind === "permission_request")).toBe(false);
  });

  it("falls back to the permission_request when the gate ends unanswered", async () => {
    const fake = await boot();
    fake.push(asked("per_f"));
    await until(() => gateConnections.length === 1);
    gateConnections[0].socket.write(JSON.stringify({ decision: "no_response" }) + "\n");
    await until(() => allLines().some((l) => l.kind === "permission_request"));
  });

  it("an event still in flight after cleanup cannot re-open a gate", async () => {
    const gates = (
      MullionHookEmitter as unknown as {
        createPermissionGates: (
          reply: () => Promise<void>,
          fallback?: () => void,
        ) => {
          open: (data: unknown) => boolean;
          closeAll: () => void;
        };
      }
    ).createPermissionGates(async () => {});
    gates.closeAll();
    expect(gates.open({ id: "per_late", sessionID: "s", action: "shell", resources: [] })).toBe(
      false,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(gateConnections).toHaveLength(0);
  });

  it("plugin cleanup closes every pending gate", async () => {
    const fake = await boot();
    fake.push(asked("per_7"));
    await until(() => gateConnections.length === 1);
    await cleanup?.();
    cleanup = undefined;
    await until(() => closedGateConnections === 1);
  });

  it("swallows a failing permission.reply (already answered in the TUI)", async () => {
    const fake = await boot();
    (fake.ctx.permission as { reply: unknown }).reply = async () => {
      throw new Error("NotFound");
    };
    fake.push(asked("per_8"));
    await until(() => gateConnections.length === 1);
    gateConnections[0].socket.write(JSON.stringify({ decision: "approved" }) + "\n");
    await new Promise((r) => setTimeout(r, 60));
    // no unhandled rejection / crash: a later gate still works
    fake.push(asked("per_9"));
    await until(() => gateConnections.length === 2);
  });

  it("reviewGateRequest resolves null on a malformed reply", async () => {
    const pending = MullionHookEmitter.reviewGateRequest("p", "g1");
    await until(() => gateConnections.length === 1);
    gateConnections[0].socket.write("not json\n");
    await expect(pending).resolves.toBeNull();
  });

  it("reviewGateRequest resolves null without hook env", async () => {
    delete process.env.MULLION_HOOK_SOCKET;
    await expect(MullionHookEmitter.reviewGateRequest("p", "g1")).resolves.toBeNull();
  });

  it("reviewGateRequest resolves null immediately for an already-aborted signal", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(MullionHookEmitter.reviewGateRequest("p", "g1", abort.signal)).resolves.toBeNull();
  });
});
