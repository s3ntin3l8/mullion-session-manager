import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { devicesListingConnection } from "../helpers/adb-devices-listing.js";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see test/helpers/mock-pty.ts's header
// comment for the empirically confirmed hoisting/ordering failure mode.
// DeviceManager's spawn()/kill() paths shell out to systemd-run/systemctl
// exactly like PtyManager's own bootstrapMaster()/stopScope() — a test must
// never let a real one fire (AGENTS.md, issue #1137's mocking invariant).
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { SystemdDeviceScopeBackend } from "../../src/services/scope/device-systemd.js";
import { EventEmitter } from "node:events";
import { spawn as spawnChildProcess, type SpawnOptions } from "node:child_process";
import { AdbScrcpyOptionsLatest } from "@yume-chan/adb-scrcpy";
import type * as ChildProcess from "node:child_process";
import { createMockChild, waitForStatus } from "../helpers/device-manager-harness.js";

// Hermes review on PR #1324 — device-manager.ts (the feature's other
// "highest-risk" module alongside device-process.ts) shipped with no test
// coverage at all. This file drives Device/DeviceManager through a
// realistic spawn lifecycle with @yume-chan/adb, @yume-chan/adb-server-
// node-tcp, and @yume-chan/adb-scrcpy all mocked at the module level — no
// real network, adb server, or systemd-run involved — covering the parts
// that are this repo's own logic (lifecycle bookkeeping, cleanup-on-
// failure, the config-packet replay, the port allocator) rather than
// re-testing the vetted Tango ADB library's own internals.

let mockDeviceList: Array<{ serial: string; state?: string }> = [];
let mockCreateAdbShouldFail = false;
const mockAdbClose = vi.fn(async () => {});

// Mirrors @yume-chan/adb's own AdbServerClient.AlreadyConnectedError — the
// production code (Device.connectPhysical()) branches on `err instanceof
// AdbServerClient.AlreadyConnectedError`, a STATIC property on the real
// constructor, not a free-standing export — see this file's own
// `AdbServerClientCtor.AlreadyConnectedError = ...` assignment below for
// why a plain Error class here isn't enough on its own.
class MockAlreadyConnectedError extends Error {}

let mockWirelessConnectAlreadyConnected = false;
let mockWirelessConnectError: Error | null = null;
const mockWirelessPair = vi.fn(async () => {});
const mockWirelessConnect = vi.fn(async (address: string) => {
  if (mockWirelessConnectAlreadyConnected) {
    throw new MockAlreadyConnectedError(`already connected to ${address}`);
  }
  if (mockWirelessConnectError) throw mockWirelessConnectError;
});
const mockWirelessDisconnect = vi.fn(async () => {});

// Test-only injection points for the "scope dies while spawn() is between
// the adb race and `status = 'streaming'`" window (PR #1404 nit): a hook
// fires *inside* the mock, i.e. while spawn() is awaiting that very call, so
// the exit lands mid-await instead of at a point a test can reach directly.
// Reset in beforeEach so a test that bails before its hook ever fires can't
// leak it into the next one.
let mockCreateAdbHook: (() => void) | null = null;
let mockPushServerHook: (() => void) | null = null;

const mockServerClient = {
  createConnection: vi.fn(async () => devicesListingConnection(mockDeviceList)),
  createAdb: vi.fn(async () => {
    mockCreateAdbHook?.();
    if (mockCreateAdbShouldFail) throw new Error("createAdb failed");
    return {
      close: mockAdbClose,
      subprocess: { noneProtocol: { spawnWaitText: mockGetprop } },
    };
  }),
  wireless: {
    pair: mockWirelessPair,
    connect: mockWirelessConnect,
    disconnect: mockWirelessDisconnect,
  },
};

vi.mock("@yume-chan/adb", () => {
  // A plain function, not an arrow — `new AdbServerClient(...)` (device-
  // manager.ts's constructor) needs `new` support, which an arrow function
  // can never have regardless of vi.fn() wrapping. Returning an explicit
  // object from a `new`-invoked plain function makes `new` yield THAT
  // object instead of `this` (ordinary JS constructor semantics) — exactly
  // what's needed here, since every test wants the same shared
  // `mockServerClient` instance back.
  const AdbServerClientCtor = vi.fn(function AdbServerClient() {
    return mockServerClient;
  }) as unknown as { new (): typeof mockServerClient } & {
    AlreadyConnectedError: typeof MockAlreadyConnectedError;
  };
  AdbServerClientCtor.AlreadyConnectedError = MockAlreadyConnectedError;
  return { AdbServerClient: AdbServerClientCtor };
});

vi.mock("@yume-chan/adb-server-node-tcp", () => ({ AdbServerNodeTcpConnector: vi.fn() }));

let mockPushServerShouldFail = false;
let mockStartShouldFail = false;
// What `getprop sys.boot_completed` answers, one entry per poll (the last
// repeats); an Error entry makes that poll throw.
let mockBootReplies: Array<string | Error> = ["1\n"];
const mockGetprop = vi.fn(async () => {
  const reply = mockBootReplies.length > 1 ? mockBootReplies.shift()! : mockBootReplies[0];
  if (reply instanceof Error) throw reply;
  return reply;
});
// Set to make `scrcpyClient.videoStream` reject, like an early scrcpy death.
let mockVideoStreamError: Error | null = null;
const mockScrcpyClose = vi.fn(async () => {});
// Assigned per-test like mockVideoPackets; undefined = the pre-clipboard
// scrcpy client shape (no `clipboard` getter at all).
let mockClipboardStream: ReadableStream<string> | undefined;
const mockController = {
  injectText: vi.fn(async () => {}),
  resetVideo: vi.fn(async () => {}),
  setClipboard: vi.fn(async () => {}),
};
// `exited` deliberately never resolves by default — a test that wants to
// exercise handleExit() replaces this before calling spawn().
let mockExited: Promise<void> = new Promise(() => {});
// A real ReadableStream (not a fake), so Device.pumpVideo's own
// `videoStream.stream.getReader()` + read-loop runs for real — this is
// what actually exercises the lastConfigPacket cache-and-replay logic
// (a private field pumpVideo alone writes to), not just a stub that skips
// straight past it. Each test that cares assigns a fresh queue before
// calling getOrCreate(); defaults to a single "configuration" packet then
// closes.
let mockVideoPackets: Array<{ type: "configuration" | "data"; data: Uint8Array }> = [
  { type: "configuration", data: new Uint8Array([1, 2, 3]) },
];
function makeMockVideoStream() {
  let i = 0;
  return {
    stream: new ReadableStream({
      pull(controller) {
        if (i < mockVideoPackets.length) {
          controller.enqueue(mockVideoPackets[i]);
          i++;
        } else {
          controller.close();
        }
      },
    }),
  };
}
const mockScrcpyClient = {
  get controller() {
    return mockController;
  },
  get videoStream() {
    if (mockVideoStreamError) return Promise.reject(mockVideoStreamError);
    return Promise.resolve(makeMockVideoStream());
  },
  get exited() {
    return mockExited;
  },
  get clipboard() {
    return mockClipboardStream;
  },
  close: mockScrcpyClose,
};

vi.mock("@yume-chan/adb-scrcpy", () => ({
  AdbScrcpyClient: {
    pushServer: vi.fn(async () => {
      mockPushServerHook?.();
      if (mockPushServerShouldFail) throw new Error("pushServer failed");
    }),
    start: vi.fn(async () => {
      if (mockStartShouldFail) throw new Error("scrcpy start failed");
      return mockScrcpyClient;
    }),
  },
  AdbScrcpyOptionsLatest: vi.fn(),
}));

let systemdRunShouldFail = false;
let listUnitsReply: string[] = [];

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual, { fake: ["systemd-run", "systemctl"] });
});

// The generic mockChildProcessSpawn fake above (an immediate blanket
// success) is replaced per-command right after import, below, the same
// "start from the generic fake, override specific commands" shape
// device-process.test.ts uses — systemd-run needs to be able to FAIL on
// demand (spawn() failure tests) and systemctl list-units needs to return
// controllable content (the isScopeAlive()/getOrCreate() collision-guard
// tests), neither of which the blanket fake supports.
vi.mocked(spawnChildProcess).mockImplementation(((file: string, args: readonly string[]) => {
  const ee = createMockChild();
  if (file === "systemd-run") {
    setImmediate(() => {
      if (systemdRunShouldFail) {
        ee.exitCode = 1;
        ee.emit("exit", 1);
      } else {
        // Simulate the scope actually becoming visible to a later
        // `systemctl list-units` call — buildDeviceLaunchPlan's own argv
        // shape (device-process.ts) is fixed: [...,"-u",unitName,
        // "--description",description,"--",...], so index 4/6 are always
        // the unit name / full Description string. Without this, a test
        // exercising teardown-after-spawn-failure would find NOTHING
        // owning the id it just "created" and stopDeviceScope would
        // (correctly, per its own ownership-only contract) skip the stop.
        listUnitsReply.push(`${args[4]}.scope loaded active running ${args[6]}`);
        ee.exitCode = 0;
        ee.emit("exit", 0);
      }
    });
    return ee as unknown as ChildProcess.ChildProcess;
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
    return ee as unknown as ChildProcess.ChildProcess;
  }
  if (file === "systemctl" && args[1] === "stop") {
    // Mirrors real systemd: a stopped scope no longer appears in a later
    // list-units call. `args[2]` is "<unit>.scope".
    const unit = (args[2] as string)?.replace(/\.scope$/, "");
    listUnitsReply = listUnitsReply.filter((line) => !line.startsWith(`${unit}.scope `));
    setImmediate(() => {
      ee.exitCode = 0;
      ee.emit("exit", 0);
    });
    return ee as unknown as ChildProcess.ChildProcess;
  }
  // Anything else — immediate success, mirroring the generic fake.
  setImmediate(() => {
    ee.exitCode = 0;
    ee.emit("exit", 0);
  });
  return ee as unknown as ChildProcess.ChildProcess;
}) as typeof spawnChildProcess);

const { DeviceManager } = await import("../../src/services/device-manager.js");
const { deviceMarkerPath } = await import("../../src/services/device-process.js");
const fs = await import("node:fs");
const path = await import("node:path");
const os = await import("node:os");

// A random, per-run directory rather than a hardcoded "/tmp/..." literal —
// besides avoiding a collision between parallel test runs/shards sharing a
// fixed path, a literal "/tmp/..." string is exactly what CodeQL's
// js/insecure-temporary-file query treats as an insecure-temp-file taint
// SOURCE; it then flags touchDeviceMarker()'s own openSync() call (a real,
// already-hardened production sink — see that function's own comment) as
// reachable from it, purely because this test happens to pass such a path
// in. mkdtempSync(path.join(os.tmpdir(), ...)) is the query's own
// documented-safe pattern (a fresh, unpredictable directory name), which is
// why the sibling device-manager-reattach.test.ts's identical idiom doesn't
// trigger it.
const SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "device-manager-test-"));
afterAll(() => {
  fs.rmSync(SESSIONS_DIR, { recursive: true, force: true });
});
// AdbScrcpyClient.pushServer is mocked and never actually reads this file's
// contents. startScrcpySession opens it before streaming and rejects a missing
// file inside the spawn promise (#3547); the fixture still has to exist for
// the spawns this file does await.
const SCRCPY_SERVER_FIXTURE = path.join(SESSIONS_DIR, "fixture-scrcpy-server");

function baseOpts(overrides: Partial<ConstructorParameters<typeof DeviceManager>[0]> = {}) {
  return {
    enabled: true,
    adbPath: "/usr/bin/adb",
    adbServerPort: 5037,
    emulatorPath: "/opt/android/emulator/emulator",
    scrcpyServerPath: SCRCPY_SERVER_FIXTURE,
    sessionsDir: SESSIONS_DIR,
    // Pinned: this suite fakes systemctl/systemd-run, so it must exercise the
    // systemd device backend on every host (the platform's own pick on macOS reads
    // the marker files these tests write). Individual tests override it.
    scopeBackend: new SystemdDeviceScopeBackend({ sessionsDir: SESSIONS_DIR }),
    ...overrides,
  };
}

beforeEach(() => {
  mockDeviceList = [];
  mockCreateAdbShouldFail = false;
  mockCreateAdbHook = null;
  mockPushServerShouldFail = false;
  mockPushServerHook = null;
  mockStartShouldFail = false;
  mockBootReplies = ["1\n"];
  mockGetprop.mockClear();
  mockVideoStreamError = null;
  mockExited = new Promise(() => {});
  mockVideoPackets = [{ type: "configuration", data: new Uint8Array([1, 2, 3]) }];
  mockClipboardStream = undefined;
  systemdRunShouldFail = false;
  listUnitsReply = [];
  mockAdbClose.mockClear();
  mockScrcpyClose.mockClear();
  mockController.injectText.mockClear();
  mockController.resetVideo.mockClear();
  mockController.setClipboard.mockClear();
  mockWirelessConnectAlreadyConnected = false;
  mockWirelessConnectError = null;
  mockWirelessPair.mockClear();
  mockWirelessConnect.mockClear();
  mockWirelessDisconnect.mockClear();
  vi.mocked(spawnChildProcess).mockClear();
  vi.mocked(AdbScrcpyOptionsLatest).mockClear();
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  fs.writeFileSync(SCRCPY_SERVER_FIXTURE, "");
});

describe("DeviceManager", () => {
  it("throws on getOrCreate when disabled, per its own assertEnabled() posture (matches BrowserManager)", async () => {
    const manager = new DeviceManager(baseOpts({ enabled: false }));
    await expect(
      manager.getOrCreate({
        id: "1",
        kind: "emulator" as const,
        avdName: "dev35",
        serial: null,
        label: null,
        port: null,
      }),
    ).rejects.toThrow(/disabled/);
  });

  describe("per-kind capabilities (issue #1854)", () => {
    const PHYSICAL_ADDRESS = "192.168.1.23:37251";
    const emulatorSpawn = {
      id: "1",
      kind: "emulator" as const,
      avdName: "dev35",
      serial: null,
      label: null,
      port: null,
    };

    it("refuses an emulator when the platform has only the physical capability", async () => {
      const manager = new DeviceManager(baseOpts({ capabilities: new Set(["physical"]) }));
      await expect(manager.getOrCreate(emulatorSpawn)).rejects.toThrow(
        /Emulator devices are not supported on .* only physical devices are/,
      );
    });

    it("still lets a physical device and pair() through a physical-only platform", async () => {
      const manager = new DeviceManager(baseOpts({ capabilities: new Set(["physical"]) }));
      await manager.pair(PHYSICAL_ADDRESS, "123456");
      expect(mockWirelessPair).toHaveBeenCalledWith(PHYSICAL_ADDRESS, "123456");
      mockDeviceList = [{ serial: PHYSICAL_ADDRESS }];
      await manager.getOrCreate({
        id: "2",
        kind: "physical" as const,
        avdName: null,
        serial: PHYSICAL_ADDRESS,
        label: null,
        port: null,
      });
      // Let the fire-and-forget connect settle so nothing leaks into later tests.
      await waitForStatus(manager, "2", "streaming");
      // Physical devices have nothing to boot — they skip the boot wait.
      expect(mockGetprop).not.toHaveBeenCalled();
      await manager.detachAll();
    });

    it("refuses everything when the platform has no capability at all, without claiming physical devices exist", async () => {
      const manager = new DeviceManager(baseOpts({ capabilities: new Set() }));
      await expect(manager.pair(PHYSICAL_ADDRESS, "123456")).rejects.toThrow(
        /Physical devices are not supported/,
      );
      // The injected (empty) set drives the wording, not this host's platform table.
      const emulatorError = await manager.getOrCreate(emulatorSpawn).catch((e: Error) => e.message);
      expect(emulatorError).toMatch(/Emulator devices are not supported/);
      expect(emulatorError).not.toMatch(/only physical/);
    });
  });

  describe("through an injected scope backend (the macOS shape, issue #1854)", () => {
    type Fake = {
      start: ReturnType<typeof vi.fn>;
      isAliveBatch: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      listProcesses: ReturnType<typeof vi.fn>;
      kind: string;
    };
    const fakeBackend = (over: Partial<Fake> = {}): Fake => ({
      kind: "fake",
      start: vi.fn(async () => {}),
      isAliveBatch: vi.fn(async (ids: string[]) =>
        Object.fromEntries(ids.map((id) => [id, "dead"])),
      ),
      stop: vi.fn(async () => {}),
      listProcesses: vi.fn(async () => []),
      ...over,
    });
    const spawnEmulator = (id = "1") => ({
      id,
      kind: "emulator" as const,
      avdName: "dev35",
      serial: null,
      label: null,
      port: null,
    });

    it("launches the emulator through backend.start with the AVD, port and headless flags", async () => {
      mockDeviceList = [{ serial: "emulator-5554" }];
      const backend = fakeBackend();
      const manager = new DeviceManager(baseOpts({ scopeBackend: backend as never }));
      await manager.getOrCreate(spawnEmulator());
      await waitForStatus(manager, "1", "streaming");
      const spec = backend.start.mock.calls[0][0];
      expect(spec.id).toBe("1");
      expect(spec.argv.slice(0, 3)).toEqual(["/opt/android/emulator/emulator", "-avd", "dev35"]);
      expect(spec.argv).toContain("-port");
      expect(spec.argv).toContain("-no-audio");
      expect(spec.label).toBe("device bootstrap");
      await manager.detachAll();
    });

    it("turns a backend onExit during boot into the specific 'scope exited during boot' error", async () => {
      mockDeviceList = []; // never appears on adb
      const backend = fakeBackend({
        start: vi.fn(async (spec: { onExit: (e: unknown) => void }) => {
          setImmediate(() => spec.onExit({ code: 3, scopeName: "marker-7" }));
        }),
      });
      const manager = new DeviceManager(baseOpts({ scopeBackend: backend as never }));
      const device = await manager.getOrCreate(spawnEmulator());
      await vi.waitFor(() => expect(device.toInfo().status).toBe("error"));
      expect(device.toInfo().error).toMatch(
        /device scope exited during boot with code 3 \(scope marker-7\)/,
      );
    });

    it("kill() keeps the marker when the backend could not confirm the stop — it is the only record of a live emulator", async () => {
      const marker = deviceMarkerPath(SESSIONS_DIR, "55");
      fs.writeFileSync(marker, "");
      const backend = fakeBackend({
        stop: vi.fn(async () => {
          throw new Error("could not confirm");
        }),
      });
      const manager = new DeviceManager(baseOpts({ scopeBackend: backend as never }));
      await expect(manager.kill("55", "emulator")).rejects.toThrow(/could not confirm/);
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker, { force: true });
    });

    it("kill() also removes a marker left in a fallback root (#1770) and names it in the hint", async () => {
      const old = fs.mkdtempSync(path.join(os.tmpdir(), "device-manager-old-"));
      try {
        const marker = deviceMarkerPath(old, "58");
        fs.writeFileSync(marker, "");
        const unknownBackend = fakeBackend({
          isAliveBatch: vi.fn(async () => ({ "58": "unknown" })),
        });
        const opts = baseOpts({ scopeBackend: unknownBackend as never, ownedDirs: new Set([old]) });
        // The hint names the marker that exists, not the (absent) current-dir path.
        await expect(new DeviceManager(opts).getOrCreate(spawnEmulator("58"))).rejects.toThrow(
          new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
        );
        const okBackend = fakeBackend();
        await new DeviceManager({ ...opts, scopeBackend: okBackend as never }).kill(
          "58",
          "emulator",
        );
        expect(okBackend.stop).toHaveBeenCalledWith("58");
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        fs.rmSync(old, { recursive: true, force: true });
      }
    });

    it("a fallback root whose marker can't be removed does not fail a confirmed stop", async () => {
      const old = fs.mkdtempSync(path.join(os.tmpdir(), "device-manager-old-"));
      try {
        // A directory squatting on the marker name makes unlink fail with EISDIR/EPERM,
        // not ENOENT — the shape of an unremovable stale marker.
        fs.mkdirSync(deviceMarkerPath(old, "59"));
        const backend = fakeBackend();
        const manager = new DeviceManager(
          baseOpts({ scopeBackend: backend as never, ownedDirs: new Set([old]) }),
        );
        await expect(manager.kill("59", "emulator")).resolves.toBeUndefined();
        expect(backend.stop).toHaveBeenCalledWith("59");
      } finally {
        fs.rmSync(old, { recursive: true, force: true });
      }
    });

    it("kill() removes the marker once the backend confirms the stop", async () => {
      const marker = deviceMarkerPath(SESSIONS_DIR, "56");
      fs.writeFileSync(marker, "");
      const backend = fakeBackend();
      const manager = new DeviceManager(baseOpts({ scopeBackend: backend as never }));
      await manager.kill("56", "emulator");
      expect(backend.stop).toHaveBeenCalledWith("56");
      expect(fs.existsSync(marker)).toBe(false);
    });

    it("a failed teardown keeps the marker AND the port allocated, so a second emulator cannot collide with a live one", async () => {
      const marker = deviceMarkerPath(SESSIONS_DIR, "57");
      mockDeviceList = [{ serial: "emulator-5554" }];
      const backend = fakeBackend({
        start: vi.fn(async () => {
          fs.writeFileSync(marker, "");
        }),
        stop: vi.fn(async () => {
          throw new Error("could not confirm");
        }),
      });
      const manager = new DeviceManager(baseOpts({ scopeBackend: backend as never }));
      const device = await manager.getOrCreate(spawnEmulator("57"));
      await waitForStatus(manager, "57", "streaming");
      const port = Number(String(device.toInfo().serial).split("-")[1]);
      const taken = () =>
        (manager as unknown as { allocatedPorts: Set<number> }).allocatedPorts.has(port);
      expect(taken()).toBe(true);
      await expect(device.kill()).rejects.toThrow(/could not confirm/);
      expect(fs.existsSync(marker)).toBe(true);
      // Still reserved: freeing it would let a second emulator collide with the live one.
      expect(taken()).toBe(true);
      fs.rmSync(marker, { force: true });
    });

    it("refuses to spawn over a scope the backend can't verify, and says how to clear it", async () => {
      const backend = fakeBackend({
        isAliveBatch: vi.fn(async (ids: string[]) =>
          Object.fromEntries(ids.map((id) => [id, "unknown"])),
        ),
      });
      const manager = new DeviceManager(baseOpts({ scopeBackend: backend as never }));
      await expect(manager.getOrCreate(spawnEmulator("9"))).rejects.toThrow(
        /can't verify whether device 9's emulator scope is still running/,
      );
      expect(backend.start).not.toHaveBeenCalled();
    });
  });

  describe("adb server start-up (#2115)", () => {
    const ADDRESS = "192.168.1.23:37251";
    /** Makes the next `adb` spawn behave as `script` says; everything else
     * keeps the harness's default behaviour. */
    function fakeAdbStart(script: (ee: ReturnType<typeof createMockChild>) => void): void {
      const baseImpl = vi.mocked(spawnChildProcess).getMockImplementation()!;
      vi.mocked(spawnChildProcess).mockImplementationOnce(((
        file: string,
        args: readonly string[],
        options: SpawnOptions,
      ) => {
        if (file !== "/usr/bin/adb") return baseImpl(file, args, options);
        const ee = createMockChild();
        (ee as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
        setImmediate(() => script(ee));
        return ee as unknown as ChildProcess.ChildProcess;
      }) as typeof spawnChildProcess);
    }

    it("starts the server on the configured port and reports success", async () => {
      const results: unknown[] = [];
      fakeAdbStart((ee) => ee.emit("exit", 0, null));
      new DeviceManager(
        baseOpts({ adbServerPort: 5137, onAdbServerStart: (r) => results.push(r) }),
      );
      await vi.waitFor(() => expect(results).toEqual([{ ok: true }]));
      const call = vi.mocked(spawnChildProcess).mock.calls.find((c) => c[0] === "/usr/bin/adb")!;
      expect(call[1]).toEqual(["start-server"]);
      expect((call[2] as SpawnOptions).env?.ANDROID_ADB_SERVER_PORT).toBe("5137");
    });

    it("reports a non-zero exit together with adb's stderr", async () => {
      const results: Array<{ ok: boolean; error?: Error; stderr?: string }> = [];
      fakeAdbStart((ee) => {
        (ee as unknown as { stderr: EventEmitter }).stderr.emit("data", Buffer.from("boom\n"));
        ee.emit("exit", 1, null);
      });
      new DeviceManager(baseOpts({ onAdbServerStart: (r) => results.push(r) }));
      await vi.waitFor(() => expect(results).toHaveLength(1));
      expect(results[0].ok).toBe(false);
      expect(results[0].error?.message).toMatch(/exited with 1/);
      expect(results[0].stderr).toBe("boom");
    });

    it("reports a spawn error once, even if exit follows", async () => {
      const results: unknown[] = [];
      fakeAdbStart((ee) => {
        ee.emit("error", new Error("spawn /usr/bin/adb ENOENT"));
        ee.emit("exit", null, null);
      });
      new DeviceManager(baseOpts({ onAdbServerStart: (r) => results.push(r) }));
      await vi.waitFor(() => expect(results).toHaveLength(1));
      expect(results[0]).toMatchObject({ ok: false });
    });

    it("rewords a refused adb connection to name the port", async () => {
      mockWirelessPair.mockRejectedValueOnce(
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5137"), { code: "ECONNREFUSED" }),
      );
      const manager = new DeviceManager(baseOpts({ adbServerPort: 5137 }));
      await expect(manager.pair(ADDRESS, "123456")).rejects.toThrow(
        /adb server is not running on 127\.0\.0\.1:5137.*DEVICE_ADB_PATH/,
      );
    });

    it("rewords a refused connect() on a physical device", async () => {
      mockWirelessConnectError = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5137"), {
        code: "ECONNREFUSED",
      });
      const manager = new DeviceManager(baseOpts({ adbServerPort: 5137 }));
      await manager.getOrCreate({
        id: "3",
        kind: "physical" as const,
        avdName: null,
        serial: ADDRESS,
        label: null,
        port: null,
      });
      await waitForStatus(manager, "3", "error");
      expect(manager.get("3")?.toInfo().error).toMatch(
        /adb server is not running on 127\.0\.0\.1:5137/,
      );
    });

    it("rewords a refused device listing while waiting for a device to appear", async () => {
      mockServerClient.createConnection.mockRejectedValueOnce(
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5037"), { code: "ECONNREFUSED" }),
      );
      const manager = new DeviceManager(baseOpts());
      await manager.getOrCreate({
        id: "4",
        kind: "physical" as const,
        avdName: null,
        serial: ADDRESS,
        label: null,
        port: null,
      });
      await waitForStatus(manager, "4", "error");
      expect(manager.get("4")?.toInfo().error).toMatch(
        /adb server is not running on 127\.0\.0\.1:5037/,
      );
    });

    it("caps adb's stderr and marks a cut one", async () => {
      const results: Array<{ ok: boolean; stderr?: string }> = [];
      fakeAdbStart((ee) => {
        (ee as unknown as { stderr: EventEmitter }).stderr.emit(
          "data",
          Buffer.from("x".repeat(5000)),
        );
        ee.emit("exit", 1, null);
      });
      new DeviceManager(baseOpts({ onAdbServerStart: (r) => results.push(r) }));
      await vi.waitFor(() => expect(results).toHaveLength(1));
      expect(results[0].stderr).toBe(`${"x".repeat(2000)}…`);
    });

    it("leaves other adb errors untouched", async () => {
      mockWirelessPair.mockRejectedValueOnce(new Error("pairing code rejected"));
      const manager = new DeviceManager(baseOpts());
      await expect(manager.pair(ADDRESS, "123456")).rejects.toThrow("pairing code rejected");
    });
  });

  describe("device clipboard stream", () => {
    const spawnDevice = async () => {
      mockDeviceList = [{ serial: "emulator-5554" }];
      const manager = new DeviceManager(baseOpts());
      const device = await manager.getOrCreate({
        id: "1",
        kind: "emulator",
        avdName: "dev35",
        serial: null,
        label: null,
        port: null,
      });
      await waitForStatus(manager, "1", "streaming");
      return device;
    };

    it("drains the stream and fans text out to live subscribers", async () => {
      let push!: (text: string) => void;
      mockClipboardStream = new ReadableStream<string>({
        start(controller) {
          push = (text) => controller.enqueue(text);
        },
      });
      const device = await spawnDevice();
      const seen: string[] = [];
      const unsubscribe = device.onClipboard((text) => seen.push(text));

      push("first");
      push("second");
      await vi.waitFor(() => expect(seen).toEqual(["first", "second"]));

      unsubscribe();
      push("third");
      await new Promise((r) => setTimeout(r, 20));
      expect(seen).toEqual(["first", "second"]);
    });

    it("does NOT replay the last device clipboard to a late subscriber", async () => {
      let push!: (text: string) => void;
      mockClipboardStream = new ReadableStream<string>({
        start(controller) {
          push = (text) => controller.enqueue(text);
        },
      });
      const device = await spawnDevice();
      const early = vi.fn();
      device.onClipboard(early);
      push("stale");
      await vi.waitFor(() => expect(early).toHaveBeenCalledWith("stale"));

      // A reconnecting / second panel must not get "stale" pushed at it —
      // that would overwrite the user's host clipboard (#1251's bug class).
      const late = vi.fn();
      device.onClipboard(late);
      await new Promise((r) => setTimeout(r, 20));
      expect(late).not.toHaveBeenCalled();
    });

    it("keeps draining when a listener throws", async () => {
      let push!: (text: string) => void;
      mockClipboardStream = new ReadableStream<string>({
        start(controller) {
          push = (text) => controller.enqueue(text);
        },
      });
      const device = await spawnDevice();
      const good = vi.fn();
      device.onClipboard(() => {
        throw new Error("socket closing");
      });
      device.onClipboard(good);

      push("one");
      push("two");
      await vi.waitFor(() => expect(good).toHaveBeenCalledWith("two"));
      expect(good).toHaveBeenCalledWith("one");
    });

    it("keeps draining with no subscriber attached (so the device-message loop never stalls)", async () => {
      let pulled = 0;
      mockClipboardStream = new ReadableStream<string>(
        {
          pull(controller) {
            // Bounded: an endless synchronous producer would starve the
            // event loop (microtasks only) and hang the test's own timers.
            if (pulled >= 5) return new Promise<void>(() => {});
            pulled++;
            controller.enqueue(`t${pulled}`);
          },
        },
        { highWaterMark: 0 },
      );
      await spawnDevice();
      // With nobody listening, the pump must still be reading.
      await vi.waitFor(() => expect(pulled).toBe(5));
    });

    it("tolerates a scrcpy client with no clipboard stream", async () => {
      mockClipboardStream = undefined;
      const device = await spawnDevice();
      expect(device.isAlive).toBe(true);
    });

    // `lastClipboard`/`setClipboard()` are a DELIBERATELY separate contract
    // from `onClipboard()`'s live-only subscription above — see
    // clipboardCache's own doc comment (device-manager.ts). These tests
    // cover the one-shot action endpoint's `clipboard get`/`set` verbs
    // (routes/devices.ts), not the live WS panel.
    describe("lastClipboard cache (issue #1422)", () => {
      it("starts null, then reflects a value the device's own clipboard stream delivers", async () => {
        let push!: (text: string) => void;
        mockClipboardStream = new ReadableStream<string>({
          start(controller) {
            push = (text) => controller.enqueue(text);
          },
        });
        const device = await spawnDevice();
        expect(device.lastClipboard).toBeNull();

        push("copied on device");
        await vi.waitFor(() => expect(device.lastClipboard).toBe("copied on device"));
      });

      it("setClipboard writes via the controller (sequence 0n, fire-and-forget) and updates the cache immediately", async () => {
        const device = await spawnDevice();
        expect(device.lastClipboard).toBeNull();

        await device.setClipboard("hello from host", true);

        expect(mockController.setClipboard).toHaveBeenCalledWith({
          sequence: 0n,
          paste: true,
          content: "hello from host",
        });
        expect(device.lastClipboard).toBe("hello from host");
      });

      it("setClipboard defaults paste as given by the caller and does not update the cache on a rejected write", async () => {
        const device = await spawnDevice();
        mockController.setClipboard.mockRejectedValueOnce(new Error("control socket closed"));

        await expect(device.setClipboard("should not stick", false)).rejects.toThrow(
          "control socket closed",
        );
        expect(device.lastClipboard).toBeNull();
      });

      it("setClipboard throws when no scrcpy controller is live yet", async () => {
        mockDeviceList = [{ serial: "emulator-5554" }];
        const manager = new DeviceManager(baseOpts());
        const device = await manager.getOrCreate({
          id: "1",
          kind: "emulator",
          avdName: "dev35",
          serial: null,
          label: null,
          port: null,
        });
        // Deliberately NOT awaiting "streaming" — `controller` is undefined
        // during the boot window between adb coming up and scrcpy attaching.
        await expect(device.setClipboard("x", false)).rejects.toThrow(
          "no live scrcpy control connection",
        );
        // The assertion needs the boot window, so spawn() was left in flight.
        // Settle it, then kill, before returning: this file's afterAll deletes
        // the scrcpy fixture, and a createReadStream that has not opened yet
        // then throws an uncaught ENOENT (#3547). One statement on purpose —
        // this file is at its code-line ceiling.
        await waitForStatus(manager, "1", "streaming").then(() => device.kill());
      });

      it("does NOT replay lastClipboard to a late onClipboard subscriber — the no-replay contract stays live-only", async () => {
        let push!: (text: string) => void;
        mockClipboardStream = new ReadableStream<string>({
          start(controller) {
            push = (text) => controller.enqueue(text);
          },
        });
        const device = await spawnDevice();
        push("stream value");
        await vi.waitFor(() => expect(device.lastClipboard).toBe("stream value"));

        await device.setClipboard("set value", false);
        expect(device.lastClipboard).toBe("set value");

        // Both writes to the CACHE happened, but a new subscriber gets
        // neither — same #1251 bug class onClipboard's own no-replay test
        // above already covers for the stream-only case.
        const late = vi.fn();
        device.onClipboard(late);
        await new Promise((r) => setTimeout(r, 20));
        expect(late).not.toHaveBeenCalled();
      });
    });
  });

  // A physical device is never spawned (no systemd-run, no marker, no port
  // pool slot) — the load-bearing assertions here are all NEGATIVE, proving
  // getOrCreate()'s `kind: "physical"` branch really does short-circuit
  // BEFORE any of the emulator machinery, not merely that connectPhysical()
  // itself behaves.
  describe("physical devices", () => {
    const PHYSICAL_ADDRESS = "192.168.1.23:37251";

    it("getOrCreate connects a physical device — zero systemd-run invocations, port allocator untouched", async () => {
      mockDeviceList = [{ serial: PHYSICAL_ADDRESS }];
      const onPortAssigned = vi.fn();
      const manager = new DeviceManager(baseOpts({ onPortAssigned }));
      const device = await manager.getOrCreate({
        id: "1",
        kind: "physical",
        avdName: null,
        serial: PHYSICAL_ADDRESS,
        label: null,
        port: null,
      });
      await waitForStatus(manager, "1", "streaming");

      expect(device.toInfo()).toMatchObject({
        kind: "physical",
        avdName: null,
        serial: PHYSICAL_ADDRESS,
      });
      expect(mockWirelessConnect).toHaveBeenCalledWith(PHYSICAL_ADDRESS);
      expect(vi.mocked(spawnChildProcess).mock.calls.some((c) => c[0] === "systemd-run")).toBe(
        false,
      );
      // onPortAssigned is spawn()'s own hook (device-manager.ts) — never
      // fired for a device that was never spawned.
      expect(onPortAssigned).not.toHaveBeenCalled();
    });

    it("getOrCreate on a physical device treats wireless.connect()'s AlreadyConnectedError as success, not a failure", async () => {
      mockDeviceList = [{ serial: PHYSICAL_ADDRESS }];
      mockWirelessConnectAlreadyConnected = true;
      const manager = new DeviceManager(baseOpts());
      await manager.getOrCreate({
        id: "1",
        kind: "physical",
        avdName: null,
        serial: PHYSICAL_ADDRESS,
        label: null,
        port: null,
      });
      await waitForStatus(manager, "1", "streaming");
      expect(mockWirelessConnect).toHaveBeenCalledWith(PHYSICAL_ADDRESS);
    });

    it("getOrCreate on a physical device surfaces a genuine wireless.connect() failure (e.g. UnauthorizedError) as status error", async () => {
      mockWirelessConnectError = new Error("failed to connect to " + PHYSICAL_ADDRESS);
      const manager = new DeviceManager(baseOpts());
      await manager.getOrCreate({
        id: "1",
        kind: "physical",
        avdName: null,
        serial: PHYSICAL_ADDRESS,
        label: null,
        port: null,
      });
      await waitForStatus(manager, "1", "error");
      expect(manager.get("1")?.toInfo().error).toMatch(/failed to connect/);
    });

    it("kill() on a physical id with NO in-memory Device issues no systemctl call — there was never a scope to stop", async () => {
      const manager = new DeviceManager(baseOpts());
      expect(manager.get("1")).toBeUndefined();
      await manager.kill("1", "physical");
      expect(vi.mocked(spawnChildProcess).mock.calls.some((c) => c[0] === "systemctl")).toBe(false);
    });

    it("kill() on a tracked, live physical device closes adb/scrcpy but never touches systemd/systemctl", async () => {
      mockDeviceList = [{ serial: PHYSICAL_ADDRESS }];
      const manager = new DeviceManager(baseOpts());
      await manager.getOrCreate({
        id: "1",
        kind: "physical",
        avdName: null,
        serial: PHYSICAL_ADDRESS,
        label: null,
        port: null,
      });
      await waitForStatus(manager, "1", "streaming");
      await manager.kill("1", "physical");
      expect(mockScrcpyClose).toHaveBeenCalled();
      expect(mockAdbClose).toHaveBeenCalled();
      expect(manager.get("1")?.toInfo().status).toBe("exited");
      expect(vi.mocked(spawnChildProcess).mock.calls.some((c) => c[0] === "systemctl")).toBe(false);
    });

    it("pair() delegates to wireless.pair(address, password) in that argument order", async () => {
      const manager = new DeviceManager(baseOpts());
      await manager.pair(PHYSICAL_ADDRESS, "123456");
      expect(mockWirelessPair).toHaveBeenCalledWith(PHYSICAL_ADDRESS, "123456");
    });

    it("pair() throws when disabled, same assertEnabled() posture as getOrCreate", async () => {
      const manager = new DeviceManager(baseOpts({ enabled: false }));
      await expect(manager.pair(PHYSICAL_ADDRESS, "123456")).rejects.toThrow(/disabled/);
      expect(mockWirelessPair).not.toHaveBeenCalled();
    });
  });
});
