import { useRef, useState } from "react";
import { api } from "../api/index.js";
import type { DeviceHostEntry } from "../api/index.js";
import { usePolling } from "./usePolling.js";

// Matches the device list's poll (SidebarDevices.tsx's DEVICES_POLL_MS); not
// imported from there, so this hook does not pull in the sidebar component.
const DEVICE_LIST_POLL_MS = 4000;
// The hosts are re-read every HOSTS_REFRESH_TICKS-th device-list poll: what a
// host can run changes over minutes, the device list over seconds.
export const HOSTS_REFRESH_TICKS = 8;
export const DEVICE_HOSTS_REFRESH_MS = HOSTS_REFRESH_TICKS * DEVICE_LIST_POLL_MS;

// The hosts that can run devices, and which kinds and platforms each runs
// (`GET /api/devices/hosts`). Settings → Devices and the sidebar's pairing
// flow (#3744) both read it, so the host picker behaves the same from either.
//
// Read on mount and every DEVICE_HOSTS_REFRESH_MS: a Mac that was asleep, or
// updated to report simulators, shows up without reopening the surface. One
// read at a time: the endpoint probes every host, so a slow answer must not be
// overtaken by (or pile up behind) the next tick's. A failed read keeps what
// was known; `null` means "not loaded yet", and a first read that fails
// settles on `[]`. Each mounted caller polls on its own: the two rarely show
// at once (Settings → Devices closes Settings to open the flow), and when they
// do it is one extra read every 32 s.
export function useDeviceHosts(): DeviceHostEntry[] | null {
  const [deviceHosts, setDeviceHosts] = useState<DeviceHostEntry[] | null>(null);
  const inFlight = useRef(false);
  usePolling(
    () => {
      if (inFlight.current) return;
      inFlight.current = true;
      // Applied even if the poll restarted meanwhile: a restart (StrictMode's
      // double effect, in dev) skips its own read because this one is in
      // flight, so dropping this answer would leave the hosts unknown until
      // the next tick. The answer is not keyed on anything that can change.
      api
        .listDeviceHosts()
        .then((hosts) => setDeviceHosts(hosts))
        .catch(() => setDeviceHosts((prev) => prev ?? []))
        .finally(() => {
          inFlight.current = false;
        });
    },
    DEVICE_HOSTS_REFRESH_MS,
    { pauseWhenHidden: true },
  );
  return deviceHosts;
}
