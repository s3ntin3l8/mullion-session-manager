import { useState } from "react";
import { useDashboardStore, FALLBACK_RUNTIME_ENV } from "../store/index.js";
import { LOG_LEVELS, type LogLevel } from "../api/index.js";
import { Dropdown, GroupHeading, NumberField, Row } from "../ui/primitives.js";
import { ServerDefaultNumberRow } from "./ServerDefaultNumberRow.js";
import { useServerInfo } from "./useServerInfo.js";
import { choiceOptions, clampSetting, settingRange } from "../../../src/shared/settings-rules.js";

// Settings that override a server env default at runtime (the backend's
// services/runtime-config.ts). Each stores -1 / "inherit" for "use the
// server default".

export function GitHubPollingSettings() {
  const { settings, updateSettings } = useDashboardStore();
  const env = useServerInfo()?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  const g = settings.github;
  return (
    <div className="settings-form-group">
      <GroupHeading
        title="Update checks"
        desc="How often Mullion checks GitHub for pull request and CI changes. Webhooks, when on, deliver changes sooner."
      />
      <ServerDefaultNumberRow
        label="Active repositories"
        desc="Repositories with open pull requests or running CI."
        value={g.pollActiveSeconds}
        serverDefault={env.githubPollActiveSeconds}
        setting="github.pollActiveSeconds"
        suffix="seconds"
        onChange={(v) => updateSettings({ github: { pollActiveSeconds: v } })}
      />
      <ServerDefaultNumberRow
        label="Quiet repositories"
        desc="Repositories with nothing in progress."
        value={g.pollQuietSeconds}
        serverDefault={env.githubPollQuietSeconds}
        setting="github.pollQuietSeconds"
        suffix="seconds"
        onChange={(v) => updateSettings({ github: { pollQuietSeconds: v } })}
      />
      <ServerDefaultNumberRow
        label="Quiet, with webhooks"
        desc="Repositories with nothing in progress that have sent a webhook."
        value={g.pollQuietWebhookSeconds}
        serverDefault={env.githubPollQuietWebhookSeconds}
        setting="github.pollQuietWebhookSeconds"
        suffix="seconds"
        onChange={(v) => updateSettings({ github: { pollQuietWebhookSeconds: v } })}
      />
      <ServerDefaultNumberRow
        label="Webhook silence limit"
        desc="Check active repositories less often when no webhook has arrived for this long."
        value={g.pollStaleThresholdSeconds}
        serverDefault={env.githubPollStaleThresholdSeconds}
        setting="github.pollStaleThresholdSeconds"
        width={62}
        suffix="seconds"
        onChange={(v) => updateSettings({ github: { pollStaleThresholdSeconds: v } })}
      />
    </div>
  );
}

export function HostHeartbeatSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const env = useServerInfo()?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  return (
    <ServerDefaultNumberRow
      label="Health check interval"
      desc="How often remote hosts are checked for online status. 0 turns checks off."
      value={settings.hosts.heartbeatSeconds}
      serverDefault={env.hostHeartbeatSeconds}
      setting="hosts.heartbeatSeconds"
      suffix="seconds"
      onChange={(v) => updateSettings({ hosts: { heartbeatSeconds: v } })}
    />
  );
}

export function HostStaleAfterSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const [draft, setDraft] = useState<number | null>(null);
  return (
    <Row
      label="Flag offline hosts after"
      desc="Offer to remove hosts not seen for this many days. 0 never flags hosts; nothing is removed automatically."
    >
      <NumberField
        value={draft ?? settings.hosts.staleAfterDays}
        {...settingRange("hosts.staleAfterDays")}
        suffix="days"
        onChange={setDraft}
        onCommit={(value) => {
          setDraft(null);
          updateSettings({
            hosts: { staleAfterDays: clampSetting("hosts.staleAfterDays", Math.trunc(value)) },
          });
        }}
      />
    </Row>
  );
}

function RestartRequiredHint() {
  return (
    <div className="settings-footer-note" style={{ marginTop: 0, marginBottom: 12 }}>
      Restart required: this change takes effect the next time the Mullion server restarts.
    </div>
  );
}

// Boot-time settings (read once while the server starts). A saved value that
// resolves differently from what the server booted with needs a restart.
export function BrowserPoolSizeSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const info = useServerInfo();
  const env = info?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  const saved = settings.browser.maxInstances;
  const effective = Math.max(1, saved === -1 ? env.browserMaxInstances : saved);
  const pending = info !== null && effective !== info.running.browserMaxInstances;
  return (
    <>
      <ServerDefaultNumberRow
        label="Browser pool size"
        desc="Most browsers running at once, one per project. Each one uses memory even when idle. Takes effect after a server restart."
        value={saved}
        serverDefault={env.browserMaxInstances}
        setting="browser.maxInstances"
        suffix="browsers"
        width={62}
        onChange={(v) => updateSettings({ browser: { maxInstances: v } })}
      />
      {pending && <RestartRequiredHint />}
    </>
  );
}

export function BrowserEnabledSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const info = useServerInfo();
  const env = info?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  const saved = settings.browser.enabled;
  const effective = saved === "inherit" ? env.browserEnabled : saved === "on";
  const pending = info !== null && effective !== info.running.browserEnabled;
  return (
    <>
      <Row
        label="Enable browser"
        desc="Lets you and agents open a controllable Chromium per project. Each running browser uses memory. Takes effect after a server restart."
      >
        <Dropdown<"inherit" | "on" | "off">
          value={saved}
          onChange={(v) => updateSettings({ browser: { enabled: v } })}
          options={choiceOptions("browser.enabled", {
            inherit: `Server default (${env.browserEnabled ? "On" : "Off"})`,
            on: "On",
            off: "Off",
          })}
        />
      </Row>
      {pending && <RestartRequiredHint />}
    </>
  );
}

export function DeviceDiscoverySetting() {
  const { settings, updateSettings } = useDashboardStore();
  const info = useServerInfo();
  const env = info?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  const saved = settings.devices.discoveryEnabled;
  const effective = saved === "inherit" ? env.deviceDiscoveryEnabled : saved === "on";
  const pending = info !== null && effective !== info.running.deviceDiscoveryEnabled;
  return (
    <>
      <Row
        label="Find phones on the network"
        desc="Lists phones that have wireless debugging on, so you can pair without typing an address. Takes effect after a server restart."
      >
        <Dropdown<"inherit" | "on" | "off">
          value={saved}
          onChange={(v) => updateSettings({ devices: { discoveryEnabled: v } })}
          options={choiceOptions("devices.discoveryEnabled", {
            inherit: `Server default (${env.deviceDiscoveryEnabled ? "On" : "Off"})`,
            on: "On",
            off: "Off",
          })}
        />
      </Row>
      {pending && <RestartRequiredHint />}
    </>
  );
}

const EMULATOR_GPU_MODES = [
  "swiftshader_indirect",
  "host",
  "auto",
  "swangle_indirect",
  "guest",
] as const;

export function EmulatorWindowSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const env = useServerInfo()?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  const saved = settings.devices.emulatorHeadless;
  return (
    <Row
      label="Emulator window"
      desc="Headless skips the emulator's own window — the panel already shows the screen. Show window needs a display on this machine. Applies the next time an emulator starts."
    >
      <Dropdown<"inherit" | "on" | "off">
        ariaLabel="Emulator window"
        value={saved}
        onChange={(v) => updateSettings({ devices: { emulatorHeadless: v } })}
        options={choiceOptions("devices.emulatorHeadless", {
          inherit: `Server default (${env.deviceEmulatorHeadless ? "Headless" : "Show window"})`,
          on: "Headless",
          off: "Show window",
        })}
      />
    </Row>
  );
}

export function EmulatorGpuSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const env = useServerInfo()?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  const saved = settings.devices.emulatorGpu;
  const known = EMULATOR_GPU_MODES as readonly string[];
  const options = [
    { value: "inherit", label: `Server default (${env.deviceEmulatorGpu})` },
    ...EMULATOR_GPU_MODES.map((mode) => ({ value: mode, label: mode })),
    ...(saved && !known.includes(saved) ? [{ value: saved, label: saved }] : []),
  ];
  return (
    <Row
      label="Emulator GPU"
      desc="How the emulator draws. Software rendering works everywhere; the GPU mode “host” uses this machine's GPU and needs a display. Applies the next time an emulator starts. Other modes stay on the server default (DEVICE_EMULATOR_GPU)."
    >
      <Dropdown<string>
        ariaLabel="Emulator GPU"
        value={saved ?? "inherit"}
        onChange={(v) => updateSettings({ devices: { emulatorGpu: v === "inherit" ? null : v } })}
        options={options}
      />
    </Row>
  );
}

export function BrowserFramerateSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const info = useServerInfo();
  const env = info?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  return (
    <>
      {info && !info.features.browser && (
        <div className="settings-footer-note" style={{ marginTop: 0, marginBottom: 12 }}>
          The browser pane is turned off on this server. The server administrator can enable it.
        </div>
      )}
      <ServerDefaultNumberRow
        label="Stream frame rate"
        desc="Frames per second for the browser pane. Higher is smoother but uses more bandwidth. Applies to newly opened panes for projects on this machine."
        value={settings.browser.framerate}
        serverDefault={env.browserFramerate}
        setting="browser.framerate"
        suffix="fps"
        onChange={(v) => updateSettings({ browser: { framerate: v } })}
      />
    </>
  );
}

const LOG_LEVEL_LABELS: Record<LogLevel, string> = {
  fatal: "Fatal",
  error: "Error",
  warn: "Warning",
  info: "Info",
  debug: "Debug",
  trace: "Trace",
};

export function LogLevelSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const env = useServerInfo()?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  return (
    <Row
      label="Log level"
      desc="How much detail the server writes to its log. Takes effect immediately."
    >
      <Dropdown<"inherit" | LogLevel>
        value={settings.server.logLevel}
        onChange={(v) => updateSettings({ server: { logLevel: v } })}
        options={[
          { value: "inherit", label: `Server default (${LOG_LEVEL_LABELS[env.logLevel]})` },
          ...LOG_LEVELS.map((level) => ({ value: level, label: LOG_LEVEL_LABELS[level] })),
        ]}
      />
    </Row>
  );
}
