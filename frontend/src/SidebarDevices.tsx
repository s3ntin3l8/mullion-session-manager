import { useRef, useState, type ReactNode } from "react";
import { useDashboardStore } from "./store/index.js";
import { useShallow } from "zustand/react/shallow";
import type { Device } from "./api/index.js";
import { LOCAL_HOST_ID } from "../../src/shared/constants.js";
import { deviceDotClass } from "./deviceStatus.js";
import { DEVICE_DRAG_TYPE } from "./devicePanels.js";
import { usePolling } from "./hooks/usePolling.js";
import { describeError } from "./lib/describeError.js";
import { hostDisplayName } from "./lib/hostBadge.js";
import { DeviceIcon, PlayIcon, StopIcon } from "./ui/icons.js";

// The device list (issue #1326). Two homes share this one implementation: the
// right sidebar's Devices view (right-sidebar/DevicesSidebarView.tsx) on the
// tablet and desktop tiers, and the phone navigator's Devices tab, where the
// right sidebar does not render. Mirrors
// the standalone Tasks button's "host-global thing above the Projects
// section" precedent (see the `.sidebar-tasks-entry` block this reuses in
// styles/empty-states.css), not Settings -> Hosts/Bridges: opening a
// device's screen is an everyday action, and Settings is a modal that owns
// no DockviewApi (see DevicesSection.tsx's own header comment on why
// create/delete live there instead).
//
// Deliberately its own component rather than folded into the
// already-1981-line Sidebar.tsx.
export const DEVICES_POLL_MS = 4000;

// The row's label, in the order every other device surface uses it (name →
// AVD name → serial → UDID). One helper, so the row's visible text, its
// accessible name and the failure message below all name the SAME device.
function deviceLabel(device: Device): string | null {
  return device.name || device.avdName || device.serial || device.udid || null;
}

// What to CALL the device when it is spoken — an aria-label, a failure
// message. A device with no name, no AVD name and no serial is possible in
// the type, and "null" is not a word anyone can hear.
function deviceSpokenName(device: Device): string {
  // `||`, not `??`: deviceLabel's own `||` chain can still return an EMPTY
  // string — a device whose name, AVD name and serial are all empty
  // strings falls through the chain to the last one — and an empty
  // accessible name is worse than the generic one, not better. It is the
  // exact case this helper exists to prevent.
  return deviceLabel(device) || "device";
}

export interface SidebarDevicesProps {
  onOpenDevice: (device: Device) => void;
  /** Show the "Devices" section header. The right-sidebar view has its own
   * header strip, so it passes false. Default true (the phone navigator). */
  showHeader?: boolean;
  /** Rendered instead of nothing while there are zero devices. The phone
   * navigator keeps the old "render nothing" behaviour; the right-sidebar view
   * passes an empty state, because a whole view with no content reads as broken. */
  empty?: ReactNode;
  /** Rendered instead of nothing when the FIRST fetch failed and there is no
   * list to show yet. The right-sidebar view passes a note; without one, a
   * failed first load would leave the view showing only its header until a
   * later poll succeeds. The phone navigator omits it (renders nothing). */
  loadFailed?: ReactNode;
  /** A just-paired device's row, highlighted for a moment (#3744). */
  highlightId?: number | null;
  /** Devices with a grid pane open (#3748): their rows show an "in pane"
   *  chip (opening one focuses that pane). */
  paneDeviceIds?: ReadonlySet<number>;
  /** Rows can be dragged into the grid to open the device there (#3748).
   *  Off on the phone, which has no grid. */
  draggable?: boolean;
}

export function SidebarDevices({
  onOpenDevice,
  showHeader = true,
  empty,
  loadFailed,
  highlightId = null,
  paneDeviceIds,
  draggable = false,
}: SidebarDevicesProps) {
  // Unfiltered, deliberately: a `status: "killed"` row is a STOPPED device,
  // which is exactly what Start exists for. This used to filter to
  // active-only, but that filter only existed to hide rows DELETE left
  // behind — DELETE now removes the row outright (routes/devices.ts), so
  // there is nothing left to hide and a stopped device that no longer shows
  // up would be un-startable from here. Settings -> Devices remains the
  // management surface (create/pair/edit-address/delete); this section is
  // start/stop + open. Adding a device (pairing a phone) is the right
  // sidebar's Devices view, around this list (DevicesSidebarView.tsx).
  const devices = useDashboardStore(useShallow((s) => s.devices));
  const devicesLoaded = useDashboardStore((s) => s.devicesLoaded);
  const hosts = useDashboardStore(useShallow((s) => s.hosts));
  const refreshDevices = useDashboardStore((s) => s.refreshDevices);
  const startDevice = useDashboardStore((s) => s.startDevice);
  const stopDevice = useDashboardStore((s) => s.stopDevice);
  // One lifecycle call at a time, keyed by row id: both control buttons on
  // the in-flight row (and every other row's, so a slow `start` can't be
  // raced by a second click) disable until it resolves. Local, not store —
  // only this surface ever needs the notion.
  const [pendingId, setPendingId] = useState<number | null>(null);
  // A failed start/stop is rendered INLINE, under the row it happened to.
  // It used to ride on the row's `title` tooltip alone — invisible on a
  // touch device, never announced by a screen reader, and gone the moment
  // the pointer moved away (audit finding 31). The old comment here
  // ("a sidebar row has nowhere to put a second line") described the
  // defect, not a constraint: the row now makes room for one, and only the
  // failing row does.
  //
  // Keyed BY ROW: the message belongs to the row that failed, so it is
  // read per row below and can never leak into another row's line (a
  // single shared string would put whichever row failed LAST into every
  // other row).
  const [lifecycleError, setLifecycleError] = useState<{ id: number; message: string } | null>(
    null,
  );

  // Poll unconditionally, even with zero devices — there is no
  // device event in the event stream (store/slices/events.ts carries none),
  // and PR #1324 explicitly built the CLI/MCP surface so an agent can
  // create/drive a device with no panel open at all. Gating this poll on
  // `devices.length > 0` would mean a human's sidebar stays blank after an
  // agent runs `mullion device create` until a manual reload — the
  // no-clutter goal is served entirely by the render gate below, not by
  // disabling the fetch. `immediate` defaults to true, so this also covers
  // the mount-time fetch — no separate effect needed.
  //
  // Hermes review (PR #1341) — `.catch` is required here, not optional:
  // this component stays mounted for as long as its view is open (it is NOT
  // the app-wide poller it once was: the right sidebar's Devices view and the
  // phone's Devices tab mount it, and an open DevicePane polls its own row,
  // #3540), so an uncaught rejection on a transient
  // /api/devices failure (e.g. a server restart) would otherwise fire every
  // DEVICES_POLL_MS for as long as the tab stays visible.
  //
  // `lastFetchFailed` is local, deliberately not `devicesLoaded`: flipping
  // that on a failure would bring back the false "no devices" empty state.
  // Written only on a change, so a steady stream of good polls costs no
  // re-render.
  const [lastFetchFailed, setLastFetchFailed] = useState(false);
  const lastFetchFailedRef = useRef(false);
  const recordFetch = (failed: boolean) => {
    if (lastFetchFailedRef.current === failed) return;
    lastFetchFailedRef.current = failed;
    setLastFetchFailed(failed);
  };
  usePolling(
    () =>
      refreshDevices()
        .then(() => recordFetch(false))
        .catch(() => recordFetch(true)),
    DEVICES_POLL_MS,
    {
      pauseWhenHidden: true,
      deps: [refreshDevices],
    },
  );

  // The empty state waits for the first fetch: the store starts at [] and the
  // view can be the persisted active one, so without this a host that HAS
  // devices would flash "no devices" on reload.
  if (devices.length === 0) {
    if (empty && devicesLoaded) return <>{empty}</>;
    // Only before the first successful fetch: once the list has loaded, a
    // failed poll keeps showing what the last good one returned.
    if (loadFailed && !devicesLoaded && lastFetchFailed) return <>{loadFailed}</>;
    return null;
  }

  const runLifecycle = async (device: Device, kind: "start" | "stop") => {
    if (pendingId !== null) return;
    setPendingId(device.id);
    // Clear THIS row's error only. Another row's failure stays on its own
    // row — the error is per-row state, so it is cleared per row too.
    setLifecycleError((prev) => (prev?.id === device.id ? null : prev));
    try {
      if (kind === "start") await startDevice(device.id);
      else await stopDevice(device.id);
    } catch (err) {
      const message = describeError(err);
      setLifecycleError({ id: device.id, message });
      // The toast is the app-wide announcement channel (the toast slice's
      // live region). The inline error below stays on the row that failed.
      useDashboardStore
        .getState()
        .reportError(`Could not ${kind} ${deviceSpokenName(device)}.`, message);
    } finally {
      setPendingId(null);
    }
  };

  return (
    <div className="sidebar-devices">
      {showHeader && (
        <div className="sidebar-section-header">
          <span className="sidebar-section-title">Devices</span>
        </div>
      )}
      {devices.map((device) => {
        const stopped = device.status === "killed";
        const label = deviceLabel(device);
        const isIos = device.platform === "ios";
        // This row's own failure, or nothing — never another row's.
        const rowError = lifecycleError?.id === device.id ? lifecycleError.message : null;
        const unreachable = device.hostUnreachable === true;
        // The platform (for iOS) and host are spoken as well as shown: two
        // same-named devices on different platforms or hosts must not read as
        // identical rows to a screen reader.
        const platformSuffix = isIos ? " (iOS)" : "";
        const hostSuffix =
          device.hostId !== LOCAL_HOST_ID ? ` on ${hostDisplayName(device.hostId, hosts)}` : "";
        // The visible note is spoken as part of the open button's name: a
        // tooltip is not reliably available, and two same-named devices must
        // not read as identical rows.
        const spokenState = unreachable ? " — host unreachable" : "";
        const title =
          rowError ??
          (unreachable
            ? "Unavailable — host unreachable"
            : stopped
              ? "Stopped — click to start"
              : (device.live?.error ?? undefined));
        // The "in pane" chip is spoken too: opening such a row focuses its pane.
        const paneSuffix = paneDeviceIds?.has(device.id) ? " (in a pane)" : "";
        const openLabel = `Open device ${deviceSpokenName(device)}${platformSuffix}${hostSuffix}${paneSuffix}${spokenState}`;
        return (
          // #3357 — a plain container, not a role="button": the row holds a
          // real Start/Stop button, and a control inside a control is axe's
          // nested-interactive. Pointers still open the device by clicking
          // the row; the hidden button is the one keyboard control, first
          // in tab order, and Enter/Space on it bubbles a click here.
          <div
            key={device.id}
            // `sidebar-device-row-wrap` rides along whenever this row has a
            // second line to show (a lifecycle error or the unreachable
            // note) — any other row keeps the exact layout it always had
            // (see styles/sidebar.css). `sidebar-device-row` is what
            // motion.css presses.
            className={`sidebar-tasks-entry sidebar-device-row${stopped ? " stopped" : ""}${
              rowError || unreachable ? " sidebar-device-row-wrap" : ""
            }${device.id === highlightId ? " is-new" : ""}`}
            data-testid={`device-row-${device.id}`}
            title={title}
            onClick={() => onOpenDevice(device)}
            draggable={draggable || undefined}
            onDragStart={
              draggable
                ? (e) => {
                    e.dataTransfer.setData(DEVICE_DRAG_TYPE, String(device.id));
                    e.dataTransfer.setData("text/plain", deviceSpokenName(device));
                    e.dataTransfer.effectAllowed = "move";
                  }
                : undefined
            }
          >
            <button
              type="button"
              className="visually-hidden row-open-btn device-row-open"
              aria-label={openLabel}
            />
            <DeviceIcon size={14} />
            <span className="sidebar-tasks-entry-label">{label}</span>
            {isIos && (
              <span className="device-row-host" data-testid={`device-platform-${device.id}`}>
                iOS
              </span>
            )}
            {device.hostId !== LOCAL_HOST_ID && (
              <span className="device-row-host" data-testid={`device-host-${device.id}`}>
                {hostDisplayName(device.hostId, hosts)}
              </span>
            )}
            {paneDeviceIds?.has(device.id) && (
              <span className="device-row-pane" data-testid={`device-in-pane-${device.id}`}>
                in pane
              </span>
            )}
            <span className={`settings-status-dot ${deviceDotClass(device)}`} />
            <span className="device-row-actions">
              {stopped ? (
                <button
                  type="button"
                  data-testid={`device-start-${device.id}`}
                  aria-label={`Start ${label}${platformSuffix}${hostSuffix}${spokenState}`}
                  title="Start"
                  disabled={pendingId !== null || unreachable}
                  onClick={(e) => {
                    e.stopPropagation();
                    void runLifecycle(device, "start");
                  }}
                >
                  <PlayIcon size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  data-testid={`device-stop-${device.id}`}
                  aria-label={`Stop ${label}${platformSuffix}${hostSuffix}${spokenState}`}
                  title="Stop"
                  disabled={pendingId !== null || unreachable}
                  onClick={(e) => {
                    e.stopPropagation();
                    void runLifecycle(device, "stop");
                  }}
                >
                  <StopIcon size={13} />
                </button>
              )}
            </span>
            {/* Visible on the row, not a live region. The row is no longer a
                button, so role="alert" here would announce the failure a
                second time beside the toast (#3357). Colour is not the only
                signal: the text is in the row and the toast speaks it. */}
            {unreachable && !rowError && (
              <span className="sidebar-device-note" data-testid={`device-unreachable-${device.id}`}>
                unavailable — host unreachable
              </span>
            )}
            {rowError && (
              <div
                className="sidebar-device-error"
                style={{ fontSize: "0.75rem", color: "var(--r)" }}
              >
                {rowError}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
