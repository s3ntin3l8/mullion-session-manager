import type { HostOverload, HostResources, HostSessionResources } from "../shared/types.js";
import { backgroundCpuCores, borrowCeiling } from "../shared/background-pool.js";
import { RESOURCE_SAMPLE_INTERVAL_MS, type ResourceSampler } from "./resource-usage.js";
import { busyCores, type CpuSnapshot } from "./host-load.js";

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
  // #4348 — when a host can take no further task.
  /** How long a condition must hold before it counts, and be gone before it ends. */
  overloadAfterMs: 60_000,
  /** The processor time one more task needs. */
  minCoresPerTask: 2,
  /** Below this many guaranteed cores, the processor rule needs a working session. */
  smallHostCores: 4,
  minFreeMemoryPercent: 10,
  maxMemoryLimitUsePercent: 90,
  /** A program start slower than this, twice in a row, is a slow host. */
  slowStartMs: 2_000,
  startCheckIntervalMs: 60_000,
  startCheckTimeoutMs: 10_000,
  /** A report older than this says nothing about the host now. */
  reportMaxAgeMs: 120_000,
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

/** A program start that was slow twice in a row (host-start-probe.ts). */
export interface SlowStart {
  /** When the first of those checks began, on the manager's clock. */
  sinceMs: number;
  /** How long the latest one took. */
  lastMs: number;
}

export interface OverloadReading {
  logicalCores: number;
  guaranteedCores: number;
  otherBusyCores: number | null;
  workingSessions: number;
  totalMemoryBytes: number;
  freeMemoryBytes: number | null;
  memoryPercent: number;
  /** What the background sessions use; an unknown session counts as nothing. */
  backgroundMemoryBytes: number;
  slowStart: SlowStart | null;
}

export interface OverloadCondition {
  rule: "cpu" | "memory" | "pool-memory" | "slow";
  reason: string;
  /** When it began to hold, where the reading itself knows that. */
  sinceMs?: number;
}

/** The overload rules that hold on this one reading (#4348). */
export function overloadConditions(reading: OverloadReading): OverloadCondition[] {
  const limits = RESOURCE_THRESHOLDS;
  const held: OverloadCondition[] = [];
  const { guaranteedCores: guaranteed, workingSessions } = reading;
  // With the rest of the host unknown, the guaranteed cores.
  const left =
    reading.otherBusyCores === null
      ? guaranteed
      : Math.min(
          guaranteed,
          (reading.logicalCores * (100 - limits.reservePercent)) / 100 - reading.otherBusyCores,
        );
  // A small host with nothing working could otherwise never clear the rule.
  if (
    (guaranteed >= limits.smallHostCores || workingSessions > 0) &&
    left / (workingSessions + 1) < limits.minCoresPerTask - EPSILON
  ) {
    held.push({
      rule: "cpu",
      reason: `less than ${limits.minCoresPerTask} processor cores are left for one more task`,
    });
  }
  const { totalMemoryBytes: total, freeMemoryBytes: free } = reading;
  if (free !== null && free < (total * limits.minFreeMemoryPercent) / 100) {
    held.push({
      rule: "memory",
      reason: `less than ${limits.minFreeMemoryPercent}% of its memory is free`,
    });
  }
  const memoryLimit = (total * reading.memoryPercent) / 100;
  if (reading.backgroundMemoryBytes > (memoryLimit * limits.maxMemoryLimitUsePercent) / 100) {
    held.push({
      rule: "pool-memory",
      reason: `background sessions use over ${limits.maxMemoryLimitUsePercent}% of their memory limit`,
    });
  }
  if (reading.slowStart) {
    const { lastMs, sinceMs } = reading.slowStart;
    const took =
      lastMs >= limits.startCheckTimeoutMs
        ? `more than ${limits.startCheckTimeoutMs / 1000} s`
        : `${Math.round(lastMs / 1000)} s`;
    held.push({ rule: "slow", reason: `starting a program takes ${took}`, sinceMs });
  }
  return held;
}

/**
 * Turns the conditions of each reading into the overload: it begins once one
 * has held for `overloadAfterMs` and ends once none has for as long. The reason
 * stays the one it began with, so that a waiting task's text does not change.
 */
export function createOverloadTracker(wallClock: () => Date = () => new Date()) {
  const since = new Map<OverloadCondition["rule"], number>();
  let overload: HostOverload | null = null;
  let clearSince: number | null = null;
  return {
    update(nowMs: number, held: OverloadCondition[]): HostOverload | null {
      for (const rule of since.keys()) {
        if (!held.some((condition) => condition.rule === rule)) since.delete(rule);
      }
      for (const condition of held) {
        if (!since.has(condition.rule)) since.set(condition.rule, condition.sinceMs ?? nowMs);
      }
      const after = RESOURCE_THRESHOLDS.overloadAfterMs;
      if (overload) {
        clearSince = held.length > 0 ? null : (clearSince ?? nowMs);
        if (clearSince !== null && nowMs - clearSince >= after) {
          overload = null;
          clearSince = null;
        }
        return overload;
      }
      const lasting = held.find((condition) => nowMs - since.get(condition.rule)! >= after);
      if (lasting) overload = { reason: lasting.reason, since: wallClock().toISOString() };
      return overload;
    },
    reset() {
      since.clear();
      overload = null;
      clearSince = null;
    },
  };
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
  /** Memory the overload rule judges, where `freeMemoryBytes` cannot say (macOS). */
  overloadFreeMemoryBytes?: () => number | null;
  /** With this, the host is also watched while no background session runs. */
  hostCpus?: () => CpuSnapshot;
  /** Times a program start; `poll` begins the next check when one is due. */
  startProbe?: { poll(): void; result(): SlowStart | null; reset(): void };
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
  /** The current decision. While no background session runs it is null, unless
   * the host is overloaded. */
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
    resources.overloaded?.reason,
    Object.entries(resources.sessions).map(([id, s]) => [id, s.share, s.workers, s.working]),
  ]);
}

/** Evaluates the rules after each sample and keeps the decision in memory. */
export function createResourceManager(deps: ResourceManagerDependencies): ResourceManager {
  const now = deps.now ?? (() => performance.now());
  const listeners = new Set<(resources: HostResources | null) => void>();
  let pool: PoolState | null = null;
  let resources: HostResources | null = null;
  let evaluatedAtMs = 0;
  const overload = createOverloadTracker();
  /** The last processor reading taken while no background session ran. */
  let idleCpus: CpuSnapshot | null = null;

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
    return { decision, otherBusyCores, memoryPercent, latest };
  }

  function judge(
    next: HostResources,
    reading: Pick<
      OverloadReading,
      "otherBusyCores" | "memoryPercent" | "backgroundMemoryBytes" | "slowStart"
    >,
  ): HostOverload | null {
    evaluatedAtMs = now();
    // The counters cover every CPU of the machine. Where this process may use
    // fewer (affinity, a CPU quota), which of them are its own is not known.
    const counted = deps.hostCpus?.().length;
    const unmatched = counted !== undefined && counted !== deps.logicalCores();
    const overloaded = overload.update(
      evaluatedAtMs,
      overloadConditions({
        ...reading,
        ...(unmatched ? { otherBusyCores: null } : {}),
        logicalCores: deps.logicalCores(),
        guaranteedCores: next.guaranteedCores,
        workingSessions: Object.values(next.sessions).filter((s) => s.working).length,
        totalMemoryBytes: deps.totalMemoryBytes(),
        freeMemoryBytes: (deps.overloadFreeMemoryBytes ?? deps.freeMemoryBytes)(),
      }),
    );
    if ((overloaded === null) !== !resources?.overloaded) {
      deps.log.info(
        { overloaded },
        overloaded ? "host is overloaded" : "host is no longer overloaded",
      );
    }
    return overloaded;
  }

  /** With no background session only the host itself is judged, and nothing is probed. */
  function evaluateIdle(): void {
    pool = null;
    deps.startProbe?.reset();
    const { cpuPercent, memoryPercent, borrowPercent } = deps.share();
    const cpus = deps.hostCpus?.() ?? null;
    const otherBusyCores = cpus && idleCpus ? busyCores(idleCpus, cpus) : null;
    idleCpus = cpus;
    const { resources: idle } = decide(
      {
        nowMs: now(),
        logicalCores: deps.logicalCores(),
        cpuPercent,
        borrowPercent,
        otherBusyCores,
        sessions: [],
        memoryAvailableBytes: null,
      },
      null,
    );
    const overloaded = judge(idle, {
      otherBusyCores,
      memoryPercent,
      backgroundMemoryBytes: 0,
      slowStart: null,
    });
    publish(overloaded ? { ...idle, overloaded } : null);
  }

  function evaluate(): void {
    const ids = deps.sessionIds();
    if (ids.length === 0) {
      evaluateIdle();
      return;
    }
    idleCpus = null;
    deps.startProbe?.poll();
    const { decision: next, otherBusyCores, memoryPercent, latest } = decideFor(ids);
    if (pool && pool.cores !== next.pool.cores) {
      deps.log.info(
        { from: pool.cores, to: next.pool.cores, otherBusyCores },
        "cores for background sessions changed",
      );
    }
    pool = next.pool;
    const overloaded = judge(next.resources, {
      otherBusyCores,
      memoryPercent,
      backgroundMemoryBytes: [...(latest?.sessions.values() ?? [])].reduce(
        (sum, session) => sum + (session.memoryBytes ?? 0),
        0,
      ),
      slowStart: deps.startProbe?.result() ?? null,
    });
    publish({ ...next.resources, overloaded });
  }

  // The sampler runs only while a background session does.
  let idleTimer: NodeJS.Timeout | undefined;
  if (deps.hostCpus) {
    idleTimer = setInterval(() => {
      try {
        if (deps.sessionIds().length === 0) evaluateIdle();
      } catch (err) {
        deps.log.warn({ err }, "could not judge the host's load");
      }
    }, RESOURCE_SAMPLE_INTERVAL_MS);
    idleTimer.unref();
  }

  const unsubscribe = deps.sampler.onSample(evaluate);

  return {
    evaluate,
    workersForLaunch(id) {
      // Decided as if it already ran; nothing is kept.
      const ids = [...deps.sessionIds().filter((other) => other !== id), id];
      return decideFor(ids).decision.resources.sessions[id]!.workers;
    },
    current() {
      if (!resources) return null;
      // Sampling failed or hangs: an old verdict must not hold tasks for ever.
      const stale = now() - evaluatedAtMs > RESOURCE_THRESHOLDS.reportMaxAgeMs;
      if (deps.sessionIds().length === 0) {
        return resources.overloaded && !stale ? { ...resources, sessions: {} } : null;
      }
      if (!stale) return resources;
      // Nor does an old reading say a session is still using the processor.
      const sessions = Object.fromEntries(
        Object.entries(resources.sessions).map(([id, s]) => [id, { ...s, busyCores: null }]),
      );
      return { ...resources, sessions, overloaded: null };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      clearInterval(idleTimer);
      unsubscribe();
      listeners.clear();
    },
  };
}
