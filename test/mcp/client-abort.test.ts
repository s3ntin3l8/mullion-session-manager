import { describe, it, expect, afterEach, vi } from "vitest";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { MullionClient } from "../../src/mcp/client.mjs";
import { CONNECTION_CLOSED, MullionSocketClient } from "../../src/cli/client.mjs";

// MullionClient.controlRequest's abort path: when the MCP client cancels a
// tool call (notifications/cancelled), server.mjs aborts the call's signal,
// and the one-shot control-socket connection must close so the server-side
// wait (runWait) ends instead of running to its own timeout.

type Msg = { id: number; op: string; body: unknown };

describe("MullionClient control requests with an abort signal", () => {
  let dir: string | undefined;
  let server: net.Server | undefined;

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** A fake control socket: skips the handshake line, hands every request to
   * `onRequest`. */
  async function startControlServer(onRequest: (msg: Msg, socket: net.Socket) => void) {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-abort-"));
    const socketPath = path.join(dir, "mullion.sock");
    server = net.createServer((socket) => {
      let buffer = "";
      let handshaked = false;
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          if (line.trim() === "") continue;
          if (!handshaked) {
            handshaked = true;
            continue;
          }
          onRequest(JSON.parse(line) as Msg, socket);
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
    return socketPath;
  }

  it("aborting a wait closes its connection (ending the server-side wait) and rejects with an AbortError", async () => {
    let closed!: () => void;
    const connectionClosed = new Promise<void>((resolve) => (closed = resolve));
    let requestSeen!: () => void;
    const seen = new Promise<void>((resolve) => (requestSeen = resolve));
    const socketPath = await startControlServer((msg, socket) => {
      expect(msg.op).toBe("sessions.wait");
      socket.on("close", () => closed());
      // Never replies: the wait only ends because the caller goes away.
      requestSeen();
    });
    const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
    const controller = new AbortController();
    const pending = client.waitForSession({
      sessionId: "5",
      timeoutMs: 600_000,
      signal: controller.signal,
    } as never);
    await seen;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await connectionClosed;
  });

  it("aborts prompt_session's and the dock's waits the same way", async () => {
    const ops: string[] = [];
    let closes = 0;
    let bothClosed!: () => void;
    const closedTwice = new Promise<void>((resolve) => (bothClosed = resolve));
    let seenTwo!: () => void;
    const seen = new Promise<void>((resolve) => (seenTwo = resolve));
    const socketPath = await startControlServer((msg, socket) => {
      ops.push(msg.op);
      socket.on("close", () => {
        closes += 1;
        if (closes === 2) bothClosed();
      });
      if (ops.length === 2) seenTwo();
    });
    const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
    const controller = new AbortController();
    const prompt = client.promptSession({
      sessionId: "5",
      text: "go",
      wait: { timeoutMs: 600_000 },
      signal: controller.signal,
    } as never);
    const dock = client.waitForDockOutput({
      dockControlId: "d",
      match: "ready",
      timeoutMs: 600_000,
      signal: controller.signal,
    } as never);
    await seen;
    controller.abort();
    await expect(prompt).rejects.toMatchObject({ name: "AbortError" });
    await expect(dock).rejects.toMatchObject({ name: "AbortError" });
    await closedTwice;
    expect(ops.sort()).toEqual(["docks.wait_for_output", "sessions.prompt"]);
  });

  it("a cancel that lands while the connection is still being made never sends the request", async () => {
    const ops: string[] = [];
    const socketPath = await startControlServer((msg, socket) => {
      ops.push(msg.op);
      socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: {} })}\n`);
    });
    const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
    const controller = new AbortController();
    const pending = client.waitForSession({
      sessionId: "5",
      timeoutMs: 600_000,
      signal: controller.signal,
    } as never);
    // Same tick: the socket has not connected yet.
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    // A later request on a fresh client is answered, and is the only one the
    // server ever saw.
    await client.listSessions({});
    expect(ops).toEqual(["sessions.list"]);
  });

  it("MullionSocketClient.close() during connect rejects the request without sending it", async () => {
    const onRequest = vi.fn();
    const socketPath = await startControlServer(onRequest);
    const socketClient = new MullionSocketClient({ env: { MULLION_SOCKET_PATH: socketPath } });
    const pending = socketClient.request("sessions.wait", { sessionId: "5" });
    socketClient.close();
    await expect(pending).rejects.toMatchObject({ code: CONNECTION_CLOSED });
    // A second, unrelated client still reaches the server, so the first
    // request would have arrived by now had it been sent.
    const probe = new MullionSocketClient({ env: { MULLION_SOCKET_PATH: socketPath } });
    onRequest.mockImplementation((msg: Msg, socket: net.Socket) =>
      socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: 1 })}\n`),
    );
    await expect(probe.request("sessions.list", {})).resolves.toBe(1);
    probe.close();
    expect(onRequest.mock.calls.map(([msg]) => (msg as Msg).op)).toEqual(["sessions.list"]);
  });

  it("close() stops the connect retry loop while the socket is not there yet", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-abort-"));
    const socketClient = new MullionSocketClient({
      env: { MULLION_SOCKET_PATH: path.join(dir, "missing.sock") },
    });
    const pending = socketClient.request("sessions.wait", {});
    socketClient.close();
    await expect(pending).rejects.toMatchObject({ code: CONNECTION_CLOSED });
  });

  it("a request whose signal is already aborted is never sent", async () => {
    const onRequest = vi.fn();
    const socketPath = await startControlServer(onRequest);
    const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.controlRequest("sessions.wait", { sessionId: "5" }, undefined, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(onRequest).not.toHaveBeenCalled();
  });

  it("a signal that never aborts leaves the reply untouched", async () => {
    const socketPath = await startControlServer((msg, socket) => {
      socket.write(
        `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { timedOut: true } })}\n`,
      );
    });
    const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
    const result = await client.waitForOutput({
      sessionId: "5",
      match: "x",
      signal: new AbortController().signal,
    } as never);
    expect(result).toEqual({ timedOut: true });
  });

  it("a failed request still rejects with its own error when a signal is attached", async () => {
    const socketPath = await startControlServer((msg, socket) => {
      socket.write(
        `${JSON.stringify({ id: msg.id, ok: false, status: 403, error: "forbidden" })}\n`,
      );
    });
    const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
    await expect(
      client.controlRequest("sessions.wait", { sessionId: "5" }, undefined, {
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
