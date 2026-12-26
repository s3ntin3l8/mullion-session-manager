import { describe, it, expect, vi } from "vitest";
import {
  createDarwinMemoryReader,
  DARWIN_MEMORY_INTERVAL_MS,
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
  it("reads at a bounded rate and drops an old reading", async () => {
    let nowMs = 0;
    let fail = false;
    const run = vi.fn(() => (fail ? Promise.reject(new Error("no")) : Promise.resolve(VM_STAT)));
    const read = createDarwinMemoryReader({ run, now: () => nowMs });
    expect(read()).toBeNull();
    await Promise.resolve();
    expect(read()).toBe(BYTES);
    expect(run).toHaveBeenCalledTimes(1);

    fail = true;
    nowMs = DARWIN_MEMORY_INTERVAL_MS;
    expect(read()).toBe(BYTES);
    expect(run).toHaveBeenCalledTimes(2);
    nowMs = 121_000;
    expect(read()).toBeNull();
  });
});
