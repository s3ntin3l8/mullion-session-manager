import { spawn as spawnChild } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { Adb } from "@yume-chan/adb";
import { AdbServerClient } from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";
import { AdbScrcpyClient, AdbScrcpyOptionsLatest } from "@yume-chan/adb-scrcpy";
import type { ScrcpyMediaStreamPacket } from "@yume-chan/scrcpy";
import type { ScrcpyControlMessageWriter } from "@yume-chan/scrcpy";
import type {
  MaybeConsumable,
  ReadableStream as YumeReadableStream,
} from "@yume-chan/stream-extra";
import { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { createReadStream, existsSync } from "node:fs";
import {
  deriveInstanceId,
  deviceMarkerPath,
  removeDeviceMarker,
  touchDeviceMarker,
} from "./device-process.js";
import { AndroidDriver } from "./device-drivers/android.js";
import type {
  DeviceDriver,
  DeviceInfo,
  DeviceKind,
  DeviceLiveStatus,
  DevicePlatform,
} from "./device-drivers/types.js";
import { createIdbIosEngine, IosDevice, type IosEngineFactory } from "./ios-device.js";

// Defined in device-drivers/types.ts so the driver seam does not import this
// module back; re-exported here, where every existing caller imports them.
export type { DeviceInfo, DeviceKind, DeviceLiveStatus };
import { getDeviceScopeBackend } from "./scope/index.js";
import type { ScopeBackend, ScopeLiveness } from "./scope/types.js";
import {
  DEFAULT_DEVICE_EMULATOR_GPU,
  DEFAULT_DEVICE_VIDEO_BIT_RATE,
  DEFAULT_DEVICE_VIDEO_MAX_FPS,
  DEFAULT_DEVICE_VIDEO_MAX_SIZE,
} from "./device-defaults.js";
// sleepUnref, not sleep — the boot-wait poll loops can run for up to
// BOOT_TIMEOUT_MS; their timer alone must never keep the process (or, in a
// test, a vitest worker) alive past everything else finishing, same posture
// as armKillEscalation's timers (session-process.ts).
import { sleepUnref } from "../shared/sleep.js";

// The devices/AVD analogue of PtyManager (pty-manager.ts) — an in-memory
// live-process map, mirroring that file's "DB row is intent, this map is
// live truth" split (AGENTS.md's own "non-obvious session model" note), but
// deliberately much simpler: no PTY, no dtach, no shell/hook-adapter launch
// plan. A Device owns one emulator process (in a transient systemd --user
// scope, see device-process.ts) plus one adb connection and — once the
// emulator is actually reachable over adb — one scrcpy session, fanning out
// video packets and forwarding input to however many WS clients are
// currently attached (BrowserPane/terminal's own "one live process, many
// viewers" shape, not "one process per viewer").
//
// Mirrors BrowserManager's `enabled: false` posture (browser-manager.ts):
// every method throws when this manager is disabled, rather than silently
// no-op-ing, so a misconfigured caller fails loudly.

/**
 * What the device panel can do on each platform — a capability per device
 * KIND, not a single on/off per platform (issue #1854).
 *
 * **Emulators need a platform device scope.** An emulator's scope is
 * load-bearing at all three points of its life — launch, liveness, teardown —
 * and each platform supplies one behind `ScopeBackend`
 * (`getDeviceScopeBackend`, scope/index.ts): a `systemd-run --user --scope`
 * unit on Linux, a detached launchd-reparented process tracked by pid + start
 * time in the device's marker file on macOS (issue #1854). Windows has none,
 * so it has no emulator capability.
 *
 * **Why "physical" is everywhere.** The PHYSICAL half — an Android phone
 * over adb wireless debugging — needs no scope at all:
 * `DeviceManager.getOrCreate` branches `kind === "physical"` off before the
 * scope pre-check, and `stopDeviceScope` returns early for it. It talks to
 * the adb server over TCP and pushes the scrcpy server jar; `adb` exists on
 * macOS.
 *
 * Keyed per platform × kind so a further driver can add its own capability
 * without another special case: `ios-simulator` (macOS hosts, #1943) is one.
 */
export type DeviceCapability = "physical" | "emulator" | "ios-simulator" | "ios-physical";

export const DEVICE_PLATFORM_CAPABILITIES: Readonly<
  Partial<Record<NodeJS.Platform, readonly DeviceCapability[]>>
> = {
  linux: ["physical", "emulator"],
  // "ios-simulator" is the platform half only: whether a given Mac can actually
  // run one is a runtime fact (the `xcode` placement capability, DEVICE_IOS_ENABLED
  // and an idb_companion), answered by iosSimulatorAvailable() in device-kinds.ts.
  darwin: ["physical", "emulator", "ios-simulator", "ios-physical"],
};

/** The capabilities the device panel has on `platform` (empty when none). */
export function deviceCapabilities(
  platform: NodeJS.Platform = process.platform,
): ReadonlySet<DeviceCapability> {
  return new Set(DEVICE_PLATFORM_CAPABILITIES[platform] ?? []);
}

/**
 * Whether the device panel can handle a `kind` device on `platform`.
 *
 * The platform parameter is injectable so the gate can be exercised from a
 * test on any host — these predicates are the single source of truth for "is
 * this usable here", and every caller (the plugin) goes through them.
 */
export function isDeviceKindSupported(
  kind: DeviceCapability,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return deviceCapabilities(platform).has(kind);
}

/**
 * The 400 / thrown text for a device kind the platform cannot run. One source
 * for the routes and `DeviceManager.assertEnabled`, so the same condition
 * never reads two ways.
 */
export function unsupportedKindMessage(
  kind: DeviceCapability,
  platform: NodeJS.Platform,
  // The capabilities actually in force (a manager may be handed a narrower set than
  // the platform's own table), so the wording never contradicts the gate that fired.
  capabilities: ReadonlySet<DeviceCapability> = deviceCapabilities(platform),
): string {
  // "only physical devices are" is only true where physical devices exist — on a
  // platform with no capability at all (win32) it would contradict the panel's own
  // "not supported" answer for a physical create.
  if (kind === "ios-physical") return `Physical iPhones are not supported on ${platform}.`;
  if (kind === "ios-simulator") {
    return `iOS Simulator devices are not supported on ${platform}.`;
  }
  if (kind === "emulator" && capabilities.has("physical")) {
    return `Emulator devices are not supported on ${platform} — only physical devices are.`;
  }
  return kind === "emulator"
    ? `Emulator devices are not supported on ${platform}.`
    : `Physical devices are not supported on ${platform}.`;
}

/** The one wording for "Android is not configured" (an empty DEVICE_ADB_PATH). */
export const ANDROID_NOT_CONFIGURED_MESSAGE =
  "Android devices are not configured (set DEVICE_ADB_PATH).";

/** The scrcpy-server to push: the configured path, else the resolver's
 * (the plugin's on-demand download), else a refusal naming the setting. */
async function scrcpyServerPathFor(opts: DeviceManagerOptions): Promise<string> {
  if (opts.scrcpyServerPath) return opts.scrcpyServerPath;
  if (opts.resolveScrcpyServerPath) return opts.resolveScrcpyServerPath();
  throw new Error("DEVICE_SCRCPY_SERVER_PATH is not configured");
}

/** Whether the device panel does ANYTHING on `platform`. */
export function isDevicePanelSupported(platform: NodeJS.Platform = process.platform): boolean {
  return deviceCapabilities(platform).size > 0;
}

export interface DeviceManagerOptions {
  enabled: boolean;
  /**
   * The device KINDS this PLATFORM supports. Defaults to all of them — a
   * caller that does not care (tests, and any caller that has already
   * decided) keeps today's behavior. The plugin (src/plugins/device.ts)
   * passes the real answer from `deviceCapabilities()`.
   *
   * Distinct from `enabled` on purpose: `enabled` is the operator's
   * DEVICE_ENABLED flag, and `supported` is a property of the platform. The
   * two produce DIFFERENT messages, and conflating them would tell a macOS
   * operator to set DEVICE_ENABLED=true — which would not help, because an
   * emulator is unsupported there for a structural reason.
   */
  capabilities?: ReadonlySet<DeviceCapability>;
  /** Absolute path to `adb` for starting the server and capturing the
   * emulator's host framebuffer. Other operations use the TCP client. */
  adbPath: string;
  adbServerPort: number;
  emulatorPath: string;
  scrcpyServerPath: string;
  /** Supplies a scrcpy-server when `scrcpyServerPath` is empty: the plugin
   * wires the pinned, checksummed download (services/scrcpy-server-fetch.ts),
   * called on the first stream start rather than at boot. A rejection is the
   * device start error as is, so it should name the manual fix. Absent (tests,
   * and any caller that has decided) keeps the old "not configured" refusal. */
  resolveScrcpyServerPath?: () => Promise<string>;
  /** scrcpy stream tuning — see env.ts's DEVICE_VIDEO_* comments. Optional
   * so a caller that doesn't care (tests) gets the same defaults as the env
   * schema. `0` means native size / uncapped fps. */
  videoMaxSize?: number;
  videoMaxFps?: number;
  videoBitRate?: number;
  /** Emulator `-gpu` mode — see env.ts's DEVICE_EMULATOR_GPU comment.
   * Used only when `resolveEmulatorLaunch` is absent (tests, and any caller
   * that doesn't have settings). The plugin passes the resolver so a
   * Settings override wins over this construction-time default. */
  emulatorGpu?: string;
  /** Headless (`-no-window`) and `-gpu` for the next emulator start.
   * Called from Device.spawn(), not at construction, so a settings change
   * applies without restarting Mullion. Absent means today's secure
   * default: headless, and `emulatorGpu` (or SwiftShader). */
  resolveEmulatorLaunch?: () => { headless: boolean; gpu: string };
  /** Same directory PtyManager's own scopes are namespaced against
   * (src/plugins/pty.ts's `ensureSessionsDir` output) — passed in rather
   * than read from app.config directly so this manager always agrees with
   * PtyManager on the actual (possibly sun_path-redirected) directory. */
  sessionsDir: string;
  /** The scope backend emulators run under (issue #1854). Absent means the one for
   *  THIS host's platform (`getDeviceScopeBackend`); tests inject a fake. */
  scopeBackend?: ScopeBackend;
  /** Issue #1770 — every dir this instance may own device SCOPES in, not just
   *  the one the markers live in: the current sessions dir plus every
   *  fallback root an earlier release shipped for the same configured path.
   *  Ownership is resolved by the scope's marker path, so a scope created
   *  before the sessions dir moved keeps its marker in the OLD dir — without
   *  that dir in the set, the scope stops being this instance's own and its
   *  liveness is misread.
   *
   *  Defaults to the sessions dir alone (the pre-#1770 behavior); the plugin
   *  (src/plugins/device.ts) passes the full set. */
  ownedDirs?: ReadonlySet<string>;
  /** getOrCreate() fires spawn() fire-and-forget (same shape as
   * PtyManager.getOrCreate's `void session.spawn()`) — a caller that wants
   * the outcome polls `get(id)?.toInfo().status/.error` instead of awaiting
   * anything here. This callback is ONLY so that rejection has somewhere to
   * go besides an unhandled promise rejection; `Device.spawn()` already
   * records the failure in its own `status`/`error` fields, so this is a
   * log line, not the source of truth. */
  onSpawnError?: (id: string, err: Error) => void;
  /** Reports the outcome of the boot-time `adb start-server`: `ok: true` when
   * it exited 0, otherwise the spawn error or non-zero exit with adb's own
   * stderr. Same seam as onSpawnError — a log line, never the source of
   * truth, and it never blocks construction (issue #2115). */
  onAdbServerStart?: (result: { ok: true } | { ok: false; error: Error; stderr: string }) => void;
  /** Fired synchronously from the very start of Device.spawn(), before
   * `systemd-run` is even invoked — NOT after boot succeeds — so that a
   * Mullion restart at ANY point afterward (including mid-boot, which can
   * take up to BOOT_TIMEOUT_MS) leaves a durable, accurate record of the
   * port the surviving scope is actually bound to. DeviceManager
   * deliberately never touches `app.db` itself (routes own the DB row; this
   * manager owns process lifecycle only — see this interface's own header),
   * so persisting the port is the CALLER's job; this callback is the only
   * hook back across that line, mirroring onSpawnError's own shape.
   * src/plugins/device.ts wires this to an `app.db.update(devices)
   * .set({ port })...` call rather than each route doing it individually,
   * since the manager (and this callback) are constructed once, there. */
  onPortAssigned?: (id: string, port: number) => void;
  /** Ports already in use by every persisted `status: "active"` device row,
   * read synchronously by src/plugins/device.ts (better-sqlite3, no async
   * gap) BEFORE constructing this manager. `allocatedPorts` otherwise starts
   * empty on every boot and only gains an entry via allocatePort() (a fresh
   * spawn()) or reservePort() (getOrCreate()'s reattach branch) — the latter
   * only once something actually calls getOrCreate() for that device id. A
   * restart-surviving device nobody has touched yet since boot would
   * otherwise be invisible to allocatePort()'s round-robin scan, letting a
   * concurrent brand-new device's spawn() claim its still-bound port. Absent
   * (empty) on the multi-host "agent" role, where app.db doesn't exist — see
   * this field's caller in device.ts.
   *
   * Nothing here ever calls reservePort() for a device seeded this way, so
   * getOrCreate() itself is responsible for releasing a seeded port again
   * once it can positively confirm that device's own scope/process is gone
   * — see its own two releasePort() call sites (the no-scope-survived
   * fallthrough and the scope-alive-but-adb-can't-see-it branch). Skipping
   * that release would strand the port for the rest of this process's
   * lifetime the first time a device seeded here turns out to have actually
   * died independently of Mullion (a host reboot, a crash) while its row
   * stayed `status: "active"`. */
  initialPorts?: number[];
  /** Absolute path of `idb_companion` (DEVICE_IDB_COMPANION_PATH), for the iOS
   * Simulator engine. Without it (and without `iosEngineFactory`) an iOS spawn
   * is refused. */
  idbCompanionPath?: string;
  /** Builds the engine of one iOS Simulator device. Defaults to an
   * IosSimulatorDriver with an IdbCompanion; tests inject a fake so no real
   * simulator is involved. */
  iosEngineFactory?: IosEngineFactory;
  iosPhysicalEngineFactory?: IosEngineFactory;
}

export interface DeviceSpawnOptions {
  id: string;
  kind: DeviceKind;
  /** The AVD name passed to `emulator -avd <avdName>`. Set only for
   * `kind: "emulator"` — null (and ignored) for `kind: "physical"`. */
  avdName: string | null;
  /** The persisted `devices.serial` DB column — a physical device's adb TCP
   * address (`host:port`), used both as the address `wireless.connect()`
   * dials and, once connected, directly as the device's adb serial (a
   * physical device over wireless debugging has no separate synthesized
   * serial the way an emulator's `emulator-<port>` is). Set only for
   * `kind: "physical"` — null (and ignored) for `kind: "emulator"`. */
  serial: string | null;
  label: string | null;
  /** The persisted `devices.port` DB column (null until a device has
   * spawned at least once). getOrCreate() reads this ONLY on the reattach
   * path (isScopeAlive() true, no in-memory Device) to reconstruct the
   * `emulator-<port>` serial of a scope that survived a Mullion restart —
   * see that method's own comment. Ignored otherwise: a normal spawn()
   * always allocates a FRESH port via DeviceManager.allocatePort(); it has
   * no existing emulator to match a serial against, so reusing a stale
   * persisted value here would be wrong. Always null for `kind: "physical"`
   * — a physical device has no emulator port pool slot to reserve. */
  port: number | null;
  /** Which engine runs the device; absent means "android". */
  platform?: DevicePlatform;
  /** The iOS device's UDID. Required for `platform: "ios"`, ignored otherwise. */
  udid?: string | null;
}

/** Runs an adb-server call, rewording a refused connection into something an
 * operator can act on: the bare ECONNREFUSED names neither adb nor the port
 * Mullion expected it on (issue #2115). Everything else passes through. */
const ADB_STDERR_LIMIT = 2000;

/** Trims adb's captured stderr to ADB_STDERR_LIMIT, marking a cut one so a
 * truncated diagnostic never reads as a complete message. */
function clipStderr(stderr: string): string {
  const text = stderr.trim();
  return text.length > ADB_STDERR_LIMIT ? `${text.slice(0, ADB_STDERR_LIMIT)}…` : text;
}

async function adbCall<T>(port: number, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    const refused =
      (err as NodeJS.ErrnoException | null)?.code === "ECONNREFUSED" ||
      (err instanceof Error && err.message.includes("ECONNREFUSED"));
    if (!refused) throw err;
    throw new Error(
      `adb server is not running on 127.0.0.1:${port} — check DEVICE_ADB_PATH and DEVICE_ADB_SERVER_PORT (${(err as Error).message})`,
      { cause: err },
    );
  }
}

type ScrcpyVideoStream = Awaited<AdbScrcpyClient<AdbScrcpyOptionsLatest<true>>["videoStream"]>;

const BOOT_POLL_INTERVAL_MS = 1_000;
const BOOT_TIMEOUT_MS = 120_000;
// A physical device is either reachable within a few seconds or not at all
// (no cold-boot analogue to wait out) — BOOT_TIMEOUT_MS's two minutes is
// tuned for an emulator's actual boot time and would make a wrong/stale
// wireless-debugging address hang the UI for far longer than useful.
const PHYSICAL_CONNECT_TIMEOUT_MS = 15_000;

// adb's own even-port convention for emulator serials (`emulator-<port>`,
// port 5554 + 2*N) — see AOSP's `console_auth_token`/emulator docs. Bounded
// to a modest range: this manager expects "usually one AVD, occasionally a
// second," not a device farm — see buildDeviceLaunchPlan's own comment.
const EMULATOR_PORT_BASE = 5554;
const EMULATOR_PORT_MAX = 5682;

// How long teardown waits for its `adb reverse` removals (#3559). Exported
// for the test that pins the bound.
export const REVERSE_REMOVE_TIMEOUT_MS = 2_000;

// The longest a server shutdown waits for devices to let go. Above the WDA
// runner's 5 s SIGTERM grace, so a stubborn xcodebuild still gets its SIGKILL.
export const DETACH_TIMEOUT_MS = 8_000;
/** How long a reattach keeps listing for a live scope's emulator before calling it
 * gone. Under REMOTE_DEVICE_START_TIMEOUT_MS, so the panel still gets the error. */
export const REATTACH_LIST_TIMEOUT_MS = 8_000;

/** `promise`, or a rejection once `ms` has passed. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** True for adb's reply to a command that addresses a transport id the adb
 * server no longer has (`no device with transport id '1'`). `createAdb({
 * serial })` resolves the serial to a transport id once and keeps it, so when
 * adb drops a transport and makes a new one for the same serial (an emulator
 * listed `offline` early in boot, then `device` on a new id, #3737) every
 * later command on that Adb fails this way. */
export function isStaleTransportError(err: unknown): boolean {
  // The adb server's FAIL reason is the Error's message; a wrapper that keeps
  // it only as `cause` is followed too.
  for (let e: unknown = err, depth = 0; e !== undefined && depth < 4; depth++) {
    const message = e instanceof Error ? e.message : String(e);
    if (/no device with transport id/i.test(message)) return true;
    e = e instanceof Error ? e.cause : undefined;
  }
  return false;
}

/** Every serial `adb devices -l` lists, with its state (`device`, `offline`,
 * `unauthorized`, ...). AdbServerClient.getDevices() drops every state but
 * `device` and `unauthorized` before the caller sees it, so an emulator still
 * listed `offline` early in boot looks the same as one that is not running at
 * all; widening its `includeStates` is no way round that, as its parser
 * throws on a line that carries no `transport_id`. This reads only the first
 * two columns, which every state has (#3737). */
export async function listAdbSerialStates(client: AdbServerClient): Promise<Map<string, string>> {
  const connection = await client.createConnection("host:devices-l");
  try {
    const listing = await connection.readString();
    const states = new Map<string, string>();
    for (const line of listing.split("\n")) {
      const [serial, state] = line.split(" ").filter(Boolean);
      // A serial can be listed twice for a moment while adb hands it to a
      // new transport (the old one `offline`, the new one `device`); the
      // online entry wins whatever order they come in.
      if (serial && state && (state === "device" || !states.has(serial))) states.set(serial, state);
    }
    return states;
  } finally {
    await connection.dispose();
  }
}

const scopeBackends = new WeakMap<DeviceManagerOptions, ScopeBackend>();

/** The emulator scope backend for a manager's options, built on first use (so the
 * platform is read when an emulator is first touched, not at import time). */
function scopeFor(opts: DeviceManagerOptions): ScopeBackend {
  let backend = scopeBackends.get(opts);
  if (!backend) {
    backend =
      opts.scopeBackend ??
      getDeviceScopeBackend({
        sessionsDir: opts.sessionsDir,
        ownedDirs: new Set([...(opts.ownedDirs ?? []), opts.sessionsDir]),
      });
    scopeBackends.set(opts, backend);
  }
  return backend;
}

/** Stops a device's scope, then — only if that stop succeeded — forgets its marker.
 * The macOS marker is the sole record of a possibly-live emulator, so a stop that
 * could not be confirmed (it throws) must leave it in place; on Linux `stop()`
 * never rejects and the marker is just a file. */
async function stopScopeAndForget(opts: DeviceManagerOptions, id: string): Promise<void> {
  await scopeFor(opts).stop(id);
  // Every root this instance may own markers in (issue #1770), not just the current
  // one: a marker found in a fallback root must not outlive its own successful stop.
  const [current, ...fallbacks] = deviceMarkerDirs(opts);
  removeDeviceMarker(current, id);
  for (const dir of fallbacks) {
    try {
      removeDeviceMarker(dir, id);
    } catch {
      // Best-effort: an unreadable stale root (another uid's /tmp/ms-<hash>, say)
      // must not turn a CONFIRMED stop into a failure that keeps the port reserved.
    }
  }
}

/** The sessions dir plus every fallback root an earlier release shipped, current first. */
function deviceMarkerDirs(opts: DeviceManagerOptions): string[] {
  return [...new Set([opts.sessionsDir, ...(opts.ownedDirs ?? [])])];
}

/** How an operator stops a scope Mullion can't (or must not) reach itself — worded
 * for the platform's own mechanism. */
function manualStopHint(opts: DeviceManagerOptions, id: string): string {
  if (scopeFor(opts).kind === "systemd-device") {
    return `systemctl --user stop crs-device-${deriveInstanceId(opts.sessionsDir)}-${id}.scope`;
  }
  // Name the marker that actually exists (it may live in a fallback root).
  const candidates = deviceMarkerDirs(opts).map((dir) => deviceMarkerPath(dir, id));
  const marker = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
  return `if its emulator is still running, quit it (its pid is recorded in ${marker}); otherwise delete that file`;
}

export class Device {
  readonly id: string;
  readonly kind: DeviceKind;
  readonly avdName: string | null;
  readonly label: string | null;

  private status: DeviceLiveStatus = "starting";
  private serial: string | null = null;
  private lastError: string | null = null;
  private adb: Adb | null = null;
  private scrcpyClient: AdbScrcpyClient<AdbScrcpyOptionsLatest<true>> | null = null;
  private videoListeners = new Set<(packet: ScrcpyMediaStreamPacket) => void>();
  private exitListeners = new Set<() => void>();
  private clipboardListeners = new Set<(text: string) => void>();
  /** Last known clipboard text — updated by pumpClipboard() (a device-
   * initiated copy) and by setClipboard() (a host-initiated set, which
   * scrcpy does NOT echo back through the autosync clipboard stream, so
   * without setClipboard()'s own update this cache would silently miss
   * every host-initiated write). Serves ONE consumer only: the one-shot
   * REST/CLI/MCP `clipboard get` action verb (routes/devices.ts) asking
   * "what's on the device clipboard right now." Deliberately a SEPARATE
   * contract from onClipboard()'s listener set below — that one is
   * live-only, no-replay-on-subscribe, by design (issue #1251: a
   * reconnecting or second panel must never have a stale device value
   * pushed at it, since that would silently overwrite the user's own host
   * clipboard). A `get` right after boot, before scrcpy has ever attached
   * or before anything has been copied, has nothing to report — the cache
   * can't see whatever was on the device's clipboard before this scrcpy
   * session existed (issue #1476, tracked separately; no live
   * GET_CLIPBOARD round-trip is possible here since Mullion runs with
   * scrcpy's clipboardAutosync enabled — see setClipboard()'s own doc
   * comment). */
  private clipboardCache: string | null = null;
  /** Set by detach() at server shutdown: from then on nothing may stop the
   * scope, so the next run can reattach to the emulator. */
  private detached = false;
  /** Set at the start of spawn(), read (and released) by teardownProcess() —
   * whichever teardown path fires (an in-flight spawn() failing partway
   * through, kill(), or handleExit() after an unexpected scrcpy exit) needs
   * to release the SAME port, including a failure before `this.serial` was
   * ever set (systemd-run itself failing, say) — deriving the port from
   * `this.serial` alone (as kill() used to) misses exactly that case. */
  private allocatedPort: number | null = null;
  /** The stream's one-time SPS/PPS packet — @yume-chan/scrcpy's own parser
   * emits this exactly once per connection, not per keyframe (see
   * pumpVideo's own comment), so a listener that subscribes after it
   * already went out (a second panel, or a reconnect after a network blip)
   * would otherwise never get it and its WebCodecs decoder would never
   * configure. Replayed synchronously to a new subscriber in
   * onVideoPacket() below. Config alone isn't enough to start decoding —
   * routes/device.ts additionally gates each socket on a keyframe and
   * requests one on attach. */
  private lastConfigPacket: ScrcpyMediaStreamPacket | null = null;
  /** Host ports this device was given an `adb reverse tcp:<port> tcp:<port>`
   * mapping for (AndroidDriver.openUrl, #3559), so `http://127.0.0.1:<port>`
   * on the device reaches the dev server on this host. Removed again in
   * teardownProcess(): a physical device keeps its adbd running after Mullion
   * lets go of it, and a mapping left behind would keep pointing the device's
   * own loopback port at this host. In memory only, so best-effort within one
   * backend run: a mapping made before a backend restart, or by an action
   * during a boot that then failed (those paths close adb without
   * teardownProcess), stays until adb drops the device; so does one whose
   * request was still in flight when a teardown had already finished. */
  private reversedPorts = new Set<number>();
  /** Set by kill() and never cleared: an in-flight connection attempt gives up
   * at its next step, and handleExit() leaves the teardown to kill(). */
  private stopped = false;

  constructor(
    opts: DeviceSpawnOptions,
    private readonly manager: DeviceManagerOptions,
    private readonly serverClient: AdbServerClient,
    private readonly releasePort: (port: number, id: string) => void,
  ) {
    this.id = opts.id;
    this.kind = opts.kind;
    this.avdName = opts.avdName;
    this.label = opts.label;
  }

  toInfo(): DeviceInfo {
    return {
      id: this.id,
      kind: this.kind,
      avdName: this.avdName,
      label: this.label,
      status: this.status,
      serial: this.serial,
      error: this.lastError,
    };
  }

  get isAlive(): boolean {
    return this.status !== "exited" && this.status !== "error";
  }

  /** The emulator console port this device holds (null for a physical device,
   * or before spawn() has allocated one). An agent host reports it back to the
   * primary, which persists it for reattach (#3200). */
  get port(): number | null {
    return this.allocatedPort;
  }

  get controller(): ScrcpyControlMessageWriter | undefined {
    return this.scrcpyClient?.controller;
  }

  /** The live adb connection — used by routes/devices.ts's one-shot action
   * endpoint (screenshot/tap/swipe/text/key/logcat via plain `adb shell`
   * commands) independently of whether the scrcpy video stream is
   * currently attached to any panel. Deliberately a SEPARATE path from
   * `controller` above: the live WS panel drives input through the scrcpy
   * control channel for low latency while streaming, but a one-shot CLI/MCP
   * action shouldn't require an active viewer at all. */
  get adbConnection(): Adb | undefined {
    return this.adb ?? undefined;
  }

  /** In flight while reconnectAdb() is replacing `this.adb`, so concurrent
   * callers that all hit the same stale transport share one new connection. */
  private adbReconnect: Promise<Adb> | null = null;

  /** Runs `fn` against the live adb connection. When it fails because adb no
   * longer has the transport id that connection was bound to (see
   * isStaleTransportError), the connection is recreated from the serial once
   * and `fn` runs once more; any other failure, or a second one, is thrown as
   * is, so a device that is truly gone still reports its error. Only the Adb
   * is replaced: this never starts (or restarts) a scrcpy session. */
  async withAdb<T>(fn: (adb: Adb) => Promise<T>): Promise<T> {
    const adb = this.adb;
    if (!adb) throw new Error(`device ${this.id} has no live adb connection`);
    try {
      return await fn(adb);
    } catch (err) {
      if (!isStaleTransportError(err)) throw err;
      return fn(await this.reconnectAdb(adb));
    }
  }

  /** Replaces `stale` with a fresh Adb resolved from the serial, which picks
   * up adb's current transport id. A no-op returning the current connection
   * when another caller has already replaced it. */
  private reconnectAdb(stale: Adb): Promise<Adb> {
    if (this.adb && this.adb !== stale) return Promise.resolve(this.adb);
    this.adbReconnect ??= (async () => {
      const serial = this.serial;
      if (!serial) throw new Error(`device ${this.id} has no adb serial to reconnect to`);
      const fresh = await this.serverClient.createAdb({ serial });
      // A teardown that ran meanwhile closed `stale` and must not see its
      // connection come back behind it.
      if (this.adb !== stale || !this.isAlive) {
        await fresh.close().catch(() => {});
        throw new Error(`device ${this.id}'s adb connection changed while reconnecting`);
      }
      this.adb = fresh;
      // Its transport is already gone; closing only releases local state.
      await stale.close().catch(() => {});
      return fresh;
    })().finally(() => {
      this.adbReconnect = null;
    });
    return this.adbReconnect;
  }

  /** Maps the device's own `tcp:<port>` to this host's `tcp:<port>` through
   * the adb server (`adb reverse tcp:<port> tcp:<port>`), so a loopback URL
   * opened on the device reaches a dev server on the host running adb. Works
   * the same on an emulator and a USB/wireless physical device. Re-adding an
   * existing mapping is a no-op on adbd's side. */
  async reversePort(port: number): Promise<void> {
    if (!this.adb) throw new Error(`device ${this.id} has no live adb connection`);
    // Tracked before the request, so a teardown racing it still removes the
    // mapping (removing one that never landed is a harmless failure).
    this.reversedPorts.add(port);
    await this.withAdb((live) => live.reverse.addExternal(`tcp:${port}`, `tcp:${port}`));
  }

  private assertNotStopped(): void {
    if (this.stopped) throw new Error(`device ${this.id} was stopped`);
  }

  /** Starts the emulator's systemd scope, waits for adb to see it, then
   * pushes and starts the scrcpy server. Resolves once video is streaming;
   * rejects (leaving `status: "error"`) on any failure along the way — the
   * caller (DeviceManager.getOrCreate) is responsible for surfacing that to
   * whoever asked for this device, same as PtyManager.getOrCreate's
   * fire-and-forget `void session.spawn()` plus `spawnOutcome()` split. */
  async spawn(port: number, assertPortAvailable: () => void): Promise<void> {
    // Emulator-only — connectPhysical() is the physical-device equivalent
    // entry point and never calls this. Guarded at runtime (not just by the
    // DeviceManager.getOrCreate() branch that decides which to call) so a
    // caller mistake fails loudly here rather than passing `null` into
    // buildDeviceLaunchPlan as a bare string.
    if (this.avdName === null) {
      throw new Error(`device ${this.id} has kind "${this.kind}" — spawn() is emulator-only`);
    }
    const avdName = this.avdName;
    this.allocatedPort = port;
    // Persisted immediately — see DeviceManagerOptions.onPortAssigned's own
    // comment on why this fires before `systemd-run` even runs, not after
    // boot succeeds.
    this.manager.onPortAssigned?.(this.id, port);
    try {
      this.status = "starting";
      touchDeviceMarker(this.manager.sessionsDir, this.id);
      const launch = this.manager.resolveEmulatorLaunch?.() ?? {
        headless: true,
        gpu: this.manager.emulatorGpu ?? DEFAULT_DEVICE_EMULATOR_GPU,
      };
      const gpu = launch.gpu || this.manager.emulatorGpu || DEFAULT_DEVICE_EMULATOR_GPU;
      const program = [
        this.manager.emulatorPath,
        "-avd",
        avdName,
        "-port",
        String(port),
        // A host window is opt-in. Headless is the default because the
        // panel already shows the guest through scrcpy, and `-no-window`
        // is what lets a display-less service boot at all.
        ...(launch.headless ? ["-no-window"] : []),
        "-no-audio",
        "-gpu",
        gpu,
      ];

      // Populated by the post-settle exit handler if the scope exits non-zero
      // *after* setImmediate has already resolved the bootstrap promise (the
      // production failure window: D-Bus error, unit collision, immediate
      // emulator crash). Raced against the adb poll below so the specific error
      // surfaces at once instead of waiting for the 120s adb timeout.
      let bootstrapFailReject: ((err: Error) => void) | null = null;
      const bootstrapFailed = new Promise<never>((_resolve, reject) => {
        bootstrapFailReject = reject;
      });
      // Prevent Node from treating the above as an unhandled rejection during
      // the window between creation and the Promise.race() that consumes it.
      bootstrapFailed.catch(() => {});

      // Durable copy of the same failure, shared by THREE readers that the
      // one-shot rejection above can't serve on its own:
      //   1. the exit/error handlers below — once spawn() has reached
      //      streaming (`spawnFinished`), a later exit is a normal lifetime
      //      event and must not be recorded as a boot failure;
      //   2. waitForAdbSerial's poll loop — the loser of the race above keeps
      //      running, so once bootstrapFailed has won the loop must stop
      //      listing adb's devices (host:devices-l) every BOOT_POLL_INTERVAL_MS for the
      //      rest of BOOT_TIMEOUT_MS;
      //   3. spawn() itself after the race — if the scope dies while createAdb
      //      / startScrcpySession is still awaited, bootstrapFailed's
      //      rejection is too late to observe, so spawn() re-checks this and
      //      aborts with the specific error rather than reaching
      //      `status = "streaming"` on an emulator that is already gone.
      const scopeExit: { error: Error | null } = { error: null };
      /** Set true only on spawn()'s own success path, synchronously with
       * `status = "streaming"`. Once streaming, a later scope exit is a
       * normal lifetime event (handleExit only) — recording it would reject
       * a bootstrap promise spawn() has already consumed. */
      let spawnFinished = false;
      const recordScopeExit = (error: Error): void => {
        if (spawnFinished) return;
        scopeExit.error = error;
        bootstrapFailReject?.(error);
      };

      // The scope backend (issue #1854) resolves once the emulator is launched and
      // reports a later exit through onExit — systemd-run's own exit on Linux, the
      // detached process's on macOS. A failure BEFORE that rejects start() and is
      // thrown out of this try like any spawn failure. An exit AFTER it, during the
      // boot window (before streaming), surfaces immediately via bootstrapFailed
      // rather than waiting for the full adb timeout — and, once the race below has
      // already settled, via scopeExit so spawn()'s own post-race checks catch it.
      // An exit code 0 (graceful emulator shutdown mid-boot) also counts as a scope
      // failure; once streaming it becomes a normal handleExit().
      await scopeFor(this.manager).start({
        id: this.id,
        argv: program,
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: BOOT_TIMEOUT_MS,
        label: "device bootstrap",
        onExit: (exit) => {
          recordScopeExit(
            exit.error ??
              new Error(
                `device scope exited during boot with code ${exit.code ?? "null"} (scope ${exit.scopeName})`,
              ),
          );
          this.handleExit();
        },
      });

      // A kill() that ran during start() found no scope to stop yet.
      if (this.stopped) await this.teardownProcess(false);
      this.assertNotStopped();
      this.status = "booting";
      const serial = `emulator-${port}`;
      assertPortAvailable();
      const bootDeadline = Date.now() + BOOT_TIMEOUT_MS;
      // Race the adb poll against the scope's own exit signal: if systemd-run
      // exits during boot (D-Bus error, unit collision, immediate emulator
      // crash), the specific "scope exited during boot" error surfaces at once
      // rather than waiting for the full BOOT_TIMEOUT_MS generic timeout. The
      // poll loop is passed scopeExit so that when THIS side of the race wins,
      // the adb poll stops too instead of running out its 120s deadline in the
      // background.
      await Promise.race([
        this.waitForAdbSerial(serial, BOOT_TIMEOUT_MS, scopeExit),
        bootstrapFailed,
      ]);
      this.assertNotStopped();

      // adb can report an existing emulator on this serial even when the
      // new emulator failed to bind. Verify ownership before connecting.
      assertPortAvailable();
      this.serial = serial;
      // The race can settle via adb while the scope dies during either await
      // below — bootstrapFailed's rejection is then unobservable (the race is
      // already decided). Re-check the recorded failure so the specific scope
      // message wins over whatever createAdb/scrcpy would report, and so
      // `status = "streaming"` at the end of this method can never be reached
      // on a scope that has already gone through handleExit() (whose
      // "exited" + teardown this would otherwise silently overwrite).
      this.adb = await this.serverClient.createAdb({ serial: this.serial });
      this.assertNotStopped();
      if (scopeExit.error) throw scopeExit.error;
      // The serial shows up on adb well before Android finishes booting, and a
      // scrcpy server started that early dies mid-handshake (issue #2127).
      // Clamped: waiting for the `device` state can spend the whole shared
      // budget, and a negative remainder would read as a negative duration.
      await this.waitForBootCompleted(Math.max(0, bootDeadline - Date.now()), scopeExit);
      this.assertNotStopped();
      if (scopeExit.error) throw scopeExit.error;
      await this.withAdb((adb) => this.startScrcpySession(adb));
      this.assertNotStopped();
      if (scopeExit.error) throw scopeExit.error;

      spawnFinished = true;
      this.status = "streaming";
    } catch (err) {
      if (this.stopped) {
        // kill() owns the scope, marker and port; a second stop by id could
        // hit a newer emulator. Only a late adb connection is ours to close.
        this.status = "exited";
        await this.adb?.close().catch(() => {});
        this.adb = null;
        return;
      }
      this.status = "error";
      this.lastError = err instanceof Error ? err.message : String(err);
      // Whatever partially started (the systemd scope, the marker file, the
      // allocated port) must not leak on failure — an uncleaned scope
      // permanently blocks every future spawn() for this same id, since
      // deviceScopeUnitName is purely id-derived and `systemd-run --collect`
      // refuses a name that's still occupied.
      await this.teardownProcess().catch(() => {
        // Best-effort — a cleanup failure must not mask the original spawn
        // error below.
      });
      throw err;
    }
  }

  /** Reattaches to an emulator scope that survived a Mullion restart —
   * DeviceManager.getOrCreate()'s reattach path, fired the same
   * fire-and-forget way spawn() is. `port` is the persisted `devices.port`
   * DB column spawn() recorded via onPortAssigned. Skips
   * systemd-run/buildDeviceLaunchPlan/touchDeviceMarker entirely: the
   * emulator process is already running (that's the whole premise of this
   * path), so only the adb+scrcpy connection needs (re)establishing.
   * scrcpy itself is stateless from the client's perspective — starting a
   * fresh scrcpy server connection against an already-running emulator is
   * normal, expected usage, not a special case scrcpy needs to support.
   *
   * Liveness (does this serial actually still show up on `adb devices`?)
   * is deliberately NOT checked here — getOrCreate() already confirmed that
   * BEFORE constructing this Device or calling attach() at all, specifically
   * so a dead-process failure is a synchronous reject from getOrCreate()
   * itself (the route's existing error handling surfaces it to the caller
   * — see routes/device.ts's attachSocketToDevice) rather than a fire-and-
   * forget failure this WS route would never observe: unlike spawn(),
   * nothing here ever produces an onExit() firing (no scrcpyClient was ever
   * created) to signal it another way. What attach() itself does poll is the
   * serial's adb STATE (waitForAdbSerial): a listed-but-`offline` emulator is
   * alive, but not yet on the transport createAdb() should bind (#3737);
   * getOrCreate()'s liveness check lets such an emulator through to here.
   *
   * Deliberately NOT the same full-teardown-on-any-failure posture as
   * spawn()'s own catch: spawn() owns the scope it just created, so
   * stopping it on failure only cleans up spawn()'s own mess. attach() did
   * NOT create this scope — by the time this runs, the emulator is
   * confirmed alive; a failure here (a transient adb hiccup, `createAdb`
   * failing, scrcpy's own push/start failing) is a failure to CONNECT to
   * it, not evidence it's gone. Stopping the scope on that basis would
   * destroy the exact thing this feature exists to preserve. So this only
   * ever tears down the (partial) adb/scrcpy connection THIS attempt itself
   * opened — a later getOrCreate() call sees isScopeAlive() still true and
   * the port still persisted, and simply retries attach() against the same
   * scope. */
  async attach(port: number): Promise<void> {
    this.allocatedPort = port;
    this.serial = `emulator-${port}`;
    this.status = "booting";
    try {
      // An emulator still coming up when the backend restarted can be listed
      // `offline` on a transport adb is about to replace; binding that id
      // would leave this Adb on a dead transport (#3737).
      await this.waitForAdbSerial(this.serial, BOOT_TIMEOUT_MS);
      this.assertNotStopped();
      this.adb = await this.serverClient.createAdb({ serial: this.serial });
      this.assertNotStopped();
      // A no-op poll for an emulator that already booted; covers a backend
      // restarted while the emulator was still mid-boot.
      await this.waitForBootCompleted(BOOT_TIMEOUT_MS);
      this.assertNotStopped();
      await this.withAdb((adb) => this.startScrcpySession(adb));
      this.assertNotStopped();
      this.status = "streaming";
    } catch (err) {
      this.status = this.stopped ? "exited" : "error";
      if (!this.stopped) this.lastError = err instanceof Error ? err.message : String(err);
      // See this method's own comment — only what THIS attempt opened,
      // never the scope.
      await this.adb?.close().catch(() => {});
      this.adb = null;
      this.scrcpyClient = null;
      // A cancelled attempt is not a failure to report (onSpawnError).
      if (!this.stopped) throw err;
    }
  }

  /** Connects to a physical device over adb wireless debugging at the given
   * adb TCP address, then starts a scrcpy session — the `kind: "physical"`
   * analogue of attach() (a restart-surviving emulator): startScrcpySession()
   * below is serial-agnostic, so the two differ only in HOW the connection
   * is established. No scope, no marker, no port allocation: Mullion never
   * spawns a physical device the way it spawns an emulator, only connects to
   * one the user has already paired (DeviceManager.pair(), a separate call —
   * pairing has no "device" object to attach to yet, just the adb server's
   * own keystore).
   *
   * `AdbServerClient.AlreadyConnectedError` from wireless.connect() is NOT
   * treated as a failure here: it means this exact address is already in
   * the adb server's connection table (e.g. Mullion itself connected it on
   * a previous getOrCreate() and never disconnected — kill() deliberately
   * never calls wireless.disconnect(), see its own comment), so this
   * proceeds exactly as if connect() had just succeeded. Any OTHER error
   * (UnauthorizedError — the phone hasn't approved this pairing/host key;
   * NetworkError — nothing listening at that address) propagates and
   * leaves `status: "error"`, same as attach()'s own catch. */
  async connectPhysical(address: string): Promise<void> {
    this.allocatedPort = null;
    this.serial = address;
    this.status = "booting";
    try {
      try {
        await adbCall(this.manager.adbServerPort, () =>
          this.serverClient.wireless.connect(address),
        );
      } catch (err) {
        if (!(err instanceof AdbServerClient.AlreadyConnectedError)) throw err;
      }
      this.assertNotStopped();
      await this.waitForAdbSerial(address, PHYSICAL_CONNECT_TIMEOUT_MS);
      this.assertNotStopped();
      this.adb = await this.serverClient.createAdb({ serial: address });
      this.assertNotStopped();
      await this.withAdb((adb) => this.startScrcpySession(adb));
      this.assertNotStopped();
      this.status = "streaming";
    } catch (err) {
      this.status = this.stopped ? "exited" : "error";
      if (!this.stopped) this.lastError = err instanceof Error ? err.message : String(err);
      // See attach()'s own comment — only what THIS attempt opened; there is
      // no scope to leave alone here in the first place.
      await this.adb?.close().catch(() => {});
      this.adb = null;
      this.scrcpyClient = null;
      if (!this.stopped) throw err;
    }
  }

  /** Pushes and starts the scrcpy server against the already-established
   * `this.adb` connection, and wires up the exit/video-pump plumbing every
   * connection path (spawn(), attach(), connectPhysical()) needs
   * identically once it reaches this point. Callers run it through
   * withAdb(), so a stale transport id gets one retry on a fresh connection:
   * a rejection here leaves no scrcpy session behind (a failed start never
   * assigns one, and a failed handshake closes it), so that retry never runs
   * a second session beside a first. */
  private async startScrcpySession(adb: Adb): Promise<void> {
    // An unset DEVICE_SCRCPY_SERVER_PATH ("" = not configured) must fail as
    // an ordinary rejected spawn — `createReadStream("")` instead surfaces
    // its ENOENT as an uncaught exception outside this promise chain — unless
    // the manager can fetch one (resolveScrcpyServerPath).
    const serverPath = await scrcpyServerPathFor(this.manager);
    this.assertNotStopped();
    // createReadStream opens lazily, on a later turn. Nothing in this
    // function used to listen for its 'error', and AdbScrcpyClient.pushServer
    // (or a test mock of it) may never consume the stream — so a path that
    // is missing, or removed before that open (device-manager.test.ts deletes
    // the fixture in afterAll while a spawn is still in flight), throws an
    // uncaught 'error' event outside this promise. Wait for the open here.
    // The listener stays attached: an 'error' with no listener is thrown,
    // and a no-op after the open settles does not swallow other listeners.
    const nodeStream = createReadStream(serverPath);
    let opened = false;
    const openedOrFailed = new Promise<void>((resolve, reject) => {
      nodeStream.on("error", (err: Error) => {
        if (opened) return;
        opened = true;
        reject(err);
      });
      nodeStream.once("open", () => {
        if (opened) return;
        opened = true;
        resolve();
      });
    });
    try {
      await openedOrFailed;
    } catch (err) {
      nodeStream.destroy();
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`DEVICE_SCRCPY_SERVER_PATH could not be opened (${serverPath}): ${detail}`, {
        cause: err,
      });
    }
    if (this.stopped) nodeStream.destroy();
    this.assertNotStopped();
    // Node's own web-streams ReadableStream and @yume-chan/stream-extra's
    // (a structurally-identical, DOM-independent redeclaration — see that
    // package's own types.d.ts) are not nominally the same type, hence
    // the cast; MaybeConsumable<Uint8Array> accepts a plain Uint8Array
    // directly (MaybeConsumable<T> = T | Consumable<T>), so no chunk
    // wrapping is needed.
    const scrcpyServerStream = NodeWebReadableStream.from(
      nodeStream,
    ) as unknown as YumeReadableStream<MaybeConsumable<Uint8Array>>;
    await AdbScrcpyClient.pushServer(adb, scrcpyServerStream);
    this.assertNotStopped();

    const options = new AdbScrcpyOptionsLatest({
      video: true,
      audio: false,
      control: true,
      maxSize: this.manager.videoMaxSize ?? DEFAULT_DEVICE_VIDEO_MAX_SIZE,
      maxFps: this.manager.videoMaxFps ?? DEFAULT_DEVICE_VIDEO_MAX_FPS,
      videoBitRate: this.manager.videoBitRate ?? DEFAULT_DEVICE_VIDEO_BIT_RATE,
    });
    this.scrcpyClient = await AdbScrcpyClient.start(
      adb,
      "/data/local/tmp/scrcpy-server.jar",
      options,
    );

    // Resolved BEFORE the exit/pump plumbing is wired: a scrcpy server that dies
    // during its handshake rejects this (issue #2127), and as a plain rejection
    // of the caller it takes that caller's normal failure path. Wiring
    // `exited -> handleExit` first would let a failed attach() reach
    // teardownProcess() and stop the surviving emulator it must leave alone.
    let videoStream: ScrcpyVideoStream;
    try {
      // A client that arrives after kill() is closed here, like a failed one.
      this.assertNotStopped();
      videoStream = await this.scrcpyClient.videoStream;
      this.assertNotStopped();
    } catch (err) {
      await this.scrcpyClient.close().catch(() => {});
      this.scrcpyClient = null;
      throw err;
    }

    // Every detached promise below carries a catch: an unhandled rejection
    // exits the whole backend, and every other session with it.
    const record = (err: unknown): void => {
      this.lastError = err instanceof Error ? err.message : String(err);
    };
    void this.scrcpyClient.exited.then(() => this.handleExit()).catch(record);
    void this.pumpVideo(videoStream).catch(record);
    void this.pumpClipboard().catch(record);
  }

  /** Polls `sys.boot_completed` until Android reports the boot finished. A
   * failing getprop (device still offline) counts as "not yet". Mirrors
   * waitForAdbSerial's scopeExit handling so a dead scope aborts the wait.
   * Each probe goes through withAdb(), so a transport id adb replaced after
   * createAdb is picked up instead of failing every probe until the deadline. */
  private async waitForBootCompleted(
    timeoutMs: number,
    scopeExit?: { error: Error | null },
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastProbeError: unknown;
    for (;;) {
      if (scopeExit?.error) throw scopeExit.error;
      let out = "";
      try {
        out = await this.withAdb((adb) =>
          adb.subprocess.noneProtocol.spawnWaitText(["getprop", "sys.boot_completed"]),
        );
        lastProbeError = undefined;
      } catch (err) {
        lastProbeError = err;
      }
      if (out.trim() === "1") return;
      if (Date.now() > deadline) {
        // Surface why the probe kept failing (offline/unauthorized), not just "timed out".
        const why =
          lastProbeError === undefined
            ? ""
            : `: ${lastProbeError instanceof Error ? lastProbeError.message : String(lastProbeError)}`;
        // Both callers' whole budget is BOOT_TIMEOUT_MS; spawn() passes what
        // is left of it, which is not the duration the user waited.
        throw new Error(
          `device ${this.serial} did not finish booting within ${BOOT_TIMEOUT_MS}ms${why}`,
        );
      }
      await sleepUnref(BOOT_POLL_INTERVAL_MS);
    }
  }

  /** Stops the scope, removes the marker, closes the scrcpy/adb connections,
   * and releases the allocated port — the one teardown path every exit
   * route (a failed spawn(), kill(), or handleExit() after an unexpected
   * scrcpy exit) funnels through, so none of them can leak a subset of what
   * the others clean up. Idempotent: safe to call on a Device that never
   * got past `touchDeviceMarker`/port allocation.
   *
   * Skips the scope/marker/port steps entirely for `kind: "physical"` —
   * not merely an optimization: connectPhysical() never touches any of the
   * three (no `systemd-run`, no marker file, no port ever allocated for a
   * device Mullion didn't spawn), so calling stopDeviceScope()/
   * removeDeviceMarker() here would be resolving ownership for a scope that
   * was never created under this id in the first place. The adb server
   * connection itself is deliberately left alone too — see kill()'s own
   * comment on why disconnect() never happens here either. */
  private async teardownProcess(keepScope = this.detached): Promise<void> {
    // Before adb.close(): the removal goes over the same connection. All ports
    // at once, each bounded: on a device that already dropped off adb a request
    // would otherwise wait on a transport that never answers, so the whole
    // step costs at most REVERSE_REMOVE_TIMEOUT_MS, not that per port.
    // Best-effort — an emulator that is going away takes its mappings with it.
    // Taken and cleared before the wait, so a second teardown running
    // concurrently (a stop overlapping another teardown path) does not repeat them.
    const ports = [...this.reversedPorts];
    this.reversedPorts.clear();
    const adb = this.adb;
    if (adb && ports.length > 0) {
      await Promise.allSettled(
        ports.map((port) =>
          withTimeout(adb.reverse.remove(`tcp:${port}`), REVERSE_REMOVE_TIMEOUT_MS),
        ),
      );
    }
    try {
      await this.scrcpyClient?.close();
    } catch {
      // Best-effort — the process is going away regardless.
    }
    try {
      await this.adb?.close();
    } catch {
      // Same best-effort posture.
    }
    if (keepScope) return;
    if (this.kind === "emulator") {
      // Throws (leaving the marker AND the port allocated) when the scope could not
      // be confirmed gone — a freed port would let a second emulator collide with a
      // live one.
      await stopScopeAndForget(this.manager, this.id);
    }
    if (this.allocatedPort !== null) {
      this.releasePort(this.allocatedPort, this.id);
      this.allocatedPort = null;
    }
  }

  /** Polls adb for `serial` until it is listed in the `device` state, or
   * `timeoutMs` elapses. A serial listed `offline` or `unauthorized` keeps it
   * polling: an emulator is listed `offline` early in boot on a transport
   * adb later drops for a new one, and createAdb() binds whichever transport
   * id the serial has at that moment (#3737).
   *
   * The states come from listAdbSerialStates(), not getDevices(), which never
   * reports `offline` at all. A poll rather than AdbServerClient.waitFor():
   * that one blocks on a single adb socket, so it would neither see
   * `scopeExit` below nor say which state the serial was stuck in.
   *
   * `scopeExit` is spawn()'s shared failure record: Promise.race does not
   * cancel its loser, so when the sibling `bootstrapFailed` wins the race the
   * loop here would otherwise keep listing adb's devices once per
   * BOOT_POLL_INTERVAL_MS until BOOT_TIMEOUT_MS (120s) expires — bounded and
   * harmless, but pure waste. Checked at the TOP of each iteration, before
   * the listing, so an aborted wait issues no further polls at all. Throwing
   * the recorded error (rather than a generic "aborted" one) keeps this loop's
   * own failure message as the specific scope failure should it ever be the
   * side that settles the race. Optional: connectPhysical() has no scope to
   * die, so it passes nothing. */
  private async waitForAdbSerial(
    serial: string,
    timeoutMs: number,
    scopeExit?: { error: Error | null },
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastState: string | undefined;
    for (;;) {
      if (scopeExit?.error) throw scopeExit.error;
      const states = await adbCall(this.manager.adbServerPort, () =>
        listAdbSerialStates(this.serverClient),
      );
      const state = states.get(serial);
      if (state === "device") return;
      lastState = state ?? lastState;
      if (Date.now() > deadline) {
        throw new Error(
          lastState === undefined
            ? `device ${serial} did not appear on adb within ${timeoutMs}ms`
            : `device ${serial} did not come online on adb within ${timeoutMs}ms (last state: ${lastState})`,
        );
      }
      await sleepUnref(BOOT_POLL_INTERVAL_MS);
    }
  }

  private async pumpVideo(videoStream: ScrcpyVideoStream): Promise<void> {
    if (!videoStream) return;
    const reader = videoStream.stream.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        // Cached so a listener that subscribes AFTER this went out (a
        // second panel, or a reconnect) still gets it — see this field's
        // own doc comment.
        if (value.type === "configuration") this.lastConfigPacket = value;
        for (const listener of this.videoListeners) listener(value);
      }
    } catch {
      // Stream errors surface via `exited` above — nothing further to do
      // here beyond letting the fan-out loop end.
    } finally {
      reader.releaseLock();
    }
  }

  /** Drains the device's clipboard stream for the whole life of the scrcpy
   * session, whether or not a panel is attached. With clipboardAutosync on
   * (the library default) the device-message loop awaits a push into this
   * stream; left unread it backs up after a copy or two and stalls every
   * later device message. Text is fanned out live and deliberately NOT
   * cached — see onClipboard(). */
  private async pumpClipboard(): Promise<void> {
    const stream = this.scrcpyClient?.clipboard;
    if (!stream) return;
    const reader = stream.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        // Updated BEFORE fanning out to live listeners — see
        // clipboardCache's own doc comment for why this is a different,
        // additional contract from the fan-out below, not a replacement
        // for it. `value` is already a decoded `string` here — the
        // `ReadableStream<string>` type on `scrcpyClient.clipboard`
        // means @yume-chan/adb-scrcpy itself UTF-8-decodes the device's
        // CLIPBOARD_TEXT payload before this pump ever sees it. That's
        // the INBOUND side; `CLIPBOARD_MAX_BYTES`'s `Buffer.byteLength`
        // check (device-defaults.ts, applied in routes/devices.ts and
        // routes/device.ts) is the OUTBOUND side — measuring a host
        // string's UTF-8 byte length before it goes out over
        // SET_CLIPBOARD. The two aren't the same direction, so don't read
        // this line as implying `value` needs (or gets) that same check.
        this.clipboardCache = value;
        for (const listener of this.clipboardListeners) {
          // One throwing listener (e.g. socket.send on a closing socket) must
          // not end the drain — an undrained stream is the stall this pump
          // exists to prevent.
          try {
            listener(value);
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // Stream errors surface via `exited` — same as pumpVideo().
    } finally {
      reader.releaseLock();
    }
  }

  private handleExit(): void {
    // The exit our own detach() caused, not the emulator's.
    if (this.detached && !this.stopped) return;
    this.status = "exited";
    for (const listener of this.exitListeners) {
      // One throwing listener must not starve the rest (same as pumpClipboard).
      try {
        listener();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
    }
    // An exit is reported once, whichever path sees it first.
    this.exitListeners.clear();
    if (this.stopped) return;
    // Best-effort — an unexpected scrcpy exit (the emulator crashed, adb
    // dropped the connection) must still release the scope/marker/port the
    // same way a deliberate kill() does, or this device id is stuck the
    // same way a failed spawn() used to be (see teardownProcess's own
    // comment).
    void this.teardownProcess().catch(() => {});
  }

  /** Subscribes to video packets; returns an unsubscribe function — same
   * shape as pty-manager.ts's Session.onData. Replays the cached
   * configuration packet (if any) synchronously to a NEW subscriber before
   * returning, so a decoder that attaches after streaming already started
   * still gets the SPS/PPS it needs to configure at all — see
   * lastConfigPacket's own doc comment. */
  onVideoPacket(listener: (packet: ScrcpyMediaStreamPacket) => void): () => void {
    this.videoListeners.add(listener);
    if (this.lastConfigPacket) listener(this.lastConfigPacket);
    return () => this.videoListeners.delete(listener);
  }

  /** Subscribes to text the device copies to its own clipboard. Live only —
   * unlike onVideoPacket there is intentionally no replay to a new
   * subscriber: replaying a stale value on every reconnect or second panel
   * would overwrite the user's host clipboard (same bug class as #1251). */
  onClipboard(listener: (text: string) => void): () => void {
    this.clipboardListeners.add(listener);
    return () => this.clipboardListeners.delete(listener);
  }

  /** Last known device clipboard text, for the one-shot REST/CLI/MCP
   * `clipboard get` action verb — `null` if nothing has been copied on the
   * device or set from the host yet this session. See `clipboardCache`'s
   * own doc comment for why this is a deliberately different contract from
   * `onClipboard()`'s live-only subscription. */
  get lastClipboard(): string | null {
    return this.clipboardCache;
  }

  /** Sets the device's clipboard via the scrcpy control channel — the
   * one-shot `clipboard set` REST/CLI/MCP action verb's implementation
   * (routes/devices.ts), and also what the live WS panel's own clipboard
   * paste uses (AndroidDriver.input, device-drivers/android.ts), so both paths share one
   * code path and update the SAME cache. `sequence: 0n` is fire-and-forget:
   * a non-zero sequence makes the library wait for an ACK_CLIPBOARD device
   * message, which we'd rather not depend on (see pumpClipboard's own
   * comment on why an unread clipboard stream stalls the whole device-
   * message loop). The cache is updated only AFTER the write resolves
   * (never on a rejected write) and only HERE, not inside
   * controller.setClipboard itself — scrcpy does NOT echo a host-initiated
   * SET_CLIPBOARD back through its autosync clipboard stream, so
   * pumpClipboard() never sees this write and the cache would otherwise go
   * stale the moment an agent (or a panel paste) sets the clipboard.
   * Throws if no scrcpy controller is live yet — callers are expected to
   * check `controller` first for a clean 400 (see routes/devices.ts's
   * `text` action verb for the same shape) rather than let this throw
   * surface as a 500. */
  async setClipboard(text: string, paste: boolean): Promise<void> {
    if (!this.controller) {
      throw new Error(`device ${this.id} has no live scrcpy control connection`);
    }
    await this.controller.setClipboard({ sequence: 0n, paste, content: text });
    this.clipboardCache = text;
  }

  onExit(listener: () => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /** Tears down the scrcpy/adb connection and — for `kind: "emulator"` only
   * — stops the emulator's systemd scope (see teardownProcess()'s own
   * comment on why a physical device skips that). Does NOT remove the
   * device row — mirrors PtyManager.kill() vs terminate()'s split; the
   * DeviceManager caller decides which it wants. */
  async kill(): Promise<void> {
    this.stopped = true;
    // An explicit Stop or Delete stops the scope even after a detach().
    await this.teardownProcess(false);
    // Also notifies listeners of a device that never got a scrcpy session.
    this.handleExit();
  }

  /** Closes the scrcpy/adb connections and leaves the emulator's scope, marker
   * and port as they are. Also covers a spawn() still booting, whose failure
   * cleanup runs after this. */
  async detach(): Promise<void> {
    this.detached = true;
    await this.teardownProcess();
  }
}

export class DeviceManager {
  /**
   * Issue #1770 — every dir this instance may own device scopes in. The
   * current sessions dir plus the fallback roots an earlier release shipped
   * for the same configured path (see DeviceManagerOptions.ownedDirs).
   */
  get ownedDirs(): ReadonlySet<string> {
    return new Set(
      this.opts.ownedDirs
        ? [...this.opts.ownedDirs, this.opts.sessionsDir]
        : [this.opts.sessionsDir],
    );
  }

  private devices = new Map<string, Device>();
  /** The iOS Simulator devices, beside the Android ones. They never touch the
   * scope backend, the port pool or adb: a simulator is supervised by
   * CoreSimulator, and its identity is its UDID. */
  private iosDevices = new Map<string, IosDevice>();
  private serverClient: AdbServerClient;
  private allocatedPorts = new Set<number>();
  private pendingEmulators = new Map<string, { port: number | null; result: Promise<Device> }>();

  constructor(private readonly opts: DeviceManagerOptions) {
    this.serverClient = new AdbServerClient(
      new AdbServerNodeTcpConnector({ host: "127.0.0.1", port: opts.adbServerPort }),
    );
    // See DeviceManagerOptions.initialPorts's own comment — reserved up
    // front, not just for devices reservePort() has been called for.
    for (const port of opts.initialPorts ?? []) {
      this.allocatedPorts.add(port);
    }
    // An empty adbPath is "Android not configured" (an iOS-only host, #3436): there
    // is no adb to start, and `spawn("")` would throw synchronously.
    if (opts.enabled && opts.adbPath) {
      // Idempotent — a no-op if a server is already listening. Best-effort,
      // fire-and-forget: a failure here surfaces later, on the first real
      // operation against `this.serverClient`, rather than blocking
      // construction. Deliberately async (spawn, not execFileSync) — this
      // constructor runs during `app.register(devicePlugin)` at server
      // boot, and a synchronous exec here would block the ENTIRE event
      // loop (every other plugin registration, WS accept, and request)
      // for however long `adb start-server` takes.
      //
      // The server must start on the port `serverClient` connects to
      // (issue #2115): adb takes it from ANDROID_ADB_SERVER_PORT, and
      // without it a non-default DEVICE_ADB_SERVER_PORT never meets the
      // server this starts on 5037.
      this.startAdbServer();
    }
  }

  /** Fire-and-forget `adb start-server`; never throws — a synchronous spawn failure is reported, not raised. */
  private startAdbServer(): void {
    const opts = this.opts;
    let reported = false;
    const report = (result: Parameters<NonNullable<typeof opts.onAdbServerStart>>[0]): void => {
      // 'error' and 'exit' can both fire (a failed spawn still emits exit
      // on some platforms) — one outcome per start.
      if (reported) return;
      reported = true;
      opts.onAdbServerStart?.(result);
    };
    let child: ReturnType<typeof spawnChild>;
    try {
      child = spawnChild(opts.adbPath, ["start-server"], {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, ANDROID_ADB_SERVER_PORT: String(opts.adbServerPort) },
      });
    } catch (error) {
      report({ ok: false, error: error as Error, stderr: "" });
      return;
    }
    let stderr = "";
    const errText = new StringDecoder("utf8");
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length <= ADB_STDERR_LIMIT) stderr += errText.write(chunk);
    });
    child.on("error", (error) => report({ ok: false, error, stderr: clipStderr(stderr) }));
    child.on("exit", (code, signal) =>
      report(
        code === 0
          ? { ok: true }
          : {
              ok: false,
              error: new Error(`adb start-server exited with ${code ?? `signal ${signal}`}`),
              stderr: clipStderr(stderr),
            },
      ),
    );
  }

  private assertEnabled(kind: DeviceCapability): void {
    // SUPPORT FIRST, then the flag. On a platform that cannot run this kind
    // of device, telling the operator to set DEVICE_ENABLED=true would be a
    // lie that sends them off to change a .env and restart for nothing.
    if (this.opts.capabilities && !this.opts.capabilities.has(kind)) {
      throw new Error(unsupportedKindMessage(kind, process.platform, this.opts.capabilities));
    }
    if (!this.opts.enabled) {
      throw new Error("device panel is disabled (set DEVICE_ENABLED=true)");
    }
    if ((kind === "physical" || kind === "emulator") && !this.opts.adbPath) {
      throw new Error(ANDROID_NOT_CONFIGURED_MESSAGE);
    }
  }

  // Ports another process knows are in use by this host's devices but this
  // manager has not (yet) been asked to run: on an agent host, which has no
  // database to seed `initialPorts` from, the primary names them in each spawn
  // request. Replaced wholesale on every call, so a port its device has since
  // stopped using is not held for the life of the process.
  private externallyReservedPorts = new Set<number>();

  /** Replaces the set of ports a fresh allocatePort() must skip. See
   * `externallyReservedPorts`. */
  setReservedPorts(ports: readonly number[]): void {
    this.externallyReservedPorts = new Set(ports);
  }

  private portOwner(port: number, id: string): Device | undefined {
    for (const device of this.devices.values()) {
      // A failed attach or incomplete teardown can still have a live scope.
      if (device.id !== id && device.port === port) return device;
    }
  }

  private assertPortAvailable(port: number, id: string): void {
    const owner = this.portOwner(port, id);
    if (owner) throw new Error(`port ${port} is held by device ${owner.id}`);
  }

  private allocatePort(id: string): number {
    for (let port = EMULATOR_PORT_BASE; port <= EMULATOR_PORT_MAX; port += 2) {
      if (
        !this.allocatedPorts.has(port) &&
        !this.externallyReservedPorts.has(port) &&
        !this.portOwner(port, id)
      ) {
        this.allocatedPorts.add(port);
        return port;
      }
    }
    throw new Error("no free emulator port in range");
  }

  private releasePort(port: number, id: string): void {
    if (this.portOwner(port, id)) return;
    // A concurrent reattach may still be verifying its persisted port.
    for (const [pendingId, pending] of this.pendingEmulators) {
      if (pendingId !== id && pending.port === port) return;
    }
    this.allocatedPorts.delete(port);
  }

  /** Marks a port in-use WITHOUT taking it from the round-robin scan —
   * used only by getOrCreate()'s reattach path, where the port comes from a
   * persisted DB column (a scope that survived a restart) rather than a
   * fresh allocatePort() call. Without this, a concurrent normal spawn()
   * could hand this same port to an unrelated new device while the
   * reattached one is still using it. */
  private reservePort(port: number): void {
    this.allocatedPorts.add(port);
  }

  get(id: string): Device | IosDevice | undefined {
    return this.devices.get(id) ?? this.iosDevices.get(id);
  }

  private readonly androidDrivers = new WeakMap<Device, AndroidDriver>();

  private androidDriver(device: Device): AndroidDriver {
    let driver = this.androidDrivers.get(device);
    if (!driver) {
      driver = new AndroidDriver(device, this.opts);
      this.androidDrivers.set(device, driver);
    }
    return driver;
  }

  /** The platform-neutral handle on a live device: what routes/device.ts and
   * routes/devices.ts talk to, so neither imports adb/scrcpy types. Two engines
   * sit behind it: an Android `Device` (adb/scrcpy, wrapped in `AndroidDriver`)
   * and an `IosDevice` (simctl + idb, whose driver is returned as is). The
   * row's `platform` picks the engine in `getOrCreate`; `get` and `getDriver`
   * look the id up in whichever registry holds it. */
  getDriver(id: string): DeviceDriver | undefined {
    const ios = this.iosDevices.get(id);
    if (ios) return ios.driver;
    const device = this.devices.get(id);
    return device ? this.androidDriver(device) : undefined;
  }

  /** `getOrCreate` that returns the driver (see `getDriver`). */
  async getOrCreateDriver(opts: DeviceSpawnOptions): Promise<DeviceDriver> {
    const device = await this.getOrCreate(opts);
    return device instanceof IosDevice ? device.driver : this.androidDriver(device);
  }

  list(): DeviceInfo[] {
    return [...this.devices.values(), ...this.iosDevices.values()].map((d) => d.toInfo());
  }

  /**
   * Same fire-and-forget shape as Android: startup runs in the background
   * and the outcome is read from `get(id).toInfo()`. A simulator that is still
   * Booted from before a Mullion or agent restart is reattached (the driver
   * boots only a Shutdown one) and gets a fresh companion; the driver, not this
   * method, tracks whether this process booted it.
   */
  private getOrCreateIos(opts: DeviceSpawnOptions): IosDevice {
    const physical = opts.kind === "physical";
    this.assertEnabled(physical ? "ios-physical" : "ios-simulator");
    const udid = opts.udid;
    if (!udid)
      throw new Error(
        `iOS device ${opts.id} has no ${physical ? "physical device" : "simulator"} UDID`,
      );
    const existing = this.iosDevices.get(opts.id);
    if (existing && existing.isAlive) return existing;

    const factory = physical
      ? this.opts.iosPhysicalEngineFactory
      : (this.opts.iosEngineFactory ??
        (this.opts.idbCompanionPath ? createIdbIosEngine(this.opts.idbCompanionPath) : undefined));
    if (!factory) {
      throw new Error(
        physical
          ? "Physical iPhones need DEVICE_IOS_WDA_XCTESTRUN (WebDriverAgent)"
          : "iOS Simulator devices need DEVICE_IDB_COMPANION_PATH (idb_companion)",
      );
    }
    // Stop any host processes left by a failed or exited driver. A simulator
    // driver shuts down only a simulator it booted.
    existing?.kill().catch(() => undefined);
    const device = new IosDevice(factory({ id: opts.id, udid, label: opts.label }));
    this.iosDevices.set(opts.id, device);
    device.start().catch((err) => {
      this.opts.onSpawnError?.(opts.id, err instanceof Error ? err : new Error(String(err)));
    });
    return device;
  }

  /** Idempotent, same shape as PtyManager.getOrCreate: creates only if
   * absent, fires off `spawn()`/`attach()` without awaiting it — callers
   * that need to know the outcome use `get(id)?.toInfo().status`/`.error`
   * to poll, or wait on the device WS route's own connect (which naturally
   * blocks until streaming or error). Async (unlike PtyManager's
   * synchronous version) ONLY for the isScopeAlive() pre-check below — both
   * current callers already run inside an async route handler.
   *
   * That pre-check exists because a scope for this id may have survived a
   * Mullion restart with no in-memory Device left to represent it. Spawning
   * anyway would collide with it (`systemd-run --collect -u <name>` refuses
   * a name that's still occupied) and fail with a cryptic exit code,
   * permanently wedging this device id until an operator manually stops the
   * leftover scope. When `opts.port` has a persisted value to reattach
   * with, this reattaches (`Device.attach()`) instead of spawning fresh —
   * see that method's own comment. When it doesn't (a row from before the
   * `port` column existed, or one whose Device never got past
   * touchDeviceMarker before a spawn() failure recorded no port), there is
   * nothing to reconstruct a serial from, so this still falls back to the
   * original clear-and-actionable error naming the manual `systemctl --user
   * stop` command.
   *
   * `kind: "physical"` branches off BEFORE any of the above: isScopeAlive()
   * asks whether a systemd scope exists for this id, and a physical device
   * never has one (Mullion never spawns it), so it would simply come back
   * "dead" and fall through to the allocatePort()/spawn() branch at the
   * bottom — trying to boot an emulator from a null avdName. There is
   * nothing to reattach to and nothing to reconcile against a systemd
   * listing; connectPhysical() is unconditionally the right (and only)
   * thing to do for every call with this kind. */
  async getOrCreate(opts: DeviceSpawnOptions & { platform?: "android" }): Promise<Device>;
  async getOrCreate(opts: DeviceSpawnOptions): Promise<Device | IosDevice>;
  async getOrCreate(opts: DeviceSpawnOptions): Promise<Device | IosDevice> {
    if (opts.platform === "ios") return this.getOrCreateIos(opts);
    this.assertEnabled(opts.kind === "physical" ? "physical" : "emulator");
    const existing = this.devices.get(opts.id);
    if (existing && existing.isAlive) return existing;

    if (opts.kind === "physical") {
      if (opts.serial === null) {
        throw new Error(`physical device ${opts.id} has no persisted adb address to connect to`);
      }
      const serial = opts.serial;
      // If `existing` above was present but !isAlive, this REPLACES it —
      // safe only because a non-alive Device has already released whatever
      // it held: an `error` one nulled its adb/scrcpy in connectPhysical()'s
      // own catch, an `exited` one went through kill()'s teardownProcess().
      // No separate "allow reconnect" re-entry path here the way the
      // emulator branch below has for a restart-surviving scope — nothing
      // to reconnect an old physical Device instance TO.
      const device = new Device(opts, this.opts, this.serverClient, this.releasePort.bind(this));
      this.devices.set(opts.id, device);
      // Fire-and-forget, same shape as spawn()/attach() below — a caller
      // polls get(id)?.toInfo().status/.error, or waits on the device WS
      // route's own connect.
      device.connectPhysical(serial).catch((err) => {
        this.opts.onSpawnError?.(opts.id, err instanceof Error ? err : new Error(String(err)));
      });
      return device;
    }

    const pending = this.pendingEmulators.get(opts.id);
    if (pending) return pending.result;

    // Reserve before probing the scope. Agent spawn requests replace the
    // external reservations and omit the requester's own port (#3200).
    // Keep this reservation if the scope or adb probe is inconclusive.
    if (opts.port !== null) this.reservePort(opts.port);
    const result = this.getOrCreateEmulator(opts).finally(() => {
      this.pendingEmulators.delete(opts.id);
    });
    this.pendingEmulators.set(opts.id, { port: opts.port, result });
    return result;
  }

  private async getOrCreateEmulator(opts: DeviceSpawnOptions): Promise<Device> {
    const scopeState = await this.scopeState(opts.id);
    if (scopeState === "unknown") {
      // Issue #1854 — could not confirm either way (the supervisor didn't answer, or
      // the scope isn't verifiably this instance's own). Spawning now would start a
      // second emulator over a possibly-live one; reporting "dead" would orphan it.
      throw new Error(
        `can't verify whether device ${opts.id}'s emulator scope is still running — retry, or ` +
          `stop it manually: ${manualStopHint(this.opts, opts.id)}`,
      );
    }
    if (scopeState === "alive") {
      if (opts.port === null) {
        throw new Error(
          `device ${opts.id} has a scope left running from before a restart, with no ` +
            `persisted port to reattach with — stop it manually: ${manualStopHint(this.opts, opts.id)}`,
        );
      }
      const port = opts.port;
      const serial = `emulator-${port}`;
      this.assertPortAvailable(port, opts.id);
      // Awaited (unlike attach()'s own connection work below, which is
      // fire-and-forget) so a CONFIRMED-gone emulator process rejects
      // getOrCreate() itself, synchronously, the same clear way the
      // no-persisted-port case above does — both current callers already
      // surface a getOrCreate() rejection to whoever's waiting (routes/
      // device.ts's attachSocketToDevice sends it down the WS before ever
      // subscribing to anything; routes/devices.ts's POST handler
      // badRequests with it). A fire-and-forget failure here would instead
      // leave a WS socket open with no video and no error — attach()
      // itself never produces an onExit() firing for this case (no
      // scrcpyClient is ever created), so nothing would ever tell the
      // client. If this call itself REJECTS (adb server unreachable, say)
      // that propagates too, WITHOUT stopping the scope — "unknown" must
      // never collapse to "dead" for a caller about to take a destructive
      // action, the same trust rule device-process.ts's own
      // DeviceScopeOwnershipListing documents.
      //
      // Every adb state counts as alive here (listAdbSerialStates, not
      // getDevices()): an emulator still coming up is listed `offline`, and
      // getDevices() would drop it and have this kill a booting emulator.
      // attach() then waits for it to reach `device` (#3737).
      //
      // One missing listing proves nothing after a restart (a just-launched
      // emulator, or a restarted adb server that has not rediscovered it).
      const list = () =>
        adbCall(this.opts.adbServerPort, () => listAdbSerialStates(this.serverClient));
      const deadline = Date.now() + REATTACH_LIST_TIMEOUT_MS;
      let liveStates = await list();
      while (!liveStates.has(serial) && Date.now() < deadline) {
        await sleepUnref(BOOT_POLL_INTERVAL_MS);
        liveStates = await list();
      }
      this.assertPortAvailable(port, opts.id);
      if (!liveStates.has(serial)) {
        // Confirmed gone, not just unreachable — safe, and necessary (so a
        // future spawn() for this id isn't wedged by the still-occupied
        // unit name), to fully tear down: nothing here is actually still
        // running. Nothing was ever reserved/constructed for this attempt,
        // so there's nothing else to release.
        await stopScopeAndForget(this.opts, opts.id).catch(() => {});
        // `port` may be reserved with nothing ever having called
        // reservePort() for THIS attempt — DeviceManagerOptions.initialPorts
        // pre-seeds it at construction from every persisted `active` row,
        // this device's included. Now confirmed gone, so it's genuinely
        // free; leaving it reserved would strand a pool slot for the rest of
        // this process's lifetime (releasePort() is a no-op if it was never
        // actually reserved).
        this.releasePort(port, opts.id);
        throw new Error(
          `device ${opts.id}'s emulator (${serial}) is no longer reachable over adb — the ` +
            `emulator process itself must have exited, not just Mullion`,
        );
      }

      const device = new Device(opts, this.opts, this.serverClient, this.releasePort.bind(this));
      this.devices.set(opts.id, device);
      this.reservePort(port);
      // Device.attach() rejects on failure (its own doc comment) — caught
      // here for the same reason spawn()'s own fire-and-forget call below
      // is: see DeviceManagerOptions.onSpawnError's own comment. Unlike the
      // liveness check just above, a failure past this point is a
      // connection failure against a CONFIRMED-alive emulator (see
      // attach()'s own comment on why that stays fire-and-forget rather
      // than blocking getOrCreate() on the full adb+scrcpy handshake).
      device.attach(port).catch((err) => {
        this.opts.onSpawnError?.(opts.id, err instanceof Error ? err : new Error(String(err)));
      });
      return device;
    }

    // isScopeAlive() above just confirmed NO scope survives for this id at
    // all — if opts.port is set, it's a persisted value from a device whose
    // scope died independently of Mullion (a host reboot, a crash) while its
    // DB row stayed `status: "active"`. initialPorts (see that field's own
    // comment) pre-seeded it into allocatedPorts at construction with
    // nothing else ever tied to release it; freeing it here, before
    // allocating fresh, keeps it from permanently stranding a pool slot for
    // the rest of this process's lifetime. No-op if it was never actually
    // reserved.
    if (opts.port !== null) {
      this.releasePort(opts.port, opts.id);
    }
    const port = this.allocatePort(opts.id);
    const device = new Device(opts, this.opts, this.serverClient, this.releasePort.bind(this));
    this.devices.set(opts.id, device);
    // Device.spawn() rejects on failure (its own doc comment) — caught here
    // so the fire-and-forget call above doesn't produce an unhandled
    // promise rejection. See DeviceManagerOptions.onSpawnError's own
    // comment on why this isn't the source of truth for the failure.
    device
      .spawn(port, () => this.assertPortAvailable(port, opts.id))
      .catch((err) => {
        this.opts.onSpawnError?.(opts.id, err instanceof Error ? err : new Error(String(err)));
      });
    return device;
  }

  /** Tears down the live device without removing it from the map — mirrors
   * PtyManager.kill(). Hermes review: the in-memory map being empty is NOT
   * the same as "nothing to stop" — a scope that survived a Mullion
   * restart has no in-memory `Device` to represent it (same case
   * `isScopeAlive()`/`getOrCreate()`'s pre-check exists for), and this
   * method used to silently no-op for exactly that id, leaving the row
   * flipped to "killed" while the real emulator (a KVM handle + several
   * GB) kept running with no API path left to ever stop it again — the
   * `getOrCreate()` collision-guard would throw on it forever. Falls back
   * to stopping by DERIVED unit name/marker directly (the same thing
   * `stopDeviceScope` already does when it can't confirm ownership any
   * other way — see its own doc comment), rather than requiring a live
   * `Device` instance to call `.kill()` through.
   *
   * `kind` is only consulted on THAT fallback path — a live in-memory
   * `Device` already knows its own kind (see teardownProcess()'s own
   * check) and this trusts it over whatever the caller passed. For
   * `kind: "physical"` with no in-memory Device, there is nothing to stop:
   * a physical device never gets a systemd scope in the first place (see
   * connectPhysical()'s own comment), so falling through to
   * stopDeviceScope()/removeDeviceMarker() would be resolving ownership
   * for a scope that could never have existed under this id. This also
   * deliberately never calls `wireless.disconnect()` — the adb server's
   * connection table is host-global state shared with the user's own adb
   * tooling outside this session, not Mullion's to tear down; a killed
   * physical row simply stops being tracked here while the phone stays
   * connected to the host's adb server (re-adding it later hits the
   * AlreadyConnectedError path connectPhysical() already treats as
   * success). */
  async kill(id: string, kind: DeviceKind, platform: DevicePlatform = "android"): Promise<void> {
    // An iOS device is stopped through its engine and NEVER through the scope
    // backend: it has no scope, and the fallback below would resolve a unit
    // name for an id that never had one. With nothing in memory there is
    // nothing to stop, and a simulator this process did not boot is not ours
    // to shut down.
    const ios = this.iosDevices.get(id);
    if (ios) {
      await ios.kill();
      return;
    }
    if (platform === "ios") return;
    const device = this.devices.get(id);
    if (device) {
      await device.kill();
      return;
    }
    if (kind === "physical") return;
    await stopScopeAndForget(this.opts, id);
  }

  /** kill() plus dropping this manager's own reference — the in-memory-map
   * half of PtyManager.terminate(); the DB row deletion is the route's own
   * job, same split routes/sessions.ts's killSession keeps today. */
  async terminate(
    id: string,
    kind: DeviceKind,
    platform: DevicePlatform = "android",
  ): Promise<void> {
    await this.kill(id, kind, platform);
    this.devices.delete(id);
    this.iosDevices.delete(id);
  }

  /** Server shutdown: lets go of every device without stopping an emulator or a
   * simulator, the same as PtyManager.killAll() leaving dtach masters running.
   * Host processes that are our children (idb_companion, xcodebuild, syslog)
   * are still stopped. */
  async detachAll(): Promise<void> {
    const detaching = Promise.allSettled([
      ...[...this.devices.values()].map((device) => device.detach()),
      ...[...this.iosDevices.values()].map((device) => device.kill(true)),
    ]);
    await withTimeout(detaching, DETACH_TIMEOUT_MS).catch(() => {});
  }

  /** Pairs with a device over adb wireless debugging (Android 11+'s
   * `adb pair <host:port> <code>`) — the one-time step that authorizes the
   * host's adb server to connect to this phone at all, ahead of an actual
   * `connect()` (which getOrCreate()'s `kind: "physical"` branch performs,
   * via connectPhysical()). Deliberately NOT tied to any `devices` row —
   * pairing writes a key into the adb SERVER's own keystore, which outlives
   * both this call and any particular device row (see the schema's own
   * comment on `devices.kind`), so there is nothing here for Mullion to
   * persist. `address`/`password` are validated by the route before this is
   * reached — see routes/devices.ts's own comment on why that validation is
   * an allowlist, not shell-style escaping (this never touches a shell). */
  async pair(address: string, password: string): Promise<void> {
    this.assertEnabled("physical");
    await adbCall(this.opts.adbServerPort, () =>
      this.serverClient.wireless.pair(address, password),
    );
  }

  /** Reconciliation liveness check for a device whose scope may have
   * survived a Mullion restart with no in-memory Device to represent it —
   * same role session-reconciler.ts's sweep plays for sessions. Unlike a
   * session's dtach master, an emulator's scrcpy connection itself can't be
   * "reattached" (scrcpy is stateless from the client's perspective) —
   * only the scope's liveness can be confirmed here. getOrCreate() is what
   * turns "alive" into an actual resumed stream, via Device.attach(). */
  async isScopeAlive(id: string): Promise<boolean> {
    return (await this.scopeState(id)) === "alive";
  }

  /** The scope's liveness with its trust rule intact: "unknown" (the backend could
   * not confirm either way) is NOT "dead" — a caller about to spawn a second
   * emulator over a possibly-live one must tell the two apart. */
  async scopeState(id: string): Promise<ScopeLiveness> {
    const states = await scopeFor(this.opts).isAliveBatch([id]);
    return states[id] ?? "unknown";
  }
}
