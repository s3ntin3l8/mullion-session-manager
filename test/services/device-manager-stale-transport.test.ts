// An adb transport replaced after an emulator's serial first shows up (#3737):
// spawn() must not bind an `offline` transport, and a command that hits adb's
// `no device with transport id` reply recreates the Adb once and retries.
// Separate from device-manager.test.ts because that file is at its code-line
// ceiling and cannot grow.
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { devicesListingConnection } from "../helpers/adb-devices-listing.js";
import type * as ChildProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The DeviceManager constructor starts the adb server; every child process is
// faked, and the emulator itself goes through the injected backend below, so
// no systemd-run ever fires (AGENTS.md, #1137).
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const STALE = "no device with transport id '1'";

// `state` defaults to "device" (an online transport) when a test leaves it out.
let mockDeviceList: Array<{ serial: string; state?: string }> = [];
// What a fresh connection's shell answers (getprop during boot, then actions).
let mockShellReply = "1\n";

/** An Adb whose transport id adb has dropped from the moment `isStale()`
 * turns true: every command on it then fails like the real one does. */
function adbOnTransport(isStale: () => boolean = () => true) {
  const close = vi.fn(async () => {});
  const spawnWaitText = vi.fn(async () => {
    if (isStale()) throw new Error(STALE);
    return mockShellReply;
  });
  return { adb: { close, subprocess: { noneProtocol: { spawnWaitText } } }, close, spawnWaitText };
}

const mockAdbListing = vi.fn(async () => mockDeviceList.map((d) => ({ state: "device", ...d })));
const mockCreateAdb = vi.fn(async (_device: { serial: string }) => adbOnTransport(() => false).adb);

vi.mock("@yume-chan/adb", () => ({
  AdbServerClient: class {
    createConnection = vi.fn(async () => devicesListingConnection(await mockAdbListing()));
    createAdb = mockCreateAdb;
    static AlreadyConnectedError = class extends Error {};
  },
}));

vi.mock("@yume-chan/adb-server-node-tcp", () => ({
  AdbServerNodeTcpConnector: class {},
}));

const mockStart = vi.fn(async () => ({
  exited: new Promise(() => {}),
  videoStream: Promise.resolve({
    stream: new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
  }),
  controller: {},
  close: vi.fn(async () => {}),
}));

vi.mock("@yume-chan/adb-scrcpy", () => ({
  AdbScrcpyClient: { pushServer: vi.fn(async () => {}), start: mockStart },
  AdbScrcpyOptionsLatest: class {},
}));

const { DeviceManager, isStaleTransportError } =
  await import("../../src/services/device-manager.js");

const SESSIONS_DIR = mkdtempSync(path.join(tmpdir(), "device-manager-transport-"));
const SCRCPY_SERVER_FIXTURE = path.join(SESSIONS_DIR, "fixture-scrcpy-server");
writeFileSync(SCRCPY_SERVER_FIXTURE, "");
afterAll(() => {
  rmSync(SESSIONS_DIR, { recursive: true, force: true });
});

function buildManager() {
  return new DeviceManager({
    enabled: true,
    adbPath: "/usr/bin/adb",
    adbServerPort: 5037,
    emulatorPath: "/opt/android/emulator/emulator",
    scrcpyServerPath: SCRCPY_SERVER_FIXTURE,
    sessionsDir: SESSIONS_DIR,
    scopeBackend: {
      kind: "fake",
      start: vi.fn(async () => {}),
      isAliveBatch: vi.fn(async (ids: string[]) =>
        Object.fromEntries(ids.map((id) => [id, "dead"])),
      ),
      stop: vi.fn(async () => {}),
      listProcesses: vi.fn(async () => []),
    } as never,
  });
}

const spawnEmulator = {
  id: "1",
  kind: "emulator" as const,
  avdName: "dev35",
  serial: null,
  label: null,
  port: null,
};

beforeEach(() => {
  mockDeviceList = [{ serial: "emulator-5554" }];
  mockShellReply = "1\n";
  mockAdbListing.mockClear();
  mockCreateAdb.mockClear();
  mockStart.mockClear();
});

describe("Device.spawn() — an adb transport replaced while the emulator comes up (#3737)", () => {
  it("does not hand a serial to createAdb while adb lists it offline, only once it is device", async () => {
    mockDeviceList = [{ serial: "emulator-5554", state: "offline" }];
    const manager = buildManager();
    const device = await manager.getOrCreate(spawnEmulator);
    // Two listings, so the loop has seen `offline` and gone round again
    // rather than this landing between the first listing and createAdb.
    await vi.waitFor(() => expect(mockAdbListing.mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 5000,
    });
    expect(device.toInfo().status).toBe("booting");
    expect(mockCreateAdb).not.toHaveBeenCalled();

    mockDeviceList = [{ serial: "emulator-5554", state: "device" }];
    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"), { timeout: 5000 });
    expect(mockCreateAdb).toHaveBeenCalledTimes(1);
    expect(mockCreateAdb).toHaveBeenCalledWith({ serial: "emulator-5554" });
    await manager.detachAll();
  });

  it("names the last state when the serial never comes online", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      mockDeviceList = [{ serial: "emulator-5554", state: "unauthorized" }];
      const manager = buildManager();
      const device = await manager.getOrCreate(spawnEmulator);
      await vi.waitFor(() => expect(mockAdbListing).toHaveBeenCalled());
      // Past BOOT_TIMEOUT_MS, so the next poll gives up.
      vi.setSystemTime(Date.now() + 121_000);
      await vi.waitFor(() => expect(device.toInfo().status).toBe("error"), { timeout: 5000 });
      expect(device.toInfo().error).toMatch(/did not come online .* \(last state: unauthorized\)/);
      expect(mockCreateAdb).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers once from a transport id that changed after createAdb, and starts one scrcpy session", async () => {
    const stale = adbOnTransport();
    mockCreateAdb.mockImplementationOnce(async () => stale.adb);
    const manager = buildManager();
    const device = await manager.getOrCreate(spawnEmulator);
    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"), { timeout: 5000 });

    // The boot probe hit the dead id once, then ran on a fresh connection.
    expect(stale.spawnWaitText).toHaveBeenCalledTimes(1);
    expect(stale.close).toHaveBeenCalled();
    expect(mockCreateAdb).toHaveBeenCalledTimes(2);
    expect(mockStart).toHaveBeenCalledTimes(1);
    await manager.detachAll();
  });
});

describe("one-shot actions on a transport adb replaced while streaming (#3737)", () => {
  async function streaming(first: { adb: unknown }, second?: { adb: unknown }) {
    mockCreateAdb.mockImplementationOnce(async () => first.adb as never);
    if (second) mockCreateAdb.mockImplementationOnce(async () => second.adb as never);
    const manager = buildManager();
    const device = await manager.getOrCreate(spawnEmulator);
    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"), { timeout: 5000 });
    return manager;
  }

  it("recovers the action once, without a second scrcpy session", async () => {
    let dropped = false;
    const first = adbOnTransport(() => dropped);
    const manager = await streaming(first);

    dropped = true;
    mockShellReply = "logcat output";
    await expect(manager.getDriver("1")!.logs({})).resolves.toBe("logcat output");
    expect(mockCreateAdb).toHaveBeenCalledTimes(2);
    expect(first.close).toHaveBeenCalled();
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(manager.get("1")!.toInfo().status).toBe("streaming");

    // The next action runs on the recovered connection as is.
    await expect(manager.getDriver("1")!.logs({})).resolves.toBe("logcat output");
    expect(mockCreateAdb).toHaveBeenCalledTimes(2);
    await manager.detachAll();
  });

  it("shares one reconnect between concurrent actions on the same dead transport", async () => {
    let dropped = false;
    const manager = await streaming(adbOnTransport(() => dropped));

    dropped = true;
    const driver = manager.getDriver("1")!;
    await Promise.all([driver.logs({}), driver.logs({}), driver.key(4)]);
    expect(mockCreateAdb).toHaveBeenCalledTimes(2);
    await manager.detachAll();
  });

  it("retries only once, so a device whose fresh transport also fails still reports the error", async () => {
    let dropped = false;
    const second = adbOnTransport();
    const manager = await streaming(
      adbOnTransport(() => dropped),
      second,
    );

    dropped = true;
    await expect(manager.getDriver("1")!.logs({})).rejects.toThrow(STALE);
    expect(mockCreateAdb).toHaveBeenCalledTimes(2);
    expect(second.spawnWaitText).toHaveBeenCalledTimes(1);
    await manager.detachAll();
  });
});

describe("isStaleTransportError", () => {
  it("matches adb's reply in the message or a wrapped cause, and nothing else", () => {
    expect(isStaleTransportError(new Error(STALE))).toBe(true);
    expect(isStaleTransportError(new Error("spawn failed", { cause: new Error(STALE) }))).toBe(
      true,
    );
    expect(isStaleTransportError(STALE)).toBe(true);
    expect(isStaleTransportError(new Error("device offline"))).toBe(false);
    expect(isStaleTransportError(undefined)).toBe(false);
  });
});
