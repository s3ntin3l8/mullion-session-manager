import type { ReactNode } from "react";
import { useDashboardStore } from "../store/index.js";
import { ErrorText } from "../ui/ErrorText.js";
import { SecondaryButton } from "../ui/primitives.js";

// Until the settings are loaded the store holds the built-in defaults, and a
// control built from them can overwrite what is stored (#4424). So a section
// is not offered at all until then.
export function SettingsLoadGate({ children }: { children: ReactNode }) {
  const loaded = useDashboardStore((s) => s.settingsLoaded);
  const failed = useDashboardStore((s) => s.settingsLoadFailed);
  const retry = useDashboardStore((s) => s.retrySettingsLoad);
  if (loaded) return <>{children}</>;
  if (!failed) {
    return (
      <div className="settings-row-desc" role="status">
        Loading settings…
      </div>
    );
  }
  return (
    <div role="alert">
      <ErrorText>Could not load settings.</ErrorText>
      <SecondaryButton onClick={retry}>Retry</SecondaryButton>
    </div>
  );
}
