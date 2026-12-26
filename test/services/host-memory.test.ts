import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createDarwinMemoryReader,
  DARWIN_MEMORY_INTERVAL_MS,
  DARWIN_MEMORY_TIMEOUT_MS,
  parseVmStat,
} from "../../src/services/host-memory.js";

// Issue #4348 — the memory a macOS host can still give out.

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10.
Pages active:                            500.
Pages inactive:                           20.
Pages speculative:                         3.
Pages wired down:                        400.
Pages purgeable:                           2.
`;

const BYTES = 35 * 16384;

describe("parseVmStat", () => {
  it("adds up the free and the reclaimable pages", () => {
    expect(parseVmStat(VM_STAT)).toBe(BYTES);
  });

  it("says nothing about output it cannot read", () => {
    expect(parseVmStat("")).toBeNull();
    expect(parseVmStat(VM_STAT.replace("Pages inactive", "Pages gone"))).toBeNull();
  });
});

describe("createDarwinMemoryReader", () => {
  afterEach(() => vi.useRealTimers());

  it("reads at a bounded rate and drops an old reading", async () => {
    let nowMs = 0;
    let fail = false;
    const start = vi.fn(() => ({
      done: Promise.resolve({ tookMs: 1, stdout: fail ? null : VM_STAT }),
      kill() {},
    }));
    const reader = createDarwinMemoryReader({ start, now: () => nowMs });
    expect(reader.read()).toBeNull();
    await Promise.resolve();
    expect(reader.read()).toBe(BYTES);
    expect(start).toHaveBeenCalledTimes(1);

    fail = true;
    nowMs = DARWIN_MEMORY_INTERVAL_MS;
    expect(reader.read()).toBe(BYTES);
    expect(start).toHaveBeenCalledTimes(2);
    nowMs = 121_000;
    expect(reader.read()).toBeNull();
  });

  it("runs one at a time, kills a late one, and waits for it on stop", async () => {
    vi.useFakeTimers();
    let nowMs = 0;
    let finish = () => {};
    const kill = vi.fn();
    const start = vi.fn(() => ({
      done: new Promise<void>((resolve) => (finish = resolve)),
      kill,
    }));
    const reader = createDarwinMemoryReader({ start, now: () => nowMs });
    reader.read();
    await vi.advanceTimersByTimeAsync(DARWIN_MEMORY_TIMEOUT_MS);
    expect(kill).toHaveBeenCalledTimes(1);
    nowMs = DARWIN_MEMORY_INTERVAL_MS;
    reader.read();
    expect(start).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = reader.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    nowMs = 60_000;
    reader.read();
    expect(start).toHaveBeenCalledTimes(1);
  });
});
