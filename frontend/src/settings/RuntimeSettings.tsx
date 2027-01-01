import { useState } from "react";
import { useDashboardStore, FALLBACK_RUNTIME_ENV } from "../store/index.js";
import { LOG_LEVELS, type LogLevel } from "../api/index.js";
import { Dropdown, NumberField, Row } from "../ui/primitives.js";
import { useServerInfo } from "./useServerInfo.js";
import { choiceOptions, clampSetting, settingRange } from "../../../src/shared/settings-rules.js";

// Settings that override a server env default at runtime (the backend's
// services/runtime-config.ts). Each stores "inherit" or empty for "use the
// server default".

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
export function BrowserEnabledSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const info = useServerInfo();
  const env = info?.runtimeEnv ?? FALLBACK_RUNTIME_ENV;
  const saved = settings.browser.enabled;
  const effective = saved === "inherit" ? env.browserEnabled : saved === "on";
  const pending = info !== null && effective !== info.running.browserEnabled;
  return (
    <>
      {info && !info.features.browser && (
        <div className="settings-footer-note" style={{ marginTop: 0, marginBottom: 12 }}>
          The browser pane is turned off on this server. The server administrator can enable it.
        </div>
      )}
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

const EMULATOR_GPU_MODES = [
  "swiftshader_indirect",
  "host",
  "auto",
  "swangle_indirect",
  "guest",
] as const;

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
