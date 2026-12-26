import { startProgram, type ProgramResult, type StartedProgram } from "./host-program.js";
import { RESOURCE_THRESHOLDS, type SlowStart } from "./resource-manager.js";

// Times the start of `git --version` (#4348): a host can answer slowly with
// idle processors. At most one check at a time, one a minute, and only when
// the resource manager polls, which it does while a background session runs.

export function createStartProbe(
  options: { start?: () => StartedProgram; now?: () => number } = {},
) {
  const start = options.start ?? (() => startProgram("git", ["--version"]));
  const now = options.now ?? (() => performance.now());
  let running: StartedProgram | null = null;
  let lastStartMs: number | null = null;
  /** From when the running check's next slow count is measured. */
  let countedMs = 0;
  /** The checks that were slow without a fast one between them. */
  let slow: { count: number; sinceMs: number; lastMs: number } | null = null;
  /** Bumped by reset(), so that a check which outlives it counts for nothing. */
  let generation = 0;

  function record(startedMs: number, tookMs: number): void {
    slow =
      tookMs > RESOURCE_THRESHOLDS.slowStartMs
        ? { count: (slow?.count ?? 0) + 1, sinceMs: slow?.sinceMs ?? startedMs, lastMs: tookMs }
        : null;
  }

  /** Forgets the results, not when the last check began: the cadence holds
   * across a gap between background sessions. */
  function reset(): void {
    generation++;
    countedMs = now();
    running?.kill();
    slow = null;
  }

  return {
    poll(): void {
      const startedMs = now();
      if (running) {
        // A launch can hang for minutes: with no second process, each interval
        // it is still not gone counts as one more slow check.
        if (startedMs - countedMs >= RESOURCE_THRESHOLDS.startCheckIntervalMs) {
          record(countedMs, RESOURCE_THRESHOLDS.startCheckTimeoutMs);
          countedMs = startedMs;
        }
        return;
      }
      if (
        lastStartMs !== null &&
        startedMs - lastStartMs < RESOURCE_THRESHOLDS.startCheckIntervalMs
      ) {
        return;
      }
      lastStartMs = startedMs;
      countedMs = startedMs;
      const started = generation;
      let stopped = false;
      // Armed first: the deadline bounds the start itself, too.
      const timeout = setTimeout(() => {
        stopped = true;
        if (started === generation) record(startedMs, RESOURCE_THRESHOLDS.startCheckTimeoutMs);
        running?.kill();
      }, RESOURCE_THRESHOLDS.startCheckTimeoutMs);
      timeout.unref();
      let program: StartedProgram;
      try {
        program = start();
      } catch {
        clearTimeout(timeout);
        return;
      }
      running = program;
      const finished = (result: ProgramResult | void) => {
        clearTimeout(timeout);
        // A stopped check still blocks the next one until its process is gone.
        if (running === program) running = null;
        if (!stopped && started === generation)
          record(startedMs, result?.tookMs ?? now() - startedMs);
      };
      void program.done.then(finished, () => finished());
    },
    result(): SlowStart | null {
      return slow && slow.count >= 2 ? { sinceMs: slow.sinceMs, lastMs: slow.lastMs } : null;
    },
    reset,
    /**
     * reset(), then waits until a running check's process is gone. No time
     * limit: a launch in progress cannot be cancelled, only killed once it
     * completes, and leaving before that would leave the process behind.
     */
    async stop(): Promise<void> {
      reset();
      running?.hold?.();
      await running?.done.catch(() => {});
    },
  };
}
