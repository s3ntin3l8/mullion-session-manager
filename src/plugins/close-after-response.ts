import type { Server } from "node:http";
import { Socket } from "node:net";
import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { endStreamingRelays } from "../services/http-proxy.js";

// #4504 — `server.close()` drops idle keep-alive connections once. One whose
// response has not ended is skipped, then stays open for `keepAliveTimeout`
// (72 s), and `app.close()` waits for it. So once shutdown has started, each
// such connection is ended as soon as its last response has been sent.
//
// #4509 — that same pass treats a response that has ended but is not yet
// flushed as idle, and would cut its body off. So connections with a response
// still in flight are shielded from it; the rule above ends them afterwards.
//
// Register before any other onRequest hook: a hook that replies early would
// otherwise keep its request from being counted.
export const closeAfterResponsePlugin = fp(async (app: FastifyInstance) => {
  // Responses not yet sent, per open connection.
  const inFlight = new Map<Socket, number>();
  const shielded = new WeakSet<Server>();
  let closing = false;

  // Per server, since listening on "localhost" adds servers beside app.server.
  const shield = (server: Server) => {
    if (shielded.has(server)) return;
    shielded.add(server);
    const closeIdleConnections = server.closeIdleConnections;
    server.closeIdleConnections = () => {
      // Node has no per-connection opt-out, so destroy() is stubbed for the
      // length of this synchronous call only.
      const restore: (() => void)[] = [];
      for (const [socket, count] of inFlight) {
        if (count === 0) continue;
        const { destroy } = socket;
        socket.destroy = () => socket;
        restore.push(() => (socket.destroy = destroy));
      }
      try {
        closeIdleConnections.call(server);
      } finally {
        for (const undo of restore) undo();
      }
    };
  };

  app.addHook("onRequest", async (request, reply) => {
    const socket = request.raw.socket as Socket & { server?: Server };
    // app.inject() passes a stand-in socket with nothing to close.
    if (!(socket instanceof Socket)) return;
    if (socket.server) shield(socket.server);
    if (!inFlight.has(socket)) socket.once("close", () => inFlight.delete(socket));
    inFlight.set(socket, (inFlight.get(socket) ?? 0) + 1);
    // "close" follows a fully sent response, and also a dropped connection.
    reply.raw.once("close", () => {
      const count = inFlight.get(socket);
      if (count === undefined) return;
      // Counted because a client may pipeline requests on one connection.
      inFlight.set(socket, count - 1);
      // end() alone only half-closes, leaving the client to finish the job.
      if (closing && count === 1) socket.end(() => socket.destroy());
    });
  });

  app.addHook("preClose", async () => {
    closing = true;
    // #4417 — these never reach the "last response sent" rule above.
    endStreamingRelays(app.server);
  });
});
