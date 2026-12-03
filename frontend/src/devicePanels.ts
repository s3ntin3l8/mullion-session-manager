import { useEffect } from "react";
import type { DockviewApi } from "dockview-react";
import type { Device } from "./api/index.js";
import { useDashboardStore } from "./store/index.js";
import { LIST_DEVICES_VIEW } from "./lib/deviceScreen.js";
import { dropDevicePanel, type DropTarget } from "./panelUtils.js";

// #3748 — the side effects every path that shows a device's screen shares:
// opening a row, the view's pop-out, and a row dropped on the grid.

/** The drag type a Devices view row carries, with the device id as its data. */
export const DEVICE_DRAG_TYPE = "application/x-mullion-device";

/** The `device-<id>` grid panel's id. */
export const devicePanelId = (deviceId: number): string => `device-${deviceId}`;

/** Whether `deviceId` has a grid pane open. */
export function deviceHasPane(api: DockviewApi | null, deviceId: number): boolean {
  return !!api?.getPanel(devicePanelId(deviceId));
}

// Opening a STOPPED device (status "killed") is deliberate — the row is
// visibly dimmed wherever it's listed — and a screen with no process behind it
// is a dead end (the WS route 404s, DevicePane lands on its disconnected
// overlay). So start it first, but fire-and-forget: the start can take seconds
// (an emulator spawn is awaited server-side), and blocking the open on that
// round trip would read as a hung click. The screen shows its own Connecting…
// meanwhile, and on failure falls through to its "Start device" affordance.
export function startIfStopped(device: Device): void {
  if (device.status !== "killed") return;
  void useDashboardStore
    .getState()
    .startDevice(device.id)
    .catch(() => {});
}

/** The Devices view stops showing `deviceId`'s screen, which closes its
 *  stream, before a pane of the same device opens: one stream per device. */
export function leaveDeviceScreen(deviceId: number): void {
  const store = useDashboardStore.getState();
  const view = store.devicesView;
  if (view.mode === "screen" && view.deviceId === deviceId) {
    store.setDevicesView(LIST_DEVICES_VIEW);
  }
}

/** Shows `device`'s screen in the right sidebar's Devices view. */
export function showDeviceScreen(device: Device): void {
  startIfStopped(device);
  const store = useDashboardStore.getState();
  store.openRightSidebarView("devices");
  store.setDevicesView({ mode: "screen", deviceId: device.id });
}

/** The device ids that have a `device-<id>` grid pane among `panels`. */
export function openDevicePaneIds(panels: ReadonlyArray<{ id: string }>): ReadonlySet<number> {
  const ids = new Set<number>();
  for (const panel of panels) {
    const match = /^device-(\d+)$/.exec(panel.id);
    if (match) ids.add(Number(match[1]));
  }
  return ids;
}

/** A device row dropped on the grid (#3748): the same pop-out as the view's
 *  button, placed where it was dropped. An id that names no known device
 *  drops nothing. */
export function dropDeviceOnGrid(api: DockviewApi, rawId: string, target: DropTarget | null): void {
  const id = Number(rawId);
  if (!Number.isInteger(id)) return;
  const device = useDashboardStore.getState().devices.find((d) => d.id === id);
  if (!device) return;
  leaveDeviceScreen(id);
  startIfStopped(device);
  dropDevicePanel(api, device, target);
}

/** The Devices view's stored screen goes back to the list for good when its
 *  device gains a grid pane (a restored layout, a pane opened some other way)
 *  or is gone from a loaded list (deleted elsewhere): the view then shows the
 *  list rather than a second stream or a dead one, and must not start
 *  streaming again by itself when that pane later closes. */
export function useLeaveStaleDeviceScreen(paneDeviceIds: ReadonlySet<number> | null): void {
  const view = useDashboardStore((s) => s.devicesView);
  const screenId = view.mode === "screen" ? view.deviceId : null;
  const gone = useDashboardStore(
    (s) => screenId !== null && s.devicesLoaded && !s.devices.some((d) => d.id === screenId),
  );
  const stale = screenId !== null && (gone || paneDeviceIds?.has(screenId) === true);
  useEffect(() => {
    if (stale && screenId !== null) leaveDeviceScreen(screenId);
  }, [stale, screenId]);
}
