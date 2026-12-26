import type { FastifyInstance } from "fastify";
import type { HostResources } from "../shared/types.js";
import { getHostRow, LOCAL_HOST_ID } from "./host-registry.js";
import { RESOURCE_THRESHOLDS } from "./resource-manager.js";

// What the primary knows about a host's overload (#4348). Each host decides for
// itself (resource-manager.ts); this only reads what it reported.

/** What `hostId` last said about its background sessions, unless that is too old. */
function freshResources(app: FastifyInstance, hostId: string): HostResources | null {
  if (hostId === LOCAL_HOST_ID) return app.resourceManager?.current() ?? null;
  const entry = app.hostCapacityTracker?.get(hostId);
  if (!entry) return null;
  // At least three heartbeats, where those are far apart.
  const maxAgeMs = Math.max(
    RESOURCE_THRESHOLDS.reportMaxAgeMs,
    3 * app.hostCapacityTracker!.heartbeatSeconds * 1000,
  );
  // By this server's clock: `sampledAt` is the agent's.
  if (Date.now() - entry.receivedAt > maxAgeMs) return null;
  return entry.capacity.resources ?? null;
}

/** Why `hostId` can take no further task, or null. A missing or old report is null. */
export function hostOverloadReason(app: FastifyInstance, hostId: string): string | null {
  const reason: unknown = freshResources(app, hostId)?.overloaded?.reason;
  return typeof reason === "string" && reason !== "" ? reason : null;
}

/** Whether a fresh report says the session is using the processor. False without
 * a report, and where the host cannot tell (an older agent). */
export function sessionUsesCpu(app: FastifyInstance, hostId: string, sessionId: number): boolean {
  const busy: unknown = freshResources(app, hostId)?.sessions?.[String(sessionId)]?.busyCores;
  return typeof busy === "number" && busy >= RESOURCE_THRESHOLDS.workingCores;
}

/** The sentence a waiting task and a placement preview show. */
export function overloadedDetail(hostName: string, reason: string): string {
  return `host ${hostName} is overloaded: ${reason}`;
}

/** `overloadedDetail` for a host known only by id, or null when it is not. */
export function overloadedHost(
  app: FastifyInstance,
  hostId: string,
): { name: string; detail: string } | null {
  const reason = hostOverloadReason(app, hostId);
  if (reason === null) return null;
  const name = getHostRow(app, hostId)?.name || hostId;
  return { name, detail: overloadedDetail(name, reason) };
}
