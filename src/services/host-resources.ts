import os from "node:os";
import type { BackgroundPoolLimits } from "./scope/types.js";

/**
 * Returns the number of online, available CPU cores on this host.
 * Uses `os.availableParallelism()` when available (Node 19.4+), falling back
 * to `os.cpus()?.length`, and defaulting to 4 if neither reports valid cores.
 */
export function getAvailableHostCores(osModule: typeof os = os): number {
  try {
    if (typeof osModule.availableParallelism === "function") {
      const cores = osModule.availableParallelism();
      if (typeof cores === "number" && cores > 0) return cores;
    }
    const cpus = osModule.cpus();
    if (Array.isArray(cpus) && cpus.length > 0) return cpus.length;
  } catch {
    // Non-standard runtime or procfs unreadable — fall through to default.
  }
  return 4;
}

/**
 * Computes the cgroup v2 CPUQuota percentage for unattended Task Master sessions.
 * Allocates ~45% of total host capacity to ONE session. It does not limit
 * background sessions together — the shared pool (computeBackgroundPool) does.
 *
 * Examples:
 *  - 14 cores -> 6 cores (600%)
 *  - 8 cores  -> 3 cores (300%)
 *  - 4 cores  -> 2 cores (200%)
 *  - 2 cores  -> 2 cores (200%, minimum floor)
 */
export function computeTaskMasterCpuQuota(totalCores: number): number {
  const quotaCores = Math.max(2, Math.floor(totalCores * 0.45));
  return quotaCores * 100;
}

/** Share of the host's cores that all background sessions get together. */
export const DEFAULT_BACKGROUND_CPU_PERCENT = 70;
/** Share of the host's memory past which all background sessions are throttled. */
export const DEFAULT_BACKGROUND_MEMORY_PERCENT = 70;

/**
 * The limits of the pool that holds every background session of a host.
 * Memory is computed in bytes from the caller's `os.totalmem()`: systemd
 * resolves `MemoryHigh=70%` against the physical host's memory, even inside a
 * container that has far less.
 */
export function computeBackgroundPool({
  totalCores,
  totalMemoryBytes,
  cpuPercent = DEFAULT_BACKGROUND_CPU_PERCENT,
  memoryPercent = DEFAULT_BACKGROUND_MEMORY_PERCENT,
}: {
  totalCores: number;
  totalMemoryBytes: number;
  cpuPercent?: number;
  memoryPercent?: number;
}): BackgroundPoolLimits {
  return {
    cpuQuotaPercent: Math.max(1, Math.floor((totalCores * cpuPercent) / 100)) * 100,
    memoryHighBytes: Math.floor((totalMemoryBytes * memoryPercent) / 100),
  };
}

/**
 * The host's resolved manual-session CPU quota — MULLION_SESSION_CPU_QUOTA
 * (src/plugins/env.ts), the cgroup v2 `CPUQuota` override for MANUAL session
 * scopes, e.g. "400%".
 *
 * It is a HOST-level boot constant, not a per-session one: every manual
 * session on this host gets the same override, exactly like the task-master
 * quota computed above. So it is resolved once at boot by the pty plugin
 * (where app.config lives) and read here, rather than copied into every
 * Session.
 *
 * It used to be read straight out of `process.env` by buildLaunchPlan, and
 * that never worked for a quota set in `.env`: env.ts loads `.env` itself
 * (`dotenv: false`) and deliberately never writes it into `process.env`, so
 * the value `.env.example` tells operators to set never reached the plan — and
 * the session ran at 100% burst capacity instead.
 */
let hostCpuQuota: string | undefined;

/**
 * Records the host's resolved manual-session CPU quota. Called once, by the
 * pty plugin, at boot — on every role that spawns sessions (the primary and
 * an agent host both), because a session's scope belongs to the host that
 * owns it and each host resolves its own quota.
 */
export function setHostCpuQuota(value: string | undefined): void {
  // The config schema defaults MULLION_SESSION_CPU_QUOTA to "" (empty = no
  // override), so normalise that to undefined here: the getter's contract is
  // "undefined for none", and a caller that ever tests `!== undefined`
  // must not see "" and read it as a configured-but-empty quota.
  hostCpuQuota = value || undefined;
}

/** The host's manual-session CPU quota, or undefined for none. */
export function getHostCpuQuota(): string | undefined {
  return hostCpuQuota;
}

/**
 * Valid `MULLION_SESSION_MEMORY_HIGH` / `MemoryHigh=` format. Requires a
 * `K`/`M`/`G`/`T` size suffix or `%` so a bare integer like `"4"` cannot
 * silently throttle every session to 4 bytes (systemd parses bare integers
 * as bytes).
 */
export const MEMORY_HIGH_PATTERN = /^[1-9]\d*(?:[KMGT]|%)$/;

/** Returns true when `value` matches {@link MEMORY_HIGH_PATTERN}. */
export function isValidMemoryHigh(value: string): boolean {
  return MEMORY_HIGH_PATTERN.test(value);
}

/**
 * The host's resolved session MemoryHigh soft throttle limit —
 * MULLION_SESSION_MEMORY_HIGH (src/plugins/env.ts), e.g. "4G" or "75%".
 * Resolved once at boot by the pty plugin (where app.config lives), matching
 * setHostCpuQuota/getHostCpuQuota above.
 */
let hostMemoryHigh: string | undefined;

export function setHostMemoryHigh(value: string | undefined): void {
  hostMemoryHigh = value || undefined;
}

/** The host's session MemoryHigh override, or undefined for none. */
export function getHostMemoryHigh(): string | undefined {
  return hostMemoryHigh;
}

/**
 * Computes the recommended worker concurrency for greedy test/build tools
 * based on the host's core count and instantaneous 1-minute load average.
 *
 * Rules:
 *  - Low load (< 35% capacity): Full burst capacity (all cores).
 *  - Moderate load (< 75% capacity): Half capacity.
 *  - High contention (>= 75% capacity): Conservative floor (25% capacity, min 2).
 */
export function computeAdaptiveWorkers(totalCores: number, load1m: number): number {
  const safeCores = Math.max(1, totalCores);
  if (load1m < safeCores * 0.35) {
    return safeCores;
  }
  if (load1m < safeCores * 0.75) {
    return Math.max(2, Math.ceil(safeCores / 2));
  }
  return Math.max(2, Math.floor(safeCores / 4));
}
