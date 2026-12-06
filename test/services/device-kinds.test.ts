import type * as HostCapabilities from "../../src/services/host-capabilities.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

const getCachedCapabilities = vi.fn();
vi.mock("../../src/services/host-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof HostCapabilities>()),
  warmCapabilitiesOnReady: vi.fn(),
  getCachedCapabilities: (...args: unknown[]) => getCachedCapabilities(...args),
}));

const {
  ANDROID_EMULATOR_NOT_CONFIGURED_REASON,
  androidUnavailableReason,
  iosSimulatorAvailable,
  localDevicePlatforms,
  localDeviceSupport,
} = await import("../../src/services/device-kinds.js");
const { ANDROID_NOT_CONFIGURED_MESSAGE } = await import("../../src/services/device-manager.js");

const PANEL_OFF = "Device panel is disabled — set DEVICE_ENABLED=true.";

let dir: string;
let companion: string;
const originalPlatform = process.platform;

function setPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

function fakeApp(overrides: Record<string, unknown> = {}, config: Record<string, unknown> = {}) {
  return {
    devicePanelEnabled: true,
    deviceEmulatorEnabled: true,
    deviceKinds: ["physical", "emulator"],
    devicePanelUnavailableMessage: PANEL_OFF,
    deviceEmulatorUnavailableMessage: PANEL_OFF,
    config: {
      DEVICE_IOS_ENABLED: true,
      DEVICE_IDB_COMPANION_PATH: companion,
      DEVICE_IOS_WDA_XCTESTRUN: "",
      DEVICE_EMULATOR_PATH: "/sdk/emulator/emulator",
      ...config,
    },
    ...overrides,
  } as unknown as FastifyInstance;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "device-kinds-"));
  companion = path.join(dir, "idb_companion");
  fs.writeFileSync(companion, "#!/bin/sh\n", { mode: 0o755 });
  getCachedCapabilities.mockReset().mockResolvedValue(["xcode"]);
  setPlatform("darwin");
});

afterEach(() => {
  setPlatform(originalPlatform);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("iosSimulatorAvailable", () => {
  it("is true when every condition holds", async () => {
    await expect(iosSimulatorAvailable(fakeApp())).resolves.toBe(true);
  });

  it("is false off macOS", async () => {
    setPlatform("linux");
    await expect(iosSimulatorAvailable(fakeApp())).resolves.toBe(false);
  });

  it("is false when DEVICE_IOS_ENABLED is off", async () => {
    await expect(iosSimulatorAvailable(fakeApp({}, { DEVICE_IOS_ENABLED: false }))).resolves.toBe(
      false,
    );
  });

  it("is false without the xcode capability", async () => {
    getCachedCapabilities.mockResolvedValue(["docker"]);
    await expect(iosSimulatorAvailable(fakeApp())).resolves.toBe(false);
  });

  it("is false when the companion path is unset", async () => {
    await expect(
      iosSimulatorAvailable(fakeApp({}, { DEVICE_IDB_COMPANION_PATH: "" })),
    ).resolves.toBe(false);
  });

  it("is false when the companion path is missing, a directory or not executable", async () => {
    await expect(
      iosSimulatorAvailable(fakeApp({}, { DEVICE_IDB_COMPANION_PATH: path.join(dir, "nope") })),
    ).resolves.toBe(false);
    await expect(
      iosSimulatorAvailable(fakeApp({}, { DEVICE_IDB_COMPANION_PATH: dir })),
    ).resolves.toBe(false);
    fs.chmodSync(companion, 0o644);
    // root can execute anything it can read; only assert when the bit is honoured.
    if (process.getuid?.() !== 0) {
      await expect(iosSimulatorAvailable(fakeApp())).resolves.toBe(false);
    }
  });
});

describe("localDevicePlatforms", () => {
  it("is android alone when iOS is not available", async () => {
    await expect(localDevicePlatforms(fakeApp({}, { DEVICE_IOS_ENABLED: false }))).resolves.toEqual(
      ["android"],
    );
  });

  it("adds ios when the simulator is available", async () => {
    await expect(localDevicePlatforms(fakeApp())).resolves.toEqual(["android", "ios"]);
  });

  it("is empty when the panel is off, even with iOS available", async () => {
    await expect(
      localDevicePlatforms(fakeApp({ devicePanelEnabled: false, deviceKinds: [] })),
    ).resolves.toEqual([]);
  });
});

describe("androidUnavailableReason", () => {
  it("is empty when phones pair and emulators run", () => {
    expect(androidUnavailableReason(fakeApp())).toEqual({});
  });

  it("says Windows cannot run Android, even with the panel off", () => {
    setPlatform("win32");
    const expected = {
      android: "Android devices are not supported on Windows hosts yet.",
      androidShort: "not supported on Windows",
    };
    expect(androidUnavailableReason(fakeApp({ devicePanelEnabled: false }))).toEqual(expected);
    expect(androidUnavailableReason(fakeApp())).toEqual(expected);
  });

  it("names DEVICE_ENABLED when the panel is off", () => {
    expect(androidUnavailableReason(fakeApp({ devicePanelEnabled: false }))).toEqual({
      android: PANEL_OFF,
      androidShort: "device panel off",
    });
  });

  it("names DEVICE_ADB_PATH when Android is not configured", () => {
    expect(
      androidUnavailableReason(fakeApp({ deviceKinds: [], deviceEmulatorEnabled: false })),
    ).toEqual({ android: ANDROID_NOT_CONFIGURED_MESSAGE, androidShort: "Android not set up" });
  });

  it("says where SDK detection looked when it ran and found nothing", () => {
    const androidSdkDetection = {
      searched: [
        { label: "ANDROID_HOME", dir: "/sdk" },
        { label: "~/Library/Android/sdk", dir: "/Users/me/Library/Android/sdk" },
      ],
      root: null,
      filled: [],
    };
    expect(
      androidUnavailableReason(
        fakeApp({ deviceKinds: [], deviceEmulatorEnabled: false, androidSdkDetection }),
      ).android,
    ).toBe(
      "Android devices are not configured — no Android SDK found in ANDROID_HOME or ~/Library/Android/sdk; set DEVICE_ADB_PATH.",
    );
  });

  it("names DEVICE_EMULATOR_PATH when only phones can pair", () => {
    expect(androidUnavailableReason(fakeApp({}, { DEVICE_EMULATOR_PATH: " " }))).toEqual({
      androidEmulator: ANDROID_EMULATOR_NOT_CONFIGURED_REASON,
    });
  });

  it("gives the emulator gate's own message when emulators are off", () => {
    const message = "Emulator devices are not supported on darwin — only physical devices are.";
    expect(
      androidUnavailableReason(
        fakeApp({
          deviceKinds: ["physical"],
          deviceEmulatorUnavailableMessage: message,
        }),
      ),
    ).toEqual({ androidEmulator: message });
  });

  it("says nothing on the demo instance", () => {
    setPlatform("win32");
    expect(androidUnavailableReason(fakeApp({}, { MULLION_DEMO: true }))).toEqual({});
  });
});

describe("localDeviceSupport", () => {
  it("sends the Android and iOS reasons together when the panel is off", async () => {
    const support = await localDeviceSupport(
      fakeApp({ devicePanelEnabled: false, deviceKinds: [], bootDeviceDiscoveryEnabled: false }),
    );
    expect(support.unavailable).toEqual({
      ios: PANEL_OFF,
      android: PANEL_OFF,
      androidShort: "device panel off",
    });
  });

  it("adds the emulator reason beside a working iOS", async () => {
    const support = await localDeviceSupport(
      fakeApp({ bootDeviceDiscoveryEnabled: false }, { DEVICE_EMULATOR_PATH: "" }),
    );
    expect(support.platforms).toEqual(["android", "ios"]);
    expect(support.unavailable).toEqual({
      androidEmulator: ANDROID_EMULATOR_NOT_CONFIGURED_REASON,
    });
  });

  it("omits unavailable when nothing is missing", async () => {
    const support = await localDeviceSupport(fakeApp({ bootDeviceDiscoveryEnabled: false }));
    expect(support).not.toHaveProperty("unavailable");
  });
});
