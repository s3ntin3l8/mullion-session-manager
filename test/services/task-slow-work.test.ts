import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  SWEEP_WAIT_MS,
  isTaskBusy,
  resetTaskWorkForTests,
  runTaskWork,
} from "../../src/services/task-slow-work.js";

// Issue #4329 — one task's slow worktree work must not hold the sweep, and
// nothing else may act on that task while it runs.
describe("runTaskWork", () => {
  const warn = vi.fn();
  const app = { log: { warn } } as unknown as FastifyInstance;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetTaskWorkForTests();
    warn.mockClear();
  });

  it("stops waiting for slow work, and runs nothing else for that task meanwhile", async () => {
    let finish!: () => void;
    const sweep = runTaskWork(app, 1, () => new Promise<void>((resolve) => (finish = resolve)));
    await vi.advanceTimersByTimeAsync(SWEEP_WAIT_MS);
    await sweep;
    expect(isTaskBusy(1)).toBe(true);

    const second = vi.fn(async () => {});
    await runTaskWork(app, 1, second);
    expect(second).not.toHaveBeenCalled();
    await runTaskWork(app, 2, second);
    expect(second).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(isTaskBusy(1)).toBe(false);
  });

  it("throws a failure within the wait, and only logs a later one", async () => {
    await expect(runTaskWork(app, 1, () => Promise.reject(new Error("fast")))).rejects.toThrow(
      "fast",
    );
    expect(isTaskBusy(1)).toBe(false);

    let fail!: (err: Error) => void;
    const sweep = runTaskWork(app, 1, () => new Promise<void>((_, reject) => (fail = reject)));
    await vi.advanceTimersByTimeAsync(SWEEP_WAIT_MS);
    await sweep;
    fail(new Error("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(isTaskBusy(1)).toBe(false);
  });
});
