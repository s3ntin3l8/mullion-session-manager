import { saveLocalHostSettings, useLocalHostSettings } from "../../hooks/useLocalHostSettings.js";
import { Dropdown, Row } from "../../ui/primitives.js";
import { useServerInfo } from "../useServerInfo.js";
import { BrowserCookiesSection } from "./BrowserCookiesSection.js";

export function BrowserSection() {
  const info = useServerInfo();
  const local = useLocalHostSettings();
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
        <Dropdown<"on" | "off">
          value={local?.browserEnabled ? "on" : "off"}
          onChange={(v) => saveLocalHostSettings({ browserEnabled: v === "on" })}
          options={[
            { value: "on", label: "On" },
            { value: "off", label: "Off" },
          ]}
        />
      </Row>
      {local?.restartNeeded && (
        <div className="settings-footer-note" style={{ marginTop: 0, marginBottom: 12 }}>
          Restart required: this change takes effect the next time the Mullion server restarts.
        </div>
      )}
      <div style={{ marginTop: 24 }}>
        <BrowserCookiesSection />
      </div>
    </>
  );
}
