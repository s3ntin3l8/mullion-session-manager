import { LOCAL_HOST_ID } from "../api/index.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import type { HostValues } from "../../../src/shared/types.js";

/** This machine's own settings; undefined until the host list has loaded. */
export const useLocalHostSettings = () =>
  useDashboardStore((s) => s.hosts.find((host) => host.id === LOCAL_HOST_ID)?.hostSettings);

/** Saves some of them; a failure is shown as a toast. */
export function saveLocalHostSettings(change: HostValues): void {
  const { updateHostSettings, reportError } = useDashboardStore.getState();
  updateHostSettings(LOCAL_HOST_ID, change).catch((err: unknown) =>
    reportError("Couldn't save the setting", describeError(err)),
  );
}
