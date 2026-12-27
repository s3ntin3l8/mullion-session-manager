import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { devicesListingConnection } from "../helpers/adb-devices-listing.js";
import { EventEmitter } from "node:events";
import { spawn as spawnChildProcess } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ScrcpyMediaStreamPacket } from "@yume-chan/scrcpy";
import { SystemdDeviceScopeBackend } from "../../src/services/scope/device-systemd.js";
import type { DeviceManagerOptions as DeviceManagerOptionsType } from "../../src/services/device-manager.js";

// Covers DeviceManager.getOrCreate()'s reattach path (issue #1325's own
// task) — a scope that survived a Mullion restart, with no in-memory Device
// left to represent it. A test must never let a real systemd-run fire
// (AGENTS.md) — faked below the same hand-rolled way
// device-process.test.ts fakes `systemctl` (that file's own header explains
// why a custom stdout-bearing fake is needed for `list-units`, which the
// generic mock-spawn.js helper doesn't provide). This file additionally
// fakes @yume-chan/adb's AdbServerClient and @yume-chan/adb-scrcpy's
// AdbScrcpyClient, since Device.attach()/spawn() talk to those directly
// (TCP/stream calls, not child_process) rather than shelling out.

const SESSIONS_DIR = mkdtempSync(path.join(tmpdir(), "device-manager-test-"));
afterAll(() => {
  rmSync(SESSIONS_DIR, { recursive: true, force: true });
});

let listUnitsReply: string[] = [];
let listUnitsShouldError = false;
const systemdRunCalls: string[][] = [];
const stopCalls: string[][] = [];

type MockChild = EventEmitter & { stdout?: EventEmitter };
function createMockChild(): MockChild {
  return new EventEmitter() as MockChild;
}

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((file: string, args: string[]) => {
      const ee = createMockChild();
      if (file === "systemctl" && args[1] === "list-units") {
        if (listUnitsShouldError) {
          setImmediate(() => ee.emit("error", new Error("ENOENT")));
          return ee;
        }
        ee.stdout = new EventEmitter();
        setImmediate(() => {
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
        setImmediate(() => ee.emit("exit", 0));
        return ee;
      }
      if (file === "systemd-run") {
        systemdRunCalls.push(args);
        setImmediate(() => ee.emit("exit", 0));
        return ee;
      }
      // "adb start-server" (DeviceManager's constructor) and anything else —
      // immediate no-op success.
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
});

// Fakes for the @yume-chan packages Device talks to directly (TCP/stream
// calls — no child_process involved, so mock-spawn.js's helper doesn't
// cover these). Each is the minimal surface device-manager.ts actually
// calls; controlled per-test via the mutable state below.
//
// The adb device listing (createConnection("host:devices-l"), via
// mockAdbListing) FAILS by default (mirrors the real behavior test/routes/
// devices.test.ts already relies on — no real adb server is listening in
// this test env, so a real adb connection would reject quickly, not hang).
// This matters specifically for Device.spawn()'s waitForAdbSerial poll
// loop: if the listing resolved
// successfully-but-empty by default instead, a test that never explicitly
// satisfies the serial would poll every second for up to BOOT_TIMEOUT_MS
// (120s) in the background, well past the test's own completion. Tests
// that need a controlled, successful reattach opt in explicitly.
// `state` defaults to "device" (an online transport) when a test leaves it out.
let mockAdbDevices: Array<{ serial: string; state?: string }> = [];
let mockAdbListingShouldFail = true;
let mockCreateAdbShouldFail = false;
const mockAdbListing = vi.fn(async () => {
  if (mockAdbListingShouldFail) throw new Error("adb server connection refused");
  return mockAdbDevices.map((d) => ({ state: "device", ...d }));
});
const mockCreateAdb = vi.fn(async ({ serial }: { serial: string }) => {
  if (mockCreateAdbShouldFail) throw new Error("createAdb failed");
  return {
    serial,
    close: vi.fn(async () => {}),
    subprocess: { noneProtocol: { spawnWaitText: vi.fn(async () => "1\n") } },
  };
});

vi.mock("@yume-chan/adb", () => ({
  AdbServerClient: class {
    createConnection = vi.fn(async () => devicesListingConnection(await mockAdbListing()));
    createAdb = mockCreateAdb;
  },
}));

vi.mock("@yume-chan/adb-server-node-tcp", () => ({
  AdbServerNodeTcpConnector: class {},
}));

const mockPushServer = vi.fn(async () => {});
const mockStart = vi.fn(async () => ({
  // Never resolves during a test — nothing here should race
  // Device.handleExit() via this promise settling mid-assertion.
  exited: new Promise(() => {}),
  videoStream: Promise.resolve(null),
  controller: {},
  close: vi.fn(async () => {}),
}));

vi.mock("@yume-chan/adb-scrcpy", () => ({
  AdbScrcpyClient: { pushServer: mockPushServer, start: mockStart },
  AdbScrcpyOptionsLatest: class {
    constructor(opts: unknown) {
      Object.assign(this, opts as object);
    }
  },
}));

const { DeviceManager, listAdbSerialStates, DETACH_TIMEOUT_MS, REATTACH_LIST_TIMEOUT_MS } =
  await import("../../src/services/device-manager.js");
type DeviceManagerOptions = DeviceManagerOptionsType;
const { deriveInstanceId, deviceMarkerPath } = await import("../../src/services/device-process.js");

const INSTANCE_ID = deriveInstanceId(SESSIONS_DIR);

function line(unit: string, description: string, state = "active"): string {
  return `${unit} loaded ${state} running ${description}`;
}

function scopeAliveFor(id: string): void {
  const marker = deviceMarkerPath(SESSIONS_DIR, id);
  listUnitsReply = [line(`crs-device-${INSTANCE_ID}-${id}.scope`, `mullion-device -m ${marker}`)];
}

function emulator(id: string, port: number | null) {
  return { id, kind: "emulator" as const, serial: null, avdName: "dev35", label: null, port };
}

function buildManager(
  overrides: {
    // DeviceManagerOptions.onPortAssigned's own signature (id, port) — the
    // mock's generic `Mock` type says nothing about the arguments.
    onPortAssigned?: DeviceManagerOptions["onPortAssigned"];
    initialPorts?: number[];
  } = {},
) {
  return new DeviceManager({
    enabled: true,
    adbPath: "/usr/bin/adb",
    adbServerPort: 5037,
    emulatorPath: "/opt/android/emulator/emulator",
    scrcpyServerPath: "/dev/null",
    sessionsDir: SESSIONS_DIR,
    // Pinned: this suite fakes systemctl/systemd-run, so it must exercise the
    // systemd device backend on every host, not whichever one the platform picks
    // (the macOS one would read the marker files these tests write).
    scopeBackend: new SystemdDeviceScopeBackend({ sessionsDir: SESSIONS_DIR }),
    onSpawnError: vi.fn(),
    onPortAssigned: overrides.onPortAssigned,
    initialPorts: overrides.initialPorts,
  });
}

/** Runs `start` with the clock carried past the reattach path's listing wait. */
async function pastListingWait<T>(start: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const pending = start();
    pending.catch(() => {});
    await vi.waitFor(() => expect(mockAdbListing).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(REATTACH_LIST_TIMEOUT_MS);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  listUnitsReply = [];
  listUnitsShouldError = false;
  systemdRunCalls.length = 0;
  stopCalls.length = 0;
  mockAdbDevices = [];
  mockAdbListingShouldFail = true;
  mockCreateAdbShouldFail = false;
  vi.mocked(spawnChildProcess).mockClear();
  mockAdbListing.mockClear();
  mockCreateAdb.mockClear();
  mockPushServer.mockClear();
  mockStart.mockClear();
});

describe("DeviceManager.getOrCreate() — reattach path", () => {
  it("reattaches to a scope that survived a restart when a persisted port is present and the emulator is still live on adb", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5556" }];
    const manager = buildManager();

    const device = await manager.getOrCreate({
      id: "7",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: 5556,
    });

    // attach() is fire-and-forget (same shape as spawn()) — immediately
    // after getOrCreate() returns, it's still in flight.
    expect(device.toInfo().status).toBe("booting");

    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"));
    expect(device.toInfo().serial).toBe("emulator-5556");
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(mockCreateAdb).toHaveBeenCalledWith({ serial: "emulator-5556" });
    // Never touches systemd-run — the emulator process is already running.
    expect(systemdRunCalls).toHaveLength(0);
  });

  it("attaches, without stopping the scope, an emulator adb lists late", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5556" }];
    mockAdbListing.mockImplementationOnce(async () => []);
    const manager = buildManager();

    const device = await manager.getOrCreate(emulator("7", 5556));

    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"));
    expect(stopCalls).toEqual([]);
    expect(systemdRunCalls).toHaveLength(0);
  });

  it("rejects getOrCreate() itself, after a bounded wait, when the persisted port never appears on adb (the emulator process itself died)", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = false;
    mockAdbDevices = []; // nothing live on adb — process is gone, not just Mullion
    const manager = buildManager();

    // Awaited/rejected, not polled — this must be a synchronous failure
    // from getOrCreate() itself, the same as the no-persisted-port case:
    // routes/device.ts's attachSocketToDevice only has an error channel
    // back to the WS client for a getOrCreate() REJECTION, not for a
    // fire-and-forget attach() failure it never observes.
    await expect(pastListingWait(() => manager.getOrCreate(emulator("7", 5556)))).rejects.toThrow(
      /no longer reachable over adb/,
    );
    expect(mockAdbListing.mock.calls.length).toBeGreaterThan(1);
    // Must never have gotten as far as creating an adb connection or
    // starting scrcpy for a serial that was never confirmed live.
    expect(mockCreateAdb).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
    // No Device was ever constructed/registered for this attempt.
    expect(manager.get("7")).toBeUndefined();
    // The process is CONFIRMED gone — safe (and necessary, so a future
    // spawn() for this id isn't wedged by the still-occupied unit name) to
    // stop the now-empty scope.
    expect(stopCalls.length).toBeGreaterThan(0);
  });

  it("a scrcpy video-stream failure on reattach closes only the connection and never stops the live scope (#2127)", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5556" }];
    const close = vi.fn(async () => {});
    mockStart.mockResolvedValueOnce({
      exited: new Promise(() => {}),
      // A getter so the rejected promise only exists once awaited.
      get videoStream() {
        return Promise.reject(new Error("ExactReadable ended"));
      },
      controller: {},
      close,
    } as never);
    const manager = buildManager();
    const device = await manager.getOrCreate({
      id: "7",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: 5556,
    });
    await vi.waitFor(() => expect(device.toInfo().status).toBe("error"));
    expect(device.toInfo().error).toMatch(/ExactReadable ended/);
    expect(close).toHaveBeenCalled();
    expect(stopCalls).toEqual([]);
  });

  it("does NOT stop the scope when the emulator is confirmed live but the reconnect itself fails (transient adb/scrcpy error)", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5556" }]; // process is confirmed alive
    mockCreateAdbShouldFail = true; // ...but establishing a NEW connection to it fails
    const manager = buildManager();

    const device = await manager.getOrCreate({
      id: "7",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: 5556,
    });

    await vi.waitFor(() => expect(device.toInfo().status).toBe("error"));
    expect(device.toInfo().error).toMatch(/createAdb failed/);
    // Must NOT have stopped the scope — the emulator is still alive and
    // running; only this attempt's own (never-established) connection
    // failed. Stopping it here would destroy the exact thing reattach
    // exists to preserve, on a failure unrelated to the emulator's own
    // liveness.
    expect(stopCalls).toEqual([]);

    // A retry sees the scope still alive (never stopped) and the port still
    // persisted — this doesn't collide the way a fresh spawn() would.
    mockCreateAdbShouldFail = false;
    const retried = await manager.getOrCreate({
      id: "7",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: 5556,
    });
    await vi.waitFor(() => expect(retried.toInfo().status).toBe("streaming"));
  });

  it("rejects getOrCreate() without stopping the scope when the adb device listing itself rejects (adb server unreachable — 'unknown', not 'confirmed gone')", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = true; // rejects, rather than resolving with an empty list
    const manager = buildManager();

    await expect(
      manager.getOrCreate({
        id: "7",
        kind: "emulator",
        serial: null,
        avdName: "dev35",
        label: null,
        port: 5556,
      }),
    ).rejects.toThrow(/adb server connection refused/);
    expect(stopCalls).toEqual([]);
    expect(manager.get("7")).toBeUndefined();
  });

  it("rejects immediately with the clear manual-stop error when the scope survived but no port was ever persisted", async () => {
    scopeAliveFor("7");
    const manager = buildManager();

    await expect(
      manager.getOrCreate({
        id: "7",
        kind: "emulator",
        serial: null,
        avdName: "dev35",
        label: null,
        port: null,
      }),
    ).rejects.toThrow(/persisted port to reattach with/);
    await expect(
      manager.getOrCreate({
        id: "7",
        kind: "emulator",
        serial: null,
        avdName: "dev35",
        label: null,
        port: null,
      }),
    ).rejects.toThrow(/systemctl --user stop/);

    // No Device was ever created for this id — the reject happens before
    // any construction/registration.
    expect(manager.get("7")).toBeUndefined();
  });

  it("does not call onPortAssigned on the reattach path — the port was already persisted", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5556" }];
    const onPortAssigned = vi.fn();
    const manager = buildManager({ onPortAssigned });

    const device = await manager.getOrCreate({
      id: "7",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: 5556,
    });
    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"));

    expect(onPortAssigned).not.toHaveBeenCalled();
  });
});

describe("DeviceManager.getOrCreate() — normal spawn path is unaffected", () => {
  it("keeps a streaming device's port reserved when a stale row names the same port", async () => {
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5554" }, { serial: "emulator-5556" }];
    const onPortAssigned = vi.fn();
    const manager = buildManager({ onPortAssigned });
    const first = await manager.getOrCreate(emulator("4", null));
    await vi.waitFor(() => expect(first.toInfo().status).toBe("streaming"));

    const second = await manager.getOrCreate(emulator("1", 5554));
    await vi.waitFor(() => expect(second.toInfo().status).toBe("streaming"));

    expect(onPortAssigned.mock.calls).toEqual([
      ["4", 5554],
      ["1", 5556],
    ]);
    expect(first.toInfo().serial).toBe("emulator-5554");
    expect(second.toInfo().serial).toBe("emulator-5556");
    expect((manager as unknown as { allocatedPorts: Set<number> }).allocatedPorts.has(5554)).toBe(
      true,
    );
  });

  it("skips a live device's port even when its reservation is missing", async () => {
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5554" }, { serial: "emulator-5556" }];
    const manager = buildManager();
    const first = await manager.getOrCreate(emulator("4", null));
    await vi.waitFor(() => expect(first.toInfo().status).toBe("streaming"));

    (manager as unknown as { allocatedPorts: Set<number> }).allocatedPorts.delete(5554);
    const second = await manager.getOrCreate(emulator("1", null));
    await vi.waitFor(() => expect(second.toInfo().status).toBe("streaming"));

    expect(second.toInfo().serial).toBe("emulator-5556");
  });

  it("rejects reattach when another device owns the persisted port", async () => {
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5554" }];
    const manager = buildManager();
    const first = await manager.getOrCreate(emulator("4", null));
    await vi.waitFor(() => expect(first.toInfo().status).toBe("streaming"));

    scopeAliveFor("1");
    await expect(manager.getOrCreate(emulator("1", 5554))).rejects.toThrow(
      "port 5554 is held by device 4",
    );
    expect(mockCreateAdb).toHaveBeenCalledTimes(1);
    expect(stopCalls).toHaveLength(0);
    expect(manager.get("1")).toBeUndefined();
  });

  it("fails a fresh spawn if adb reports a serial another device now owns", async () => {
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5554" }];
    const manager = buildManager();
    const first = await manager.getOrCreate(emulator("4", null));
    await vi.waitFor(() => expect(first.toInfo().status).toBe("streaming"));

    // Simulate conflicting ownership appearing while the new spawn waits on adb.
    mockAdbListing.mockImplementationOnce(async () => {
      vi.spyOn(first, "port", "get").mockReturnValue(5556);
      return [{ serial: "emulator-5556", state: "device" }];
    });
    const second = await manager.getOrCreate(emulator("1", null));
    await vi.waitFor(() => expect(second.port).toBeNull());

    expect(second.toInfo()).toMatchObject({
      status: "error",
      error: "port 5556 is held by device 4",
      serial: null,
    });
    expect(mockCreateAdb).toHaveBeenCalledTimes(1);
    expect(first.toInfo().status).toBe("streaming");
  });

  it("still allocates a fresh port and bootstraps via systemd-run when no scope survived", async () => {
    listUnitsReply = []; // no surviving scope for this id
    const onPortAssigned = vi.fn();
    const manager = buildManager({ onPortAssigned });

    const device = await manager.getOrCreate({
      id: "8",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: null,
    });
    expect(device.toInfo().status).toBe("starting");
    expect(systemdRunCalls).toHaveLength(1);
    expect(onPortAssigned).toHaveBeenCalledWith("8", expect.any(Number));

    // The adb device listing fails fast (mocked, no real adb server) — spawn() ends
    // up in "error" quickly rather than polling waitForAdbSerial for up to
    // BOOT_TIMEOUT_MS in the background after this test completes.
    await vi.waitFor(() => expect(device.toInfo().status).toBe("error"));
  });

  it("coalesces overlapping starts for the same emulator id", async () => {
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5554" }];
    const onPortAssigned = vi.fn();
    const manager = buildManager({ onPortAssigned });
    const opts = emulator("8", null);

    const [first, second] = await Promise.all([
      manager.getOrCreate(opts),
      manager.getOrCreate(opts),
    ]);

    expect(second).toBe(first);
    await vi.waitFor(() => expect(first.toInfo().status).toBe("streaming"));
    expect(systemdRunCalls).toHaveLength(1);
    expect(onPortAssigned.mock.calls).toEqual([["8", 5554]]);
  });

  it.each([null, 5554])(
    "preserves an overlapping reattach's port when the fresh row's port is %s",
    async (port) => {
      // An agent host has no DB, so the primary names the ports of the host's
      // OTHER devices in every spawn request and the manager REPLACES its
      // reserved set each time — each request leaving out its own port.
      scopeAliveFor("7");
      mockAdbListingShouldFail = false;
      mockAdbDevices = [{ serial: "emulator-5554" }];
      const onPortAssigned = vi.fn();
      const manager = buildManager({ onPortAssigned });

      // Request A (a fresh spawn) is told 5554 is taken, then awaits the scope check.
      manager.setReservedPorts([5554]);
      const fresh = manager.getOrCreate({
        id: "8",
        kind: "emulator",
        serial: null,
        avdName: "dev35",
        label: null,
        port,
      });
      // Request B (the reattach that owns 5554) replaces the set without its own port.
      manager.setReservedPorts([]);
      mockAdbDevices.push({ serial: "emulator-5556" });
      const reattach = manager.getOrCreate({
        id: "7",
        kind: "emulator",
        serial: null,
        avdName: "dev35",
        label: null,
        port: 5554,
      });
      const [freshDevice, reattachedDevice] = await Promise.all([fresh, reattach]);
      await vi.waitFor(() => expect(freshDevice.toInfo().status).toBe("streaming"));
      await vi.waitFor(() => expect(reattachedDevice.toInfo().status).toBe("streaming"));

      expect(onPortAssigned).toHaveBeenCalledWith("8", 5556);
    },
  );

  it("refuses to spawn when the list-units query itself fails — 'unknown' liveness is neither 'alive' nor 'dead' (#1854)", async () => {
    listUnitsShouldError = true; // systemctl itself errors (e.g. ENOENT), not just "no matching scope"
    const onPortAssigned = vi.fn();
    const manager = buildManager({ onPortAssigned });

    // Before #1854 this fell through to a fresh spawn, which would start a second
    // emulator over a possibly-live one. An unconfirmable scope must be reported,
    // not guessed at in either direction.
    await expect(
      manager.getOrCreate({
        id: "9",
        kind: "emulator",
        serial: null,
        avdName: "dev35",
        label: null,
        port: null,
      }),
    ).rejects.toThrow(/can't verify whether device 9's emulator scope is still running/);
    expect(systemdRunCalls).toHaveLength(0);
    expect(onPortAssigned).not.toHaveBeenCalled();
    expect(manager.get("9")).toBeUndefined();
  });

  it("throws when manager is disabled", async () => {
    const manager = new DeviceManager({
      enabled: false,
      adbPath: "/usr/bin/adb",
      adbServerPort: 5037,
      emulatorPath: "/opt/android/emulator/emulator",
      scrcpyServerPath: "/dev/null",
      sessionsDir: SESSIONS_DIR,
    });
    await expect(
      manager.getOrCreate({
        id: "1",
        kind: "emulator",
        serial: null,
        avdName: "dev35",
        label: null,
        port: null,
      }),
    ).rejects.toThrow("device panel is disabled");
  });

  it("throws when emulator port range is exhausted", async () => {
    const manager = buildManager();
    // EMULATOR_PORT_BASE is 5554, EMULATOR_PORT_MAX is 5682 (step 2)
    const allocatedPorts = (manager as unknown as { allocatedPorts: Set<number> }).allocatedPorts;
    for (let port = 5554; port <= 5682; port += 2) {
      allocatedPorts.add(port);
    }
    await expect(
      manager.getOrCreate({
        id: "100",
        kind: "emulator",
        serial: null,
        avdName: "dev35",
        label: null,
        port: null,
      }),
    ).rejects.toThrow("no free emulator port in range");
  });

  it("supports list, get, kill, terminate, and detachAll", async () => {
    const manager = buildManager();
    const dev1 = await manager.getOrCreate({
      id: "10",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: "Dev 1",
      port: null,
    });
    const dev2 = await manager.getOrCreate({
      id: "11",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: "Dev 2",
      port: null,
    });

    expect(manager.get("10")).toBe(dev1);
    expect(manager.get("11")).toBe(dev2);
    expect(manager.get("99")).toBeUndefined();

    const list = manager.list();
    expect(list).toHaveLength(2);
    expect(list.map((d) => d.id)).toContain("10");
    expect(list.map((d) => d.id)).toContain("11");

    // kill on nonexistent does not throw
    await expect(manager.kill("99", "emulator")).resolves.toBeUndefined();

    // kill on dev1
    await manager.kill("10", "emulator");
    expect(dev1.toInfo().status).toBe("exited");
    expect(manager.get("10")).toBe(dev1); // still in map

    // terminate on dev1 removes from map
    await manager.terminate("10", "emulator");
    expect(manager.get("10")).toBeUndefined();
    expect(manager.list()).toHaveLength(1);

    // detachAll lets go of the remaining one without stopping its scope
    stopCalls.length = 0;
    await manager.detachAll();
    expect(stopCalls).toHaveLength(0);
    expect(dev2.toInfo().status).not.toBe("exited");
  });

  it("handles Device video listener registration and cached config replay", async () => {
    const manager = buildManager();
    const dev = await manager.getOrCreate({
      id: "20",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: null,
    });

    const received: unknown[] = [];
    const unsubscribe = dev.onVideoPacket((pkt) => received.push(pkt));

    // Manually set a lastConfigPacket and register a second listener
    const configPacket = {
      type: "configuration",
      data: new Uint8Array([1, 2, 3]),
    } as unknown as ScrcpyMediaStreamPacket;
    (dev as unknown as { lastConfigPacket: unknown }).lastConfigPacket = configPacket;

    const secondReceived: unknown[] = [];
    const unsubscribe2 = dev.onVideoPacket((pkt) => secondReceived.push(pkt));

    // Second listener synchronously receives the cached config packet
    expect(secondReceived).toEqual([configPacket]);

    unsubscribe();
    unsubscribe2();
  });

  it("handles Device exit listeners and handleExit", async () => {
    const manager = buildManager();
    const dev = await manager.getOrCreate({
      id: "21",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: null,
    });

    let exitedFired = false;
    const unsubscribe = dev.onExit(() => {
      exitedFired = true;
    });

    (dev as unknown as { handleExit: () => void }).handleExit();
    expect(exitedFired).toBe(true);
    expect(dev.toInfo().status).toBe("exited");

    unsubscribe();
  });

  it("handles Device pumpVideo streaming packets to listeners", async () => {
    const manager = buildManager();
    const dev = await manager.getOrCreate({
      id: "22",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: null,
    });

    const packets = [
      { value: { type: "configuration", data: new Uint8Array([1]) }, done: false },
      { value: { type: "data", data: new Uint8Array([2]), keyframe: true }, done: false },
      { value: undefined, done: true },
    ];
    let idx = 0;
    const mockReader = {
      read: vi.fn(async () => packets[idx++]),
      releaseLock: vi.fn(),
    };
    (dev as unknown as { scrcpyClient: unknown }).scrcpyClient = {
      videoStream: Promise.resolve({
        stream: {
          getReader: () => mockReader,
        },
      }),
    };

    const received: Array<{ type?: string }> = [];
    dev.onVideoPacket((pkt) => received.push(pkt));

    await (
      dev as unknown as {
        pumpVideo: (stream: { stream: { getReader: () => typeof mockReader } }) => Promise<void>;
      }
    ).pumpVideo({ stream: { getReader: () => mockReader } });

    expect(received).toHaveLength(2);
    expect(received[0].type).toBe("configuration");
    expect(received[1].type).toBe("data");
    expect(mockReader.releaseLock).toHaveBeenCalled();
  });
});

describe("DeviceManager — releasing an initialPorts-seeded port once it's confirmed unused (issue #1328 follow-up)", () => {
  // initialPorts (DeviceManagerOptions' own doc comment) seeds
  // allocatedPorts from every persisted "active" row at construction, but
  // nothing ever calls reservePort() for that seeding — getOrCreate() itself
  // has to release it again once it can positively confirm the device is
  // actually gone, or the seeded port is permanently stranded for the rest
  // of this process's lifetime the first time that device turns out to have
  // died independently of Mullion (a host reboot, a crash) while its row
  // stayed `status: "active"`.

  it("releases a port pre-seeded via initialPorts once it's confirmed gone (not just unreachable) — a later, unrelated fresh spawn() can reuse it", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = false;
    mockAdbDevices = []; // confirmed gone, not just unreachable
    const onPortAssigned = vi.fn();
    const manager = buildManager({ initialPorts: [5554], onPortAssigned });

    await expect(pastListingWait(() => manager.getOrCreate(emulator("7", 5554)))).rejects.toThrow(
      /no longer reachable over adb/,
    );

    // A brand-new, unrelated device with no surviving scope of its own.
    // mockAdbListingShouldFail resets to true here so its own spawn() fails
    // fast on waitForAdbSerial's first poll, rather than looping for up to
    // BOOT_TIMEOUT_MS in the background after this test completes.
    listUnitsReply = [];
    mockAdbListingShouldFail = true;
    await manager.getOrCreate({
      id: "8",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: null,
    });

    // EMULATOR_PORT_BASE (5554) came back — released above, not
    // permanently stranded in allocatedPorts for the rest of the process.
    expect(onPortAssigned).toHaveBeenCalledWith("8", 5554);
  });

  it("releases a port pre-seeded via initialPorts when no scope survived for that id at all — a fresh spawn() reuses the SAME port rather than skipping past it", async () => {
    listUnitsReply = []; // no surviving scope for id "7" whatsoever
    const onPortAssigned = vi.fn();
    const manager = buildManager({ initialPorts: [5554], onPortAssigned });

    await manager.getOrCreate({
      id: "7",
      kind: "emulator",
      serial: null,
      avdName: "dev35",
      label: null,
      port: 5554,
    });

    // EMULATOR_PORT_BASE (5554) — the very port this row was pre-seeded
    // with — comes right back: released before allocatePort() ran, instead
    // of being permanently stranded because nothing else here was ever
    // going to release it.
    expect(onPortAssigned).toHaveBeenCalledWith("7", 5554);
    expect(systemdRunCalls).toHaveLength(1);
  });
});

describe("Device.attach() — an adb transport replaced while the emulator comes up (#3737)", () => {
  const STALE = "no device with transport id '1'";
  const reattach = {
    id: "7",
    kind: "emulator" as const,
    serial: null,
    avdName: "dev35",
    label: null,
    port: 5556,
  };

  it("waits for an offline serial to come online before handing it to createAdb", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = false;
    // `adb devices -l` lists it `offline` (getDevices() would drop that
    // line): alive, so getOrCreate() must neither tear it down nor throw,
    // but not yet usable.
    mockAdbDevices = [{ serial: "emulator-5556", state: "offline" }];
    const manager = buildManager();
    const device = await manager.getOrCreate(reattach);
    expect(stopCalls).toHaveLength(0);

    // The liveness check's listing plus two of attach()'s own polls.
    await vi.waitFor(() => expect(mockAdbListing.mock.calls.length).toBeGreaterThanOrEqual(3), {
      timeout: 5000,
    });
    expect(mockCreateAdb).not.toHaveBeenCalled();
    expect(device.toInfo().status).toBe("booting");

    mockAdbDevices = [{ serial: "emulator-5556", state: "device" }];
    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"), { timeout: 5000 });
    expect(mockCreateAdb).toHaveBeenCalledTimes(1);
  });

  it("recovers once from a transport id that changed after createAdb, and starts one scrcpy session", async () => {
    scopeAliveFor("7");
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5556" }];
    const staleClose = vi.fn(async () => {});
    const staleProbe = vi.fn(async () => {
      throw new Error(STALE);
    });
    mockCreateAdb.mockImplementationOnce(
      async ({ serial }) =>
        ({
          serial,
          close: staleClose,
          subprocess: { noneProtocol: { spawnWaitText: staleProbe } },
        }) as unknown as Awaited<ReturnType<typeof mockCreateAdb>>,
    );
    const manager = buildManager();
    const device = await manager.getOrCreate(reattach);

    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"), { timeout: 5000 });
    expect(staleProbe).toHaveBeenCalledTimes(1);
    expect(staleClose).toHaveBeenCalled();
    expect(mockCreateAdb).toHaveBeenCalledTimes(2);
    expect(mockStart).toHaveBeenCalledTimes(1);
  });
});

describe("listAdbSerialStates() — a serial listed twice during a transport handoff (#3737)", () => {
  const listingClient = (devices: Array<{ serial: string; state?: string }>) =>
    ({ createConnection: async () => devicesListingConnection(devices) }) as unknown as Parameters<
      typeof listAdbSerialStates
    >[0];

  it.each([
    ["offline line first", ["offline", "device"]],
    ["offline line last", ["device", "offline"]],
  ])("reports the serial online whatever the order (%s)", async (_label, states) => {
    const listed = await listAdbSerialStates(
      listingClient(states.map((state) => ({ serial: "emulator-5554", state }))),
    );
    expect(listed.get("emulator-5554")).toBe("device");
  });

  it("keeps the first non-online state when no line is online", async () => {
    const listed = await listAdbSerialStates(
      listingClient([
        { serial: "emulator-5554", state: "offline" },
        { serial: "emulator-5554", state: "unauthorized" },
      ]),
    );
    expect(listed.get("emulator-5554")).toBe("offline");
  });
});

describe("DeviceManager.detachAll() — server shutdown (#4412)", () => {
  async function streamingEmulator(client: object = {}) {
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5554" }];
    let exit = () => {};
    mockStart.mockResolvedValueOnce({
      exited: new Promise<void>((resolve) => (exit = resolve)),
      videoStream: Promise.resolve(null),
      controller: {},
      // Closing the client is what makes scrcpy report its exit.
      close: vi.fn(async () => exit()),
      ...client,
    } as never);
    const manager = buildManager();
    const device = await manager.getOrCreate(emulator("7", null));
    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"));
    return { manager, device };
  }

  it("leaves the scope, marker and port, also after scrcpy's late exit, and a new manager attaches", async () => {
    const { manager, device } = await streamingEmulator();
    const onExit = vi.fn();
    device.onExit(onExit);
    stopCalls.length = 0;

    await manager.detachAll();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(onExit).not.toHaveBeenCalled();
    expect(stopCalls).toHaveLength(0);
    expect(existsSync(deviceMarkerPath(SESSIONS_DIR, "7"))).toBe(true);

    scopeAliveFor("7");
    systemdRunCalls.length = 0;
    const next = buildManager({ initialPorts: [5554] });
    const reattached = await next.getOrCreate(emulator("7", 5554));
    await vi.waitFor(() => expect(reattached.toInfo().status).toBe("streaming"));
    expect(systemdRunCalls).toHaveLength(0);

    // An explicit Stop still stops the scope, even on the detached device.
    await manager.kill("7", "emulator");
    expect(stopCalls.length).toBeGreaterThan(0);
    expect(device.toInfo().status).toBe("exited");
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("does not tear down an emulator that is still booting when its spawn then fails", async () => {
    mockAdbListingShouldFail = false;
    mockAdbDevices = [{ serial: "emulator-5554" }];
    let fail = (_err: Error) => {};
    mockCreateAdb.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    const manager = buildManager();
    const device = await manager.getOrCreate(emulator("7", null));
    await vi.waitFor(() => expect(mockCreateAdb).toHaveBeenCalled());
    stopCalls.length = 0;

    await manager.detachAll();
    fail(new Error("connection closed"));
    await vi.waitFor(() => expect(device.toInfo().status).toBe("error"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(stopCalls).toHaveLength(0);
    expect(existsSync(deviceMarkerPath(SESSIONS_DIR, "7"))).toBe(true);
  });

  it("gives up on a connection that never closes", async () => {
    const { manager } = await streamingEmulator({ close: () => new Promise(() => {}) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const detaching = manager.detachAll();
      await vi.advanceTimersByTimeAsync(DETACH_TIMEOUT_MS);
      await expect(detaching).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
