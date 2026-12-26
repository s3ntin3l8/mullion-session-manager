import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import {
  averageReadings,
  computeReading,
  createResourceSampler,
  RESOURCE_SAMPLE_INTERVAL_MS,
  type ResourceSnapshot,
} from "../../src/services/resource-usage.js";
import { resourceUsagePlugin } from "../../src/plugins/resource-usage.js";
import type { CpuSnapshot } from "../../src/services/host-load.js";

/** `cores` logical cores after `ms` of wall time, `busy` of them fully used. */
function cpus(ms: number, busy: number, cores = 4): CpuSnapshot {
  return Array.from({ length: cores }, (_, core) => ({
    user: core < busy ? ms : 0,
    nice: 0,
    sys: 0,
    irq: 0,
    idle: core < busy ? 0 : ms,
  }));
}

function snapshot(
  atMs: number,
  busy: number,
  usage: Record<string, number | undefined>,
  cores = 4,
): ResourceSnapshot {
  return {
    atMs,
    cpus: cpus(atMs, busy, cores),
    sessionIds: Object.keys(usage),
    cpuUsec: new Map(
      Object.entries(usage).filter((entry): entry is [string, number] => entry[1] !== undefined),
    ),
    memoryBytes: new Map([["1", 4096]]),
  };
}

describe("computeReading", () => {
  it("reads a two-core session as 2.0, its idle neighbour as 0, and the rest as the remainder", () => {
    const reading = computeReading(
      snapshot(5_000, 3, { "1": 1_000_000, "2": 500 }),
      snapshot(10_000, 3, { "1": 11_000_000, "2": 500 }),
    );
    expect(reading.hostBusyCores).toBeCloseTo(3);
    expect(reading.sessions.get("1")).toEqual({ busyCores: 2, memoryBytes: 4096 });
    expect(reading.sessions.get("2")).toEqual({ busyCores: 0, memoryBytes: null });
    expect(reading.otherBusyCores).toBeCloseTo(1);
  });

  it("never reports less than 0 for everything else", () => {
    const reading = computeReading(
      snapshot(5_000, 0, { "1": 0 }),
      snapshot(10_000, 0, { "1": 5_000_000 }),
    );
    expect(reading.otherBusyCores).toBe(0);
  });

  it.each([
    ["a counter went backwards", { "1": 900 }, { "1": 100 }],
    ["a session appeared", {}, { "1": 100 }],
    ["a session could not be read", { "1": 100 }, { "1": undefined }],
  ])("keeps the use unknown when %s", (_, before, after) => {
    const reading = computeReading(snapshot(5_000, 1, before), snapshot(10_000, 1, after));
    expect(reading.sessions.get("1")?.busyCores).toBeNull();
    expect(reading.otherBusyCores).toBeNull();
  });

  it("leaves out a session that ended", () => {
    const reading = computeReading(snapshot(5_000, 1, { "1": 100 }), snapshot(10_000, 1, {}));
    expect(reading.sessions.size).toBe(0);
    expect(reading.otherBusyCores).toBeCloseTo(1);
  });

  it("stays a number when the core count changes", () => {
    const reading = computeReading(
      snapshot(5_000, 1, { "1": 0 }, 4),
      snapshot(10_000, 1, { "1": 0 }, 8),
    );
    expect(reading.hostBusyCores).toBeGreaterThanOrEqual(0);
    expect(reading.otherBusyCores).toBeGreaterThanOrEqual(0);
  });

  it("reports unknown, not NaN, for an empty interval", () => {
    const same = snapshot(5_000, 1, { "1": 0 });
    expect(computeReading(same, same)).toMatchObject({
      hostBusyCores: null,
      otherBusyCores: null,
    });
  });
});

describe("averageReadings", () => {
  const reading = (atMs: number, busy: number | null, other: number | null) => ({
    atMs,
    intervalMs: 5_000,
    hostBusyCores: null,
    sessions: new Map([["1", { busyCores: busy, memoryBytes: null }]]),
    otherBusyCores: other,
  });

  it("averages only the known values inside the span", () => {
    const average = averageReadings(
      [reading(5_000, 8, 8), reading(10_000, null, 3), reading(15_000, 2, null)],
      10_000,
      15_000,
    );
    expect(average.sessions.get("1")).toBe(2);
    expect(average.otherBusyCores).toBe(3);
  });

  it("is unknown when nothing in the span is known", () => {
    const average = averageReadings([reading(5_000, null, null)], 60_000, 5_000);
    expect(average.sessions.get("1")).toBeNull();
    expect(average.otherBusyCores).toBeNull();
    expect(averageReadings([], 60_000, 0).sessions.size).toBe(0);
  });
});

describe("createResourceSampler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    let ids: string[] = [];
    let clock = 0;
    const sampleCpu = vi.fn(
      async (requested: string[]) => new Map(requested.map((id) => [id, clock * 1000])),
    );
    const sampler = createResourceSampler({
      backgroundSessionIds: () => ids,
      sampleCpu,
      sampleMemory: async () => new Map(),
      cpus: () => cpus(clock, 2),
      now: () => clock,
      intervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
    });
    return {
      sampler,
      sampleCpu,
      setIds: (next: string[]) => (ids = next),
      tick: async (times = 1) => {
        for (let i = 0; i < times; i++) {
          clock += RESOURCE_SAMPLE_INTERVAL_MS;
          await vi.advanceTimersByTimeAsync(RESOURCE_SAMPLE_INTERVAL_MS);
        }
      },
    };
  }

  it("does not run without background sessions", async () => {
    const { sampler, sampleCpu, tick } = setup();
    sampler.sync();
    await tick(3);
    expect(sampler.isRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(sampleCpu).not.toHaveBeenCalled();
  });

  it("samples while one runs, keeps 60 s, and ends when the last one does", async () => {
    const { sampler, setIds, tick } = setup();
    setIds(["1"]);
    sampler.sync();
    sampler.sync();
    expect(vi.getTimerCount()).toBe(1);
    await tick(20);
    expect(sampler.latest()?.sessions.get("1")?.busyCores).toBeCloseTo(1);
    expect(sampler.average(600_000).otherBusyCores).toBeCloseTo(1);

    setIds([]);
    await tick();
    expect(sampler.isRunning()).toBe(false);
    expect(sampler.latest()).toBeNull();
  });

  it("stops for good", async () => {
    const { sampler, sampleCpu, setIds, tick } = setup();
    setIds(["1"]);
    sampler.sync();
    sampler.stop();
    sampler.sync();
    await tick(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(sampleCpu).toHaveBeenCalledTimes(1);
    expect(sampler.latest()).toBeNull();
  });

  it.each([
    ["linux", 5_000],
    ["darwin", 10_000],
  ])("samples at the default cadence on %s", async (platform, intervalMs) => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
      const sampleCpu = vi.fn(async () => new Map<string, number>());
      const sampler = createResourceSampler({
        backgroundSessionIds: () => ["1"],
        sampleCpu,
        sampleMemory: async () => new Map(),
      });
      sampler.sync();
      await vi.advanceTimersByTimeAsync(intervalMs - 1);
      expect(sampleCpu).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sampleCpu).toHaveBeenCalledTimes(2);
      sampler.stop();
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });

  it("skips a sample while one is still running", async () => {
    const sampleCpu = vi.fn(() => new Promise<Map<string, number>>(() => {}));
    const sampler = createResourceSampler({
      backgroundSessionIds: () => ["1"],
      sampleCpu,
      sampleMemory: async () => new Map(),
      intervalMs: 1_000,
    });
    sampler.sync();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sampleCpu).toHaveBeenCalledTimes(1);
    sampler.stop();
  });

  it("reports a failed sample and carries on", async () => {
    const onError = vi.fn();
    const sampler = createResourceSampler({
      backgroundSessionIds: () => ["1"],
      sampleCpu: async () => {
        throw new Error("no");
      },
      sampleMemory: async () => new Map(),
      intervalMs: 1_000,
      onError,
    });
    sampler.sync();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onError).toHaveBeenCalledTimes(3);
    sampler.stop();
  });

  it("is started by a background spawn and stopped when the app closes", async () => {
    let spawned: (() => void) | undefined;
    const unsubscribe = vi.fn();
    let ids: string[] = [];
    const app = Fastify();
    app.decorate("pty", {
      backgroundSessionIds: () => ids,
      sampleSessionCpu: async () => new Map(),
      sampleSessionMemory: async () => new Map(),
      setWorkerNumberSource: () => {},
      writeWorkerNumbers: () => {},
      onBackgroundSpawn: (listener: () => void) => {
        spawned = listener;
        return unsubscribe;
      },
    } as never);
    await app.register(resourceUsagePlugin);
    await app.ready();
    expect(app.resourceUsage.isRunning()).toBe(false);
    ids = ["1"];
    spawned?.();
    expect(app.resourceUsage.isRunning()).toBe(true);
    await app.close();
    expect(app.resourceUsage.isRunning()).toBe(false);
    expect(unsubscribe).toHaveBeenCalled();
  });
});
