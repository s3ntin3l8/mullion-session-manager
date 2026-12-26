import { execFile } from "node:child_process";
import { RESOURCE_THRESHOLDS } from "./resource-manager.js";

// The memory a macOS host can still give out (#4348). `os.freemem()` counts only
// unused pages there, not what the system can reclaim, so `vm_stat` is read.

/** `vm_stat` costs a process, so it is read no more often than this. */
export const DARWIN_MEMORY_INTERVAL_MS = 10_000;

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

function runVmStat(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("vm_stat", { timeout: 5_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/**
 * Returns the last reading and, when one is due, starts the next in the
 * background. Null until there is one, or when it is too old to be used.
 */
export function createDarwinMemoryReader(
  options: { run?: () => Promise<string>; now?: () => number } = {},
): () => number | null {
  const run = options.run ?? runVmStat;
  const now = options.now ?? (() => performance.now());
  let reading: { bytes: number; atMs: number } | null = null;
  let lastStartMs: number | null = null;
  return () => {
    const atMs = now();
    if (lastStartMs === null || atMs - lastStartMs >= DARWIN_MEMORY_INTERVAL_MS) {
      lastStartMs = atMs;
      run().then(
        (output) => {
          const bytes = parseVmStat(output);
          if (bytes !== null) reading = { bytes, atMs: now() };
        },
        // The next due read tries again.
        () => {},
      );
    }
    if (!reading || atMs - reading.atMs > RESOURCE_THRESHOLDS.reportMaxAgeMs) return null;
    return reading.bytes;
  };
}
