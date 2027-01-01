import { BrowserEnabledSetting } from "../RuntimeSettings.js";
import { BrowserCookiesSection } from "./BrowserCookiesSection.js";

export function BrowserSection() {
  return (
    <>
      <BrowserEnabledSetting />
      <div style={{ marginTop: 24 }}>
        <BrowserCookiesSection />
      </div>
    </>
  );
}
