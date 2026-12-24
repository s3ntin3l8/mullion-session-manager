// #4328 — a reconcile sweep waits only briefly for a slow terminate, and the
// request keeps running.
import { describe, it, expect, vi, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";

const closeBindings = vi.fn();
vi.mock("../../src/services/session-browsers.js", () => ({
  closeSessionBrowserBindings: closeBindings,
}));

const { terminateForSweep, TERMINATE_SWEEP_WAIT_MS } =
  await import("../../src/services/task-bounded-terminate.js");

function setup() {
  const run = vi.fn();
  const set = vi.fn(() => ({ where: () => ({ run }) }));
  const warn = vi.fn();
  const app = { db: { update: () => ({ set }) }, log: { warn } } as unknown as FastifyInstance;
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const terminate = vi.fn(
    () =>
      new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
  );
  return {
    app,
    set,
    warn,
    terminate,
    backend: { terminate } as never,
    finish: () => resolve(),
    fail: (err: Error) => reject(err),
  };
}

describe("terminateForSweep", () => {
  afterEach(() => {
    vi.useRealTimers();
    closeBindings.mockClear();
  });

  it("records a kill that is confirmed within the wait", async () => {
    const t = setup();
    const result = terminateForSweep(t.app, t.backend, 7);
    t.finish();
    await expect(result).resolves.toBe("stopped");
    expect(t.set).toHaveBeenCalledWith({ status: "killed" });
    expect(closeBindings).toHaveBeenCalledWith(t.app, 7);
  });

  it("gives up waiting, sends no second request, and records the kill when it lands", async () => {
    vi.useFakeTimers();
    const t = setup();
    const result = terminateForSweep(t.app, t.backend, 7);
    await vi.advanceTimersByTimeAsync(TERMINATE_SWEEP_WAIT_MS);
    await expect(result).resolves.toBe("pending");
    expect(t.set).not.toHaveBeenCalled();
    await expect(terminateForSweep(t.app, t.backend, 7)).resolves.toBe("pending");
    expect(t.terminate).toHaveBeenCalledTimes(1);
    t.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.set).toHaveBeenCalledWith({ status: "killed" });
  });

  it("throws a failure that arrives within the wait", async () => {
    const t = setup();
    const result = terminateForSweep(t.app, t.backend, 7);
    t.fail(new Error("down"));
    await expect(result).rejects.toThrow("down");
    expect(t.warn).not.toHaveBeenCalled();
    expect(t.set).not.toHaveBeenCalled();
  });

  it("reports a late failure to the next call, then lets a later one try again", async () => {
    vi.useFakeTimers();
    const t = setup();
    const first = terminateForSweep(t.app, t.backend, 7);
    await vi.advanceTimersByTimeAsync(TERMINATE_SWEEP_WAIT_MS);
    await first;
    t.fail(new Error("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.warn).toHaveBeenCalledTimes(1);
    await expect(terminateForSweep(t.app, t.backend, 7)).rejects.toThrow("late");
    expect(t.terminate).toHaveBeenCalledTimes(1);
    const second = terminateForSweep(t.app, t.backend, 7);
    t.finish();
    await expect(second).resolves.toBe("stopped");
    expect(t.terminate).toHaveBeenCalledTimes(2);
  });

  it("does not stay pending after a request that throws synchronously", async () => {
    const t = setup();
    t.terminate.mockImplementationOnce(() => {
      throw new Error("unknown host");
    });
    await expect(terminateForSweep(t.app, t.backend, 7)).rejects.toThrow("unknown host");
    const again = terminateForSweep(t.app, t.backend, 7);
    t.finish();
    await expect(again).resolves.toBe("stopped");
  });
});
