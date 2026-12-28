// Issue #1715 (Phase 8) — tests for the platform-neutral scope seam.
//
// The seam's whole point is that the session spawn path no longer knows or
// cares that a Linux scope is a systemd transient scope. These tests pin the
// two halves of that claim:
//
//   1. the systemd backend still produces EXACTLY the argv and diagnostics
//      the pre-seam code produced (the "Linux behavior must be provably
//      identical" bar from the issue), and
//   2. the seam itself is platform-neutral and platform-SELECTED — the
//      backend is chosen on the host that owns the scope, from that host's
//      own platform.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync, spawn as spawnChildProcess } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import type * as CgroupInventory from "../../src/services/cgroup-inventory.js";

// How the mocked `systemd-run` should behave for the next spawn.
type SystemdRunBehavior = "ok" | "exit-nonzero" | "enoent" | "hang";
let systemdRunBehavior: SystemdRunBehavior = "ok";
// The argv of every `systemd-run` spawn, in order.
let systemdRunCalls: string[][] = [];
// The `systemctl --user show <unit>` reply describeScope() should see.
const showReplies: Record<string, { description: string; activeState: string }> = {};
// The `systemctl --user list-units` reply, one "UNIT LOAD ACTIVE SUB DESC"
// line per entry.
let listUnitsReply: string[] = [];
const controlGroupReplies: Record<string, string> = {};
// Records every `systemctl --user stop <unit>.scope` invocation.
let stopCalls: string[][] = [];

type MockChild = EventEmitter & {
  stdout?: EventEmitter;
  kill: (signal?: string) => boolean;
  exitCode: number | null;
  signalCode: string | null;
};
function createMockChild(): MockChild {
  const ee = new EventEmitter() as MockChild;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.kill = vi.fn(() => true);
  return ee;
}

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    execFileSync: vi.fn(actual.execFileSync),
    spawn: vi.fn((file: string, args: string[]) => {
      const ee = createMockChild();
      if (file === "systemd-run") {
        systemdRunCalls.push(args);
        if (systemdRunBehavior === "enoent") {
          setImmediate(() => {
            const err = new Error("spawn systemd-run ENOENT") as NodeJS.ErrnoException;
            err.code = "ENOENT";
            ee.emit("error", err);
          });
          return ee;
        }
        if (systemdRunBehavior === "hang") {
          // Never emits anything — the timeout escalation is the only thing
          // that can settle this.
          return ee;
        }
        const code = systemdRunBehavior === "exit-nonzero" ? 1 : 0;
        setImmediate(() => {
          ee.exitCode = code;
          ee.emit("exit", code);
        });
        return ee;
      }
      if (file === "systemctl" && args[1] === "list-units") {
        ee.stdout = new EventEmitter();
        setImmediate(() => {
          ee.exitCode = 0;
          ee.emit("exit", 0);
          setImmediate(() => {
            const lines = listUnitsReply.join("\n");
            ee.stdout?.emit("data", Buffer.from(lines ? `${lines}\n` : ""));
            ee.emit("close", 0);
          });
        });
        return ee;
      }
      if (file === "systemctl" && args[1] === "stop") {
        stopCalls.push(args);
        setImmediate(() => {
          ee.exitCode = 0;
          ee.emit("exit", 0);
        });
        return ee;
      }
      if (file === "systemctl" && args[1] === "show") {
        ee.stdout = new EventEmitter();
        const unit = args[2];
        const reply = showReplies[unit] ?? { description: unit, activeState: "inactive" };
        const output = args.includes("ControlGroup")
          ? args
              .slice(args.indexOf("--") + 1)
              .map((unit) => `Id=${unit}\nControlGroup=${controlGroupReplies[unit] ?? ""}\n`)
              .join("\n")
          : `Description=${reply.description}\nActiveState=${reply.activeState}\n`;
        setImmediate(() => {
          ee.exitCode = 0;
          ee.emit("exit", 0);
          setImmediate(() => {
            ee.stdout?.emit("data", Buffer.from(output));
            ee.emit("close", 0);
          });
        });
        return ee;
      }
      setImmediate(() => {
        ee.exitCode = 0;
        ee.emit("exit", 0);
      });
      return ee;
    }),
  };
});

vi.mock("../../src/services/cgroup-inventory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CgroupInventory>()),
  listScopeProcesses: vi.fn(async () => []),
}));

const { getScopeBackend } = await import("../../src/services/scope/index.js");
const {
  SystemdScopeBackend,
  getSystemdMajorVersion,
  parseSystemdVersion,
  setSystemdMajorVersionForTests,
} = await import("../../src/services/scope/systemd.js");
const { isUsableCwd, spawnScopeProcess } = await import("../../src/services/scope/spawn.js");
const { scopeUnitName, deriveInstanceId, invalidateOwnedScopesCache } =
  await import("../../src/services/session-process.js");
const { listScopeProcesses } = await import("../../src/services/cgroup-inventory.js");

const INSTANCE_ID = "aaaaaaaa";
const SESSIONS_DIR = "/tmp/mullion-scope-test-sessions";

function backend(prefix?: string) {
  return new SystemdScopeBackend({
    sessionsDir: SESSIONS_DIR,
    instanceId: INSTANCE_ID,
    ...(prefix ? { prefix } : {}),
  });
}

// The destructured import above shadows the class name with a plain const,
// so the INSTANCE type has to be spelled out for the helper below.
type SystemdScopeBackendInstance = InstanceType<typeof SystemdScopeBackend>;

function spec(overrides: Record<string, unknown> = {}) {
  return {
    id: "1",
    argv: ["dtach", "-n", `${SESSIONS_DIR}/1.sock`, "/bin/bash", "-lc", "claude"],
    cwd: os.tmpdir(),
    env: { PATH: "/usr/bin" },
    timeoutMs: 5_000,
    label: "master bootstrap",
    ...overrides,
  } as Parameters<SystemdScopeBackendInstance["start"]>[0];
}

beforeEach(() => {
  systemdRunBehavior = "ok";
  systemdRunCalls = [];
  listUnitsReply = [];
  stopCalls = [];
  setSystemdMajorVersionForTests(255);
  for (const key of Object.keys(showReplies)) delete showReplies[key];
  for (const key of Object.keys(controlGroupReplies)) delete controlGroupReplies[key];
  invalidateOwnedScopesCache();
  vi.mocked(spawnChildProcess).mockClear();
  vi.mocked(execFileSync).mockReset();
  vi.mocked(listScopeProcesses).mockClear();
});

afterEach(() => {
  setSystemdMajorVersionForTests(undefined);
  vi.restoreAllMocks();
});

describe("getScopeBackend — platform selection", () => {
  it("returns the systemd backend on linux", () => {
    const original = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      expect(getScopeBackend({ sessionsDir: SESSIONS_DIR, instanceId: INSTANCE_ID }).kind).toBe(
        "systemd",
      );
    } finally {
      Object.defineProperty(process, "platform", { value: original, configurable: true });
    }
  });

  // The backend is chosen on the host that OWNS the scope, from that host's
  // own platform — a primary and its remote agents each pick their own and
  // never negotiate. A platform with no backend has no way to run a session
  // at all, so this says so plainly rather than letting every session fail
  // later with a confusing "spawn systemd-run ENOENT".
  it("returns the detached backend on darwin", () => {
    const original = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      expect(getScopeBackend({ sessionsDir: SESSIONS_DIR, instanceId: INSTANCE_ID }).kind).toBe(
        "detached",
      );
    } finally {
      Object.defineProperty(process, "platform", { value: original, configurable: true });
    }
  });

  it("selects the pty-host backend on win32 (issue #1728)", () => {
    const original = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      expect(getScopeBackend({ sessionsDir: SESSIONS_DIR, instanceId: INSTANCE_ID }).kind).toBe(
        "pty-host",
      );
    } finally {
      Object.defineProperty(process, "platform", { value: original, configurable: true });
    }
  });

  it("throws a plain, actionable error on a platform with no backend", () => {
    const original = process.platform;
    Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
    try {
      expect(() => getScopeBackend({ sessionsDir: SESSIONS_DIR, instanceId: INSTANCE_ID })).toThrow(
        /no scope backend for platform "freebsd"/,
      );
    } finally {
      Object.defineProperty(process, "platform", { value: original, configurable: true });
    }
  });
});

describe("SystemdScopeBackend.start — argv shape", () => {
  it("wraps the program in a transient scope with OOMPolicy=continue on systemd >= 253", async () => {
    setSystemdMajorVersionForTests(255);
    await backend().start(spec());
    expect(systemdRunCalls).toHaveLength(1);
    expect(systemdRunCalls[0]).toEqual([
      "--user",
      "--scope",
      "--collect",
      "-u",
      `crs-session-${INSTANCE_ID}-1`,
      "-p",
      "OOMPolicy=continue",
      "--",
      "dtach",
      "-n",
      `${SESSIONS_DIR}/1.sock`,
      "/bin/bash",
      "-lc",
      "claude",
    ]);
  });

  it("emits OOMPolicy=continue at the minimum supported version (253)", async () => {
    setSystemdMajorVersionForTests(253);
    await backend().start(spec());
    expect(systemdRunCalls[0]).toContain("OOMPolicy=continue");
  });

  it("omits OOMPolicy=continue on older systemd (< 253) or when version is unknown", async () => {
    setSystemdMajorVersionForTests(252);
    await backend().start(spec());
    expect(systemdRunCalls[0]).not.toContain("OOMPolicy=continue");

    systemdRunCalls = [];
    setSystemdMajorVersionForTests(null);
    await backend().start(spec());
    expect(systemdRunCalls[0]).not.toContain("OOMPolicy=continue");
  });

  it("parses systemd major version from systemctl --user show output", () => {
    expect(parseSystemdVersion("255.4-1ubuntu8.19\n")).toBe(255);
    expect(parseSystemdVersion("249.11-0ubuntu3.12\n")).toBe(249);
    expect(parseSystemdVersion("253\n")).toBe(253);
    expect(parseSystemdVersion("not a version")).toBeNull();
  });

  it("probes the running user manager version and emits OOMPolicy=continue on >= 253", async () => {
    setSystemdMajorVersionForTests(undefined);
    vi.mocked(execFileSync).mockReturnValue("255.4-1ubuntu8.19\n");

    await backend().start(spec());

    expect(execFileSync).toHaveBeenCalledWith(
      "systemctl",
      ["--user", "show", "--property=Version", "--value"],
      expect.objectContaining({ encoding: "utf8" }),
    );
    expect(systemdRunCalls[0]).toContain("OOMPolicy=continue");
  });

  it("omits OOMPolicy=continue when the version probe returns an older manager", async () => {
    setSystemdMajorVersionForTests(undefined);
    vi.mocked(execFileSync).mockReturnValue("252.6-1\n");

    await backend().start(spec());

    expect(getSystemdMajorVersion()).toBe(252);
    expect(systemdRunCalls[0]).not.toContain("OOMPolicy=continue");
  });

  it("omits OOMPolicy=continue when the version probe throws", async () => {
    setSystemdMajorVersionForTests(undefined);
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error("Failed to connect to bus");
    });

    await backend().start(spec());

    expect(getSystemdMajorVersion()).toBeNull();
    expect(systemdRunCalls[0]).not.toContain("OOMPolicy=continue");
  });

  it("omits OOMPolicy=continue when the version probe times out", async () => {
    setSystemdMajorVersionForTests(undefined);
    vi.mocked(execFileSync).mockImplementation(() => {
      const err = new Error("ETIMEDOUT") as NodeJS.ErrnoException;
      err.code = "ETIMEDOUT";
      throw err;
    });

    await backend().start(spec());

    expect(getSystemdMajorVersion()).toBeNull();
    expect(systemdRunCalls[0]).not.toContain("OOMPolicy=continue");
  });

  it("omits OOMPolicy=continue when the version probe returns unparseable output", async () => {
    setSystemdMajorVersionForTests(undefined);
    vi.mocked(execFileSync).mockReturnValue("unexpected output\n");

    await backend().start(spec());

    expect(getSystemdMajorVersion()).toBeNull();
    expect(systemdRunCalls[0]).not.toContain("OOMPolicy=continue");
  });

  it("renders the constraints as systemd cgroup properties", async () => {
    await backend().start(
      spec({
        constraints: { cpuWeight: 25, ioWeight: 25, cpuQuotaPercent: 300, memoryHigh: "4G" },
      }),
    );
    expect(systemdRunCalls[0]).toEqual([
      "--user",
      "--scope",
      "--collect",
      "-u",
      `crs-session-${INSTANCE_ID}-1`,
      "-p",
      "OOMPolicy=continue",
      "-p",
      "CPUWeight=25",
      "-p",
      "IOWeight=25",
      "-p",
      "CPUQuota=300%",
      "-p",
      "MemoryHigh=4G",
      "--",
      "dtach",
      "-n",
      `${SESSIONS_DIR}/1.sock`,
      "/bin/bash",
      "-lc",
      "claude",
    ]);
  });

  it("emits no cgroup property for a constraint that was not specified", async () => {
    await backend().start(spec({ constraints: { cpuWeight: 100 } }));
    expect(systemdRunCalls[0]).not.toContain("IOWeight=100");
    expect(systemdRunCalls[0].some((a) => a.startsWith("CPUQuota="))).toBe(false);
    expect(systemdRunCalls[0].some((a) => a.startsWith("MemoryHigh="))).toBe(false);
  });

  it("uses the configured scope-name prefix in the unit name", async () => {
    await backend("crs-device").start(spec());
    expect(systemdRunCalls[0]).toContain(`crs-device-${INSTANCE_ID}-1`);
  });
});

describe("SystemdScopeBackend.start — failure diagnostics", () => {
  it("reports a timeout with the label, budget and scope name", async () => {
    systemdRunBehavior = "hang";
    await expect(backend().start(spec({ timeoutMs: 20 }))).rejects.toThrow(
      `master bootstrap timed out after 20ms (unit crs-session-${INSTANCE_ID}-1)`,
    );
  });

  // Node's own spawn ENOENT blames whichever binary it was trying to exec,
  // even when the REAL cause is the cwd having vanished — the misleading
  // message sent a prior incident's investigation looking at the wrong
  // binary.
  it("classifies an ENOENT from a vanished cwd as a cwd failure", async () => {
    systemdRunBehavior = "enoent";
    await expect(
      backend().start(spec({ cwd: path.join(os.tmpdir(), "mullion-no-such-dir-xyz") })),
    ).rejects.toThrow(/master bootstrap failed: cwd does not exist:/);
  });

  it("reports a non-zero exit with the exit code and scope name", async () => {
    systemdRunBehavior = "exit-nonzero";
    await expect(backend().start(spec())).rejects.toThrow(
      `master bootstrap exited with code 1 (unit crs-session-${INSTANCE_ID}-1)`,
    );
  });

  // Issue #1137 — `systemd-run --collect` refuses to create a scope whose
  // name already exists, and that is the far more likely cause of a
  // non-zero exit than a genuine systemd-run/dtach problem.
  it("names the squatter when the scope name is already taken", async () => {
    systemdRunBehavior = "exit-nonzero";
    showReplies[`crs-session-${INSTANCE_ID}-1.scope`] = {
      description: "dtach -n /tmp/x.sock /bin/bash -lc claude",
      activeState: "active",
    };
    await expect(backend().start(spec())).rejects.toThrow(
      /a scope named crs-session-aaaaaaaa-1\.scope already exists and is running/,
    );
  });

  it("keeps the plain message when the squatter probe finds nothing", async () => {
    systemdRunBehavior = "exit-nonzero";
    await expect(backend().start(spec())).rejects.toThrow(
      /^master bootstrap exited with code 1 \(unit crs-session-aaaaaaaa-1\)$/,
    );
  });
});

describe("SystemdScopeBackend — tracking operations", () => {
  // A listing that completed successfully and simply does not name the id is
  // a CONFIDENT negative — "dead", not "unknown". "unknown" is reserved for
  // the cases where the answer genuinely could not be established (an
  // unverifiable id, or a listing that failed/timed out). A completed
  // listing is neither.
  it("reports liveness as a TOTAL map, with a confident 'dead' for an unlisted id", async () => {
    listUnitsReply = [
      `crs-session-${INSTANCE_ID}-1.scope loaded active active dtach -n ${SESSIONS_DIR}/1.sock /bin/bash -lc claude`,
    ];
    const result = await backend().isAliveBatch(["1", "2"]);
    expect(result["1"]).toBe("alive");
    expect(result["2"]).toBe("dead");
    expect(Object.keys(result).sort()).toEqual(["1", "2"]);
  });

  it("lists only the scopes of its own prefix", async () => {
    listUnitsReply = [];
    await backend("crs-device").isAliveBatch(["1"]);
    const call = vi
      .mocked(spawnChildProcess)
      .mock.calls.find((c) => c[0] === "systemctl" && (c[1] as string[])[1] === "list-units");
    expect((call?.[1] as string[]).at(-1)).toBe("crs-device-*.scope");
  });

  // The ownership rule (issue #1140) is preserved through the seam: a scope
  // is only stopped when this instance can CONFIRM it owns it, by the
  // dtach socket path in the scope's own description.
  it("stops the scope it owns, by unit name", async () => {
    listUnitsReply = [
      `crs-session-${INSTANCE_ID}-7.scope loaded active active dtach -n ${SESSIONS_DIR}/7.sock /bin/bash -lc claude`,
    ];
    await backend().stop("7");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]).toEqual(["--user", "stop", `crs-session-${INSTANCE_ID}-7.scope`]);
  });

  it("does not stop a scope it cannot confirm it owns", async () => {
    listUnitsReply = [];
    await backend().stop("7");
    expect(stopCalls).toHaveLength(0);
  });

  it("returns an empty process list for an unowned scope", async () => {
    await expect(backend().listProcesses("7")).resolves.toEqual([]);
  });

  it("reads memory.current for requested, socket-owned scopes and skips failed reads", async () => {
    const unit = (id: number) => `crs-session-other-instance-${id}.scope`;
    listUnitsReply = [1, 2, 3, 4, 5].map(
      (id) =>
        `${unit(id)} loaded active running dtach -n ${id === 4 ? "/other/sessions" : SESSIONS_DIR}/${id}.sock bash`,
    );
    for (const id of [1, 2, 3, 4, 5]) controlGroupReplies[unit(id)] = `/custom.slice/${unit(id)}`;
    const read = vi
      .spyOn(fsPromises, "readFile")
      .mockResolvedValueOnce("8192\n")
      .mockResolvedValueOnce("invalid\n")
      .mockRejectedValueOnce(new Error("scope collected"));

    await expect(backend().sampleMemory(["1", "2", "3", "4", "6"])).resolves.toEqual(
      new Map([["1", 8192]]),
    );
    const shows = vi
      .mocked(spawnChildProcess)
      .mock.calls.filter(
        ([file, args]) => file === "systemctl" && Array.isArray(args) && args[1] === "show",
      );
    expect(shows.map(([, args]) => (args as string[]).slice(-3))).toEqual([
      [unit(1), unit(2), unit(3)],
    ]);
    expect(read.mock.calls.map(([file]) => file)).toEqual(
      [1, 2, 3].map((id) => `/sys/fs/cgroup/custom.slice/${unit(id)}/memory.current`),
    );
  });

  it("does not query cgroups when there are no confirmed requested scopes", async () => {
    await expect(backend().sampleMemory([])).resolves.toEqual(new Map());
    await expect(backend().sampleMemory(["7"])).resolves.toEqual(new Map());
    expect(vi.mocked(spawnChildProcess).mock.calls).toHaveLength(1);
  });
});

describe("spawnScopeProcess — the shared spawn orchestration", () => {
  // The spawn orchestration is shared by every backend, so it is exercised
  // directly here rather than only through the systemd backend — the
  // branches a backend without a failure-detail probe takes are otherwise
  // unreachable.
  function spawnOpts(overrides: Record<string, unknown> = {}) {
    return {
      command: "systemd-run",
      argv: ["--user", "scope"],
      cwd: os.tmpdir(),
      env: { PATH: "/usr/bin" },
      timeoutMs: 5_000,
      label: "master bootstrap",
      scopeName: `crs-session-${INSTANCE_ID}-1`,
      ...overrides,
    } as Parameters<typeof spawnScopeProcess>[0];
  }

  it("reports a non-zero exit with the plain message when there is no failure detail", async () => {
    systemdRunBehavior = "exit-nonzero";
    await expect(spawnScopeProcess(spawnOpts())).rejects.toThrow(
      `master bootstrap exited with code 1 (unit crs-session-${INSTANCE_ID}-1)`,
    );
  });

  it("falls back to the plain message when the failure-detail probe itself fails", async () => {
    systemdRunBehavior = "exit-nonzero";
    await expect(
      spawnScopeProcess(
        spawnOpts({
          describeFailure: async () => {
            throw new Error("probe failed");
          },
        }),
      ),
    ).rejects.toThrow(
      new RegExp(`^master bootstrap exited with code 1 \\(unit crs-session-${INSTANCE_ID}-1\\)$`),
    );
  });

  it("appends the failure detail the backend supplies", async () => {
    systemdRunBehavior = "exit-nonzero";
    await expect(
      spawnScopeProcess(spawnOpts({ describeFailure: async () => "something specific" })),
    ).rejects.toThrow(
      `master bootstrap exited with code 1 (unit crs-session-${INSTANCE_ID}-1): something specific`,
    );
  });

  // A probe that never SETTLES (not merely one that rejects) must not be
  // able to wedge the launch — the failure the launch's own timeout exists
  // to prevent. The probe is raced against a cap, so the launch fails with
  // the plain message instead.
  it("falls back to the plain message when the failure-detail probe never settles", async () => {
    systemdRunBehavior = "exit-nonzero";
    // A short cap so the test doesn't have to wait out the default.
    await expect(
      spawnScopeProcess(
        spawnOpts({
          describeFailure: () => new Promise<string | null>(() => {}),
          describeFailureTimeoutMs: 50,
        }),
      ),
    ).rejects.toThrow(`master bootstrap exited with code 1 (unit crs-session-${INSTANCE_ID}-1)`);
  });
});

describe("scope naming", () => {
  it("defaults to the crs-session prefix", () => {
    expect(scopeUnitName(INSTANCE_ID, "1")).toBe(`crs-session-${INSTANCE_ID}-1`);
  });

  it("honors an explicit prefix", () => {
    expect(scopeUnitName(INSTANCE_ID, "1", "crs-device")).toBe(`crs-device-${INSTANCE_ID}-1`);
  });

  it("keeps two instances' scopes apart for the same id (issue #1140)", () => {
    expect(scopeUnitName("aaaaaaaa", "1")).not.toBe(scopeUnitName("bbbbbbbb", "1"));
  });

  it("derives the instance id from the sessions dir, not the other way round", () => {
    expect(deriveInstanceId("/tmp/a")).not.toBe(deriveInstanceId("/tmp/b"));
  });
});

describe("isUsableCwd", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-cwd-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("accepts a directory", () => {
    expect(isUsableCwd(dir)).toBe(true);
  });

  it("rejects a path that does not exist", () => {
    expect(isUsableCwd(path.join(dir, "nope"))).toBe(false);
  });

  // A path that exists but is a plain file spawns with an identical ENOENT
  // yet would still surface the misleading raw error.
  it("rejects a path that exists but is not a directory", () => {
    const file = path.join(dir, "a-file");
    fs.writeFileSync(file, "x");
    expect(isUsableCwd(file)).toBe(false);
  });
});

describe("SystemdScopeBackend — the background pool", () => {
  const limits = { cpuQuotaPercent: 1900, memoryHighBytes: 1024 };

  it("adds the slice only to a background launch", async () => {
    const pool = backend();
    await pool.start(spec({ pool: "background" }));
    await pool.start(spec({ id: "2" }));

    expect(systemdRunCalls[0]).toContain(`--slice=app-mullionbg${INSTANCE_ID}.slice`);
    expect(systemdRunCalls[1].join(" ")).not.toContain("--slice");
  });

  it("applies a session's own quota only when it could not use the slice", async () => {
    const pool = backend();
    const launch = { pool: "background" as const, unpooledCpuQuotaPercent: 600 };
    await pool.start(spec(launch));
    expect(systemdRunCalls[0].join(" ")).not.toContain("CPUQuota=");

    vi.mocked(spawnChildProcess).mockImplementationOnce((() => {
      const child = createMockChild();
      setImmediate(() => child.emit("exit", 1));
      return child;
    }) as never);
    await expect(pool.applyBackgroundPool(limits)).rejects.toThrow();
    await pool.start(spec({ ...launch, id: "2" }));
    expect(systemdRunCalls[1]).toContain("CPUQuota=600%");
  });

  it("keeps using the slice when a later change fails", async () => {
    const pool = backend();
    await pool.applyBackgroundPool(limits);
    vi.mocked(spawnChildProcess).mockImplementationOnce((() => {
      const child = createMockChild();
      setImmediate(() => child.emit("exit", 1));
      return child;
    }) as never);
    await expect(pool.applyBackgroundPool(limits)).rejects.toThrow();
    await pool.start(spec({ pool: "background" }));
    expect(systemdRunCalls[0].join(" ")).toContain("--slice=");
  });

  it("rejects, and launches without the slice, when set-property fails", async () => {
    const pool = backend();
    vi.mocked(spawnChildProcess).mockImplementationOnce((() => {
      const child = createMockChild();
      setImmediate(() => child.emit("exit", 1));
      return child;
    }) as never);
    const applied = pool.applyBackgroundPool(limits);
    const launched = pool.start(spec({ pool: "background" }));

    await expect(applied).rejects.toThrow("failed (exit code 1)");
    await launched;
    expect(systemdRunCalls[0].join(" ")).not.toContain("--slice");
  });

  it("names a spawn failure instead of a null exit code", async () => {
    vi.mocked(spawnChildProcess).mockImplementationOnce((() => {
      const child = createMockChild();
      setImmediate(() => child.emit("error", new Error("spawn systemctl ENOENT")));
      return child;
    }) as never);

    await expect(backend().applyBackgroundPool(limits)).rejects.toThrow(
      "could not spawn systemctl",
    );
  });
});
