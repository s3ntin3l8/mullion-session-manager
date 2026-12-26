import { Worker } from "node:worker_threads";
import { RESOURCE_THRESHOLDS, type SlowStart } from "./resource-manager.js";

// Times the start of `git --version` (#4348): a host can answer slowly with
// idle processors. At most one check at a time, one a minute, and only when
// the resource manager polls, which it does while a background session runs.

export interface StartedProgram {
  /** Settles once the process is gone, however it ended. Carries how long the
   * check took, where the starter measured that itself. */
  done: Promise<number | void>;
  kill(): void;
}

// Creating a process blocks the thread that does it until the program has been
// loaded, which is the very thing that is slow here: it must not be the
// server's thread. Any outcome ends the check: only the time counts.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { execFile } = require("node:child_process");
const startedMs = performance.now();
const child = execFile(workerData.file, workerData.args, { windowsHide: true }, () => {
  parentPort.postMessage(performance.now() - startedMs);
  parentPort.close();
});
// Delivered once the process exists, so a kill asked for earlier is not lost.
parentPort.on("message", () => child.kill("SIGKILL"));
`;

export function startProgram(file = "git", args: string[] = ["--version"]): StartedProgram {
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { file, args } });
  let tookMs: number | undefined;
  worker.on("message", (ms: number) => (tookMs = ms));
  const done = new Promise<number | void>((resolve) => {
    worker.on("error", () => resolve());
    worker.on("exit", () => resolve(tookMs));
  });
  worker.unref();
  return { done, kill: () => worker.postMessage("kill") };
}

export function createStartProbe(
  options: { start?: () => StartedProgram; now?: () => number } = {},
) {
  const start = options.start ?? startProgram;
  const now = options.now ?? (() => performance.now());
  let running: StartedProgram | null = null;
  let lastStartMs: number | null = null;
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
    running?.kill();
    slow = null;
  }

  return {
    poll(): void {
      const startedMs = now();
      if (running) return;
      if (
        lastStartMs !== null &&
        startedMs - lastStartMs < RESOURCE_THRESHOLDS.startCheckIntervalMs
      ) {
        return;
      }
      lastStartMs = startedMs;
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
      const finished = (tookMs: number | void) => {
        clearTimeout(timeout);
        // A stopped check still blocks the next one until its process is gone.
        if (running === program) running = null;
        if (!stopped && started === generation) record(startedMs, tookMs ?? now() - startedMs);
      };
      void program.done.then(finished, () => finished());
    },
    result(): SlowStart | null {
      return slow && slow.count >= 2 ? { sinceMs: slow.sinceMs, lastMs: slow.lastMs } : null;
    },
    reset,
    /** reset(), then waits a while for a running check's process to be gone. */
    async stop(graceMs = 2_000): Promise<void> {
      reset();
      if (!running) return;
      let timer: NodeJS.Timeout | undefined;
      const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs)));
      await Promise.race([running.done.then(() => {}), grace]);
      clearTimeout(timer);
    },
  };
}
