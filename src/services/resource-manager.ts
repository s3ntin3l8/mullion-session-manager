import type { HostResources, HostSessionResources } from "../shared/types.js";
import { backgroundCpuCores, borrowCeiling } from "../shared/background-pool.js";
import type { ResourceSampler } from "./resource-usage.js";

// Decides how many cores a host's background sessions may use together and what
// each one's share is (#4344). It only calculates: background-pool.ts applies the
// cores to the limit. The rules are in docs/sessions.md.

export { borrowCeiling };

export const RESOURCE_THRESHOLDS = {
  /** Never lent, so the server, its connections and terminals stay responsive. */
  reservePercent: 10,
  /** How long more cores must have been free before they are lent: growing slowly stops swinging. */
  raiseAfterMs: 30_000,
  /** The average everything else is judged by: short, so that cores are given back within seconds. */
  otherAverageMs: 10_000,
  /** The average a session is judged by: long enough to span a pause between two test files. */
  sessionAverageMs: 15_000,
  /** Using this much is work, with or without an agent in a turn. */
  workingCores: 0.5,
  /** Left to a working session above what it uses now, so that it can grow. */
  headroomCores: 1,
  /** What one test worker is assumed to need. */
  memoryPerWorkerBytes: 1024 ** 3,
  /** A test run with fewer workers than this barely runs in parallel. */
  minWorkers: 2,
} as const;

/** Float error must not cost a whole core: 30 * 0.9 is not exactly 27. */
const EPSILON = 1e-9;

export interface PoolState {
  cores: number;
  /** Set while the target has been above `cores` without a break. */
  raise: { sinceMs: number; lowestTarget: number } | null;
}

export interface SessionInput {
  id: string;
  inTurn: boolean;
  /** Average over `sessionAverageMs`; null when unknown. */
  busyCores: number | null;
}

export interface DecisionInput {
  nowMs: number;
  logicalCores: number;
  cpuPercent: number;
  borrowPercent?: number;
  /** Average over `otherAverageMs`; null when unknown. */
  otherBusyCores: number | null;
  sessions: SessionInput[];
  /** Memory still available to background sessions; null when unknown. */
  memoryAvailableBytes: number | null;
}

/** The cores the current reading alone would allow. */
export function targetCores(
  logicalCores: number,
  guaranteed: number,
  borrow: number,
  otherBusyCores: number | null,
): number {
  if (otherBusyCores === null) return guaranteed;
  const free = (logicalCores * (100 - RESOURCE_THRESHOLDS.reservePercent)) / 100 - otherBusyCores;
  return Math.min(borrow, Math.max(guaranteed, Math.floor(free + EPSILON)));
}

/** Lowers at once; raises only after `raiseAfterMs`, to the lowest target seen meanwhile. */
export function nextPool(
  previous: PoolState | null,
  target: number,
  guaranteed: number,
  borrow: number,
  nowMs: number,
): PoolState {
  // A changed setting applies at once.
  const cores = Math.min(borrow, Math.max(guaranteed, previous?.cores ?? guaranteed));
  if (target <= cores) return { cores: target, raise: null };
  // A raise under way was measured against other cores: it starts over.
  const raise = previous?.cores === cores ? previous.raise : null;
  const sinceMs = raise?.sinceMs ?? nowMs;
  const lowestTarget = Math.min(target, raise?.lowestTarget ?? target);
  if (nowMs - sinceMs >= RESOURCE_THRESHOLDS.raiseAfterMs) {
    return { cores: lowestTarget, raise: null };
  }
  return { cores, raise: { sinceMs, lowestTarget } };
}

export function isWorking(session: SessionInput): boolean {
  return (
    session.inTurn ||
    (session.busyCores !== null && session.busyCores >= RESOURCE_THRESHOLDS.workingCores)
  );
}

/** Each session's share of `coresForAll`, by id. */
export function sessionShares(coresForAll: number, sessions: SessionInput[]): Map<string, number> {
  const working = sessions.filter(isWorking);
  const fair = coresForAll / Math.max(1, working.length);
  const unused = new Map(
    working.map((s) => [
      s.id,
      s.busyCores === null
        ? 0
        : fair - Math.min(fair, s.busyCores + RESOURCE_THRESHOLDS.headroomCores),
    ]),
  );
  const totalUnused = [...unused.values()].reduce((sum, value) => sum + value, 0);
  return new Map(
    sessions.map((s) => {
      const own = unused.get(s.id);
      // Not working: its part if it started now.
      if (own === undefined) return [s.id, coresForAll / (working.length + 1)];
      return [s.id, fair + totalUnused - own];
    }),
  );
}

export function workerNumber(
  share: number,
  logicalCores: number,
  memoryAvailableBytes: number | null,
): number {
  const byMemory =
    memoryAvailableBytes === null
      ? Infinity
      : Math.floor(memoryAvailableBytes / RESOURCE_THRESHOLDS.memoryPerWorkerBytes);
  const wanted = Math.min(Math.floor(share + EPSILON), byMemory);
  return Math.min(logicalCores, Math.max(RESOURCE_THRESHOLDS.minWorkers, wanted));
}

export function decide(
  input: DecisionInput,
  previous: PoolState | null,
): { pool: PoolState; resources: HostResources } {
  const guaranteed = backgroundCpuCores(input.logicalCores, input.cpuPercent);
  const borrow = borrowCeiling(input.logicalCores, guaranteed, input.borrowPercent);
  const target = targetCores(input.logicalCores, guaranteed, borrow, input.otherBusyCores);
  const pool = nextPool(previous, target, guaranteed, borrow, input.nowMs);
  const shares = sessionShares(pool.cores, input.sessions);
  // A test run keeps its workers when borrowed cores are taken back.
  const workerShares = sessionShares(Math.min(pool.cores, guaranteed), input.sessions);
  const sessions: Record<string, HostSessionResources> = {};
  for (const session of input.sessions) {
    sessions[session.id] = {
      busyCores: session.busyCores,
      share: Math.round(shares.get(session.id)! * 100) / 100,
      workers: workerNumber(
        workerShares.get(session.id)!,
        input.logicalCores,
        input.memoryAvailableBytes,
      ),
      working: isWorking(session),
    };
  }
  return {
    pool,
    resources: {
      coresForAll: pool.cores,
      guaranteedCores: guaranteed,
      borrowCores: borrow,
      otherBusyCores: input.otherBusyCores,
      sessions,
    },
  };
}

/**
 * What the background pool still has, and no more than the host has free. A
 * session whose memory is unknown only counts through the host's free memory.
 */
export function availableMemoryBytes(
  totalBytes: number,
  memoryPercent: number,
  freeBytes: number | null,
  sessionBytes: Array<number | null>,
): number | null {
  if (freeBytes === null) return null;
  const used = sessionBytes.reduce<number>((sum, bytes) => sum + (bytes ?? 0), 0);
  return Math.max(0, Math.min((totalBytes * memoryPercent) / 100 - used, freeBytes));
}

export interface ResourceManagerDependencies {
  sampler: Pick<ResourceSampler, "latest" | "average" | "onSample">;
  logicalCores: () => number;
  sessionIds: () => string[];
  inTurn: (id: string) => boolean;
  share: () => { cpuPercent: number; memoryPercent: number; borrowPercent?: number };
  totalMemoryBytes: () => number;
  /** Null where the OS does not report memory that is available. */
  freeMemoryBytes: () => number | null;
  now?: () => number;
  log: {
    info: (details: object, message: string) => void;
    warn: (details: object, message: string) => void;
  };
}

export interface ResourceManager {
  evaluate(): void;
  /** The number of test workers for a background session that is about to launch. */
  workersForLaunch(id: string): number;
  /** The current decision, or null while no background session runs. */
  current(): HostResources | null;
  /** Called when the cores, or a session's share, worker number or working state changed. */
  subscribe(listener: (resources: HostResources | null) => void): () => void;
  stop(): void;
}

/** What subscribers are told about; the readings alone are not a change. */
function decidedValues(resources: HostResources | null): string {
  if (!resources) return "";
  return JSON.stringify([
    resources.coresForAll,
    Object.entries(resources.sessions).map(([id, s]) => [id, s.share, s.workers, s.working]),
  ]);
}

/** Evaluates the rules after each sample and keeps the decision in memory. */
export function createResourceManager(deps: ResourceManagerDependencies): ResourceManager {
  const now = deps.now ?? (() => performance.now());
  const listeners = new Set<(resources: HostResources | null) => void>();
  let pool: PoolState | null = null;
  let resources: HostResources | null = null;

  function publish(next: HostResources | null): void {
    const changed = decidedValues(next) !== decidedValues(resources);
    resources = next;
    if (!changed) return;
    for (const listener of listeners) {
      try {
        listener(next);
      } catch (err) {
        deps.log.warn({ err }, "a resource manager subscriber failed");
      }
    }
  }

  function decideFor(ids: string[]) {
    const { cpuPercent, memoryPercent, borrowPercent } = deps.share();
    const usage = deps.sampler.average(RESOURCE_THRESHOLDS.sessionAverageMs).sessions;
    const otherBusyCores = deps.sampler.average(RESOURCE_THRESHOLDS.otherAverageMs).otherBusyCores;
    const latest = deps.sampler.latest();
    const decision = decide(
      {
        nowMs: now(),
        logicalCores: deps.logicalCores(),
        cpuPercent,
        borrowPercent,
        otherBusyCores,
        sessions: ids.map((id) => ({
          id,
          inTurn: deps.inTurn(id),
          busyCores: usage.get(id) ?? null,
        })),
        memoryAvailableBytes: availableMemoryBytes(
          deps.totalMemoryBytes(),
          memoryPercent,
          deps.freeMemoryBytes(),
          [...(latest?.sessions.values() ?? [])].map((s) => s.memoryBytes),
        ),
      },
      pool,
    );
    return { decision, otherBusyCores };
  }

  function evaluate(): void {
    const ids = deps.sessionIds();
    if (ids.length === 0) {
      pool = null;
      publish(null);
      return;
    }
    const { decision: next, otherBusyCores } = decideFor(ids);
    if (pool && pool.cores !== next.pool.cores) {
      deps.log.info(
        { from: pool.cores, to: next.pool.cores, otherBusyCores },
        "cores for background sessions changed",
      );
    }
    pool = next.pool;
    publish(next.resources);
  }

  const unsubscribe = deps.sampler.onSample(evaluate);

  return {
    evaluate,
    workersForLaunch(id) {
      // Decided as if it already ran; nothing is kept.
      const ids = [...deps.sessionIds().filter((other) => other !== id), id];
      return decideFor(ids).decision.resources.sessions[id]!.workers;
    },
    current: () => (deps.sessionIds().length === 0 ? null : resources),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      unsubscribe();
      listeners.clear();
    },
  };
}
