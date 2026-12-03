import type { FastifyInstance } from "fastify";
import { getHostRow, isHostIdApproved, LOCAL_HOST_ID, UnknownHostError } from "./host-registry.js";
import { resolveHostTransport } from "./agent-channel-tunnel.js";
import { RemoteHostClient } from "./remote-host-client-core.js";

// Split out of the remote host client (its size ratchet): the per-host client
// cache. remote-host-client.ts (the façade) re-exports getRemoteHostClient, so
// callers keep importing it from there.
//
// Cached per (app instance, hostId). The class is imported from
// remote-host-client-core.js, not the façade, so the two stay free of a
// circular import.
const clientCache = new WeakMap<FastifyInstance, Map<string, RemoteHostClient>>();

export function getRemoteHostClient(app: FastifyInstance, hostId: string): RemoteHostClient {
  const row = getHostRow(app, hostId);
  if (hostId === LOCAL_HOST_ID) {
    throw new Error(`Host ${hostId} is not a remote host`);
  }
  // Issue #3721 — typed, so a caller can tell a deleted host (gone) from an
  // unreachable one.
  if (!row) throw new UnknownHostError(hostId);

  let hostMap = clientCache.get(app);
  if (!hostMap) {
    hostMap = new Map();
    clientCache.set(app, hostMap);
  }

  const cached = hostMap.get(hostId);
  if (cached) return cached;

  const client = new RemoteHostClient({
    hostId,
    resolveTransport: (operation) => resolveHostTransport(app, hostId, operation),
    isApproved: () => isHostIdApproved(app, hostId),
    // Streams ride the outbound channel through this app (#2635).
    channelApp: app,
  });
  hostMap.set(hostId, client);
  return client;
}
