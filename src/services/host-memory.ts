import { startProgram, type StartedProgram } from "./host-program.js";
import { RESOURCE_THRESHOLDS } from "./resource-manager.js";

// The memory a macOS host can still give out (#4348). `os.freemem()` counts only
// unused pages there, not what the system can reclaim, so `vm_stat` is read.

/** `vm_stat` costs a process, so it is read no more often than this. */
export const DARWIN_MEMORY_INTERVAL_MS = 10_000;
/** A `vm_stat` still running after this long is killed. */
export const DARWIN_MEMORY_TIMEOUT_MS = 5_000;

const RECLAIMABLE_PAGES = ["free", "inactive", "speculative", "purgeable"];

/** Free and reclaimable bytes from `vm_stat`'s output, or null if unreadable. */
export function parseVmStat(output: string): number | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  let pages = 0;
  for (const name of RECLAIMABLE_PAGES) {
    const count = new RegExp(`^Pages ${name}:\\s+(\\d+)`, "m").exec(output)?.[1];
    if (count === undefined) return null;
    pages += Number(count);
  }
  return pageSize > 0 ? pages * pageSize : null;
}

/**
 * `read` returns the last reading and, when one is due, starts the next in the
 * background, never two at a time. Null until there is one, or when it is too
 * old to be used. `stop` resolves once no `vm_stat` is left.
 */
export function createDarwinMemoryReader(
  options: { start?: () => StartedProgram; now?: () => number } = {},
): { read(): number | null; stop(): Promise<void> } {
  const start = options.start ?? (() => startProgram("vm_stat", []));
  const now = options.now ?? (() => performance.now());
  let reading: { bytes: number; atMs: number } | null = null;
  let lastStartMs: number | null = null;
  let running: StartedProgram | null = null;
  let stopped = false;

  function refresh(): void {
    let program: StartedProgram;
    try {
      program = start();
    } catch {
      return; // The next due read tries again.
    }
    running = program;
    const timeout = setTimeout(() => program.kill(), DARWIN_MEMORY_TIMEOUT_MS);
    timeout.unref();
    const finished = (stdout: string | null) => {
      clearTimeout(timeout);
      running = null;
      const bytes = stdout === null ? null : parseVmStat(stdout);
      if (bytes !== null) reading = { bytes, atMs: now() };
    };
    void program.done.then(
      (result) => finished(result?.stdout ?? null),
      () => finished(null),
    );
  }

  return {
    read() {
      const atMs = now();
      const due = lastStartMs === null || atMs - lastStartMs >= DARWIN_MEMORY_INTERVAL_MS;
      if (due && !running && !stopped) {
        lastStartMs = atMs;
        refresh();
      }
      if (!reading || atMs - reading.atMs > RESOURCE_THRESHOLDS.reportMaxAgeMs) return null;
      return reading.bytes;
    },
    async stop() {
      stopped = true;
      running?.kill();
      running?.hold?.();
      await running?.done.catch(() => {});
    },
  };
}
