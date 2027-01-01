import { useServerInfo } from "../useServerInfo.js";
import { SettingsGroup, SettingsMore } from "../../ui/settingsForm.js";
import { BrowserCookiesSection } from "./BrowserCookiesSection.js";

/** What of the browser is not set per host (the switch is on Settings → Hosts). */
export function BrowserSection() {
  const info = useServerInfo();
  return (
    <SettingsGroup title="Browser sign-in">
      {info && !info.features.browser && (
        <div className="settings-footer-note">
          The browser pane is turned off on this server. Turn it on under Settings → Hosts.
        </div>
      )}
      <SettingsMore label="Browser cookies" desc="Open a project's browser already signed in" lazy>
        <BrowserCookiesSection />
      </SettingsMore>
    </SettingsGroup>
  );
}
