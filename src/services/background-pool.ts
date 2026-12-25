import os from "node:os";
import type { FastifyInstance } from "fastify";
import {
  DEFAULT_BACKGROUND_CPU_PERCENT,
  DEFAULT_BACKGROUND_MEMORY_PERCENT,
} from "../shared/background-pool.js";
import { computeBackgroundPool, getAvailableHostCores } from "./host-resources.js";
import { BackgroundPoolWriter } from "./background-pool-writer.js";
import { RESOURCE_SAMPLE_INTERVAL_MS, type ResourceSampler } from "./resource-usage.js";
import { getHostRow, isHostApproved, LOCAL_HOST_ID } from "./host-registry.js";
import { HostRequestError, getRemoteHostClient } from "./remote-host-client.js";

// Issue #4205 — applying a host's background CPU and memory share. Each host
// turns the percentages into limits from its own cores and memory.

export interface BackgroundShare {
  cpuPercent: number;
  memoryPercent: number;
  /** Absent means the default. */
  borrowPercent?: number;
}

/** With no sample for this long, a borrowed limit goes back to the guaranteed one. */
export const BORROW_WATCHDOG_MS = 3 * RESOURCE_SAMPLE_INTERVAL_MS;

interface HostPool {
  /** What was last applied to this host, for the resource manager. */
  share: BackgroundShare;
  writer: BackgroundPoolWriter;
  /** Set from a write above the guaranteed cores until one at them succeeds. */
  borrowed: boolean;
  /** Counts the writes, to tell whether a finished one is still the newest. */
  writes: number;
  watchdog?: NodeJS.Timeout;
  stopped: boolean;
}

// Keyed by the PtyManager: every encapsulated `app` shares it.
const pools = new WeakMap<object, HostPool>();

function hostPool(app: FastifyInstance): HostPool {
  let pool = pools.get(app.pty);
  if (!pool) {
    pool = {
      share: {
        cpuPercent: DEFAULT_BACKGROUND_CPU_PERCENT,
        memoryPercent: DEFAULT_BACKGROUND_MEMORY_PERCENT,
      },
      writer: new BackgroundPoolWriter((limits) => app.pty.applyBackgroundPool(limits)),
      borrowed: false,
      writes: 0,
      stopped: false,
    };
    pools.set(app.pty, pool);
  }
  return pool;
}

export function currentBackgroundShare(app: FastifyInstance): BackgroundShare {
  return hostPool(app).share;
}

/**
 * Writes the pool's limits: the manager's cores for all while it has a
 * decision and `borrow` is set, else the guaranteed ones.
 */
function writeLimits(app: FastifyInstance, borrow: boolean): Promise<void> {
  const pool = hostPool(app);
  const limits = computeBackgroundPool({
    totalCores: getAvailableHostCores(),
    totalMemoryBytes: os.totalmem(),
    cpuPercent: pool.share.cpuPercent,
    memoryPercent: pool.share.memoryPercent,
  });
  const cores = borrow ? app.resourceManager?.current()?.coresForAll : undefined;
  const above = cores !== undefined && cores * 100 > limits.cpuQuotaPercent;
  if (cores !== undefined) limits.cpuQuotaPercent = cores * 100;
  if (above) pool.borrowed = true;
  const write = ++pool.writes;
  const written = pool.writer.write(limits).then(() => {
    // A newer write may be above the guaranteed cores.
    if (!above && write === pool.writes) pool.borrowed = false;
  });
  armWatchdog(app, pool);
  return written;
}

/** Gives a borrowed limit back when nothing renews it: sampling failed or hangs. */
function armWatchdog(app: FastifyInstance, pool: HostPool): void {
  clearTimeout(pool.watchdog);
  if (!pool.borrowed || pool.stopped) return;
  pool.watchdog = setTimeout(() => {
    writeLimits(app, false).catch((err: unknown) =>
      app.log.debug({ err }, "could not give borrowed cores back; trying again"),
    );
  }, BORROW_WATCHDOG_MS);
  pool.watchdog.unref();
}

/** Applies a share to THIS process's host. */
export function applyBackgroundShare(app: FastifyInstance, share: BackgroundShare): Promise<void> {
  hostPool(app).share = share;
  // A changed setting moves the manager's value at once.
  app.resourceManager?.evaluate();
  return writeLimits(app, true);
}

/**
 * Keeps the pool's CPU limit at the manager's value after each sample. Returns
 * the stop function, which goes back to the guaranteed value.
 */
export function followResourceManager(
  app: FastifyInstance,
  sampler: Pick<ResourceSampler, "onSample">,
): () => Promise<void> {
  const pool = hostPool(app);
  let failing = false;
  const unsubscribe = sampler.onSample(() => {
    writeLimits(app, true).then(
      () => {
        failing = false;
      },
      (err: unknown) => {
        if (!failing) {
          app.log.warn({ err }, "could not change the background CPU limit; trying again");
        }
        failing = true;
      },
    );
  });
  return async () => {
    unsubscribe();
    pool.stopped = true;
    clearTimeout(pool.watchdog);
    if (!pool.borrowed) return;
    await writeLimits(app, false).catch((err: unknown) =>
      app.log.warn({ err }, "could not give borrowed cores back"),
    );
  };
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
      // Not sent when unset: the host's own default applies.
      ...(row?.backgroundCpuBorrowPercent != null
        ? { borrowPercent: row.backgroundCpuBorrowPercent }
        : {}),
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
