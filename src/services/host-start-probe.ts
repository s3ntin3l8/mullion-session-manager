import { execFile } from "node:child_process";
import { RESOURCE_THRESHOLDS, type SlowStart } from "./resource-manager.js";

// Times the start of `git --version` (#4348): a host can answer slowly with
// idle processors. At most one check at a time, one a minute, and only when
// the resource manager polls, which it does while a background session runs.

export interface StartedProgram {
  /** Settles once the process is gone, however it ended. */
  done: Promise<void>;
  kill(): void;
}

export function startGit(): StartedProgram {
  let child: ReturnType<typeof execFile> | undefined;
  const done = new Promise<void>((resolve) => {
    // Any outcome ends the check: only the time counts.
    child = execFile("git", ["--version"], { windowsHide: true }, () => resolve());
  });
  return { done, kill: () => void child?.kill("SIGKILL") };
}

export function createStartProbe(
  options: { start?: () => StartedProgram; now?: () => number } = {},
) {
  const start = options.start ?? startGit;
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
      let program: StartedProgram;
      try {
        program = start();
      } catch {
        return;
      }
      running = program;
      const timeout = setTimeout(() => {
        stopped = true;
        if (started === generation) record(startedMs, RESOURCE_THRESHOLDS.startCheckTimeoutMs);
        program.kill();
      }, RESOURCE_THRESHOLDS.startCheckTimeoutMs);
      timeout.unref();
      const finished = () => {
        clearTimeout(timeout);
        // A stopped check still blocks the next one until its process is gone.
        if (running === program) running = null;
        if (!stopped && started === generation) record(startedMs, now() - startedMs);
      };
      void program.done.then(finished, finished);
    },
    result(): SlowStart | null {
      return slow && slow.count >= 2 ? { sinceMs: slow.sinceMs, lastMs: slow.lastMs } : null;
    },
    reset(): void {
      generation++;
      running?.kill();
      lastStartMs = null;
      slow = null;
    },
  };
}
