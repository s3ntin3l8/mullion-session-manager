// Stop while a device is still connecting: the attempt must give up instead of
// starting a scrcpy session nothing can reach. Separate from
// device-manager.test.ts because that file is at its code-line ceiling.
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { devicesListingConnection } from "../helpers/adb-devices-listing.js";
import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// No real child process (and so no systemd-run) ever fires (AGENTS.md, #1137).
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

// Runs between createReadStream() and its 'open' event, which comes a turn later.
let onStreamCreated: (stream: Fs.ReadStream) => void = () => {};
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    createReadStream: (file: string) => {
      const stream = actual.createReadStream(file);
      onStreamCreated(stream);
      return stream;
    },
  };
});

let mockDeviceList: Array<{ serial: string }> = [];
const mockListing = vi.fn(async () => mockDeviceList.map((d) => ({ state: "device", ...d })));
const mockAdbClose = vi.fn(async () => {});
const mockCreateAdb = vi.fn(async () => ({
  close: mockAdbClose,
  subprocess: { noneProtocol: { spawnWaitText: vi.fn(async () => "1\n") } },
}));

vi.mock("@yume-chan/adb", () => ({
  AdbServerClient: class {
    createConnection = vi.fn(async () => devicesListingConnection(await mockListing()));
    createAdb = mockCreateAdb;
    wireless = { connect: vi.fn(async () => {}) };
    static AlreadyConnectedError = class extends Error {};
  },
}));
vi.mock("@yume-chan/adb-server-node-tcp", () => ({ AdbServerNodeTcpConnector: class {} }));

/** A scrcpy client whose `exited` resolves on close(), like the real one. */
function scrcpyClient() {
  let exit = () => {};
  const exited = new Promise<void>((resolve) => {
    exit = resolve;
  });
  return {
    exited,
    videoStream: Promise.resolve({
      stream: new ReadableStream({ start: (controller) => controller.close() }),
    }),
    controller: {},
    close: vi.fn(async () => exit()),
  };
}
const mockStart = vi.fn(async () => scrcpyClient());
const mockPushServer = vi.fn(async () => {});
vi.mock("@yume-chan/adb-scrcpy", () => ({
  AdbScrcpyClient: { pushServer: mockPushServer, start: mockStart },
  AdbScrcpyOptionsLatest: class {},
}));

const { DeviceManager } = await import("../../src/services/device-manager.js");

const SESSIONS_DIR = mkdtempSync(path.join(tmpdir(), "device-manager-stop-"));
const SCRCPY_SERVER_FIXTURE = path.join(SESSIONS_DIR, "fixture-scrcpy-server");
writeFileSync(SCRCPY_SERVER_FIXTURE, "");
afterAll(() => {
  rmSync(SESSIONS_DIR, { recursive: true, force: true });
});

function build(start: () => Promise<void> = async () => {}) {
  const backend = {
    kind: "fake",
    start: vi.fn(start),
    isAliveBatch: vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, "dead"]))),
    stop: vi.fn(async () => {}),
    listProcesses: vi.fn(async () => []),
  };
  const onSpawnError = vi.fn();
  const manager = new DeviceManager({
    enabled: true,
    adbPath: "/usr/bin/adb",
    adbServerPort: 5037,
    emulatorPath: "/opt/android/emulator/emulator",
    scrcpyServerPath: SCRCPY_SERVER_FIXTURE,
    sessionsDir: SESSIONS_DIR,
    scopeBackend: backend as never,
    onSpawnError,
  });
  return { manager, backend, onSpawnError };
}

const PHONE = "192.168.1.23:37251";
const phone = {
  id: "1",
  kind: "physical" as const,
  avdName: null,
  serial: PHONE,
  label: null,
  port: null,
};
const emulator = { ...phone, kind: "emulator" as const, avdName: "dev35", serial: null };

/** Lets a cancelled attempt run to its end. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

beforeEach(() => {
  mockDeviceList = [{ serial: PHONE }, { serial: "emulator-5554" }];
  vi.clearAllMocks();
  onStreamCreated = () => {};
});

describe("stopping a device while it connects", () => {
  it("starts no scrcpy session when terminate() runs during waitForAdbSerial", async () => {
    mockDeviceList = [];
    const { manager, onSpawnError } = build();
    const device = await manager.getOrCreate(phone);
    const exited = vi.fn();
    device.onExit(exited);
    await vi.waitFor(() => expect(mockListing).toHaveBeenCalled());

    await manager.terminate("1", "physical");
    mockDeviceList = [{ serial: PHONE }];
    // The poll loop sleeps a second before it lists the phone again.
    await vi.waitFor(() => expect(mockListing.mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 5000,
    });
    await settle();

    expect(mockCreateAdb).not.toHaveBeenCalled();
    expect(mockStart).not.toHaveBeenCalled();
    expect(device.toInfo().status).toBe("exited");
    expect(exited).toHaveBeenCalledTimes(1);
    expect(onSpawnError).not.toHaveBeenCalled();
  });

  it("pushes nothing when stopped while the scrcpy server file opens", async () => {
    const { manager, onSpawnError } = build();
    let opening: Fs.ReadStream | undefined;
    let stopped: Promise<void> | undefined;
    onStreamCreated = (stream) => {
      opening = stream;
      stopped = manager.terminate("1", "physical");
    };
    const device = await manager.getOrCreate(phone);
    await vi.waitFor(() => expect(opening).toBeDefined());
    await stopped;
    await settle();

    expect(opening?.destroyed).toBe(true);
    expect(mockPushServer).not.toHaveBeenCalled();
    expect(device.toInfo()).toMatchObject({ status: "exited", error: null });
    expect(onSpawnError).not.toHaveBeenCalled();
  });

  it("closes a scrcpy client that arrives after terminate()", async () => {
    const late = scrcpyClient();
    let arrive = () => {};
    mockStart.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          arrive = () => resolve(late);
        }),
    );
    const { manager, onSpawnError } = build();
    const device = await manager.getOrCreate(phone);
    await vi.waitFor(() => expect(mockStart).toHaveBeenCalled());

    await manager.terminate("1", "physical");
    arrive();
    await settle();

    expect(late.close).toHaveBeenCalled();
    expect(mockAdbClose).toHaveBeenCalled();
    expect(device.toInfo().status).toBe("exited");
    expect(onSpawnError).not.toHaveBeenCalled();
  });

  it("stops the scope that appears after kill() ran during the emulator's launch", async () => {
    let launched = () => {};
    const { manager, backend, onSpawnError } = build(
      () =>
        new Promise((resolve) => {
          launched = resolve;
        }),
    );
    const device = await manager.getOrCreate(emulator);

    await manager.kill("1", "emulator");
    launched();
    await settle();

    expect(backend.stop).toHaveBeenCalledTimes(2);
    expect(mockStart).not.toHaveBeenCalled();
    expect(device.toInfo().status).toBe("exited");
    expect(onSpawnError).not.toHaveBeenCalled();
  });

  it("gives up an attach() attempt without reporting a failure", async () => {
    mockDeviceList = [{ serial: "emulator-5554" }];
    const { manager, backend, onSpawnError } = build();
    backend.isAliveBatch.mockResolvedValue({ "1": "alive" });
    let arrive = () => {};
    mockStart.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          arrive = () => resolve(scrcpyClient());
        }),
    );
    const device = await manager.getOrCreate({ ...emulator, port: 5554 });
    await vi.waitFor(() => expect(mockStart).toHaveBeenCalled());

    await manager.terminate("1", "emulator");
    arrive();
    await settle();

    expect(device.toInfo().status).toBe("exited");
    expect(backend.stop).toHaveBeenCalledTimes(1);
    expect(onSpawnError).not.toHaveBeenCalled();
  });

  it("stops a streaming emulator's scope once and reports the exit once", async () => {
    const { manager, backend } = build();
    const device = await manager.getOrCreate(emulator);
    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"));
    const exited = vi.fn();
    device.onExit(exited);

    await manager.kill("1", "emulator");
    await settle();

    expect(backend.stop).toHaveBeenCalledTimes(1);
    expect(exited).toHaveBeenCalledTimes(1);
  });

  it("can retry a failed stop", async () => {
    const { manager, backend } = build();
    const device = await manager.getOrCreate(emulator);
    await vi.waitFor(() => expect(device.toInfo().status).toBe("streaming"));
    backend.stop.mockRejectedValueOnce(new Error("could not confirm"));

    await expect(manager.terminate("1", "emulator")).rejects.toThrow(/could not confirm/);
    await manager.terminate("1", "emulator");

    expect(backend.stop).toHaveBeenCalledTimes(2);
    expect(manager.get("1")).toBeUndefined();
  });
});
