import type { LayoutTier } from "./layoutTierTypes.js";
import type { DeviceOrientation, DevicesViewState } from "../store/types.js";

// #3748 — where a device's screen shows: inside the right sidebar's Devices
// view, or as a grid pane. Pure, so the rule is tested on its own and every
// caller (opening a row, the pop-out, the drop) agrees on it.

export const LIST_DEVICES_VIEW: DevicesViewState = { mode: "list" };

/** The orientation of a decoded frame. A square frame counts as portrait:
 *  it fits the sidebar column as well as a portrait one does. */
export function orientationOf(width: number, height: number): DeviceOrientation {
  return width > height ? "landscape" : "portrait";
}

export interface DeviceOpenContext {
  tier: LayoutTier;
  /** The last orientation a frame of this device decoded at, if any. */
  orientation: DeviceOrientation | undefined;
  /** A `device-<id>` grid pane is already open for this device. */
  inPane: boolean;
}

/**
 * "view": show the screen in the Devices view. "pane": open (or focus) its
 * grid pane. A device that already has a pane keeps using it, on every tier
 * (one stream per device; the phone can hold a pane from a desktop layout).
 * Otherwise the phone's navigator always shows the screen, full screen; a
 * landscape device opens as a pane (it is mostly empty space in a sidebar
 * column); and anything else, a portrait device or one never seen yet, opens
 * in the view.
 */
export function deviceOpenTarget({
  tier,
  orientation,
  inPane,
}: DeviceOpenContext): "view" | "pane" {
  if (inPane) return "pane";
  if (tier === "phone") return "view";
  return orientation === "landscape" ? "pane" : "view";
}

/** A persisted Devices view mode, or the list for anything malformed. A
 *  pairing mode (#3744) is not restored: only a device's screen is. */
export function parseDevicesView(raw: unknown): DevicesViewState {
  if (typeof raw !== "object" || raw === null) return LIST_DEVICES_VIEW;
  const v = raw as Record<string, unknown>;
  if (v.mode === "screen" && typeof v.deviceId === "number" && Number.isInteger(v.deviceId)) {
    return { mode: "screen", deviceId: v.deviceId };
  }
  return LIST_DEVICES_VIEW;
}

/** The persisted orientation map, keeping only well-formed entries. */
export function parseDeviceOrientations(raw: unknown): Record<number, DeviceOrientation> {
  const out: Record<number, DeviceOrientation> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const id = Number(key);
    if (Number.isInteger(id) && (value === "portrait" || value === "landscape")) {
      out[id] = value;
    }
  }
  return out;
}
