import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";

// Well below systemd's default stop timeout of 90 s.
const SHUTDOWN_DEADLINE_MS = 10_000;

/**
 * #4417 — app.close() waits for every open connection before it runs the
 * onClose hooks. Returns a close() that cuts whatever is still open after the
 * deadline, so those hooks run before the service manager kills the process.
 * Call after buildApp() (preview-proxy replaces the "upgrade" listeners while
 * it loads) and before listen().
 */
export function boundedClose(
  app: FastifyInstance,
  deadlineMs = SHUTDOWN_DEADLINE_MS,
): () => Promise<void> {
  // closeAllConnections() does not cover upgraded sockets.
  const upgraded = new Set<Duplex>();
  app.server.on("upgrade", (_req, socket: Duplex) => {
    // @fastify/websocket drops its listener on close; with nobody left to
    // answer, the socket would only hold the server open.
    if (app.server.listenerCount("upgrade") === 1) return void socket.destroy();
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
  });

  return async () => {
    const timer = setTimeout(() => {
      app.log.warn({ deadlineMs }, "shutdown deadline passed, closing open connections");
      app.server.closeAllConnections();
      for (const socket of upgraded) socket.destroy();
    }, deadlineMs);
    try {
      await app.close();
    } finally {
      clearTimeout(timer);
    }
  };
}
