import type { DeviceHostEntry } from "./api/index.js";

// What a host can do with Android devices, and why not, read from
// `GET /api/devices/hosts`. The pairing flow's Host picker, the emulator form's
// and the sidebar's ＋ menu all ask here, so the three never disagree on
// whether a host can pair a phone or run an emulator, nor on how they say it.
// The reasons come from the host itself (`unavailable`, built by the backend's
// androidUnavailableReason); an agent that predates them sends none, and the
// generic wording below is used instead.

/** Pairing a phone, or running an emulator. */
export type AndroidUse = "pair" | "emulator";

/** Whether `host` can pair a phone over adb. */
export function canPair(host: DeviceHostEntry): boolean {
  return host.status === "ok" && host.deviceKinds.includes("physical");
}

/** Whether `host` can run an emulator: it reports the kind and gives no
 * reason it cannot (an unset DEVICE_EMULATOR_PATH). */
export function canRunEmulators(host: DeviceHostEntry): boolean {
  return (
    host.status === "ok" &&
    host.deviceKinds.includes("emulator") &&
    !host.unavailable?.androidEmulator
  );
}

export function hostCan(host: DeviceHostEntry, use: AndroidUse): boolean {
  return use === "pair" ? canPair(host) : canRunEmulators(host);
}

/** A Host picker option's label: the name, plus a few words when the host
 * cannot be picked. */
export function hostOptionLabel(host: DeviceHostEntry, use: AndroidUse): string {
  if (host.status === "unsupported") return `${host.name} — unsupported (agent needs an update)`;
  if (host.status === "unreachable") return `${host.name} — unreachable`;
  if (hostCan(host, use)) return host.name;
  const short =
    host.unavailable?.androidShort ??
    (use === "pair" ? "cannot pair devices" : "cannot run emulators");
  return `${host.name} — ${short}`;
}

/** The full reason `host` cannot be used for `use`, naming the setting that
 * fixes it; null when it can, or when the host gave no reason. */
export function hostUnavailableReason(host: DeviceHostEntry, use: AndroidUse): string | null {
  if (host.status !== "ok" || hostCan(host, use)) return null;
  const { android, androidEmulator } = host.unavailable ?? {};
  return android ?? (use === "emulator" ? androidEmulator : undefined) ?? null;
}

/**
 * Why no host can be used for `use`, for the ＋ menu's disabled entry: the one
 * host's reason, or each host's prefixed by its name. Null while the hosts are
 * not known yet (nothing is disabled on a guess) and when any host can.
 */
export function noHostReason(hosts: DeviceHostEntry[] | null, use: AndroidUse): string | null {
  if (!hosts || hosts.length === 0 || hosts.some((h) => hostCan(h, use))) return null;
  const reasons = hosts.map((h) => ({ name: h.name, reason: hostUnavailableReason(h, use) }));
  if (hosts.length === 1 && reasons[0].reason) return reasons[0].reason;
  const known = reasons.filter((r) => r.reason !== null);
  const head = use === "pair" ? "No host can pair a phone." : "No host can run an emulator.";
  return known.length === 0
    ? head
    : [head, ...known.map((r) => `${r.name}: ${r.reason}`)].join(" ");
}
