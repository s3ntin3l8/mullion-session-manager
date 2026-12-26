import { describe, it, expect, vi } from "vitest";
import {
  createOverloadTracker,
  createResourceManager,
  overloadConditions,
  type OverloadReading,
  type ResourceManagerDependencies,
} from "../../src/services/resource-manager.js";

// Issue #4348 — when a host can take no further task.

const GIB = 1024 ** 3;

const reading = (overrides: Partial<OverloadReading> = {}): OverloadReading => ({
  logicalCores: 28,
  guaranteedCores: 19,
  otherBusyCores: 0,
  workingSessions: 1,
  totalMemoryBytes: 100 * GIB,
  freeMemoryBytes: 50 * GIB,
  memoryPercent: 70,
  backgroundMemoryBytes: 0,
  slowStart: null,
  ...overrides,
});

const rules = (overrides: Partial<OverloadReading>) =>
  overloadConditions(reading(overrides)).map((condition) => condition.rule);

describe("overload rules (#4348)", () => {
  it("does not hold for one busy test run and nothing else", () => {
    expect(rules({})).toEqual([]);
  });

  it("holds when one more task would get less than 2 cores", () => {
    // 25.2 lendable cores, at most the 19 guaranteed.
    expect(rules({ workingSessions: 8 })).toEqual([]);
    expect(rules({ workingSessions: 9 })).toEqual(["cpu"]);
    expect(rules({ otherBusyCores: 22 })).toEqual(["cpu"]);
    expect(rules({ otherBusyCores: 21 })).toEqual([]);
  });

  it("takes the guaranteed cores when the rest of the host is unknown", () => {
    expect(rules({ otherBusyCores: null })).toEqual([]);
  });

  it("asks a small host only while a session is working", () => {
    const small = { logicalCores: 4, guaranteedCores: 2 };
    expect(rules({ ...small, workingSessions: 0, otherBusyCores: 4 })).toEqual([]);
    expect(rules({ ...small, workingSessions: 1 })).toEqual(["cpu"]);
    expect(rules({ workingSessions: 0, otherBusyCores: 24 })).toEqual(["cpu"]);
  });

  it("holds when memory runs short, on the host or in the pool", () => {
    expect(rules({ freeMemoryBytes: 9 * GIB })).toEqual(["memory"]);
    expect(rules({ freeMemoryBytes: null })).toEqual([]);
    expect(rules({ backgroundMemoryBytes: 63 * GIB })).toEqual([]);
    expect(rules({ backgroundMemoryBytes: 64 * GIB })).toEqual(["pool-memory"]);
  });

  it("says how long a slow program start takes", () => {
    const reason = (lastMs: number) =>
      overloadConditions(reading({ slowStart: { sinceMs: 0, lastMs } }))[0]!.reason;
    expect(reason(4_200)).toBe("starting a program takes 4 s");
    expect(reason(10_000)).toBe("starting a program takes more than 10 s");
  });
});

describe("overload over time (#4348)", () => {
  const since = new Date("2026-12-26T10:00:00Z");

  it.each([
    ["cpu", { workingSessions: 20 }],
    ["memory", { freeMemoryBytes: GIB }],
    ["pool-memory", { backgroundMemoryBytes: 69 * GIB }],
    ["slow", { slowStart: { sinceMs: 0, lastMs: 3_000 } }],
  ] satisfies Array<[string, Partial<OverloadReading>]>)(
    "begins after 60 s of the %s rule and ends after 60 s without it",
    (_rule, bad) => {
      const tracker = createOverloadTracker(() => since);
      const held = overloadConditions(reading(bad));
      expect(tracker.update(0, held)).toBeNull();
      expect(tracker.update(59_000, held)).toBeNull();
      expect(tracker.update(60_000, held)).toEqual({
        reason: held[0]!.reason,
        since: since.toISOString(),
      });
      expect(tracker.update(70_000, [])).not.toBeNull();
      expect(tracker.update(129_000, [])).not.toBeNull();
      expect(tracker.update(130_000, [])).toBeNull();
    },
  );

  it("starts over when a condition lets up", () => {
    const tracker = createOverloadTracker();
    const held = overloadConditions(reading({ workingSessions: 20 }));
    tracker.update(0, held);
    tracker.update(30_000, []);
    tracker.update(40_000, held);
    expect(tracker.update(90_000, held)).toBeNull();
    expect(tracker.update(100_000, held)).not.toBeNull();
  });

  it("keeps the reason it began with, and needs 60 s of quiet to end", () => {
    const tracker = createOverloadTracker();
    const memory = overloadConditions(reading({ freeMemoryBytes: GIB }));
    const cpu = overloadConditions(reading({ workingSessions: 20 }));
    tracker.update(0, memory);
    const first = tracker.update(60_000, memory);
    expect(tracker.update(70_000, [])).toBe(first);
    // Another rule interrupts the quiet.
    expect(tracker.update(100_000, cpu)).toBe(first);
    expect(tracker.update(110_000, [])).toBe(first);
    expect(tracker.update(160_000, [])).toBe(first);
    expect(tracker.update(170_000, [])).toBeNull();
  });
});

describe("the resource manager's overload (#4348)", () => {
  function harness(extra: Partial<ResourceManagerDependencies> = {}) {
    let sample = () => {};
    const state = { ids: ["1"], free: GIB, nowMs: 0 };
    const startProbe = { poll: vi.fn(), result: () => null, reset: vi.fn() };
    const log = { info: vi.fn(), warn: vi.fn() };
    const deps: ResourceManagerDependencies = {
      sampler: {
        latest: () => ({
          atMs: 0,
          intervalMs: 5_000,
          hostBusyCores: 0,
          otherBusyCores: 0,
          sessions: new Map([["1", { busyCores: 1, memoryBytes: null }]]),
        }),
        average: () => ({ otherBusyCores: 0, sessions: new Map([["1", 1]]) }),
        onSample: (listener) => {
          sample = listener;
          return () => {};
        },
      },
      logicalCores: () => 28,
      sessionIds: () => state.ids,
      inTurn: () => true,
      share: () => ({ cpuPercent: 70, memoryPercent: 70 }),
      totalMemoryBytes: () => 64 * GIB,
      freeMemoryBytes: () => state.free,
      startProbe,
      now: () => state.nowMs,
      log,
      ...extra,
    };
    const manager = createResourceManager(deps);
    const run = (seconds: number) => {
      for (let i = 0; i < seconds / 5; i++) {
        state.nowMs += 5_000;
        sample();
      }
    };
    return { manager, state, run, startProbe, log };
  }

  it("reports it, tells subscribers, and ends it", () => {
    const { manager, state, run, startProbe, log } = harness();
    const listener = vi.fn();
    manager.subscribe(listener);
    run(60);
    expect(manager.current()?.overloaded).toBeNull();
    run(5);
    expect(manager.current()?.overloaded?.reason).toBe("less than 10% of its memory is free");
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ overloaded: expect.anything() }),
    );
    expect(startProbe.poll).toHaveBeenCalled();
    state.free = 32 * GIB;
    run(70);
    expect(manager.current()?.overloaded).toBeNull();
    expect(log.info).toHaveBeenCalledWith({ overloaded: null }, "host is no longer overloaded");
  });

  it("keeps judging the host after the last background session ends", () => {
    const { manager, state, run, startProbe } = harness();
    run(70);
    state.ids = [];
    run(70);
    expect(startProbe.reset).toHaveBeenCalled();
    expect(manager.current()).toMatchObject({
      sessions: {},
      overloaded: { reason: "less than 10% of its memory is free" },
    });
    state.free = 32 * GIB;
    run(60);
    expect(manager.current()?.overloaded).toBeTruthy();
    run(10);
    expect(manager.current()).toBeNull();
  });

  it("watches a host with no background session on its own timer", () => {
    vi.useFakeTimers();
    try {
      // Every other processor tick is busy: nothing is left for a task.
      let ticks = 0;
      const cpus = () =>
        Array.from({ length: 28 }, () => ({
          user: (ticks += 1) && ticks * 1000,
          nice: 0,
          sys: 0,
          irq: 0,
          idle: 0,
        }));
      const { manager, state, startProbe } = harness({ hostCpus: cpus });
      state.ids = [];
      state.free = 32 * GIB;
      for (let i = 0; i < 16; i++) {
        state.nowMs += 5_000;
        vi.advanceTimersByTime(5_000);
      }
      expect(manager.current()?.overloaded?.reason).toBe(
        "less than 2 processor cores are left for one more task",
      );
      expect(startProbe.poll).not.toHaveBeenCalled();
      manager.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not judge idle processors it cannot tell from the rest", () => {
    vi.useFakeTimers();
    try {
      // Six CPUs are this process's and idle, the other 22 are fully busy.
      let tick = 0;
      const cpus = () => {
        tick += 1000;
        return Array.from({ length: 28 }, (_, core) => ({
          user: core < 6 ? 0 : tick,
          nice: 0,
          sys: 0,
          irq: 0,
          idle: core < 6 ? tick : 0,
        }));
      };
      const { manager, state } = harness({ hostCpus: cpus, logicalCores: () => 6 });
      state.ids = [];
      state.free = 32 * GIB;
      for (let i = 0; i < 72; i++) {
        state.nowMs += 5_000;
        vi.advanceTimersByTime(5_000);
      }
      expect(manager.current()).toBeNull();
      manager.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("judges memory by the overload reading where there is one", () => {
    const { manager, state, run } = harness({ overloadFreeMemoryBytes: () => GIB });
    state.free = 32 * GIB;
    run(70);
    expect(manager.current()?.overloaded?.reason).toBe("less than 10% of its memory is free");
  });

  it("drops a verdict that sampling stopped renewing", () => {
    const { manager, state, run } = harness();
    run(70);
    expect(manager.current()?.sessions["1"]?.busyCores).toBe(1);
    state.nowMs += 121_000;
    expect(manager.current()?.overloaded).toBeNull();
    // #4570 — nor does it say a session is still using the processor.
    expect(manager.current()?.sessions["1"]?.busyCores).toBeNull();
  });
});
