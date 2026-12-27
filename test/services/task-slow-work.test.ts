import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  SLOW_KILL_YIELD_MS,
  SWEEP_WAIT_MS,
  isTaskBusy,
  resetTaskWorkForTests,
  runTaskStep,
  runTaskWork,
  yieldWhileKilling,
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

// Issue #4335 — the same for a slow session kill.
const fakeApp = () => ({ log: { warn: vi.fn() } }) as unknown as FastifyInstance;

function held() {
  let resolve = () => {};
  let reject = (_err: Error) => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("runTaskStep", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetTaskWorkForTests();
  });

  it("stops waiting for a slow kill and skips the task until it settles", async () => {
    vi.useFakeTimers();
    const app = fakeApp();
    const kill = held();
    const after = vi.fn();
    const first = runTaskStep(app, 1, "sweep", async () => {
      await yieldWhileKilling(kill.promise);
      after();
    });
    await vi.advanceTimersByTimeAsync(SLOW_KILL_YIELD_MS);
    await first;
    expect(after).not.toHaveBeenCalled();

    const again = vi.fn(async () => {});
    await runTaskStep(app, 1, "sweep", again);
    expect(again).not.toHaveBeenCalled();
    const other = vi.fn(async () => {});
    await runTaskStep(app, 2, "sweep", other);
    expect(other).toHaveBeenCalledTimes(1);

    kill.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(after).toHaveBeenCalledTimes(1);
    await runTaskStep(app, 1, "sweep", again);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it("logs a step that fails after the sweep moved on, and frees the task", async () => {
    vi.useFakeTimers();
    const app = fakeApp();
    const kill = held();
    const first = runTaskStep(app, 1, "sweep", () => yieldWhileKilling(kill.promise));
    await vi.advanceTimersByTimeAsync(SLOW_KILL_YIELD_MS);
    await first;

    kill.reject(new Error("host gone"));
    await vi.advanceTimersByTimeAsync(0);
    expect(app.log.warn).toHaveBeenCalledTimes(1);
    const again = vi.fn(async () => {});
    await runTaskStep(app, 1, "sweep", again);
    expect(again).toHaveBeenCalledTimes(1);
  });

  it("waits out a quick kill and logs its failure instead of throwing", async () => {
    const app = fakeApp();
    const failing = runTaskStep(app, 1, "sweep", () =>
      yieldWhileKilling(Promise.reject(new Error("refused"))),
    );
    await failing;
    expect(app.log.warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId: 1, sweep: "sweep" }),
      "task sweep: a task's step failed",
    );
  });

  // A sweep's step that hands part of its work to runTaskWork is one run: the
  // nested work is not skipped, and its slow kill releases the sweep.
  it("lets nested work run, and releases the sweep on its slow kill", async () => {
    vi.useFakeTimers();
    const app = fakeApp();
    const kill = held();
    const after = vi.fn();
    const sweep = runTaskStep(app, 1, "sweep", () =>
      runTaskWork(app, 1, async () => {
        await yieldWhileKilling(kill.promise);
        after();
      }),
    );
    await vi.advanceTimersByTimeAsync(SLOW_KILL_YIELD_MS);
    await sweep;
    expect(isTaskBusy(1)).toBe(true);
    expect(after).not.toHaveBeenCalled();

    kill.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(after).toHaveBeenCalledTimes(1);
    expect(isTaskBusy(1)).toBe(false);
  });

  // The nested run stops being waited for before the step around it settles:
  // the step's end must not free a task whose kill is still unanswered.
  it("keeps the task busy while nested work outlasts the step around it", async () => {
    vi.useFakeTimers();
    const app = fakeApp();
    const kill = held();
    const after = vi.fn();
    const sweep = runTaskStep(app, 1, "sweep", () =>
      runTaskWork(app, 1, async () => {
        await yieldWhileKilling(kill.promise);
        after();
      }),
    );
    await vi.advanceTimersByTimeAsync(SWEEP_WAIT_MS);
    await sweep;
    expect(isTaskBusy(1)).toBe(true);
    const again = vi.fn(async () => {});
    await runTaskStep(app, 1, "sweep", again);
    expect(again).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();

    kill.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(after).toHaveBeenCalledTimes(1);
    expect(isTaskBusy(1)).toBe(false);
  });

  it("runs work nested in work that already holds the task", async () => {
    const app = fakeApp();
    const inner = vi.fn(async () => {});
    await runTaskWork(app, 1, () => runTaskWork(app, 1, inner));
    expect(inner).toHaveBeenCalledTimes(1);
    expect(isTaskBusy(1)).toBe(false);
  });

  it("marks the killed task, not the one whose step started its work", async () => {
    vi.useFakeTimers();
    const app = fakeApp();
    const kill = held();
    let nested!: Promise<void>;
    await runTaskStep(app, 1, "sweep", async () => {
      nested = runTaskWork(app, 2, () => yieldWhileKilling(kill.promise));
    });
    await vi.advanceTimersByTimeAsync(SLOW_KILL_YIELD_MS);
    await nested;
    expect(isTaskBusy(1)).toBe(false);
    expect(isTaskBusy(2)).toBe(true);

    kill.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(isTaskBusy(2)).toBe(false);
  });
});
