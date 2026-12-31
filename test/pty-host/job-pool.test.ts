// Issue #4347 — the parent job of the background sessions. The kernel32 calls
// run against a stand-in everywhere; the cap itself runs for real on Windows,
// with real masters and programs that use every core.

import { describe, it, expect, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  openPoolJob,
  openSessionJob,
  poolJobName,
  poolSlotNames,
} from "../../src/pty-host/job.mjs";
import { POOL_JOB_ENV, POOL_RATE_ENV, TOKEN_ENV } from "../../src/pty-host/protocol.mjs";
import { sessionSocketPath } from "../../src/services/scope/dtach.js";
import {
  cpuRateFor,
  resolvePtyHostPath,
  WindowsScopeBackend,
} from "../../src/services/scope/windows.js";

const onWindows = process.platform === "win32";

describe("poolJobName", () => {
  it("is one Global name per sessions dir, whatever its case", () => {
    const name = poolJobName("C:\\a\\sessions");
    expect(name).toMatch(/^Global\\mullion-bg-[0-9a-f]{32}$/);
    expect(poolJobName("c:\\A\\Sessions")).toBe(name);
    expect(poolJobName("C:\\b\\sessions")).not.toBe(name);
  });
});

describe("the parent job over a stand-in kernel32", () => {
  const platform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function load(overrides: Record<string, (...args: never[]) => unknown> = {}) {
    const functions = {
      CreateJobObjectW: vi.fn(() => 1n),
      AssignProcessToJobObject: vi.fn(() => 1),
      GetCurrentProcess: vi.fn(() => -1n),
      CloseHandle: vi.fn(() => 1),
      SetInformationJobObject: vi.fn((..._args: unknown[]) => 1),
      QueryInformationJobObject: vi.fn((_h: bigint, infoClass: number, info: Buffer) => {
        // Accounting: user and kernel time. Memory usage: the current bytes.
        info.writeBigUInt64LE(infoClass === 1 ? 300n : 4096n, 0);
        if (infoClass === 1) info.writeBigUInt64LE(200n, 8);
        return 1;
      }),
      ...overrides,
    };
    Object.defineProperty(process, "platform", { value: "win32" });
    const builtin = process.getBuiltinModule.bind(process);
    vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) =>
      id === "node:ffi"
        ? { dlopen: () => ({ functions }) }
        : builtin(id)) as typeof process.getBuiltinModule);
    vi.resetModules();
    return { job: await import("../../src/pty-host/job.mjs"), functions };
  }

  it("sets a hard cap and reads the accounting", async () => {
    const { job, functions } = await load();
    const pool = job.openPoolJob("pool")!;
    expect(functions.AssignProcessToJobObject).not.toHaveBeenCalled();
    expect(pool.setCpuHardCap(6875)).toBe(true);
    const info = functions.SetInformationJobObject.mock.calls[0]![2] as Buffer;
    expect([info.readUInt32LE(0), info.readUInt32LE(4)]).toEqual([5, 6875]);
    expect(pool.cpuUsec()).toBe(50);
    expect(pool.memoryBytes()).toBe(4096);
  });

  it("answers for what Windows refuses", async () => {
    const { job } = await load({
      SetInformationJobObject: () => 0,
      QueryInformationJobObject: () => 0,
    });
    const pool = job.openPoolJob("pool")!;
    expect(pool.setCpuHardCap(1)).toBe(false);
    expect(pool.cpuUsec()).toBeNull();
    expect(pool.memoryBytes()).toBeNull();
    const none = await load({ CreateJobObjectW: () => 0n });
    expect(none.job.openPoolJob("pool")).toBeNull();
    expect(none.job.joinPoolJob("pool")).toBe(false);
  });

  it("joins the parent job and keeps its handle, unless refused", async () => {
    const { job, functions } = await load();
    expect(job.joinPoolJob("pool")).toBe(true);
    expect(functions.AssignProcessToJobObject).toHaveBeenCalledWith(1n, -1n);
    expect(functions.CloseHandle).not.toHaveBeenCalled();
    const refused = await load({ AssignProcessToJobObject: () => 0 });
    expect(refused.job.joinPoolJob("pool", 100)).toBe(false);
    expect(refused.functions.CreateJobObjectW).toHaveBeenCalledTimes(8);
    expect(refused.functions.CloseHandle).toHaveBeenCalledTimes(8);
    expect(refused.functions.SetInformationJobObject).not.toHaveBeenCalled();
  });

  it("joins even when the cap is refused", async () => {
    const { job } = await load({ SetInformationJobObject: () => 0 });
    expect(job.joinPoolJob("pool", 800)).toBe(true);
  });

  it("gives every job 1 when the rate is lower than the occupied ones", async () => {
    const { job } = await load();
    const caps = [vi.fn(() => true), vi.fn(() => true), vi.fn(() => true)];
    const jobs = caps.map((setCpuHardCap) => ({ pids: () => [1], setCpuHardCap }));
    expect(job.balancePoolJobs(jobs, 2)).toBe(true);
    for (const cap of caps) expect(cap).toHaveBeenCalledWith(1);
  });

  it("takes the next parent job when one refuses, and divides the cap", async () => {
    let attempts = 0;
    const { job, functions } = await load({
      AssignProcessToJobObject: () => (++attempts === 1 ? 0 : 1),
      // Every job reports one process.
      QueryInformationJobObject: (_h: bigint, _class: number, info: Buffer) => {
        info.writeUInt32LE(1, 4);
        return 1;
      },
    });
    expect(job.joinPoolJob("pool", 800)).toBe(true);
    expect(attempts).toBe(2);
    const rates = functions.SetInformationJobObject.mock.calls.map((call) =>
      (call[2] as Buffer).readUInt32LE(4),
    );
    expect(rates).toEqual(Array(8).fill(100));
  });
});

// Runs one busy loop per core.
const BURN = `
const { Worker } = require("node:worker_threads");
for (let i = 0; i < require("node:os").availableParallelism(); i++) {
  new Worker("for (;;) {}", { eval: true });
}
`;
const IDLE = "setTimeout(() => {}, 120000);";

const pidsOf = (job: ReturnType<typeof openSessionJob>) => {
  try {
    return job?.pids() ?? [];
  } finally {
    job?.close();
  }
};

/**
 * Expects every process of the session on `endpoint` to be in the parent job
 * `slot`. A launch returns when the master serves, which is before its program
 * has started, so the session job still changes. Two listings are never of the
 * same moment: only what is in the session job both before and after the
 * parent job's listing has to be in that one.
 */
function expectNested(slot: string, endpoint: string) {
  const before = pidsOf(openSessionJob(endpoint));
  const pool = pidsOf(openPoolJob(slot));
  const session = pidsOf(openSessionJob(endpoint)).filter((pid) => before.includes(pid));
  const seen = `session job ${before.join()}, still there ${session.join()}; ${slot} ${pool.join()}`;
  expect(session.length, seen).toBeGreaterThan(0);
  expect(pool, seen).toEqual(expect.arrayContaining(session));
}

/** The cores each session used over the next seconds. */
async function coresUsed(backend: WindowsScopeBackend, ids: string[]) {
  // For a changed cap to take effect.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const before = await backend.sampleCpu(ids);
  const from = performance.now();
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  const after = await backend.sampleCpu(ids);
  const elapsedUsec = (performance.now() - from) * 1000;
  return ids.map((id) => (after.get(id)! - before.get(id)!) / elapsedUsec);
}

describe.runIf(onWindows)("the background CPU cap, with real processes", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    vi.unstubAllEnvs();
    // Stopping a session that burns every core can be slow on a busy host.
  }, 90_000);

  function setup() {
    // Never an installed release's pty-host: the one in this checkout.
    vi.stubEnv("MULLION_HOME", "");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pty-pool-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
    const backend = new WindowsScopeBackend({ sessionsDir: dir });
    const start = async (id: string, program: string, pool?: "background") => {
      cleanups.push(() => backend.stop(id));
      await backend.start({
        id,
        argv: ["dtach", "-n", sessionSocketPath(dir, id), process.execPath, "-e", program],
        cwd: dir,
        env: { ...process.env },
        timeoutMs: 30_000,
        label: "master bootstrap",
        ...(pool ? { pool } : {}),
      });
    };
    return { dir, backend, start };
  }

  const cap = (backend: WindowsScopeBackend, cores: number) =>
    backend.applyBackgroundPool({ cpuQuotaPercent: cores * 100, memoryHighBytes: 1 });

  it("holds a program that uses every core near the cap, also when it changes", async () => {
    const s = setup();
    await s.start("2", IDLE, "background");
    // A quarter of one core, so that any runner can tell it from more.
    await cap(s.backend, 0.25);
    expect(s.backend.enforcesBackgroundCpuLimit()).toBe(true);
    await s.start("1", BURN, "background");

    expect((await coresUsed(s.backend, ["1"]))[0]).toBeLessThan(0.5);
    expect((await s.backend.sampleMemory(["1"])).get("1")).toBeGreaterThan(1024 ** 2);

    await cap(s.backend, os.cpus().length);
    // Two sessions, two readings. Told apart without the cap: under it, the
    // program reads little more than an idle session's clock ticks.
    const [busy, idle] = await coresUsed(s.backend, ["1", "2"]);
    expect(busy).toBeGreaterThan(0.75);
    expect(idle).toBeLessThan(0.25);
    await cap(s.backend, 0.25);
    expect((await coresUsed(s.backend, ["1"]))[0]).toBeLessThan(0.5);
  }, 120_000);

  it("leaves this process and interactive sessions outside", async () => {
    const s = setup();
    await cap(s.backend, 1);
    await s.start("1", IDLE, "background");
    await s.start("2", IDLE);
    expectNested(poolJobName(s.dir), sessionSocketPath(s.dir, "1"));
    const pool = pidsOf(openPoolJob(poolJobName(s.dir)));
    const interactive = pidsOf(openSessionJob(sessionSocketPath(s.dir, "2")));
    expect(interactive.filter((pid) => pool.includes(pid))).toEqual([]);
    expect(pool).not.toContain(process.pid);
  }, 90_000);

  it("keeps the limit and the sessions over an agent restart", async () => {
    const s = setup();
    // This first backend never caps, so it holds no handle on the parent job:
    // only the master's keeps it findable, as after a real agent exit.
    await s.start("1", BURN, "background");
    const restarted = new WindowsScopeBackend({ sessionsDir: s.dir });
    await cap(restarted, 0.25);
    expect((await restarted.isAliveBatch(["1"]))["1"]).toBe("alive");
    expect((await coresUsed(restarted, ["1"]))[0]).toBeLessThan(0.5);
    // A session launched after the restart joins the same job.
    await restarted.start({
      id: "2",
      argv: ["dtach", "-n", sessionSocketPath(s.dir, "2"), process.execPath, "-e", IDLE],
      cwd: s.dir,
      env: { ...process.env },
      timeoutMs: 30_000,
      label: "master bootstrap",
      pool: "background",
    });
    cleanups.push(() => restarted.stop("2"));
    expectNested(poolJobName(s.dir), sessionSocketPath(s.dir, "2"));
  }, 90_000);
});

// Joins an outer job of its own, then starts a background session from inside
// it: what an agent restarted inside a new outer job does.
const FROM_OUTER_JOB = `
const { spawnSync } = require("node:child_process");
const [jobModule, outer, entry, endpoint, program] = process.argv.slice(1);
import(jobModule).then(({ createSessionJob }) => {
  if (!createSessionJob(outer)) process.exit(3);
  const launch = spawnSync(process.execPath, [entry, "-n", endpoint, process.execPath, "-e", program], {
    stdio: "ignore",
  });
  process.exit(launch.status ?? 1);
});
`;

/** The CPU rate of the job called `name`, in hundredths of a percent; null without such a job. */
function rateOf(name: string): number | null {
  const { functions: k } = process.getBuiltinModule("node:ffi").dlopen("kernel32.dll", {
    OpenJobObjectW: { arguments: ["uint32", "int32", "buffer"], return: "pointer" },
    QueryInformationJobObject: {
      arguments: ["pointer", "int32", "buffer", "uint32", "pointer"],
      return: "int32",
    },
    CloseHandle: { arguments: ["pointer"], return: "int32" },
  });
  const handle = k.OpenJobObjectW!(4, 0, Buffer.from(`${name}\0`, "utf16le"));
  if (!handle) return null;
  const info = Buffer.alloc(8);
  k.QueryInformationJobObject!(handle, 15, info, 8, 0n);
  k.CloseHandle!(handle);
  return info.readUInt32LE(4);
}

describe.runIf(onWindows)("background sessions from two outer jobs", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    vi.unstubAllEnvs();
  }, 90_000);

  async function setup() {
    vi.stubEnv("MULLION_HOME", "");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pty-pool-outer-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
    const backend = new WindowsScopeBackend({ sessionsDir: dir });
    const cores = 0.5;
    await backend.applyBackgroundPool({ cpuQuotaPercent: cores * 100, memoryHighBytes: 1 });
    const rate = cpuRateFor(cores * 100, os.cpus().length);
    const [first, second] = poolSlotNames(poolJobName(dir)) as [string, string];

    const startFromOuterJob = (id: string) => {
      cleanups.push(() => backend.stop(id));
      execFileSync(
        process.execPath,
        [
          "-e",
          FROM_OUTER_JOB,
          new URL("../../src/pty-host/job.mjs", import.meta.url).href,
          sessionSocketPath(dir, `outer-${id}`),
          resolvePtyHostPath(),
          sessionSocketPath(dir, id),
          BURN,
        ],
        {
          env: {
            ...process.env,
            [TOKEN_ENV]: "test-token",
            [POOL_JOB_ENV]: first,
            [POOL_RATE_ENV]: String(rate),
          },
          timeout: 30_000,
        },
      );
    };
    const expectIn = (slot: string, id: string) => expectNested(slot, sessionSocketPath(dir, id));
    return { backend, cores, rate, first, second, startFromOuterJob, expectIn };
  }

  it("limits both, and their caps sum to at most the configured one", async () => {
    const { backend, cores, rate, first, second, startFromOuterJob, expectIn } = await setup();

    startFromOuterJob("1");
    expectIn(first, "1");
    expect(rateOf(first)).toBe(rate);

    startFromOuterJob("2");
    expectIn(second, "2");
    // Divided by the master itself, before its program started.
    expect(rateOf(first)! + rateOf(second)!).toBeLessThanOrEqual(rate);
    const used = await coresUsed(backend, ["1", "2"]);
    expect(used[0]! + used[1]!).toBeLessThan(cores + 0.25);

    await backend.stop("2");
    await backend.sampleCpu(["1"]);
    expect(rateOf(first)).toBe(rate);
  }, 120_000);

  it("lets another outer job join a parent job whose sessions have ended", async () => {
    const { backend, rate, first, startFromOuterJob, expectIn } = await setup();

    startFromOuterJob("1");
    expectIn(first, "1");
    // The agent now holds the parent job.
    await backend.sampleCpu(["1"]);
    await backend.stop("1");
    // Not only for the job to empty: a process leaves its list before its
    // handles are closed, and until the last one is, the name still leads to
    // the job nested in the first outer job. The next master would then take
    // the second slot, as designed. Each reading releases the agent's handle
    // once the job is empty.
    const released = async () => {
      await backend.sampleCpu([]);
      expect(rateOf(first)).toBeNull();
    };
    await vi.waitFor(released, { timeout: 10_000 });

    startFromOuterJob("2");
    expectIn(first, "2");
    expect(rateOf(first)).toBe(rate);
    expect(backend.enforcesBackgroundCpuLimit()).toBe(true);
  }, 120_000);
});
