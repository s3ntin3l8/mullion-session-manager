import { describe, it, expect, vi } from "vitest";

import {
  availableMemoryBytes,
  createResourceManager,
  decide,
  nextPool,
  sessionShares,
  workerNumber,
  type DecisionInput,
  type PoolState,
  type ResourceManagerDependencies,
  type SessionInput,
} from "../../src/services/resource-manager.js";

const GIB = 1024 ** 3;

function session(id: string, busyCores: number | null = 0, inTurn = true): SessionInput {
  return { id, busyCores, inTurn };
}

function input(overrides: Partial<DecisionInput> = {}): DecisionInput {
  return {
    nowMs: 0,
    logicalCores: 28,
    cpuPercent: 70,
    otherBusyCores: 0,
    sessions: [session("1")],
    memoryAvailableBytes: 64 * GIB,
    ...overrides,
  };
}

/** Feeds one decision every 5 s; `other` is F at each step. */
function run(other: Array<number | null>, overrides: Partial<DecisionInput> = {}) {
  let pool: PoolState | null = null;
  return other.map((otherBusyCores, i) => {
    const result = decide(input({ ...overrides, otherBusyCores, nowMs: i * 5_000 }), pool);
    pool = result.pool;
    return result.resources;
  });
}

/** The value once F has been steady for longer than the raise delay. */
const settled = (other: number | null, overrides: Partial<DecisionInput> = {}) =>
  run(Array(8).fill(other), overrides).at(-1)!;

describe("cores for all background sessions", () => {
  it.each([
    [0, 25],
    [5, 20],
    [8, 19],
  ])("with %i cores used by everything else it is %i", (other, cores) => {
    expect(settled(other)).toMatchObject({
      coresForAll: cores,
      guaranteedCores: 19,
      borrowCores: 25,
      otherBusyCores: other,
    });
  });

  it("starts at the guaranteed cores and raises only after 30 s", () => {
    const values = run(Array(7).fill(0)).map((r) => r.coresForAll);
    expect(values).toEqual([19, 19, 19, 19, 19, 19, 25]);
  });

  it("raises to the lowest target of those 30 s", () => {
    expect(run([0, 0, 0, 3, 0, 0, 0]).at(-1)!.coresForAll).toBe(22);
  });

  it("lowers at once", () => {
    const values = run([0, 0, 0, 0, 0, 0, 0, 8]).map((r) => r.coresForAll);
    expect(values.slice(-2)).toEqual([25, 19]);
  });

  it("does not raise while everything else jumps up and down", () => {
    const values = run(Array.from({ length: 30 }, (_, i) => (i % 2 ? 0 : 15)));
    expect(new Set(values.map((r) => r.coresForAll))).toEqual(new Set([19]));
  });

  it("falls back to the guaranteed cores when everything else is unknown", () => {
    expect(run([0, 0, 0, 0, 0, 0, 0, null]).at(-1)!.coresForAll).toBe(19);
  });

  it("applies a lowered or raised setting at once", () => {
    const pool = { cores: 25, raise: null };
    expect(decide(input({ borrowPercent: 75 }), pool).resources.coresForAll).toBe(21);
    expect(decide(input({ cpuPercent: 100 }), pool).resources.coresForAll).toBe(28);
  });

  it("starts a raise over when a setting raises the cores under it", () => {
    // 28 * 90% - 5.2 = 20, waited for since t=0.
    const raising = { cores: 19, raise: { sinceMs: 0, lowestTarget: 20 } };
    const changed = nextPool(raising, 25, 22, 25, 10_000);
    expect(changed).toEqual({ cores: 22, raise: { sinceMs: 10_000, lowestTarget: 25 } });
    expect(nextPool(changed, 25, 22, 25, 30_000).cores).toBe(22);
    expect(nextPool(changed, 25, 22, 25, 40_000).cores).toBe(25);
  });

  it.each([
    [2, 1, 1],
    [4, 2, 3],
    [16, 11, 14],
    [30, 21, 27],
  ])("on %i cores it is between %i and %i", (logicalCores, guaranteed, borrow) => {
    expect(settled(0, { logicalCores }).coresForAll).toBe(borrow);
    expect(settled(logicalCores, { logicalCores }).coresForAll).toBe(guaranteed);
    expect(settled(null, { logicalCores }).coresForAll).toBe(guaranteed);
  });
});

describe("shares", () => {
  const shares = (sessions: SessionInput[]) => Object.fromEntries(sessionShares(20, sessions));

  it("gives one task alone everything", () => {
    expect(shares([session("1", 3)])).toEqual({ "1": 20 });
  });

  it("gives the busy one of four working tasks what the others leave", () => {
    // fair is 5; each quiet one uses 1, keeps 1 of headroom and leaves 3.
    expect(shares([session("1", 9), session("2", 1), session("3", 1), session("4", 1)])).toEqual({
      "1": 14,
      "2": 11,
      "3": 11,
      "4": 11,
    });
  });

  it("gives a second task that becomes busy at least fair at once", () => {
    const result = shares([session("1", 14), session("2", 9), session("3", 1), session("4", 1)]);
    expect(result["2"]).toBe(11);
    expect(result["2"]).toBeGreaterThanOrEqual(5);
  });

  it("gives a session that is not working fair for one more session", () => {
    expect(shares([session("1", 20), session("2", 0, false)])).toEqual({ "1": 20, "2": 10 });
    expect(shares([session("1", 0, false)])).toEqual({ "1": 20 });
  });

  it("counts measured use without a turn, from 0.5 cores", () => {
    const result = decide(
      input({ sessions: [session("1", 0.5, false), session("2", 0.4, false)] }),
      null,
    ).resources.sessions;
    expect(result["1"]!.working).toBe(true);
    expect(result["2"]!.working).toBe(false);
  });

  it("leaves nothing to others from a session with unknown use", () => {
    expect(shares([session("1", null), session("2", null)])).toEqual({ "1": 10, "2": 10 });
    expect(shares([session("1", null, false)])).toEqual({ "1": 20 });
  });

  it("equals the guaranteed values when every reading is unknown", () => {
    const { resources } = decide(
      input({
        otherBusyCores: null,
        sessions: [session("1", null), session("2", null)],
        memoryAvailableBytes: null,
      }),
      null,
    );
    expect(resources.coresForAll).toBe(19);
    expect(resources.sessions["1"]).toEqual({
      busyCores: null,
      share: 9.5,
      workers: 9,
      working: true,
    });
  });

  it("is never zero on a small host with many sessions", () => {
    const sessions = Array.from({ length: 8 }, (_, i) => session(String(i)));
    const { resources } = decide(input({ logicalCores: 2, sessions }), null);
    for (const entry of Object.values(resources.sessions)) {
      expect(entry.share).toBeGreaterThan(0);
      expect(entry.workers).toBe(2);
    }
  });
});

describe("test workers", () => {
  it("does not count borrowed cores", () => {
    const last = settled(0, { sessions: [session("1", 25)] });
    expect(last.sessions["1"]).toMatchObject({ share: 25, workers: 19 });
  });

  it("is limited by memory, and stays between 2 and the core count", () => {
    expect(workerNumber(19, 28, 5.9 * GIB)).toBe(5);
    expect(workerNumber(19, 28, 0)).toBe(2);
    expect(workerNumber(0.2, 28, null)).toBe(2);
    expect(workerNumber(40, 28, null)).toBe(28);
    expect(workerNumber(1, 1, null)).toBe(1);
  });

  it("takes available memory from the pool and the host, whichever is less", () => {
    expect(availableMemoryBytes(100, 70, 90, [20, null])).toBe(50);
    expect(availableMemoryBytes(100, 70, 10, [20])).toBe(10);
    expect(availableMemoryBytes(100, 70, 90, [80])).toBe(0);
    expect(availableMemoryBytes(100, 70, null, [])).toBeNull();
  });
});

describe("createResourceManager", () => {
  function harness() {
    let sample = () => {};
    const state = { ids: ["1"], other: 0 as number | null, use: 1, nowMs: 0, cpuPercent: 70 };
    const log = { info: vi.fn(), warn: vi.fn() };
    const deps: ResourceManagerDependencies = {
      sampler: {
        latest: () => null,
        average: () => ({
          otherBusyCores: state.other,
          sessions: new Map([["1", state.use]]),
        }),
        onSample: (listener) => {
          sample = listener;
          return () => (sample = () => {});
        },
      },
      logicalCores: () => 28,
      sessionIds: () => state.ids,
      inTurn: () => true,
      share: () => ({ cpuPercent: state.cpuPercent, memoryPercent: 70 }),
      totalMemoryBytes: () => 64 * GIB,
      freeMemoryBytes: () => 32 * GIB,
      now: () => state.nowMs,
      log,
    };
    const manager = createResourceManager(deps);
    const tick = () => {
      state.nowMs += 5_000;
      sample();
    };
    return { manager, state, log, tick };
  }

  it("tells subscribers only when a decided value changed", () => {
    const { manager, state, tick } = harness();
    const listener = vi.fn();
    const unsubscribe = manager.subscribe(listener);
    tick();
    tick();
    expect(listener).toHaveBeenCalledTimes(1);
    state.use = 2;
    tick();
    expect(listener).toHaveBeenCalledTimes(1);
    state.ids = ["1", "2"];
    tick();
    expect(listener).toHaveBeenCalledTimes(2);
    state.ids = [];
    expect(manager.current()).toBeNull();
    tick();
    expect(listener).toHaveBeenLastCalledWith(null);
    unsubscribe();
    state.ids = ["1"];
    tick();
    expect(listener).toHaveBeenCalledTimes(3);
    manager.stop();
  });

  it("logs one line when the cores for all change, with the reading", () => {
    const { manager, state, log, tick } = harness();
    for (let i = 0; i < 6; i++) tick();
    expect(log.info).not.toHaveBeenCalled();
    tick();
    tick();
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      { from: 19, to: 25, otherBusyCores: 0 },
      "cores for background sessions changed",
    );
    state.other = 8;
    tick();
    expect(log.info).toHaveBeenCalledTimes(2);
    manager.stop();
  });

  it("keeps going when a subscriber throws", () => {
    const { manager, log, tick } = harness();
    manager.subscribe(() => {
      throw new Error("boom");
    });
    tick();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(manager.current()?.coresForAll).toBe(19);
    manager.stop();
  });
});

describe("the number of test workers for a launching session (#4346)", () => {
  function manager(ids: string[]) {
    return createResourceManager({
      sampler: {
        latest: () => null,
        average: () => ({ otherBusyCores: 0, sessions: new Map() }),
        onSample: () => () => {},
      } as unknown as ResourceManagerDependencies["sampler"],
      logicalCores: () => 28,
      sessionIds: () => ids,
      inTurn: () => true,
      share: () => ({ cpuPercent: 70, memoryPercent: 70 }),
      totalMemoryBytes: () => 128 * GIB,
      freeMemoryBytes: () => 128 * GIB,
      log: { info: () => {}, warn: () => {} },
    });
  }

  it("is the whole share alone, and a part of it next to working sessions", () => {
    expect(manager([]).workersForLaunch("9")).toBe(19);
    expect(manager(["1", "2", "3"]).workersForLaunch("9")).toBe(4);
  });

  it("counts a relaunching session once and keeps no decision", () => {
    const relaunch = manager(["9"]);
    expect(relaunch.workersForLaunch("9")).toBe(19);
    expect(relaunch.current()).toBeNull();
  });
});
