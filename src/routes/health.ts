import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql } from "drizzle-orm";
import { PREVIEW_HOP_HEADER } from "../services/http-proxy.js";
import { macosFullDiskAccess } from "../services/macos-full-disk-access.js";
import { getRawRemoteAddress } from "../services/raw-remote-address.js";

const LOOPBACK_ADDRESS = /^(?:::1|(?:::ffff:)?127(?:\.\d{1,3}){3})$/;
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i;
const PROXY_HEADER = /^(?:forwarded|via|x-real-ip|x-forwarded-.+)$/;

/**
 * Whether the caller is on this machine. The socket address alone is not
 * enough: a reverse proxy on the same host connects from loopback for every
 * remote caller, so a request that carries a proxy header, or names a
 * non-loopback Host, does not count. Neither does one that came through
 * Mullion's own preview proxy, which marks its hops.
 */
function isDirectLoopbackRequest(request: FastifyRequest): boolean {
  return (
    LOOPBACK_ADDRESS.test(getRawRemoteAddress(request)) &&
    LOOPBACK_HOST.test(request.headers.host ?? "") &&
    !Object.keys(request.headers).some(
      (name) => name === PREVIEW_HOP_HEADER || PROXY_HEADER.test(name),
    )
  );
}

export async function healthRoute(app: FastifyInstance) {
  // Liveness: the process is up and serving.
  app.get("/health", async () => {
    return { status: "healthy" };
  });

  // Readiness: dependencies are reachable. An agent role has no app.db
  // (src/app.ts's agent branch never registers dbPlugin) — probing it would
  // 503 every agent unconditionally, so the DB check only runs when app.db
  // exists at all; app.pty is the one dependency every role has.
  app.get("/ready", async (request, reply) => {
    try {
      if (app.db) app.db.run(sql`SELECT 1`);
      // macOS only (issues #3959, #1866). /ready is unauthenticated, so only a
      // caller on this machine learns these.
      const local = isDirectLoopbackRequest(request);
      const fullDiskAccess = local ? macosFullDiskAccess() : undefined;
      const keepAwake = local ? app.keepAwakeState() : null;
      const sessions = app.pty.list();
      return {
        status: "ready",
        sessions: {
          tracked: sessions.length,
          alive: sessions.filter((s) => s.alive).length,
        },
        ...(fullDiskAccess ? { macosFullDiskAccess: fullDiskAccess } : {}),
        ...(keepAwake ? { macosKeepAwake: keepAwake } : {}),
      };
    } catch (err) {
      app.log.error(err);
      reply.code(503);
      return { status: "unavailable" };
    }
  });
}
