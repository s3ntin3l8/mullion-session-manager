import type { FastifyInstance } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { projects, sessions } from "../db/schema.js";
import { allocateHostPreviewPort, type HostGitResult } from "./host-git.js";
import { listUpstreamPorts } from "./preview-registry.js";

// The one place a `PORT` for a preview control is picked: branch previews
// (branch-preview.ts) and direct dock starts (dock-preview-port.ts) share it,
// so the two never get the same port on a host.

// Ports handed out to a create that hasn't recorded its own yet, per host: the
// same port number on two hosts is not a conflict.
const reservedPorts = new Map<string, Set<number>>();

// One allocation in flight per host: two creates asking at once would otherwise
// each send a `taken` without the other's port (a full round trip apart on an
// agent) and be handed the same one. A failed one does not block the next.
const allocationQueues = new Map<string, Promise<unknown>>();

/** The `PORT` of every live session on the host: a direct start records its
 * port only there, and it holds it for as long as the session runs. */
function sessionPorts(app: FastifyInstance, hostId: string): number[] {
  return app.db
    .select({ port: sql<string | null>`json_extract(${sessions.env}, '$.PORT')` })
    .from(sessions)
    .innerJoin(projects, eq(sessions.projectId, projects.id))
    .where(
      and(
        eq(sessions.status, "active"),
        sql`coalesce(${sessions.hostId}, ${projects.hostId}) = ${hostId}`,
      ),
    )
    .all()
    .flatMap((row) => (row.port === null ? [] : [Number(row.port)]));
}

/**
 * Holds a port on `hostId` until `release()`: `ownPort` when the control names
 * one, else a free one outside every port bound, running or reserved there.
 * `value: null` means the host has no free port.
 */
export function reservePreviewPort(
  app: FastifyInstance,
  hostId: string,
  ownPort?: number,
): Promise<HostGitResult<{ port: number; release: () => void } | null>> {
  const run = async (): Promise<HostGitResult<{ port: number; release: () => void } | null>> => {
    // Never dropped from the map (one per host): deleting it once empty would
    // orphan the reference a concurrent create still holds.
    let reserved = reservedPorts.get(hostId);
    if (!reserved) reservedPorts.set(hostId, (reserved = new Set<number>()));
    let port = ownPort;
    if (port === undefined) {
      const taken = [...listUpstreamPorts(app, hostId), ...sessionPorts(app, hostId), ...reserved];
      const allocated = await allocateHostPreviewPort(app, hostId, new Set(taken));
      if (!allocated.ok) return allocated;
      if (allocated.value === null || reserved.has(allocated.value)) {
        return { ok: true, value: null };
      }
      port = allocated.value;
    }
    reserved.add(port);
    const held = port;
    return { ok: true, value: { port: held, release: () => void reserved.delete(held) } };
  };
  const result = (allocationQueues.get(hostId) ?? Promise.resolve()).then(run, run);
  allocationQueues.set(
    hostId,
    result.catch(() => undefined),
  );
  return result;
}
