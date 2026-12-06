// Shared API types for the device panel: emulators, simulators and physical devices (#2412).
//
// The single declaration of each API shape here, used by both workspaces.
// Most were hand-copied into frontend/src/api/ before #2412; the backend
// module that produces one re-exports it, so its importers are unchanged, and
// the frontend imports it through src/shared/types.ts, the one entry point.
// Type-only: no runtime code, and no import from outside src/shared/ (an
// import back from types.ts would be a cycle).

export type DeviceLiveStatus = "starting" | "booting" | "streaming" | "exited" | "error";

export type DeviceKind = "emulator" | "physical";

export interface DeviceInfo {
  id: string;
  kind: DeviceKind;
  avdName: string | null;
  label: string | null;
  status: DeviceLiveStatus;
  serial: string | null;
  error: string | null;
}

export type DevicePlatform = "android" | "ios";

/** A device the scanner has seen advertising mDNS. Stable `id` is the SRV
 * target hostname (e.g. `Android.local`) — shared by the phone's pairing
 * and connect records, and stable across A-record resolution. */
export interface DiscoveredDevice {
  /** Stable per-device id (the SRV hostname, falling back to the dial host
   * only when the SRV target is empty) — used by the REST layer to
   * round-trip a selection from the modal back to `pair-and-connect`
   * without re-scanning. Not necessarily an IP. */
  id: string;
  /** Display name from the pairing TXT record (e.g. "Pixel 7"). Falls back
   * to the connect TXT name if the pairing record hasn't been seen yet. */
  name: string;
  /** The address `adb pair`/`adb connect` should dial — IPv4 when the A
   * record has resolved, else the hostname (adb resolves it via nss-mdns
   * if available). IPv4 preferred for now; bonjour-service will surface
   * AAAA records too but Android's adb-over-TCP only listens on IPv4. */
  host: string;
  /** `host:port` for the pairing listener, if seen. Until it's seen the UI
   * can't offer "Pair" against this entry yet — manual fallback remains. */
  pairingAddress?: string;
  /** `host:port` for the connect listener, if seen. Same UX caveat. */
  connectAddress?: string;
  /** The pairing service's mDNS instance name, when the pairing record was
   * seen. A phone that scanned a QR code advertises the service name that code
   * carries here (#3745), which is how a QR pairing session finds its phone. */
  pairingServiceName?: string;
  /** Android device-serial from TXT, used as a fingerprint to match against
   * existing physical `devices` rows when prompting reconnect (issue #1380).
   * Best-effort — older Android versions omit it. */
  device?: string;
  /** `model` from TXT (e.g. "Pixel 7"). Optional, for UI labelling. */
  model?: string;
  /** `product` from TXT (e.g. "panther"). Optional, for UI labelling. */
  product?: string;
  /** ISO timestamp of the most recent `up` event for either service. */
  discoveredAt: string;
}

/** Why a host does not offer a device platform it could run (#3510): one
 * line naming the setting to change. Each key is absent when there is no
 * reason, and from an agent that predates it; a caller falls back to generic
 * text then. */
export interface DeviceUnavailable {
  /** Why iOS Simulators are not offered, on a macOS host only: a platform that
   * cannot run iOS at all sends nothing. */
  ios?: string;
  /** Why no Android device (paired phone or emulator) is offered: the host's
   * platform cannot run one, the panel is off, or DEVICE_ADB_PATH is unset. */
  android?: string;
  /** A few words for a host picker's option, beside {@link android}
   * ("Android not set up"). */
  androidShort?: string;
  /** Why phones pair here but emulators cannot run (DEVICE_EMULATOR_PATH is
   * unset). Never sent with {@link android}, which covers emulators too. */
  androidEmulator?: string;
}

export interface DeviceHostEntry {
  hostId: string;
  name: string;
  status: "ok" | "unsupported" | "unreachable";
  deviceKinds: DeviceKind[];
  platforms: DevicePlatform[];
  /** If absent, an advertised iOS platform supports simulators only. */
  iosKinds?: DeviceKind[];
  /** Present only when the host reports a reason (see {@link DeviceUnavailable}). */
  unavailable?: DeviceUnavailable;
}

export interface PhysicalIphone {
  udid: string;
  name: string;
  model: string;
  osVersion: string;
  /** devicectl's own word for it ("connected", "unavailable", ...). */
  state: string;
}

export type IosSimulatorState = "Booted" | "Shutdown";

export interface SimulatorDeviceType {
  id: string;
  name: string;
}

export interface SimulatorRuntime {
  id: string;
  name: string;
}

export interface SimulatorCatalog {
  deviceTypes: SimulatorDeviceType[];
  runtimes: SimulatorRuntime[];
}

export interface IosSimulator {
  udid: string;
  name: string;
  runtime: string;
  state: IosSimulatorState;
  /** The simctl device type identifier, when it reports one. */
  deviceTypeId?: string;
  /** When the simulator last booted (ISO 8601), absent until it has. The only
   * signal that tells a simulator someone uses from one Xcode provisioned. */
  lastBootedAt?: string;
}

export interface SystemImage {
  // The `-k`/`--package` value `avdmanager create avd` accepts verbatim —
  // also this image's stable identifier (used for the POST /api/avds
  // allowlist check).
  packagePath: string;
  apiLevel: string | null;
  tagDisplay: string | null;
  abi: string | null;
}

export interface AvailableSystemImage {
  packagePath: string;
  apiLevel: string;
  tag: string;
  tagDisplay: string;
  abi: string;
  installed: boolean;
}

export interface CreateDeviceBody {
  kind?: DeviceKind;
  // Emulator form.
  avdName?: string;
  // Physical form — the adb connect address ("host:port").
  address?: string;
  projectId?: number;
  name?: string;
  /** The host to run the device on (#3200); defaults to the project's host. */
  hostId?: string;
  /** Which platform runs the device (#3202); defaults to "android". */
  platform?: DevicePlatform;
  /** An iOS device's UDID; only for `platform: "ios"`. */
  udid?: string;
}

/** Where a QR pairing session stands (#3745). `waiting`: the code is shown and
 * no phone has scanned it; `pairing`: the phone that scanned it is being
 * paired and connected; the other three are final. */
export type QrPairingState = "waiting" | "pairing" | "connected" | "failed" | "expired";

/** POST /api/devices/qr-pairing's answer. `qrPayload` is the text the code
 * encodes (`WIFI:T:ADB;S:<service>;P:<password>;;`, a credential), and
 * `qrMatrix` the code itself, one string of `1` (dark) and `0` per row,
 * without a quiet zone: encoded here so neither the dashboard nor the CLI
 * needs an encoder, and nothing ever sends the payload to a QR service. */
export interface QrPairingStartResponse {
  sessionId: string;
  qrPayload: string;
  qrMatrix: string[];
  expiresAt: string;
}

/** GET /api/devices/qr-pairing/:sessionId's answer. `deviceName` is the
 * scanning phone's name once it is known; `device` is the row a `connected`
 * session created; `error` says why a `failed` one failed. Never carries the
 * password. */
export interface QrPairingStatusResponse<TDevice = unknown> {
  sessionId: string;
  state: QrPairingState;
  expiresAt: string;
  deviceName?: string;
  device?: TDevice;
  error?: string;
}

/** POST /api/devices/qr-pairing's body: the host whose adb server pairs the
 * phone; omitted = the primary. */
export interface QrPairingStartBody {
  hostId?: string;
}
