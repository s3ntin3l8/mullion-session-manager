import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
// Must come before any import that could load "node-pty"/"node:child_process":
// the device plugin starts `adb start-server` once a detected adb is set, and a
// test must never let a real spawn fire (AGENTS.md, #1137).
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import { spawn as spawnChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildTestAppOnPlatform } from "../helpers/app.js";
import { closeDb } from "../../src/db/client.js";
import {
  androidSdkCandidates,
  androidSdkNotFoundReason,
  detectAndroidSdk,
  type AndroidSdkConfig,
} from "../../src/services/android-sdk-detect.js";
import { androidNotConfiguredMessage } from "../../src/services/device-kinds.js";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

let tmp: string;

/** A fake SDK tree under `root`: `adb` executable, plus the optional parts. */
function fakeSdk(root: string, parts: { emulator?: boolean; cmdlineTools?: boolean } = {}) {
  const touch = (rel: string, mode = 0o755) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "#!/bin/sh\n", { mode });
  };
  touch("platform-tools/adb");
  if (parts.emulator) touch("emulator/emulator");
  if (parts.cmdlineTools) {
    touch("cmdline-tools/latest/bin/avdmanager");
    touch("cmdline-tools/latest/bin/sdkmanager");
  }
  return root;
}

function emptyConfig(): AndroidSdkConfig {
  return {
    DEVICE_ADB_PATH: "",
    DEVICE_EMULATOR_PATH: "",
    DEVICE_AVDMANAGER_PATH: "",
    DEVICE_SDKMANAGER_PATH: "",
    DEVICE_ANDROID_SDK_ROOT: "",
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "android-sdk-detect-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("androidSdkCandidates", () => {
  it("looks at ANDROID_HOME, ANDROID_SDK_ROOT, then the platform's default install", () => {
    const base = { homeDir: "/Users/me", androidHome: "/a", androidSdkRoot: "/b" };
    expect(androidSdkCandidates({ ...base, platform: "darwin" })).toEqual([
      { label: "ANDROID_HOME", dir: "/a" },
      { label: "ANDROID_SDK_ROOT", dir: "/b" },
      { label: "~/Library/Android/sdk", dir: "/Users/me/Library/Android/sdk" },
    ]);
    expect(androidSdkCandidates({ ...base, platform: "linux" }).at(-1)).toEqual({
      label: "~/Android/Sdk",
      dir: "/Users/me/Android/Sdk",
    });
  });

  it("skips unset variables and lists a directory once", () => {
    const candidates = androidSdkCandidates({
      platform: "linux",
      homeDir: "/home/me",
      androidHome: "/home/me/Android/Sdk",
      androidSdkRoot: "  ",
    });
    expect(candidates).toEqual([{ label: "ANDROID_HOME", dir: "/home/me/Android/Sdk" }]);
  });

  it("looks nowhere on win32, where Android is unsupported", () => {
    expect(
      androidSdkCandidates({
        platform: "win32",
        homeDir: "C:\\Users\\me",
        androidHome: "C:\\sdk",
        androidSdkRoot: "",
      }),
    ).toEqual([]);
  });
});

describe("detectAndroidSdk", () => {
  it("fills every empty path that exists in the first SDK with an executable adb", () => {
    // ANDROID_HOME has no adb at all; the default install wins.
    fs.mkdirSync(path.join(tmp, "broken"), { recursive: true });
    const sdk = fakeSdk(path.join(tmp, "home", "Library", "Android", "sdk"), {
      emulator: true,
      cmdlineTools: true,
    });
    const config = emptyConfig();
    const detection = detectAndroidSdk(config, {
      platform: "darwin",
      homeDir: path.join(tmp, "home"),
      androidHome: path.join(tmp, "broken"),
      androidSdkRoot: "",
    });
    expect(detection.root).toBe(sdk);
    expect(config).toEqual({
      DEVICE_ADB_PATH: path.join(sdk, "platform-tools/adb"),
      DEVICE_EMULATOR_PATH: path.join(sdk, "emulator/emulator"),
      DEVICE_AVDMANAGER_PATH: path.join(sdk, "cmdline-tools/latest/bin/avdmanager"),
      DEVICE_SDKMANAGER_PATH: path.join(sdk, "cmdline-tools/latest/bin/sdkmanager"),
      DEVICE_ANDROID_SDK_ROOT: sdk,
    });
    expect(detection.filled).toHaveLength(5);
  });

  it("never overwrites an explicit value, and skips a path the SDK lacks", () => {
    const sdk = fakeSdk(path.join(tmp, "sdk"));
    const config = { ...emptyConfig(), DEVICE_EMULATOR_PATH: "/opt/emulator" };
    const detection = detectAndroidSdk(config, {
      platform: "linux",
      homeDir: path.join(tmp, "nohome"),
      androidHome: sdk,
      androidSdkRoot: "",
    });
    expect(config.DEVICE_EMULATOR_PATH).toBe("/opt/emulator");
    // No cmdline-tools in this SDK: avdmanager/sdkmanager stay unset.
    expect(config.DEVICE_AVDMANAGER_PATH).toBe("");
    expect(detection.filled).toEqual(["DEVICE_ADB_PATH", "DEVICE_ANDROID_SDK_ROOT"]);
  });

  it("looks only at an explicit DEVICE_ANDROID_SDK_ROOT, never mixing in a second SDK", () => {
    const other = fakeSdk(path.join(tmp, "other"), { emulator: true });
    const named = path.join(tmp, "named");
    fs.mkdirSync(named);
    const config = { ...emptyConfig(), DEVICE_ANDROID_SDK_ROOT: named };
    const detection = detectAndroidSdk(config, {
      platform: "linux",
      homeDir: path.join(tmp, "nohome"),
      androidHome: other,
      androidSdkRoot: "",
    });
    expect(detection.searched).toEqual([{ label: "DEVICE_ANDROID_SDK_ROOT", dir: named }]);
    expect(detection.root).toBeNull();
    expect(config.DEVICE_EMULATOR_PATH).toBe("");
    // With an adb in it, the named SDK supplies the tools.
    fakeSdk(named);
    expect(
      detectAndroidSdk(config, {
        platform: "linux",
        homeDir: tmp,
        androidHome: other,
        androidSdkRoot: "",
      }).root,
    ).toBe(named);
    expect(config.DEVICE_ADB_PATH).toBe(path.join(named, "platform-tools/adb"));
  });

  it("does not record a tool that is present but not executable", () => {
    const sdk = fakeSdk(path.join(tmp, "sdk"));
    fs.mkdirSync(path.join(sdk, "emulator"));
    fs.writeFileSync(path.join(sdk, "emulator/emulator"), "", { mode: 0o644 });
    const config = emptyConfig();
    detectAndroidSdk(config, {
      platform: "linux",
      homeDir: path.join(tmp, "nohome"),
      androidHome: sdk,
      androidSdkRoot: "",
    });
    expect(config.DEVICE_EMULATOR_PATH).toBe("");
    expect(config.DEVICE_ADB_PATH).toBe(path.join(sdk, "platform-tools/adb"));
  });

  it("does not accept an adb that is not executable", () => {
    const root = path.join(tmp, "sdk");
    fs.mkdirSync(path.join(root, "platform-tools"), { recursive: true });
    fs.writeFileSync(path.join(root, "platform-tools/adb"), "", { mode: 0o644 });
    const config = emptyConfig();
    const detection = detectAndroidSdk(config, {
      platform: "linux",
      homeDir: path.join(tmp, "nohome"),
      androidHome: root,
      androidSdkRoot: "",
    });
    expect(detection.root).toBeNull();
    expect(config).toEqual(emptyConfig());
    expect(androidSdkNotFoundReason(detection)).toBe(
      "Android devices are not configured — no Android SDK found in ANDROID_HOME or ~/Android/Sdk; set DEVICE_ADB_PATH.",
    );
  });

  it("finds nothing on win32 even with an SDK in ANDROID_HOME", () => {
    const sdk = fakeSdk(path.join(tmp, "sdk"));
    const config = emptyConfig();
    const detection = detectAndroidSdk(config, {
      platform: "win32",
      homeDir: tmp,
      androidHome: sdk,
      androidSdkRoot: "",
    });
    expect(detection).toEqual({ searched: [], root: null, filled: [] });
    expect(config.DEVICE_ADB_PATH).toBe("");
    // Detection did not run, so there is nothing to say about where it looked.
    expect(androidSdkNotFoundReason(detection)).toBeNull();
  });
});

describe("the device plugin applies detection at boot", () => {
  const tmpDb = () => path.join(tmp, "db.sqlite");

  beforeEach(() => {
    process.env.DATABASE_URL = `file:${tmpDb()}`;
    process.env.DEVICE_ENABLED = "true";
    process.env.DEVICE_ADB_PATH = "";
    process.env.DEVICE_ANDROID_AUTODETECT = "true";
    // The real home dir may hold a real SDK (~/Android/Sdk); never look there.
    vi.spyOn(os, "homedir").mockReturnValue(path.join(tmp, "home"));
    vi.mocked(spawnChildProcess).mockClear();
  });
  afterEach(() => {
    closeDb();
    vi.restoreAllMocks();
    delete process.env.DATABASE_URL;
    delete process.env.DEVICE_ENABLED;
    delete process.env.ANDROID_HOME;
    delete process.env.DEVICE_EMULATOR_PATH;
    process.env.DEVICE_ADB_PATH = "/usr/bin/adb";
    process.env.DEVICE_ANDROID_AUTODETECT = "false";
  });

  it("offers Android from a detected SDK, through app.config like a configured one", async () => {
    const sdk = fakeSdk(path.join(tmp, "sdk"), { emulator: true });
    process.env.ANDROID_HOME = sdk;
    process.env.DEVICE_EMULATOR_PATH = "/explicit/emulator";
    const app = await buildTestAppOnPlatform("linux");
    expect(app.config.DEVICE_ADB_PATH).toBe(path.join(sdk, "platform-tools/adb"));
    expect(app.config.DEVICE_ANDROID_SDK_ROOT).toBe(sdk);
    // The explicit value wins over the SDK's own emulator.
    expect(app.config.DEVICE_EMULATOR_PATH).toBe("/explicit/emulator");
    expect(app.androidSdkDetection.root).toBe(sdk);
    expect(app.deviceKinds.length).toBeGreaterThan(0);
    // The adb server is started from the detected binary.
    expect(
      vi
        .mocked(spawnChildProcess)
        .mock.calls.some(
          (c) => c[0] === path.join(sdk, "platform-tools/adb") && c[1]?.[0] === "start-server",
        ),
    ).toBe(true);
  });

  it("stays iOS-only when no SDK is found, and says where it looked", async () => {
    const app = await buildTestAppOnPlatform("linux");
    expect(app.config.DEVICE_ADB_PATH).toBe("");
    expect(app.deviceKinds).toEqual([]);
    expect(app.androidSdkDetection.searched.map((c) => c.label)).toEqual(["~/Android/Sdk"]);
    expect(androidNotConfiguredMessage(app)).toBe(
      "Android devices are not configured — no Android SDK found in ~/Android/Sdk; set DEVICE_ADB_PATH.",
    );
    expect(vi.mocked(spawnChildProcess).mock.calls.some((c) => c[1]?.[0] === "start-server")).toBe(
      false,
    );
  });

  it("does nothing with DEVICE_ANDROID_AUTODETECT=false", async () => {
    process.env.ANDROID_HOME = fakeSdk(path.join(tmp, "sdk"));
    process.env.DEVICE_ANDROID_AUTODETECT = "false";
    const app = await buildTestAppOnPlatform("linux");
    expect(app.config.DEVICE_ADB_PATH).toBe("");
    expect(app.deviceKinds).toEqual([]);
    expect(app.androidSdkDetection.searched).toEqual([]);
    expect(androidNotConfiguredMessage(app)).toBe(
      "Android devices are not configured (set DEVICE_ADB_PATH).",
    );
  });
});
