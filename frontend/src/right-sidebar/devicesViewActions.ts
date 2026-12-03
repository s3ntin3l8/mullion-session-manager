import { useCallback, useEffect, useRef, useState } from "react";
import type { Device } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";
import { useLayoutTier } from "../lib/layoutTier.js";
import type { KebabMenuItem } from "../ui/KebabMenu.js";
import type { RightSidebarActions } from "./views.js";

// How long a just-paired device's row stays highlighted in the list.
export const NEW_DEVICE_HIGHLIGHT_MS = 2400;

// The ways to add a device, shared by the Devices view's ＋ menu and its empty
// state, so the two never offer different things. "Create an emulator" opens
// Settings → Devices until the view has its own form (#3749); that issue
// swaps its `run` for a `setDevicesView` call. An iOS simulator needs a Mac
// host, and stays in Settings.
export interface AddDeviceAction {
  key: "pair" | "emulator" | "ios";
  label: string;
  run: () => void;
  /** Opens Settings, which takes focus (KebabMenuItem.opensOverlay). */
  opensSettings: boolean;
}

export function addDeviceActions(actions: RightSidebarActions): AddDeviceAction[] {
  const store = useDashboardStore.getState;
  return [
    {
      key: "pair",
      label: "Pair a phone",
      run: () => store().setDevicesView({ mode: "pair" }),
      opensSettings: false,
    },
    {
      key: "emulator",
      label: "Create an emulator",
      run: () => actions.onOpenSettings("devices"),
      opensSettings: true,
    },
    {
      key: "ios",
      label: "Add an iOS simulator",
      run: () => actions.onOpenSettings("devices"),
      opensSettings: true,
    },
  ];
}

export function addDeviceMenuItems(actions: RightSidebarActions): KebabMenuItem[] {
  return addDeviceActions(actions).map(({ key, label, run, opensSettings }) => ({
    key,
    label,
    onClick: run,
    opensOverlay: opensSettings || undefined,
  }));
}

// The phone that shows the dashboard is the one being paired: an Android
// browser at the phone layout tier. One helper for both of its effects (the
// hint in the flow, and not opening the new device's screen, which would
// stream the phone into itself), so they cannot disagree.
export function usePairingOwnPhone(): boolean {
  const tier = useLayoutTier(useDashboardStore((s) => s.settings.layoutMode));
  return (
    tier === "phone" && typeof navigator !== "undefined" && /Android/.test(navigator.userAgent)
  );
}

// What a successful pairing does in the Devices view: back to the list, which
// re-reads devices, highlights the new row and opens its screen (the same call
// the row's own open makes), unless the device is the phone in hand.
export function usePairedDevice(actions: RightSidebarActions) {
  const ownPhone = usePairingOwnPhone();
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const { onOpenDevice } = actions;
  const onDone = useCallback(
    (device: Device) => {
      const store = useDashboardStore.getState();
      store.setDevicesView({ mode: "list" });
      store.refreshDevices().catch(() => {
        // The list's own poll heals the store on its next tick.
      });
      setHighlightId(device.id);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setHighlightId(null), NEW_DEVICE_HIGHLIGHT_MS);
      if (!ownPhone) onOpenDevice(device);
    },
    [ownPhone, onOpenDevice],
  );
  return { ownPhone, highlightId, onDone };
}
