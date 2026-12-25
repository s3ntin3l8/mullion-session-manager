import os from "node:os";
import type { FastifyInstance } from "fastify";
import {
  DEFAULT_BACKGROUND_CPU_PERCENT,
  DEFAULT_BACKGROUND_MEMORY_PERCENT,
} from "../shared/background-pool.js";
import { computeBackgroundPool, getAvailableHostCores } from "./host-resources.js";
import { getHostRow, isHostApproved, LOCAL_HOST_ID } from "./host-registry.js";
import { HostRequestError, getRemoteHostClient } from "./remote-host-client.js";

// Issue #4205 — applying a host's background CPU and memory share. Each host
// turns the percentages into limits from its own cores and memory.

export interface BackgroundShare {
  cpuPercent: number;
  memoryPercent: number;
}

// What was last applied to this host, for the resource manager.
const applied = new WeakMap<object, BackgroundShare>();

export function currentBackgroundShare(app: FastifyInstance): BackgroundShare {
  return (
    applied.get(app.pty) ?? {
      cpuPercent: DEFAULT_BACKGROUND_CPU_PERCENT,
      memoryPercent: DEFAULT_BACKGROUND_MEMORY_PERCENT,
    }
  );
}

/** Applies a share to THIS process's host. */
export function applyBackgroundShare(app: FastifyInstance, share: BackgroundShare): Promise<void> {
  applied.set(app.pty, share);
  return app.pty.applyBackgroundPool(
    computeBackgroundPool({
      totalCores: getAvailableHostCores(),
      totalMemoryBytes: os.totalmem(),
      ...share,
    }),
  );
}

// One send per host at a time, so an older value can never land after a newer
// one. Keyed by the PtyManager: every encapsulated `app` shares it.
const inFlight = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Applies a host's stored share: the local host directly, a remote one through
 * its agent. Never rejects — the setting is already saved, and it is sent again
 * at the next boot or channel connect. With nothing in flight the local apply
 * starts before this returns, so a launch racing boot waits for its outcome.
 */
export function syncBackgroundPool(app: FastifyInstance, hostId: string): Promise<void> {
  let queue = inFlight.get(app.pty);
  if (!queue) inFlight.set(app.pty, (queue = new Map()));
  const pending = queue;
  const previous = pending.get(hostId);
  const next: Promise<void> = (
    previous ? previous.then(() => send(app, hostId)) : send(app, hostId)
  ).finally(() => {
    if (pending.get(hostId) === next) pending.delete(hostId);
  });
  pending.set(hostId, next);
  return next;
}

async function send(app: FastifyInstance, hostId: string): Promise<void> {
  try {
    // An agent has no database: its own boot applies the default.
    const row = app.db ? getHostRow(app, hostId) : undefined;
    const share = {
      cpuPercent: row?.backgroundCpuPercent ?? DEFAULT_BACKGROUND_CPU_PERCENT,
      memoryPercent: row?.backgroundMemoryPercent ?? DEFAULT_BACKGROUND_MEMORY_PERCENT,
    };
    if (hostId === LOCAL_HOST_ID) {
      await applyBackgroundShare(app, share);
    } else if (row && isHostApproved(row)) {
      await getRemoteHostClient(app, hostId).config.setBackgroundPool(share);
    }
  } catch (err) {
    if (hostId === LOCAL_HOST_ID) {
      app.log.warn(
        { err },
        "could not limit background sessions together; they launch without a shared limit",
      );
    } else if (err instanceof HostRequestError && err.statusCode === 404) {
      app.log.warn({ hostId }, "host has no background-pool route; update the agent");
    } else {
      app.log.warn({ err, hostId }, "could not apply the background share to host");
    }
  }
}
