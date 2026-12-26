import os from "node:os";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

import {
  busyCores,
  hostBusyCores1m,
  hostLoad1m,
  hostLoadSource,
  startHostLoadSampling,
  HOST_LOAD_SAMPLE_INTERVAL_MS,
  type CpuSnapshot,
} from "../../src/services/host-load.js";

const container = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/services/host-container.js", () => ({
  inLinuxContainer: () => container.on,
}));

const core = (busy: number, idle: number) => ({ user: busy, nice: 0, sys: 0, irq: 0, idle });
const cores = (count: number, busy: number, idle: number): CpuSnapshot =>
  Array.from({ length: count }, () => core(busy, idle));

describe("busyCores", () => {
  const start = cores(4, 1000, 1000);

  it.each([
    ["idle", cores(4, 1000, 6000), 0],
    ["half busy", cores(4, 3500, 3500), 2],
    ["fully busy", cores(4, 6000, 1000), 4],
  ])("reads a %s interval", (_name, next, expected) => {
    expect(busyCores(start, next)).toBeCloseTo(expected);
  });

  it("leaves out a core whose counter went backwards", () => {
    const next = [core(0, 0), ...cores(3, 6000, 1000)];
    expect(busyCores(start, next)).toBeCloseTo(4);
    expect(busyCores(start, cores(4, 0, 0))).toBeNull();
  });

  it("has no answer when no time has elapsed", () => {
    expect(busyCores(start, start)).toBeNull();
  });

  it("stays within the new core count when the count changes", () => {
    expect(busyCores(start, cores(8, 6000, 1000))).toBeCloseTo(8);
    expect(busyCores(start, cores(2, 6000, 1000))).toBeCloseTo(2);
    expect(busyCores([], start)).toBeNull();
  });
});

describe("hostLoad1m and its sampler", () => {
  const realPlatform = process.platform;
  const setPlatform = (value: NodeJS.Platform) =>
    Object.defineProperty(process, "platform", { value, configurable: true });
  let times: CpuSnapshot;
  let stops: Array<() => void> = [];
  const start = () => {
    stops.push(startHostLoadSampling());
  };
  /** Advances every core's counters by one interval at `load` (0 to 1). */
  const work = (load: number, ms = HOST_LOAD_SAMPLE_INTERVAL_MS) => {
    times = times.map((t) => core(t.user + ms * load, t.idle + ms * (1 - load)));
  };
  const tick = (load: number) => {
    work(load);
    vi.advanceTimersByTime(HOST_LOAD_SAMPLE_INTERVAL_MS);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    setPlatform("win32");
    times = cores(4, 1000, 3000);
    vi.spyOn(os, "cpus").mockImplementation(() => times.map((t) => ({ times: t }) as os.CpuInfo));
    vi.spyOn(os, "availableParallelism").mockReturnValue(4);
  });

  afterEach(() => {
    for (const stop of stops) stop();
    stops = [];
    setPlatform(realPlatform);
    container.on = false;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reads since boot before there is a sample", () => {
    expect(hostLoad1m()).toBeCloseTo(1);
  });

  it("measures from the single boot sample to now", () => {
    start();
    work(1);
    expect(hostLoad1m()).toBeCloseTo(4);
  });

  it("falls back to since boot when the single sample is too fresh", () => {
    start();
    work(1, 16);
    expect(hostLoad1m()).toBeCloseTo((4 * 1016) / 4016);
  });

  it("averages over the last 60 seconds only", () => {
    start();
    for (let i = 0; i < 12; i++) tick(1);
    expect(hostLoad1m()).toBeCloseTo(4);
    for (let i = 0; i < 6; i++) tick(0);
    expect(hostLoad1m()).toBeCloseTo(2);
    for (let i = 0; i < 6; i++) tick(0);
    expect(hostLoad1m()).toBeCloseTo(0);
  });

  it("restarts the window after a counter reset or a core count change", () => {
    start();
    tick(1);
    times = cores(4, 0, 0);
    tick(0);
    tick(0);
    expect(hostLoad1m()).toBeCloseTo(0);
    times = cores(2, 100, 100);
    vi.advanceTimersByTime(HOST_LOAD_SAMPLE_INTERVAL_MS);
    expect(hostLoad1m()).toBeCloseTo(1);
  });

  it("never reads more busy cores than a CPU quota allows, sampled or since boot", () => {
    vi.spyOn(os, "availableParallelism").mockReturnValue(2);
    times = cores(4, 3000, 1000);
    expect(hostLoad1m()).toBe(2);
    start();
    tick(1);
    expect(hostLoad1m()).toBe(2);
    expect(hostBusyCores1m()).toBe(2);
  });

  it("returns 0, not NaN, when the counters are empty", () => {
    times = cores(4, 0, 0);
    expect(hostLoad1m()).toBe(0);
  });

  it("shares one timer and ends it with the last caller", () => {
    start();
    start();
    expect(vi.getTimerCount()).toBe(1);
    stops[0]();
    stops[0]();
    expect(vi.getTimerCount()).toBe(1);
    stops[1]();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unrefs its timer so it cannot keep the process alive", () => {
    vi.useRealTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    start();
    const handle = setIntervalSpy.mock.results[0].value as NodeJS.Timeout;
    expect(handle.hasRef()).toBe(false);
  });

  it("has no busy-cores reading until a sample covers enough time", () => {
    expect(hostBusyCores1m()).toBeNull();
    start();
    work(1, 16);
    expect(hostBusyCores1m()).toBeNull();
    tick(1);
    expect(hostBusyCores1m()).toBeCloseTo(4);
  });

  it("samples busy cores on Linux, where the load stays os.loadavg()", () => {
    setPlatform("linux");
    vi.spyOn(os, "loadavg").mockReturnValue([1.5, 0, 0]);
    start();
    tick(0.5);
    expect(hostBusyCores1m()).toBeCloseTo(2);
    expect(hostLoadSource()).toBe("loadavg");
    expect(hostLoad1m()).toBe(1.5);
  });

  it("reads busy cores as the load in a Linux container", () => {
    setPlatform("linux");
    container.on = true;
    vi.spyOn(os, "loadavg").mockReturnValue([1000, 0, 0]);
    start();
    tick(0.5);
    expect(hostLoadSource()).toBe("busy-cores");
    expect(hostLoad1m()).toBeCloseTo(2);
  });
});
