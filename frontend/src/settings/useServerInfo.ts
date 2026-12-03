import { useEffect, useState } from "react";
import { api } from "../api/index.js";
import type { ServerInfo } from "../api/index.js";

// Fetches /api/server-info once per mount. Null until loaded or on error;
// callers fall back to FALLBACK_RUNTIME_ENV for display.
export function useServerInfo(): ServerInfo | null {
  const [info, setInfo] = useState<ServerInfo | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .getServerInfo()
      .then((next) => {
        if (!cancelled) setInfo(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return info;
}

// Whether this server can run emulators. Hidden only when the server
// positively lists its device kinds and "emulator" is not among them (#1854:
// a physical-only platform). An older server, one with the panel off (an
// empty list), or info not loaded yet keeps emulators on. Settings → Devices
// and the sidebar's ＋ menu (#3749) both ask this, so they never disagree.
export function emulatorsOn(info: ServerInfo | null): boolean {
  const kinds = info?.features.deviceKinds;
  return !kinds?.length || kinds.includes("emulator");
}
