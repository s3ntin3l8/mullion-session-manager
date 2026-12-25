import { Socket } from "node:net";
import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";

// #4504 — `server.close()` drops idle keep-alive connections once. One whose
// response has not ended is skipped, then stays open for `keepAliveTimeout`
// (72 s), and `app.close()` waits for it. So once shutdown has started, each
// such connection is ended as soon as its last response has been sent.
//
// Register before any other onRequest hook: a hook that replies early would
// otherwise keep its request from being counted.
export const closeAfterResponsePlugin = fp(async (app: FastifyInstance) => {
  const inFlight = new WeakMap<Socket, number>();
  let closing = false;

  app.addHook("onRequest", async (request, reply) => {
    const { socket } = request.raw;
    // app.inject() passes a stand-in socket with nothing to close.
    if (!(socket instanceof Socket)) return;
    inFlight.set(socket, (inFlight.get(socket) ?? 0) + 1);
    // "close" follows a fully sent response, and also a dropped connection.
    reply.raw.once("close", () => {
      // Counted because a client may pipeline requests on one connection.
      const left = (inFlight.get(socket) ?? 1) - 1;
      inFlight.set(socket, left);
      // end() alone only half-closes, leaving the client to finish the job.
      if (closing && left === 0) socket.end(() => socket.destroy());
    });
  });

  app.addHook("preClose", async () => {
    closing = true;
  });
});
