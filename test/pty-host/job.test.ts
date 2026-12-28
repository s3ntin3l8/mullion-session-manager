// Issue #2076 — the per-session job object (src/pty-host/job.mjs). The
// bookkeeping is tested everywhere; the job itself runs for real on Windows:
// a real pty-host master, real processes, the real backend.

import { describe, it, expect, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createSessionJob,
  hasLeftovers,
  lingerWhileOccupied,
  openSessionJob,
  sessionJobName,
} from "../../src/pty-host/job.mjs";
import { isServing } from "../../src/pty-host/master.mjs";
import { TOKEN_ENV } from "../../src/pty-host/protocol.mjs";
import { createPtyHostToken } from "../../src/services/pty-host-token.js";
import { sessionSocketPath } from "../../src/services/scope/dtach.js";
import { WindowsScopeBackend } from "../../src/services/scope/windows.js";

const onWindows = process.platform === "win32";

/** A job holding `pids`, the ones in `consoles` being console hosts. */
function fakeJob(pids: () => number[] | null, consoles: number[] = []) {
  return { pids, imageName: (pid: number) => (consoles.includes(pid) ? "Conhost.exe" : "x.exe") };
}

describe("sessionJobName", () => {
  it("is one Global name per endpoint, whatever its case", () => {
    const name = sessionJobName("\\\\.\\pipe\\mullion-abc-1");
    expect(name).toMatch(/^Global\\mullion-job-[0-9a-f]{32}$/);
    expect(sessionJobName("\\\\.\\PIPE\\Mullion-ABC-1")).toBe(name);
    expect(sessionJobName("\\\\.\\pipe\\mullion-abc-2")).not.toBe(name);
  });
});

describe("hasLeftovers", () => {
  it("ignores the master and console hosts", () => {
    expect(
      hasLeftovers(
        fakeJob(() => [1, 2], [2]),
        1,
      ),
    ).toBe(false);
    expect(
      hasLeftovers(
        fakeJob(() => [1, 2, 3], [2]),
        1,
      ),
    ).toBe(true);
    expect(
      hasLeftovers(
        fakeJob(() => null),
        1,
      ),
    ).toBe(false);
  });
});

describe("lingerWhileOccupied", () => {
  it("waits until the job holds nothing else", async () => {
    let reads = 0;
    const job = fakeJob(() => (++reads < 3 ? [1, 2] : [1]));
    await lingerWhileOccupied(job, { self: 1, pollMs: 1, replaced: () => false });
    expect(reads).toBe(3);
  });

  it("stops waiting once a newer master serves the endpoint", async () => {
    let asked = 0;
    await lingerWhileOccupied(
      fakeJob(() => [1, 2]),
      { self: 1, pollMs: 1, replaced: () => ++asked === 2 },
    );
    expect(asked).toBe(2);
  });
});

// The calls themselves, against a stand-in kernel32, so they are checked on
// every platform (a fresh module each time: the library is loaded once).
describe("job objects over a stand-in kernel32", () => {
  const platform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function load(overrides: Record<string, (...args: never[]) => unknown> = {}) {
    const functions = {
      CreateJobObjectW: vi.fn(() => 1n),
      OpenJobObjectW: vi.fn(() => 2n),
      AssignProcessToJobObject: vi.fn(() => 1),
      GetCurrentProcess: vi.fn(() => -1n),
      TerminateJobObject: vi.fn(() => 1),
      QueryInformationJobObject: vi.fn((_h: bigint, _c: number, info: Buffer) => {
        info.writeUInt32LE(2, 4);
        info.writeBigUInt64LE(11n, 8);
        info.writeBigUInt64LE(12n, 16);
        return 1;
      }),
      OpenProcess: vi.fn((_access: number, _inherit: number, pid: number) => BigInt(pid)),
      QueryFullProcessImageNameW: vi.fn((h: bigint, _f: number, name: Buffer, len: Buffer) => {
        const image = h === 11n ? "C:\\x\\node.exe" : "C:\\Windows\\System32\\conhost.exe";
        name.write(image, "utf16le");
        len.writeUInt32LE(image.length);
        return 1;
      }),
      CloseHandle: vi.fn(() => 1),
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

  it("creates the job and puts this process in it", async () => {
    const { job, functions } = await load();
    expect(job.createSessionJob("pipe")).not.toBeNull();
    expect(functions.AssignProcessToJobObject).toHaveBeenCalledWith(1n, -1n);
    expect(functions.CloseHandle).not.toHaveBeenCalled();
  });

  it("reports no job when it cannot create or join one", async () => {
    const refused = await load({ CreateJobObjectW: () => 0n });
    expect(refused.job.createSessionJob("pipe")).toBeNull();
    const outside = await load({ AssignProcessToJobObject: () => 0 });
    expect(outside.job.createSessionJob("pipe")).toBeNull();
    expect(outside.functions.CloseHandle).toHaveBeenCalledWith(1n);
  });

  it("queries, names and terminates an existing job", async () => {
    const { job, functions } = await load();
    const open = job.openSessionJob("pipe")!;
    expect(open.pids()).toEqual([11, 12]);
    expect(open.imageName(11)).toBe("node.exe");
    expect(job.hasLeftovers(open, 11)).toBe(false);
    expect(open.terminate()).toBe(true);
    open.close();
    expect(functions.CloseHandle).toHaveBeenLastCalledWith(2n);
  });

  it("answers for what it cannot read", async () => {
    const { job } = await load({
      QueryInformationJobObject: () => 0,
      OpenProcess: () => 0n,
      TerminateJobObject: () => 0,
    });
    const open = job.openSessionJob("pipe")!;
    expect(open.pids()).toBeNull();
    expect(open.imageName(11)).toBe("");
    expect(open.terminate()).toBe(false);
    const unnamed = await load({ QueryFullProcessImageNameW: () => 0 });
    expect(unnamed.job.openSessionJob("pipe")!.imageName(11)).toBe("");
    const missing = await load({ OpenJobObjectW: () => 0n });
    expect(missing.job.openSessionJob("pipe")).toBeNull();
  });
});

describe.skipIf(onWindows)("job objects off Windows", () => {
  it("are not there", () => {
    expect(createSessionJob("/tmp/x.sock")).toBeNull();
    expect(openSessionJob("/tmp/x.sock")).toBeNull();
  });
});

// Starts a detached grandchild through a parent that exits, so the grandchild
// is nobody's descendant, and records its pid. Then stays, or exits.
const PROGRAM = `
const { spawnSync } = require("node:child_process");
const middle = [
  "const c = require('node:child_process').spawn(process.execPath,",
  "  ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore' });",
  "c.unref(); process.stdout.write(String(c.pid));",
].join("");
const pid = spawnSync(process.execPath, ["-e", middle]).stdout.toString();
// Its own parent is the master.
require("node:fs").writeFileSync(process.argv[1] + ".master", String(process.ppid));
require("node:fs").writeFileSync(process.argv[1], pid);
if (process.argv[2] === "stay") setTimeout(() => {}, 120000);
`;

/** The pids in the job of `endpoint`, or why there are none to read. */
const inPids = (endpoint: string) => {
  const job = openSessionJob(endpoint);
  try {
    return job ? (job.pids() ?? "unreadable") : "no job";
  } finally {
    job?.close();
  }
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.runIf(onWindows)("a session's job object, with real processes", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    vi.unstubAllEnvs();
  });

  function setup() {
    // Never an installed release's pty-host: the one in this checkout.
    vi.stubEnv("MULLION_HOME", "");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pty-job-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
    const backend = new WindowsScopeBackend({ sessionsDir: dir });
    return { dir, backend, endpoint: sessionSocketPath(dir, "1") };
  }

  /** Starts a session and resolves with the orphaned grandchild's pid. */
  async function startSession(s: ReturnType<typeof setup>, mode: "stay" | "exit", id = "1") {
    const endpoint = sessionSocketPath(s.dir, id);
    const pidFile = path.join(s.dir, `orphan-${id}.pid`);
    cleanups.push(() => s.backend.stop(id));
    await s.backend.start({
      id,
      argv: ["dtach", "-n", endpoint, process.execPath, "-e", PROGRAM, pidFile, mode],
      cwd: s.dir,
      env: { ...process.env },
      timeoutMs: 20_000,
      label: "master bootstrap",
    });
    await vi.waitFor(() => expect(Number(fs.readFileSync(pidFile, "utf8"))).toBeGreaterThan(0), {
      timeout: 20_000,
    });
    const orphan = Number(fs.readFileSync(pidFile, "utf8"));
    cleanups.push(() => alive(orphan) && process.kill(orphan));
    return orphan;
  }

  it("lists and stops a process whose parent has exited", async () => {
    const s = setup();
    const orphan = await startSession(s, "stay");
    expect((await s.backend.listProcesses("1")).map((p) => p.pid)).toContain(orphan);
    await s.backend.stop("1");
    await vi.waitFor(() => expect(alive(orphan)).toBe(false), { timeout: 10_000 });
    expect(await isServing(s.endpoint)).toBe(false);
  }, 60_000);

  it("stops one session and leaves another, and this process, running", async () => {
    const s = setup();
    const first = await startSession(s, "stay", "1");
    const second = await startSession(s, "stay", "2");
    await s.backend.stop("1");
    await vi.waitFor(() => expect(alive(first)).toBe(false), { timeout: 10_000 });
    expect(await isServing(sessionSocketPath(s.dir, "2"))).toBe(true);
    expect(alive(second)).toBe(true);
    expect(alive(process.pid)).toBe(true);
  }, 90_000);

  it("ends nothing when a handle to a running session's job is closed", async () => {
    const s = setup();
    const orphan = await startSession(s, "stay");
    const job = openSessionJob(s.endpoint);
    expect(job?.pids()).toContain(orphan);
    // Read while they run: a dead process has no image name to read.
    const held = (job?.pids() ?? []).map((pid) => ({ pid, image: job!.imageName(pid) }));
    job?.close();
    const master = Number(fs.readFileSync(path.join(s.dir, "orphan-1.pid.master"), "utf8"));
    // What a dead orphan's failure says (#4781): which of the job's processes
    // still run, and whether they are still in it (a pid can be reused).
    const report = () => {
      const before = held.map((p) => `${p.pid} ${p.image} ${alive(p.pid) ? "alive" : "dead"}`);
      return (
        `orphan ${orphan}, master ${master}; in the job before the close: ${before.join(", ")}; ` +
        `in it now: ${JSON.stringify(inPids(s.endpoint))}`
      );
    };
    // Time for a kill-on-close job to have taken its processes down.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await isServing(s.endpoint)).toBe(true);
    expect(alive(orphan), report()).toBe(true);
    // The master's handle is the last one: losing it ends nothing either.
    process.kill(master);
    // Close every probe: a handle kept here would itself keep the name.
    await vi.waitFor(
      () => {
        const probe = openSessionJob(s.endpoint);
        probe?.close();
        expect(probe).toBeNull();
      },
      { timeout: 10_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(alive(orphan), report()).toBe(true);
  }, 60_000);

  it("nests inside an outer job, and stopping it leaves the outer one running", async () => {
    const s = setup();
    const outerEndpoint = sessionSocketPath(s.dir, "outer");
    const jobModule = new URL("../../src/pty-host/job.mjs", import.meta.url).href;
    const backendArgs = JSON.stringify([s.endpoint, process.execPath, PROGRAM, s.dir]);
    // A process in a job of its own (as under Task Scheduler) that launches a
    // session from inside it, then stays.
    const script = path.join(s.dir, "outer.mjs");
    const pidFile = path.join(s.dir, "orphan-1.pid");
    const ptyHost = path.resolve(import.meta.dirname, "../../src/pty-host/pty-host.mjs");
    fs.writeFileSync(
      script,
      `import { createSessionJob } from ${JSON.stringify(jobModule)};\n` +
        `import { spawnSync } from "node:child_process";\n` +
        `if (!createSessionJob(${JSON.stringify(outerEndpoint)})) process.exit(3);\n` +
        `const [endpoint, node, program, dir] = ${backendArgs};\n` +
        `spawnSync(node, [${JSON.stringify(ptyHost)}, "-n", endpoint, node, "-e", program,` +
        ` ${JSON.stringify(pidFile)}, "stay"], { cwd: dir, stdio: "ignore",` +
        ` env: { ...process.env, ${TOKEN_ENV}: "outer-test-token" } });\n` +
        `setTimeout(() => {}, 120000);\n`,
    );
    cleanups.push(() => s.backend.stop("1"));
    const outer = spawn(process.execPath, [script], { stdio: "ignore" });
    cleanups.push(() => outer.kill());
    await vi.waitFor(() => expect(Number(fs.readFileSync(pidFile, "utf8"))).toBeGreaterThan(0), {
      timeout: 20_000,
    });
    const orphan = Number(fs.readFileSync(pidFile, "utf8"));
    cleanups.push(() => alive(orphan) && process.kill(orphan));
    // Nested: the session's processes are in both jobs.
    expect(inPids(s.endpoint)).toContain(orphan);
    expect(inPids(outerEndpoint)).toContain(orphan);
    await s.backend.stop("1");
    await vi.waitFor(() => expect(alive(orphan)).toBe(false), { timeout: 10_000 });
    expect(outer.exitCode).toBeNull();
    expect(inPids(outerEndpoint)).toContain(outer.pid);
  }, 60_000);

  it("still reaches what an exited program left running", async () => {
    const s = setup();
    const orphan = await startSession(s, "exit");
    await vi.waitFor(async () => expect(await isServing(s.endpoint)).toBe(false), {
      timeout: 20_000,
    });
    expect(alive(orphan)).toBe(true);
    await s.backend.stop("1");
    await vi.waitFor(() => expect(alive(orphan)).toBe(false), { timeout: 10_000 });
  }, 60_000);

  it("ends the lingering master once nothing is left", async () => {
    const s = setup();
    const orphan = await startSession(s, "exit");
    process.kill(orphan);
    await vi.waitFor(
      () => {
        const job = openSessionJob(s.endpoint);
        job?.close();
        expect(job).toBeNull();
      },
      { timeout: 30_000, interval: 500 },
    );
  }, 60_000);

  it("stops a session without a job the old way", async () => {
    const s = setup();
    // A master as an older release ran it: serving, in no job.
    const script = path.join(s.dir, "pty-host.mjs");
    const master = new URL("../../src/pty-host/master.mjs", import.meta.url).href;
    fs.writeFileSync(
      script,
      `import { serve } from ${JSON.stringify(master)};\n` +
        `serve(process.argv[3], process.execPath, ["-e", "setTimeout(() => {}, 120000)"],` +
        ` { token: process.argv[4], onExit: (code) => process.exit(code) });\n`,
    );
    const token = createPtyHostToken(s.dir, "1");
    const child = spawn(process.execPath, [script, "--serve", s.endpoint, token], {
      stdio: "ignore",
    });
    cleanups.push(() => child.kill());
    await vi.waitFor(async () => expect(await isServing(s.endpoint)).toBe(true), {
      timeout: 20_000,
    });
    expect(openSessionJob(s.endpoint)).toBeNull();
    await s.backend.stop("1");
    expect(await isServing(s.endpoint)).toBe(false);
  }, 60_000);

  // Last: it leaves this test worker in a job (one with no limits set).
  it("refuses to terminate a job this process is in", async () => {
    const s = setup();
    expect(createSessionJob(s.endpoint)).not.toBeNull();
    await expect(s.backend.stop("1")).rejects.toThrow(/Mullion itself is running inside it/);
  });
});
