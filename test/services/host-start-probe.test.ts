import { describe, it, expect, vi, afterEach } from "vitest";
import { startProgram } from "../../src/services/host-program.js";
import { createStartProbe } from "../../src/services/host-start-probe.js";

describe("the program start check (#4348)", () => {
  afterEach(() => vi.useRealTimers());

  function probe() {
    vi.useFakeTimers();
    let nowMs = 0;
    let finish = () => {};
    const kill = vi.fn();
    const start = vi.fn(() => ({
      done: new Promise<void>((resolve) => (finish = resolve)),
      kill,
    }));
    const checker = createStartProbe({ start, now: () => nowMs });
    /** Polls `atMs`, and ends that check after `tookMs`. */
    const check = async (atMs: number, tookMs: number) => {
      nowMs = atMs;
      checker.poll();
      nowMs = atMs + tookMs;
      finish();
      await vi.advanceTimersByTimeAsync(0);
    };
    const at = (atMs: number) => (nowMs = atMs);
    return { checker, start, kill, check, at, finish: () => finish() };
  }

  it("needs two slow checks in a row, and one fast one ends it", async () => {
    const { checker, check } = probe();
    await check(0, 3_000);
    expect(checker.result()).toBeNull();
    await check(60_000, 4_000);
    expect(checker.result()).toEqual({ sinceMs: 0, lastMs: 4_000 });
    await check(120_000, 30);
    expect(checker.result()).toBeNull();
  });

  it("checks once a minute", async () => {
    const { start, check } = probe();
    await check(0, 10);
    await check(30_000, 10);
    expect(start).toHaveBeenCalledTimes(1);
    await check(60_000, 10);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("stops a check after 10 s, counts it as slow, and never runs two", async () => {
    const { checker, start, kill, at, finish } = probe();
    for (const atMs of [0, 60_000]) {
      at(atMs);
      checker.poll();
      await vi.advanceTimersByTimeAsync(10_000);
      // The process is not gone yet.
      at(atMs + 70_000);
      checker.poll();
      expect(start).toHaveBeenCalledTimes(atMs / 60_000 + 1);
      finish();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(kill).toHaveBeenCalledTimes(2);
    expect(checker.result()).toEqual({ sinceMs: 0, lastMs: 10_000 });
  });

  it("counts a check that stays hung as slow again every interval", async () => {
    const { checker, start, at, finish } = probe();
    at(0);
    checker.poll();
    await vi.advanceTimersByTimeAsync(10_000);
    at(59_000);
    checker.poll();
    expect(checker.result()).toBeNull();
    at(60_000);
    checker.poll();
    expect(checker.result()).toEqual({ sinceMs: 0, lastMs: 10_000 });
    at(180_000);
    checker.poll();
    expect(checker.result()).not.toBeNull();
    expect(start).toHaveBeenCalledTimes(1);

    // Once it is gone, a fast check ends it.
    finish();
    await vi.advanceTimersByTimeAsync(0);
    checker.poll();
    expect(start).toHaveBeenCalledTimes(2);
    at(180_030);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(checker.result()).toBeNull();
  });

  it("counts a hung check afresh after a reset", async () => {
    const { checker, start, at } = probe();
    at(0);
    checker.poll();
    at(300_000);
    checker.reset();
    for (const atMs of [359_000, 360_000]) {
      at(atMs);
      checker.poll();
      expect(checker.result()).toBeNull();
    }
    at(420_000);
    checker.poll();
    expect(checker.result()).toEqual({ sinceMs: 300_000, lastMs: 10_000 });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("kills a running check on reset and ignores its outcome", async () => {
    const { checker, kill, check, at, finish } = probe();
    await check(0, 3_000);
    at(60_000);
    checker.poll();
    checker.reset();
    at(70_000);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(kill).toHaveBeenCalled();
    expect(checker.result()).toBeNull();
  });

  it("survives a start that throws", () => {
    const checker = createStartProbe({
      start: () => {
        throw new Error("no processes left");
      },
    });
    expect(() => checker.poll()).not.toThrow();
  });

  it("keeps the once-a-minute cadence across a reset", async () => {
    const { checker, start, check } = probe();
    await check(0, 10);
    checker.reset();
    await check(10_000, 10);
    expect(start).toHaveBeenCalledTimes(1);
    await check(60_000, 10);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("arms the deadline before the program is started", async () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const clear = vi.spyOn(globalThis, "setTimeout");
    let armed = false;
    const checker = createStartProbe({
      start: () => {
        armed = clear.mock.calls.length > 0;
        return { done: new Promise<void>(() => {}), kill };
      },
    });
    checker.poll();
    expect(armed).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kill).toHaveBeenCalled();
    clear.mockRestore();
  });

  it("waits on stop for the running check's process", async () => {
    let finish = () => {};
    const kill = vi.fn();
    const checker = createStartProbe({
      start: () => ({ done: new Promise<void>((resolve) => (finish = resolve)), kill }),
    });
    checker.poll();
    let stopped = false;
    const stopping = checker.stop().then(() => (stopped = true));
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(kill).toHaveBeenCalled();
    finish();
    await stopping;
    expect(stopped).toBe(true);
  });

  it("runs git in a worker thread and reports how long it took", async () => {
    await expect(startProgram("git", ["--version"]).done).resolves.toEqual({
      tookMs: expect.any(Number),
      stdout: expect.stringContaining("git version"),
    });
  });

  it("kills the process, even when asked before it exists", async () => {
    const program = startProgram(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
    program.kill();
    await expect(program.done).resolves.toMatchObject({ stdout: null });
  });

  it("does not let stop finish while a delayed launch has its process", async () => {
    vi.useFakeTimers();
    let finish = () => {};
    const hold = vi.fn();
    const checker = createStartProbe({
      start: () => ({ done: new Promise<void>((resolve) => (finish = resolve)), kill() {}, hold }),
    });
    checker.poll();
    let stopped = false;
    const stopping = checker.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).toBe(false);
    expect(hold).toHaveBeenCalled();
    finish();
    await stopping;
    expect(stopped).toBe(true);
  });
});
