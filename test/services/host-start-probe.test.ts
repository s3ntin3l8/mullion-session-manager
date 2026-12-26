import { describe, it, expect, vi, afterEach } from "vitest";
import { createStartProbe, startGit } from "../../src/services/host-start-probe.js";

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

  it("runs git", async () => {
    await expect(startGit().done).resolves.toBeUndefined();
  });
});
