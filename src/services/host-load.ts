import os from "node:os";
import { inLinuxContainer } from "./host-container.js";

/**
 * The host's CPU load, on every platform Mullion runs on.
 *
 * Two readings. The average number of busy logical cores over about the last
 * minute, from the change in `os.cpus()[].times` (0 to the usable core count),
 * is sampled everywhere. `hostLoad1m()` is the Unix load average, except where
 * that says nothing about this host, and then it is the busy cores:
 *
 *  - Windows: `os.loadavg()` is always `[0, 0, 0]`, which placement would read
 *    as an idle machine.
 *  - A Linux container: `/proc/loadavg` can count the whole physical server's
 *    threads, while `/proc/stat` (under LXC's lxcfs) is limited to the
 *    container.
 *
 * Load per core stays comparable between the two, but a load average also
 * counts waiting work, so it can exceed the core count; busy cores cannot.
 *
 * Reading those counters is one cheap in-process call: no child process.
 */

export const HOST_LOAD_SAMPLE_INTERVAL_MS = 5_000;
const WINDOW_MS = 60_000;
/** One more than the intervals in the window: N intervals need N+1 samples. */
const MAX_SAMPLES = WINDOW_MS / HOST_LOAD_SAMPLE_INTERVAL_MS + 1;
/**
 * The least counter time (ms, averaged per core) a fresh reading must cover to
 * be used on its own. The counters tick in ~16 ms steps on Windows, so a
 * shorter span reads as 0% or 100% at random.
 */
const MIN_INTERVAL_MS = 1_000;

/** One snapshot: each logical core's cumulative counters. */
export type CpuSnapshot = Array<os.CpuInfo["times"]>;

interface CoreDelta {
  idle: number;
  total: number;
}

/** A core's counter change, or null when a counter went backwards. */
function coreDelta(previous: os.CpuInfo["times"], next: os.CpuInfo["times"]): CoreDelta | null {
  const deltas = [
    next.user - previous.user,
    next.nice - previous.nice,
    next.sys - previous.sys,
    next.irq - previous.irq,
    next.idle - previous.idle,
  ];
  if (deltas.some((delta) => !(delta >= 0))) return null;
  return { idle: deltas[4], total: deltas.reduce((sum, delta) => sum + delta, 0) };
}

/**
 * The average number of busy logical cores between two snapshots.
 *
 * A core with a counter that went backwards, or with no elapsed time, or that
 * exists in only one snapshot, is left out, and the others stand for it.
 * Returns null when no core is left to measure.
 */
export function busyCores(previous: CpuSnapshot, next: CpuSnapshot): number | null {
  let busy = 0;
  let measured = 0;
  for (let core = 0; core < Math.min(previous.length, next.length); core++) {
    const delta = coreDelta(previous[core], next[core]);
    if (!delta || delta.total <= 0) continue;
    busy += 1 - delta.idle / delta.total;
    measured++;
  }
  return measured === 0 ? null : (busy / measured) * next.length;
}

function snapshot(): CpuSnapshot {
  return os.cpus().map((cpu) => cpu.times);
}

/** True when `next` cannot continue the window `previous` belongs to. */
function discontinuous(previous: CpuSnapshot, next: CpuSnapshot): boolean {
  return (
    previous.length !== next.length || next.some((times, core) => !coreDelta(previous[core], times))
  );
}

/** Oldest first. Empty unless a sampler is running. */
let samples: CpuSnapshot[] = [];
let timer: NodeJS.Timeout | undefined;
let users = 0;

function takeSample(): void {
  const next = snapshot();
  const last = samples.at(-1);
  if (last && discontinuous(last, next)) samples = [];
  samples.push(next);
  if (samples.length > MAX_SAMPLES) samples.shift();
}

/**
 * The busy cores, never more than this process may use: a CPU quota can allow
 * fewer cores than the counters show.
 */
function usable(load: number | null): number | null {
  return load === null ? null : Math.min(load, os.availableParallelism());
}

/**
 * The busy cores over the sampled window, or null until there is a usable
 * reading: no sampler, or one that has not covered enough time yet.
 */
export function hostBusyCores1m(): number | null {
  return usable(recentBusyCores());
}

function recentBusyCores(): number | null {
  if (samples.length >= 2) {
    const load = busyCores(samples[0], samples[samples.length - 1]);
    if (load !== null) return load;
  }
  // Not a full interval yet: measure from the one sample to now.
  const now = snapshot();
  const [first] = samples;
  if (first && !discontinuous(first, now)) {
    const elapsed = now.reduce((sum, times, core) => sum + coreDelta(first[core], times)!.total, 0);
    if (elapsed >= MIN_INTERVAL_MS * now.length) return busyCores(first, now);
  }
  return null;
}

/** The busy cores, and failing a recent reading, those since boot (every counter starts at zero). */
function busyCoresLoad(): number {
  const recent = hostBusyCores1m();
  if (recent !== null) return recent;
  const now = snapshot();
  const boot = now.map(() => ({ user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }));
  return usable(busyCores(boot, now)) ?? 0;
}

/** What `hostLoad1m()` reads on this host. */
export function hostLoadSource(): "loadavg" | "busy-cores" {
  return process.platform === "win32" || inLinuxContainer() ? "busy-cores" : "loadavg";
}

export function hostLoad1m(): number {
  if (hostLoadSource() === "loadavg") return os.loadavg()[0] ?? 0;
  return busyCoresLoad();
}

/**
 * Keeps the busy-cores window filled. Returns the stop function; the one shared
 * timer ends when the last caller has stopped.
 */
export function startHostLoadSampling(): () => void {
  if (users++ === 0) {
    takeSample();
    timer = setInterval(takeSample, HOST_LOAD_SAMPLE_INTERVAL_MS);
    timer.unref();
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (--users > 0) return;
    clearInterval(timer);
    timer = undefined;
    samples = [];
  };
}
