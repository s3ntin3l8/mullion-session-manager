// Issue #4347 — the parent job of the background sessions. The kernel32 calls
// run against a stand-in everywhere; the cap itself runs for real on Windows,
// with real masters and programs that use every core.

import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openPoolJob, openSessionJob, poolJobName } from "../../src/pty-host/job.mjs";
import { sessionSocketPath } from "../../src/services/scope/dtach.js";
import { WindowsScopeBackend } from "../../src/services/scope/windows.js";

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
    expect(refused.job.joinPoolJob("pool")).toBe(false);
    expect(refused.functions.CloseHandle).toHaveBeenCalledWith(1n);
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

  const pidsOf = (job: ReturnType<typeof openSessionJob>) => {
    try {
      return job?.pids() ?? [];
    } finally {
      job?.close();
    }
  };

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
    const pool = pidsOf(openPoolJob(poolJobName(s.dir)));
    const background = pidsOf(openSessionJob(sessionSocketPath(s.dir, "1")));
    const interactive = pidsOf(openSessionJob(sessionSocketPath(s.dir, "2")));
    expect(background.length).toBeGreaterThan(0);
    expect(pool).toEqual(expect.arrayContaining(background));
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
    const pool = pidsOf(openPoolJob(poolJobName(s.dir)));
    expect(pool).toEqual(
      expect.arrayContaining(pidsOf(openSessionJob(sessionSocketPath(s.dir, "2")))),
    );
  }, 90_000);
});
