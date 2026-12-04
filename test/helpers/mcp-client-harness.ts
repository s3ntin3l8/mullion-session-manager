import net from "node:net";
import type { MullionClient } from "../../src/mcp/client.mjs";

/**
 * Shared harness for the MullionClient suites (test/mcp/client*.test.ts):
 * a real unix socket server plus the control-socket handshake.
 */

/**
 * client.mjs is plain JS, so TypeScript infers every DESTRUCTURED option
 * of its methods as REQUIRED — it cannot see that the code checks each one
 * against `undefined` before putting it on the wire. These four methods
 * take optional options, so the client is viewed through their honest
 * shapes; the module itself has no types to fix.
 */
export type ClientWithOptionalOptions = Omit<
  MullionClient,
  "waitForSession" | "promptSession" | "setProjectTooling" | "createDevice"
> & {
  waitForSession(opts: {
    sessionId: string;
    until?: string[];
    timeoutMs?: number;
    afterSeq?: number;
  }): Promise<unknown>;
  promptSession(opts: {
    sessionId: string;
    text: string;
    submit?: boolean;
    wait?: { until?: string[]; timeoutMs?: number };
  }): Promise<unknown>;
  setProjectTooling(opts: {
    projectId: string;
    briefing?: string;
    skill?: string;
    reviewerAgent?: string;
  }): Promise<unknown>;
  createDevice(opts: { avdName: string; projectId?: number; name?: string }): Promise<unknown>;
};

export type ControlRequest = { id: number; op: string; body: unknown };

export function listen(socketPath: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}

/** Reads line-buffered NDJSON off a server-side connection, invoking
 * `onMessage` once per parsed JSON line — mirrors control-socket.ts's own
 * line-buffering, same helper test/cli/client.test.ts uses. */
export function readLines(socket: net.Socket, onMessage: (msg: unknown) => void): void {
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (line.trim() === "") continue;
      onMessage(JSON.parse(line));
    }
  });
}

/** Answers each control-socket request after the auth handshake line. */
export function serveControlRequests(
  server: net.Server,
  onRequest: (msg: ControlRequest, socket: net.Socket) => void,
): void {
  server.on("connection", (socket) => {
    let handshaked = false;
    readLines(socket, (msg) => {
      if (!handshaked) {
        handshaked = true;
        return;
      }
      onRequest(msg as ControlRequest, socket);
    });
  });
}
