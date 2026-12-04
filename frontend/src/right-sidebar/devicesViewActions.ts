import { useCallback, useEffect, useRef, useState } from "react";
import type { Device, DeviceHostEntry } from "../api/index.js";
import { noHostReason } from "../deviceHostSupport.js";
import { useDashboardStore } from "../store/index.js";
import { useLayoutTier } from "../lib/layoutTier.js";
import type { KebabMenuItem } from "../ui/KebabMenu.js";
import type { RightSidebarActions } from "./views.js";

// How long a just-paired device's row stays highlighted in the list.
export const NEW_DEVICE_HIGHLIGHT_MS = 2400;

// The ways to add a device, shared by the Devices view's ＋ menu and its empty
// state, so the two never offer different things. Pairing and creating an
// emulator happen in the view (#3744, #3749); an iOS simulator needs a Mac
// host, and stays in Settings.
export interface AddDeviceAction {
  key: "pair" | "emulator" | "ios";
  label: string;
  run: () => void;
  /** Opens Settings, which takes focus (KebabMenuItem.opensOverlay). */
  opensSettings: boolean;
  /** Why the action is unavailable; set means it is disabled. */
  unavailable?: string;
}

// What the "Create an emulator" entry says when the server cannot run one.
export const EMULATORS_OFF = "Emulators are off on this host";

export interface AddDeviceOptions {
  emulatorOn: boolean;
  /** The device hosts (`useDeviceHosts`), or null while unknown: when none
   * can pair, or none can run an emulator, that entry is disabled with the
   * hosts' own reason (deviceHostSupport.ts's noHostReason). */
  hosts?: DeviceHostEntry[] | null;
}

export function addDeviceActions(
  actions: RightSidebarActions,
  { emulatorOn, hosts = null }: AddDeviceOptions,
): AddDeviceAction[] {
  const store = useDashboardStore.getState;
  const pairOff = noHostReason(hosts, "pair");
  const emulatorOff = emulatorOn ? noHostReason(hosts, "emulator") : EMULATORS_OFF;
  return [
    {
      key: "pair",
      label: "Pair a phone",
      run: () => store().setDevicesView({ mode: "pair" }),
      opensSettings: false,
      ...(pairOff ? { unavailable: pairOff } : {}),
    },
    {
      key: "emulator",
      label: "Create an emulator",
      run: () => store().setDevicesView({ mode: "emulator" }),
      opensSettings: false,
      ...(emulatorOff ? { unavailable: emulatorOff } : {}),
    },
    {
      key: "ios",
      label: "Add an iOS simulator",
      run: () => actions.onOpenSettings("devices"),
      opensSettings: true,
    },
  ];
}

export function addDeviceMenuItems(
  actions: RightSidebarActions,
  opts: AddDeviceOptions,
): KebabMenuItem[] {
  return addDeviceActions(actions, opts).map(({ key, label, run, opensSettings, unavailable }) => ({
    key,
    label,
    onClick: run,
    opensOverlay: opensSettings || undefined,
    ...(unavailable ? { disabled: true, title: unavailable } : {}),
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

// What a successful pairing does in the Devices view: back to the list, with
// the new row highlighted, and its screen opened (the same call the row's own
// open makes) unless the device is the phone in hand. The list is already
// re-read: the store's pairAndConnect refreshes after its mutation. A created
// emulator (#3749) goes the same way, and says itself whether to open it
// (the form's "Show its screen here").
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
    (device: Device, open: boolean = !ownPhone) => {
      useDashboardStore.getState().setDevicesView({ mode: "list" });
      setHighlightId(device.id);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setHighlightId(null), NEW_DEVICE_HIGHLIGHT_MS);
      if (open) onOpenDevice(device);
    },
    [ownPhone, onOpenDevice],
  );
  return { ownPhone, highlightId, onDone };
}
