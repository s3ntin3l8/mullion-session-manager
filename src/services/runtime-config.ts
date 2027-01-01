import type { FastifyInstance } from "fastify";
import type { AppSettings, LogLevel } from "./settings-types.js";
import { DEFAULT_DEVICE_EMULATOR_GPU } from "./device-defaults.js";

// Env-configured behaviour knobs that the Settings UI can override at
// runtime. Each settings field uses "inherit" or empty to mean "no override";
// these resolvers turn that into the effective value, falling back to the
// env var. Pure over (settings, env) so they're testable without a DB.

export interface RuntimeEnvDefaults {
  browserEnabled: boolean;
  deviceEmulatorGpu: string;
  logLevel: LogLevel;
}

type ConfigSource = Pick<FastifyInstance, "config">;

export function runtimeEnvDefaults(app: ConfigSource): RuntimeEnvDefaults {
  return {
    browserEnabled: app.config.BROWSER_ENABLED,
    deviceEmulatorGpu: app.config.DEVICE_EMULATOR_GPU,
    logLevel: app.config.LOG_LEVEL as LogLevel,
  };
}

export function resolveLogLevel(settings: AppSettings, app: ConfigSource): LogLevel {
  return settings.server.logLevel === "inherit"
    ? runtimeEnvDefaults(app).logLevel
    : settings.server.logLevel;
}

// Boot-time: read once during plugin registration, so a saved value only takes
// effect after a restart. The plugin records what it resolved on the app; the
// Settings UI compares that with the saved value to show a "Restart required"
// hint.
export function resolveBrowserEnabled(settings: AppSettings, app: ConfigSource): boolean {
  const saved = settings.browser.enabled;
  return saved === "inherit" ? runtimeEnvDefaults(app).browserEnabled : saved === "on";
}

// The emulator's GPU mode, read on every spawn (src/plugins/device.ts wires
// this into DeviceManager), so a Settings change applies the next time an
// emulator starts — no restart. Host-wide on purpose: GPU passthrough is a
// property of this machine, not of one AVD. An empty GPU falls back to the
// software default rather than launching the emulator with `-gpu ""`.
export function resolveDeviceEmulatorLaunch(
  settings: AppSettings,
  app: ConfigSource,
): { gpu: string } {
  const env = runtimeEnvDefaults(app);
  const gpu = settings.devices.emulatorGpu || env.deviceEmulatorGpu || DEFAULT_DEVICE_EMULATOR_GPU;
  return { gpu };
}
