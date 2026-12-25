import os from "node:os";
import { busyCores, type CpuSnapshot } from "./host-load.js";

// How much CPU each running background session, and everything else on this
// host, uses. It only measures: nothing here changes a limit. An unknown
// reading is null, and is never counted as 0.

export const RESOURCE_SAMPLE_INTERVAL_MS = 5_000;
/** `ps` on macOS costs a process per sample, so it is read half as often. */
export const RESOURCE_SAMPLE_INTERVAL_DARWIN_MS = 10_000;
export const RESOURCE_HISTORY_MS = 60_000;

/** The raw counters taken at one moment. */
export interface ResourceSnapshot {
  atMs: number;
  cpus: CpuSnapshot;
  /** The running background sessions. */
  sessionIds: string[];
  /** Cumulative CPU time per session; an id is absent when unreadable. */
  cpuUsec: Map<string, number>;
  memoryBytes: Map<string, number>;
}

export interface SessionUsageReading {
  busyCores: number | null;
  memoryBytes: number | null;
}

/** What was used over one interval, ending at `atMs`. */
export interface ResourceReading {
  atMs: number;
  intervalMs: number;
  hostBusyCores: number | null;
  sessions: Map<string, SessionUsageReading>;
  /** The host's busy cores minus the background sessions'; null if any is unknown. */
  otherBusyCores: number | null;
}

export interface ResourceAverage {
  sessions: Map<string, number | null>;
  otherBusyCores: number | null;
}

export function computeReading(
  previous: ResourceSnapshot,
  next: ResourceSnapshot,
): ResourceReading {
  const intervalMs = next.atMs - previous.atMs;
  const host = intervalMs > 0 ? busyCores(previous.cpus, next.cpus) : null;
  const sessions = new Map<string, SessionUsageReading>();
  let background: number | null = 0;
  for (const id of next.sessionIds) {
    const before = previous.cpuUsec.get(id);
    const after = next.cpuUsec.get(id);
    // A counter that went backwards is a new scope or a new process: unknown.
    const busy =
      intervalMs > 0 && before !== undefined && after !== undefined && after >= before
        ? (after - before) / (intervalMs * 1000)
        : null;
    sessions.set(id, { busyCores: busy, memoryBytes: next.memoryBytes.get(id) ?? null });
    background = background === null || busy === null ? null : background + busy;
  }
  return {
    atMs: next.atMs,
    intervalMs,
    hostBusyCores: host,
    sessions,
    otherBusyCores: host === null || background === null ? null : Math.max(0, host - background),
  };
}

/** Time-weighted mean of the known values; null when there is none. */
function weightedMean(values: Array<[value: number | null, weight: number]>): number | null {
  let sum = 0;
  let weight = 0;
  for (const [value, interval] of values) {
    if (value === null) continue;
    sum += value * interval;
    weight += interval;
  }
  return weight > 0 ? sum / weight : null;
}

/** The average over the last `spanMs`, for the sessions of the latest reading. */
export function averageReadings(
  readings: ResourceReading[],
  spanMs: number,
  nowMs: number,
): ResourceAverage {
  const recent = readings.filter((reading) => reading.atMs > nowMs - spanMs);
  const sessions = new Map<string, number | null>();
  for (const id of recent.at(-1)?.sessions.keys() ?? []) {
    sessions.set(
      id,
      weightedMean(recent.map((r) => [r.sessions.get(id)?.busyCores ?? null, r.intervalMs])),
    );
  }
  return {
    sessions,
    otherBusyCores: weightedMean(recent.map((r) => [r.otherBusyCores, r.intervalMs])),
  };
}

export interface ResourceSamplerDependencies {
  backgroundSessionIds: () => string[];
  sampleCpu: (ids: string[]) => Promise<Map<string, number>>;
  sampleMemory: (ids: string[]) => Promise<Map<string, number>>;
  intervalMs?: number;
  cpus?: () => CpuSnapshot;
  now?: () => number;
  onError?: (err: unknown) => void;
}

export interface ResourceSampler {
  /** Start the timer if a background session is running. */
  sync(): void;
  isRunning(): boolean;
  latest(): ResourceReading | null;
  average(spanMs: number): ResourceAverage;
  /** Called after each sample, and when the last background session ends. */
  onSample(listener: () => void): () => void;
  stop(): void;
}

/**
 * Samples on an unref'd timer that exists only while a background session
 * runs: `sync()` starts it, and the first tick that finds none ends it.
 */
export function createResourceSampler(deps: ResourceSamplerDependencies): ResourceSampler {
  const intervalMs =
    deps.intervalMs ??
    (process.platform === "darwin"
      ? RESOURCE_SAMPLE_INTERVAL_DARWIN_MS
      : RESOURCE_SAMPLE_INTERVAL_MS);
  const cpus = deps.cpus ?? (() => os.cpus().map((cpu) => cpu.times));
  const now = deps.now ?? (() => performance.now());

  let timer: NodeJS.Timeout | undefined;
  let previous: ResourceSnapshot | null = null;
  let readings: ResourceReading[] = [];
  let sampling = false;
  let stopped = false;
  /** Bumped by disarm(), so a sample that outlives it is thrown away. */
  let generation = 0;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch (err) {
        deps.onError?.(err);
      }
    }
  }

  function disarm(): void {
    clearInterval(timer);
    timer = undefined;
    previous = null;
    readings = [];
    generation++;
  }

  async function sample(): Promise<void> {
    if (sampling) return;
    const sessionIds = deps.backgroundSessionIds();
    if (sessionIds.length === 0) {
      disarm();
      notify();
      return;
    }
    sampling = true;
    const started = generation;
    try {
      const cpuUsec = await deps.sampleCpu(sessionIds);
      // Both clocks are read right after the sessions' counters, so that the
      // host's interval and the sessions' cover the same time.
      const atMs = now();
      const hostCpus = cpus();
      // Only for sessions already found: the others' scopes are unresolved.
      const memoryBytes = await deps.sampleMemory([...cpuUsec.keys()]);
      if (started !== generation) return;
      const next = { atMs, cpus: hostCpus, sessionIds, cpuUsec, memoryBytes };
      if (previous) {
        readings.push(computeReading(previous, next));
        readings = readings.filter((r) => r.atMs > atMs - RESOURCE_HISTORY_MS);
      }
      previous = next;
      notify();
    } catch (err) {
      deps.onError?.(err);
    } finally {
      sampling = false;
    }
  }

  return {
    sync() {
      if (stopped || timer || deps.backgroundSessionIds().length === 0) return;
      timer = setInterval(() => void sample(), intervalMs);
      timer.unref();
      void sample();
    },
    isRunning: () => timer !== undefined,
    latest: () => readings.at(-1) ?? null,
    average: (spanMs) => averageReadings(readings, spanMs, now()),
    onSample(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      stopped = true;
      disarm();
    },
  };
}
