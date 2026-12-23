import type { FastifyInstance } from "fastify";
import type { AppSettings, LogLevel } from "./settings-types.js";
import { DEFAULT_DEVICE_EMULATOR_GPU } from "./device-defaults.js";

// Env-configured behaviour knobs that the Settings UI can override at
// runtime. Each settings field uses -1 / "inherit" to mean "no override";
// these resolvers turn that into the effective value, falling back to the
// env var. Pure over (settings, env) so they're testable without a DB.

export interface RuntimeEnvDefaults {
  githubPollActiveSeconds: number;
  githubPollQuietSeconds: number;
  githubPollQuietWebhookSeconds: number;
  githubPollStaleThresholdSeconds: number;
  hostHeartbeatSeconds: number;
  browserFramerate: number;
  browserMaxInstances: number;
  browserEnabled: boolean;
  deviceDiscoveryEnabled: boolean;
  deviceEmulatorHeadless: boolean;
  deviceEmulatorGpu: string;
  logLevel: LogLevel;
}

type ConfigSource = Pick<FastifyInstance, "config">;

export function runtimeEnvDefaults(app: ConfigSource): RuntimeEnvDefaults {
  return {
    githubPollActiveSeconds: app.config.GITHUB_POLL_INTERVAL_ACTIVE,
    githubPollQuietSeconds: app.config.GITHUB_POLL_INTERVAL_QUIET,
    githubPollQuietWebhookSeconds: app.config.GITHUB_POLL_INTERVAL_QUIET_WEBHOOK,
    githubPollStaleThresholdSeconds: app.config.GITHUB_POLL_STALE_THRESHOLD,
    hostHeartbeatSeconds: app.config.HOST_HEARTBEAT_INTERVAL_SECONDS,
    browserFramerate: app.config.BROWSER_FRAMERATE,
    browserMaxInstances: app.config.BROWSER_MAX_INSTANCES,
    browserEnabled: app.config.BROWSER_ENABLED,
    deviceDiscoveryEnabled: app.config.DEVICE_DISCOVERY_ENABLED,
    deviceEmulatorHeadless: app.config.DEVICE_EMULATOR_HEADLESS,
    deviceEmulatorGpu: app.config.DEVICE_EMULATOR_GPU,
    logLevel: app.config.LOG_LEVEL as LogLevel,
  };
}

function inherit(value: number, fallback: number): number {
  return value === -1 ? fallback : value;
}

export interface GitHubPollIntervals {
  activeSeconds: number;
  quietSeconds: number;
  quietWebhookSeconds: number;
  staleThresholdSeconds: number;
}

export function resolveGitHubPoll(settings: AppSettings, app: ConfigSource): GitHubPollIntervals {
  const env = runtimeEnvDefaults(app);
  return {
    activeSeconds: inherit(settings.github.pollActiveSeconds, env.githubPollActiveSeconds),
    quietSeconds: inherit(settings.github.pollQuietSeconds, env.githubPollQuietSeconds),
    quietWebhookSeconds: inherit(
      settings.github.pollQuietWebhookSeconds,
      env.githubPollQuietWebhookSeconds,
    ),
    staleThresholdSeconds: inherit(
      settings.github.pollStaleThresholdSeconds,
      env.githubPollStaleThresholdSeconds,
    ),
  };
}

export function toActivityIntervals(poll: GitHubPollIntervals): {
  activeIntervalMs: number;
  quietIntervalMs: number;
  quietWebhookIntervalMs: number;
  staleThresholdMs: number;
} {
  return {
    activeIntervalMs: poll.activeSeconds * 1000,
    quietIntervalMs: poll.quietSeconds * 1000,
    quietWebhookIntervalMs: poll.quietWebhookSeconds * 1000,
    staleThresholdMs: poll.staleThresholdSeconds * 1000,
  };
}

export function resolveHeartbeatSeconds(settings: AppSettings, app: ConfigSource): number {
  return inherit(settings.hosts.heartbeatSeconds, runtimeEnvDefaults(app).hostHeartbeatSeconds);
}

export function resolveBrowserFramerate(settings: AppSettings, app: ConfigSource): number {
  return Math.max(1, inherit(settings.browser.framerate, runtimeEnvDefaults(app).browserFramerate));
}

export function resolveLogLevel(settings: AppSettings, app: ConfigSource): LogLevel {
  return settings.server.logLevel === "inherit"
    ? runtimeEnvDefaults(app).logLevel
    : settings.server.logLevel;
}

// Boot-time knobs: read once during plugin registration, so a saved value only
// takes effect after a restart. The plugins record what they resolved on the
// app; the Settings UI compares that with the saved value to show a
// "Restart required" hint.
export interface BootRuntime {
  browserMaxInstances: number;
  browserEnabled: boolean;
  deviceDiscoveryEnabled: boolean;
}

export function resolveBrowserMaxInstances(settings: AppSettings, app: ConfigSource): number {
  return Math.max(
    1,
    inherit(settings.browser.maxInstances, runtimeEnvDefaults(app).browserMaxInstances),
  );
}

export function resolveBrowserEnabled(settings: AppSettings, app: ConfigSource): boolean {
  const saved = settings.browser.enabled;
  return saved === "inherit" ? runtimeEnvDefaults(app).browserEnabled : saved === "on";
}

export function resolveDeviceDiscoveryEnabled(settings: AppSettings, app: ConfigSource): boolean {
  const saved = settings.devices.discoveryEnabled;
  return saved === "inherit" ? runtimeEnvDefaults(app).deviceDiscoveryEnabled : saved === "on";
}

// Emulator launch flags. Unlike discovery, these are read on every spawn
// (src/plugins/device.ts wires this into DeviceManager), so a Settings change
// applies the next time an emulator starts — no restart. Host-wide on purpose:
// GPU passthrough and a host window are properties of this machine, not of
// one AVD. An empty GPU falls back to the software default rather than
// launching the emulator with `-gpu ""`.
export function resolveDeviceEmulatorLaunch(
  settings: AppSettings,
  app: ConfigSource,
): { headless: boolean; gpu: string } {
  const env = runtimeEnvDefaults(app);
  const headless =
    settings.devices.emulatorHeadless === "on"
      ? true
      : settings.devices.emulatorHeadless === "off"
        ? false
        : env.deviceEmulatorHeadless;
  const gpu = settings.devices.emulatorGpu || env.deviceEmulatorGpu || DEFAULT_DEVICE_EMULATOR_GPU;
  return { headless, gpu };
}
