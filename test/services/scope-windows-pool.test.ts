// Issue #4347 — the Windows backend's shared CPU limit on background sessions:
// the parent job, what joins it, and the readings. The job objects are stand-ins
// here; test/pty-host/job-pool.test.ts runs them for real on Windows.

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ScopeLaunchSpec } from "../../src/services/scope/types.js";
import type * as JobModule from "../../src/pty-host/job.mjs";

interface StandInJob {
  pids: () => number[] | null;
  cpuUsec: () => number | null;
  memoryBytes: () => number | null;
  setCpuHardCap: (rate: number) => boolean;
  close: () => void;
}

let sessionJobs: Map<string, StandInJob>;
let poolJob: StandInJob | null;
let slotJobs: Map<string, StandInJob>;
let launches: Array<NodeJS.ProcessEnv>;

function standInJob(overrides: Partial<StandInJob> = {}): StandInJob {
  return {
    pids: () => [],
    cpuUsec: () => null,
    memoryBytes: () => null,
    setCpuHardCap: vi.fn(() => true),
    close: vi.fn(),
    ...overrides,
  };
}

vi.mock("../../src/pty-host/job.mjs", async (importOriginal) => ({
  ...(await importOriginal<typeof JobModule>()),
  openSessionJob: (endpoint: string) => sessionJobs.get(endpoint) ?? null,
  // Every slot without a job of its own is the one stand-in.
  openPoolJob: (name: string) => slotJobs.get(name) ?? poolJob,
  poolJobName: () => "pool-name",
}));

vi.mock("../../src/services/scope/spawn.js", () => ({
  spawnScopeProcess: vi.fn(async (opts: { env: NodeJS.ProcessEnv }) => {
    launches.push(opts.env);
  }),
}));

const { WindowsScopeBackend, cpuRateFor } = await import("../../src/services/scope/windows.js");
const { sessionSocketPath } = await import("../../src/services/scope/dtach.js");
const { POOL_JOB_ENV, POOL_RATE_ENV } = await import("../../src/pty-host/protocol.mjs");

const SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "scope-windows-pool-"));
afterAll(() => fs.rmSync(SESSIONS_DIR, { recursive: true, force: true }));

const LIMITS = { cpuQuotaPercent: 100, memoryHighBytes: 1 };
const endpoint = (id: string) => sessionSocketPath(SESSIONS_DIR, id);
const backend = () => new WindowsScopeBackend({ sessionsDir: SESSIONS_DIR });
const spec = (id: string, pool?: "background"): ScopeLaunchSpec => ({
  id,
  argv: ["dtach", "-n", endpoint(id), "sh"],
  cwd: SESSIONS_DIR,
  env: { [POOL_JOB_ENV]: "inherited" },
  timeoutMs: 1_000,
  label: "master bootstrap",
  ...(pool ? { pool } : {}),
});

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  sessionJobs = new Map();
  poolJob = standInJob();
  slotJobs = new Map();
  launches = [];
  vi.restoreAllMocks();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("cpuRateFor", () => {
  it("is the share of all the machine's cores, in hundredths of a percent", () => {
    expect(cpuRateFor(1100, 16)).toBe(6875);
    expect(cpuRateFor(1, 64)).toBe(1);
    expect(cpuRateFor(3200, 16)).toBe(10_000);
  });
});

describe("the background pool", () => {
  it("caps the parent job and reports the limit", async () => {
    const scope = backend();
    expect(scope.enforcesBackgroundCpuLimit()).toBe(false);
    await scope.applyBackgroundPool(LIMITS);
    expect(poolJob!.setCpuHardCap).toHaveBeenCalledWith(cpuRateFor(100, os.cpus().length));
    expect(scope.enforcesBackgroundCpuLimit()).toBe(true);
  });

  it("puts only background sessions into it", async () => {
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    await scope.start(spec("1", "background"));
    await scope.start(spec("2"));
    await scope.start({ ...spec("3", "background"), argv: ["other"] });
    expect(launches.map((env) => env[POOL_JOB_ENV])).toEqual(["pool-name", undefined, undefined]);
  });

  it("divides the cap between the parent jobs with processes", async () => {
    let second = [8];
    const caps = [vi.fn((_rate: number) => true), vi.fn((_rate: number) => true)];
    slotJobs.set("pool-name", standInJob({ pids: () => [5], setCpuHardCap: caps[0] }));
    slotJobs.set("pool-name-2", standInJob({ pids: () => second, setCpuHardCap: caps[1] }));
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    const rate = cpuRateFor(100, os.cpus().length);
    const half = Math.floor(rate / 2);
    expect(caps.map((cap) => cap.mock.lastCall![0])).toEqual([half, half]);

    // A master is told the whole cap, to divide it itself once it has joined.
    await scope.start(spec("1", "background"));
    expect(launches[0]![POOL_RATE_ENV]).toBe(String(rate));

    second = [];
    await scope.sampleCpu([]);
    expect(caps[0]!.mock.lastCall![0]).toBe(rate);
  });

  it("holds only the parent jobs with processes and the unreadable ones", async () => {
    let first = [5];
    const occupied = standInJob({ pids: () => first });
    const unreadable = standInJob({ pids: () => null });
    slotJobs.set("pool-name", occupied);
    slotJobs.set("pool-name-2", unreadable);
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    expect(occupied.close).not.toHaveBeenCalled();
    expect(unreadable.close).not.toHaveBeenCalled();
    expect(poolJob!.close).toHaveBeenCalledTimes(6);

    first = [];
    await scope.sampleCpu([]);
    expect(occupied.close).toHaveBeenCalledTimes(1);
    expect(unreadable.close).not.toHaveBeenCalled();
    expect(scope.enforcesBackgroundCpuLimit()).toBe(true);
  });

  it("releases an emptied parent job before a launch", async () => {
    let pids = [5];
    const slot = standInJob({ pids: () => pids });
    slotJobs.set("pool-name", slot);
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    pids = [];
    await scope.start(spec("1", "background"));
    expect(slot.close).toHaveBeenCalled();
  });

  it("logs a refused division once, and again after one that worked", async () => {
    let refuse = false;
    poolJob = standInJob({ setCpuHardCap: () => !refuse });
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    const read = async (times: number) => {
      for (let i = 0; i < times; i++) await scope.sampleCpu([]);
    };

    refuse = true;
    await read(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not divide"));
    expect(scope.enforcesBackgroundCpuLimit()).toBe(false);
    refuse = false;
    await read(1);
    expect(scope.enforcesBackgroundCpuLimit()).toBe(true);
    refuse = true;
    await read(3);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("finds a session in a later parent job", async () => {
    slotJobs.set("pool-name-2", standInJob({ pids: () => [7] }));
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    sessionJobs.set(endpoint("1"), standInJob({ pids: () => [7] }));
    await scope.start(spec("1", "background"));
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["no job object", null],
    ["a refused rate control", { setCpuHardCap: () => false }],
    ["Mullion inside the job", { pids: () => [process.pid] }],
  ])("warns once and launches without the limit on %s", async (_name, overrides) => {
    poolJob = overrides === null ? null : standInJob(overrides);
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    await scope.applyBackgroundPool(LIMITS);
    await scope.start(spec("1", "background"));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(launches[0]![POOL_JOB_ENV]).toBeUndefined();
    expect(scope.enforcesBackgroundCpuLimit()).toBe(false);
  });

  it("tries again at the next launch", async () => {
    let refuse = true;
    poolJob = standInJob({ setCpuHardCap: () => !refuse });
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    refuse = false;
    await scope.start(spec("1", "background"));
    expect(launches[0]![POOL_JOB_ENV]).toBe("pool-name");
  });

  it("rejects a failed change of a cap that is in place", async () => {
    let refuse = false;
    poolJob = standInJob({ setCpuHardCap: () => !refuse });
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    refuse = true;
    await expect(scope.applyBackgroundPool(LIMITS)).rejects.toThrow(/refused/);
    await scope.start(spec("1", "background"));
    expect(launches[0]![POOL_JOB_ENV]).toBe("pool-name");
  });

  it("warns about a session that could not join", async () => {
    poolJob = standInJob({ pids: () => [5] });
    const scope = backend();
    await scope.applyBackgroundPool(LIMITS);
    sessionJobs.set(endpoint("1"), standInJob({ pids: () => [5, 6] }));
    await scope.start(spec("1", "background"));
    expect(warn).not.toHaveBeenCalled();
    sessionJobs.set(endpoint("2"), standInJob({ pids: () => [7] }));
    await scope.start(spec("2", "background"));
    await scope.start(spec("2", "background"));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not join"));
    expect(scope.enforcesBackgroundCpuLimit()).toBe(false);
    await scope.start(spec("1", "background"));
    expect(scope.enforcesBackgroundCpuLimit()).toBe(true);
  });
});

describe("readings", () => {
  it("reads each session's own job and omits what cannot be read", async () => {
    const first = standInJob({ cpuUsec: () => 10, memoryBytes: () => 100 });
    sessionJobs.set(endpoint("1"), first);
    sessionJobs.set(endpoint("2"), standInJob());
    const scope = backend();
    expect(await scope.sampleCpu(["1", "2", "3"])).toEqual(new Map([["1", 10]]));
    expect(await scope.sampleMemory(["1", "2", "3"])).toEqual(new Map([["1", 100]]));
    expect(first.close).toHaveBeenCalledTimes(2);
  });
});
