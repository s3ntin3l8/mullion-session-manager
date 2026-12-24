import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Spawning the real src/mcp/server.mjs and reading its newline-delimited
// JSON-RPC output, shared by the MCP server tests (server.test.ts covers both
// the 2025-11-25 and the 2026-07-28 protocol eras).

export const SERVER_PATH = fileURLToPath(new URL("../../src/mcp/server.mjs", import.meta.url));

export function send(child: ChildProcessWithoutNullStreams, message: unknown) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

/** Reads newline-delimited JSON-RPC responses off stdout, resolving each
 * `waitForId` promise as its id arrives. */
export class ResponseReader {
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

/** The environment the server runs in: this process's, with every Mullion
 * session credential removed (see spawnServer), plus `env`. */
export function serverEnv(env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const base = { ...process.env };
  delete base.MULLION_HOOK_SOCKET;
  delete base.MULLION_HOOK_TOKEN;
  delete base.MULLION_SOCKET_PATH;
  // ...and the server's own switches, which the tests set explicitly: one
  // exported in a dev shell would flip the era or the confirm under them.
  delete base.MULLION_MCP_PROTOCOL;
  delete base.MULLION_MCP_CONFIRM;
  delete base.MULLION_MCP_HOST;
  // Fail fast: the default 30 s connect retry (#2271) would outlast the test.
  return { ...base, MULLION_CONNECT_RETRY_MS: "0", ...env };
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
export function spawnServer(
  env: NodeJS.ProcessEnv = {},
  { cwd }: { cwd?: string } = {},
): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [SERVER_PATH], {
    cwd,
    env: serverEnv(env),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** A reply as the server tests read it: every field a test touches is
 * declared, and the ones only some results carry are typed as present for
 * brevity — so `tools`, `content` and `inputRequests` typecheck on any reply,
 * whether or not that kind of result actually carries them. */
export type McpReply = {
  id: number;
  result?: {
    resultType?: string;
    isError?: boolean;
    instructions?: string;
    tools: Array<{ name: string; description: string }>;
    content: Array<{ type: string; text: string; mimeType?: string; data?: string }>;
    inputRequests: Record<string, { method: string; params: { message: string } }>;
    requestState?: string;
    _meta?: Record<string, unknown>;
  };
  error?: { code: number; message: string; data?: unknown };
};

/**
 * Spawns the real server.mjs (see spawnServer) with a client for it: `call`
 * sends a request, numbering ids up from 1, and waits for its reply (typed
 * as `R`); `notify` sends a notification.
 */
export function openServer<R = McpReply>(env: NodeJS.ProcessEnv = {}) {
  const child = spawnServer(env);
  const reader = new ResponseReader(child);
  let nextId = 1;
  return {
    child,
    reader,
    async call(method: string, params?: unknown): Promise<R> {
      const id = nextId++;
      send(child, { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
      return (await reader.waitForId(id)) as R;
    },
    notify(method: string, params: unknown = {}) {
      send(child, { jsonrpc: "2.0", method, params });
    },
  };
}

/** An op the fake control socket holds open until the test answers it. */
export interface HeldOp {
  op: string;
  body: Record<string, unknown>;
  answer: (result: unknown) => void;
  /** Resolves when the peer closed the connection (e.g. a cancelled wait). */
  closed: Promise<void>;
}

/** A fake Mullion control socket: answers every op and records which ones
 * ran, so a test can tell whether a destructive op actually happened. An op
 * named in `hold` is not answered until the test calls its `answer`. */
export async function fakeControlSocket(hold: string[] = []): Promise<{
  sock: string;
  ops: string[];
  held: HeldOp[];
  /** Resolves with the next held op (or one already held, not yet taken). */
  nextHeld: () => Promise<HeldOp>;
  close: () => void;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-control-"));
  const sock = path.join(dir, "c.sock");
  const ops: string[] = [];
  const held: HeldOp[] = [];
  let taken = 0;
  const heldWaiters: Array<(h: HeldOp) => void> = [];
  const srv = net.createServer((c) => {
    let buf = "";
    const closed = new Promise<void>((r) => c.on("close", () => r()));
    c.on("error", () => {});
    c.on("data", (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (typeof msg.op !== "string") continue; // the handshake line
        ops.push(msg.op);
        const write = (result: unknown) =>
          c.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result })}\n`);
        if (hold.includes(msg.op)) {
          const entry: HeldOp = { op: msg.op, body: msg.body ?? {}, answer: write, closed };
          held.push(entry);
          const waiter = heldWaiters.shift();
          if (waiter) {
            taken += 1;
            waiter(entry);
          }
          continue;
        }
        write(
          msg.op === "sessions.get" ? { id: 5, name: "worker", status: "active" } : { ok: true },
        );
      }
    });
  });
  await new Promise<void>((r) => srv.listen(sock, r));
  return {
    sock,
    ops,
    held,
    nextHeld() {
      if (taken < held.length) return Promise.resolve(held[taken++]);
      return new Promise((r) => heldWaiters.push(r));
    },
    close() {
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
