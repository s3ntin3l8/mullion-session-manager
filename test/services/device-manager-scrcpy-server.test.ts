// A missing DEVICE_SCRCPY_SERVER_PATH must reject the spawn. createReadStream
// opens lazily, so the ENOENT used to be an uncaught 'error' event (#3547).
// Separate from device-manager.test.ts because that file is at its code-line
// ceiling and cannot grow.
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { devicesListingConnection } from "../helpers/adb-devices-listing.js";
import { EventEmitter } from "node:events";
import { spawn as spawnChildProcess } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SystemdDeviceScopeBackend } from "../../src/services/scope/device-systemd.js";

const SESSIONS_DIR = mkdtempSync(path.join(tmpdir(), "device-manager-scrcpy-"));
afterAll(() => {
  rmSync(SESSIONS_DIR, { recursive: true, force: true });
});

let listUnitsReply: string[] = [];

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((file: string, args: string[]) => {
      const ee = new EventEmitter();
      if (file === "systemctl" && args[1] === "list-units") {
        const stdout = new EventEmitter();
        Object.assign(ee, { stdout });
        setImmediate(() => {
          ee.emit("exit", 0);
          setImmediate(() => {
            const lines = listUnitsReply.join("\n");
            stdout.emit("data", Buffer.from(lines ? `${lines}\n` : ""));
            ee.emit("close", 0);
          });
        });
        return ee;
      }
      if (file === "systemd-run") {
        listUnitsReply.push(`${args[4]}.scope loaded active running ${args[6]}`);
        setImmediate(() => ee.emit("exit", 0));
        return ee;
      }
      if (file === "systemctl" && args[1] === "stop") {
        const unit = args[2]?.replace(/\.scope$/, "");
        listUnitsReply = listUnitsReply.filter((line) => !line.startsWith(`${unit}.scope `));
        setImmediate(() => ee.emit("exit", 0));
        return ee;
      }
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
});

const mockAdbListing = vi.fn(async () => [{ serial: "emulator-5554", state: "device" }]);
const mockCreateAdb = vi.fn(async () => ({
  close: vi.fn(async () => {}),
  subprocess: { noneProtocol: { spawnWaitText: vi.fn(async () => "1\n") } },
}));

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

vi.mock("@yume-chan/adb-scrcpy", () => ({
  AdbScrcpyClient: {
    pushServer: vi.fn(async () => {}),
    start: vi.fn(async () => ({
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
    })),
  },
  AdbScrcpyOptionsLatest: class {
    constructor(opts: unknown) {
      Object.assign(this, opts as object);
    }
  },
}));

const { DeviceManager } = await import("../../src/services/device-manager.js");

beforeEach(() => {
  listUnitsReply = [];
  vi.mocked(spawnChildProcess).mockClear();
  mockAdbListing.mockClear();
  mockCreateAdb.mockClear();
});

describe("startScrcpySession missing server file (#3547)", () => {
  it("rejects the spawn and raises no unhandled error", async () => {
    const unhandled: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const onException = (err: unknown): void => {
      unhandled.push(err);
    };
    process.on("unhandledRejection", onRejection);
    process.on("uncaughtException", onException);
    try {
      const manager = new DeviceManager({
        enabled: true,
        adbPath: "/usr/bin/adb",
        adbServerPort: 5037,
        emulatorPath: "/opt/android/emulator/emulator",
        scrcpyServerPath: path.join(SESSIONS_DIR, "missing-scrcpy-server"),
        sessionsDir: SESSIONS_DIR,
        scopeBackend: new SystemdDeviceScopeBackend({ sessionsDir: SESSIONS_DIR }),
      });
      await manager.getOrCreate({
        id: "1",
        kind: "emulator",
        avdName: "dev35",
        serial: null,
        label: null,
        port: null,
      });
      const deadline = Date.now() + 2000;
      let error = "";
      for (;;) {
        error = manager.get("1")?.toInfo().error ?? "";
        if (manager.get("1")?.toInfo().status === "error") break;
        if (Date.now() > deadline) throw new Error(`timed out, last error: ${error}`);
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(error).toMatch(/could not be opened/);
      expect(error).toMatch(/ENOENT/);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
      process.off("uncaughtException", onException);
    }
  });
});

describe("startScrcpySession with no configured server (resolveScrcpyServerPath)", () => {
  async function startWith(resolveScrcpyServerPath: () => Promise<string>) {
    const manager = new DeviceManager({
      enabled: true,
      adbPath: "/usr/bin/adb",
      adbServerPort: 5037,
      emulatorPath: "/opt/android/emulator/emulator",
      scrcpyServerPath: "",
      resolveScrcpyServerPath,
      sessionsDir: SESSIONS_DIR,
      scopeBackend: new SystemdDeviceScopeBackend({ sessionsDir: SESSIONS_DIR }),
    });
    await manager.getOrCreate({
      id: "2",
      kind: "emulator",
      avdName: "dev35",
      serial: null,
      label: null,
      port: null,
    });
    await vi.waitFor(() => {
      expect(["error", "streaming"]).toContain(manager.get("2")?.toInfo().status);
    });
    return manager.get("2")!.toInfo();
  }

  it("surfaces a failed download as the device start error", async () => {
    const info = await startWith(async () => {
      throw new Error("download failed — set DEVICE_SCRCPY_SERVER_PATH");
    });
    expect(info.status).toBe("error");
    expect(info.error).toMatch(/set DEVICE_SCRCPY_SERVER_PATH/);
  });

  it("pushes the server the resolver supplies", async () => {
    const file = path.join(SESSIONS_DIR, "scrcpy-server");
    writeFileSync(file, "server");
    const resolver = vi.fn(async () => file);
    const info = await startWith(resolver);
    expect(resolver).toHaveBeenCalled();
    expect(info.status).toBe("streaming");
  });
});
