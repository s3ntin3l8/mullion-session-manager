import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Spawning the real src/mcp/server.mjs and reading its newline-delimited
// JSON-RPC output, shared by the MCP server tests (server.test.ts for the
// 2025-11-25 era, server-modern.test.ts for 2026-07-28).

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
export function spawnServer(env: NodeJS.ProcessEnv = {}): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [SERVER_PATH], {
    env: serverEnv(env),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** A fake Mullion control socket: answers every op and records which ones
 * ran, so a test can tell whether a destructive op actually happened. */
export async function fakeControlSocket(): Promise<{
  sock: string;
  ops: string[];
  close: () => void;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-control-"));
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
          msg.op === "sessions.get" ? { id: 5, name: "worker", status: "active" } : { ok: true };
        c.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result })}\n`);
      }
    });
  });
  await new Promise<void>((r) => srv.listen(sock, r));
  return {
    sock,
    ops,
    close() {
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
