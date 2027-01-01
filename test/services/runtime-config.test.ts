import { describe, it, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import { DEFAULT_SETTINGS, type AppSettings } from "../../src/services/settings.js";
import {
  resolveBrowserEnabled,
  resolveDeviceEmulatorLaunch,
  runtimeEnvDefaults,
} from "../../src/services/runtime-config.js";

const app = {
  config: {
    BROWSER_ENABLED: false,
    DEVICE_EMULATOR_GPU: "swiftshader_indirect",
  },
} as unknown as FastifyInstance;

function withOverrides(patch: Partial<AppSettings>): AppSettings {
  return { ...DEFAULT_SETTINGS, ...patch };
}

describe("runtime-config", () => {
  it("reports the env defaults", () => {
    expect(runtimeEnvDefaults(app)).toEqual({
      browserEnabled: false,
      deviceEmulatorGpu: "swiftshader_indirect",
    });
  });

  it.each([
    ["inherit", false, false],
    ["inherit", true, true],
    ["on", false, true],
    ["on", true, true],
    ["off", false, false],
    ["off", true, false],
  ] as const)("resolveBrowserEnabled: %s with env %s -> %s", (saved, env, expected) => {
    const s = withOverrides({ browser: { ...DEFAULT_SETTINGS.browser, enabled: saved } });
    const a = { config: { ...app.config, BROWSER_ENABLED: env } } as unknown as FastifyInstance;
    expect(resolveBrowserEnabled(s, a)).toBe(expected);
  });

  it("resolves the emulator GPU from settings, then env", () => {
    expect(resolveDeviceEmulatorLaunch(DEFAULT_SETTINGS, app)).toEqual({
      gpu: "swiftshader_indirect",
    });
    const overridden = withOverrides({
      devices: { ...DEFAULT_SETTINGS.devices, emulatorGpu: "host" },
    });
    expect(resolveDeviceEmulatorLaunch(overridden, app)).toEqual({ gpu: "host" });
  });
});
