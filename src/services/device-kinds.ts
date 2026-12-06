import type { FastifyInstance } from "fastify";
import { access, constants as fsConstants, stat } from "node:fs/promises";
import type { DeviceKind, DevicePlatform } from "./device-drivers/types.js";
import type { DeviceUnavailable } from "../shared/types.js";
import {
  ANDROID_NOT_CONFIGURED_MESSAGE,
  isDeviceKindSupported,
  unsupportedKindMessage,
} from "./device-manager.js";
import { listUsbDevices } from "./device-drivers/usbmux.js";
import { getCachedCapabilities } from "./host-capabilities.js";
import { ANDROID_SDK_DETECTION_SKIPPED, androidSdkNotFoundReason } from "./android-sdk-detect.js";

/** The two kinds a device can be — an emulator or a physical device. The
 * guard every device route and every device wire shape uses, so "emulator" /
 * "physical" is spelled in one place. */
export function isDeviceKind(value: unknown): value is DeviceKind {
  return value === "emulator" || value === "physical";
}

/** The device kinds this host can run right now: what `features.deviceKinds`
 * reports for the primary's own host, and what a primary reads before it places
 * a device here. Empty when the panel is off. */
export function localDeviceKinds(app: FastifyInstance): DeviceKind[] {
  if (!app.devicePanelEnabled) return [];
  return app.deviceKinds.filter((kind) => kind !== "emulator" || app.deviceEmulatorEnabled);
}

/** Whether this host can add/start a physical (adb) device: the panel is on AND
 * Android is configured (an empty DEVICE_ADB_PATH is an iOS-only host, #3436). */
export function physicalDeviceEnabled(app: FastifyInstance): boolean {
  return app.devicePanelEnabled && app.deviceKinds.includes("physical");
}

/** Why Android is not configured here: where the boot-time SDK detection
 * looked, when it ran and found nothing, else the plain "set DEVICE_ADB_PATH".
 * The one wording every Android "not configured" reason uses. */
export function androidNotConfiguredMessage(app: FastifyInstance): string {
  // A hand-built app (a unit test) may carry no detection result at all.
  const detection = app.androidSdkDetection ?? ANDROID_SDK_DETECTION_SKIPPED;
  return androidSdkNotFoundReason(detection) ?? ANDROID_NOT_CONFIGURED_MESSAGE;
}

/** Why {@link physicalDeviceEnabled} is false. */
export function physicalDeviceUnavailableMessage(app: FastifyInstance): string {
  return app.devicePanelEnabled
    ? androidNotConfiguredMessage(app)
    : app.devicePanelUnavailableMessage;
}

/** Why this host cannot run an iOS Simulator, each naming the setting that
 * fixes it (#3510). Shown in Settings → Devices under the host's name. */
export const IOS_DISABLED_REASON = "iOS Simulator is off — set DEVICE_IOS_ENABLED=true.";
export const IOS_XCODE_REASON =
  "Xcode is not ready — install it, select it with xcode-select, finish its first launch and add an iOS runtime.";
export const IOS_COMPANION_UNSET_REASON =
  "idb_companion is not configured — set DEVICE_IDB_COMPANION_PATH to its path.";
export const IOS_COMPANION_NOT_EXECUTABLE_REASON =
  "idb_companion at DEVICE_IDB_COMPANION_PATH is missing or not executable.";

/** The platform cannot run iOS at all (not macOS): unavailable, with no reason to show. */
const IOS_UNSUPPORTED = Symbol("ios-unsupported");

/**
 * Why this host cannot run an iOS Simulator device right now, or null when it
 * can (#1943, #3510). All four must hold: the operator turned it on
 * (`DEVICE_IOS_ENABLED`), Xcode's simulator toolchain works here (the `xcode`
 * placement capability, reused rather than a new capability) and
 * `DEVICE_IDB_COMPANION_PATH` is an executable file — on a platform that
 * supports `ios-simulator` (macOS) at all. Off macOS the answer is
 * {@link IOS_UNSUPPORTED}: iOS is not a thing there, so there is nothing to fix.
 * Does not check the device panel; {@link localDeviceSupport} does.
 */
async function iosSimulatorUnavailableReason(
  app: FastifyInstance,
): Promise<string | typeof IOS_UNSUPPORTED | null> {
  // The demo instance has no Xcode; it reports iOS so its fixtures can be seen.
  if (app.config.MULLION_DEMO) return null;
  if (!isDeviceKindSupported("ios-simulator")) return IOS_UNSUPPORTED;
  if (!app.config.DEVICE_IOS_ENABLED) return IOS_DISABLED_REASON;
  if (!(await getCachedCapabilities(app)).includes("xcode")) return IOS_XCODE_REASON;
  const companion = app.config.DEVICE_IDB_COMPANION_PATH;
  if (!companion) return IOS_COMPANION_UNSET_REASON;
  try {
    if (!(await stat(companion)).isFile()) return IOS_COMPANION_NOT_EXECUTABLE_REASON;
    await access(companion, fsConstants.X_OK);
    return null;
  } catch {
    return IOS_COMPANION_NOT_EXECUTABLE_REASON;
  }
}

/** Whether this host can run an iOS Simulator device right now: see
 * {@link iosSimulatorUnavailableReason}, the one place the conditions live. */
export async function iosSimulatorAvailable(app: FastifyInstance): Promise<boolean> {
  return (await iosSimulatorUnavailableReason(app)) === null;
}

export const IOS_WDA_UNSET_REASON =
  "WebDriverAgent is not configured — set DEVICE_IOS_WDA_XCTESTRUN to its .xctestrun file.";
export const IOS_PHYSICAL_VIDEO_UNAVAILABLE = "Live video is unavailable for physical iPhones.";
const IOS_WDA_FILE_REASON = "DEVICE_IOS_WDA_XCTESTRUN must name an existing .xctestrun file.";
const IOS_USBMUX_REASON = "Cannot reach usbmuxd on this host.";

const USBMUX_PROBE_TTL_MS = 10_000;
const usbmuxProbes = new WeakMap<object, { reachable: Promise<boolean>; expiresAt: number }>();

/** Share one probe across concurrent requests. Discovery still reads the live USB list. */
function usbmuxReachable(app: FastifyInstance): Promise<boolean> {
  // Fastify's route plugins share the server even when their instances differ.
  const key = app.server;
  const cached = usbmuxProbes.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.reachable;
  const probe = {
    expiresAt: Infinity,
    reachable: listUsbDevices()
      .then(
        () => true,
        () => false,
      )
      .finally(() => {
        probe.expiresAt = Date.now() + USBMUX_PROBE_TTL_MS;
      }),
  };
  usbmuxProbes.set(key, probe);
  return probe.reachable;
}

export async function iosPhysicalUnavailableReason(app: FastifyInstance): Promise<string | null> {
  if (app.config.MULLION_DEMO) return "Physical iPhones are unavailable in the demo.";
  if (!isDeviceKindSupported("ios-physical"))
    return unsupportedKindMessage("ios-physical", process.platform);
  if (!app.devicePanelEnabled) return app.devicePanelUnavailableMessage;
  if (!app.config.DEVICE_IOS_ENABLED) {
    return "Physical iPhone support is off — set DEVICE_IOS_ENABLED=true.";
  }
  if (!(await getCachedCapabilities(app)).includes("xcode")) return IOS_XCODE_REASON;
  const xctestrun = app.config.DEVICE_IOS_WDA_XCTESTRUN.trim();
  if (!xctestrun) return IOS_WDA_UNSET_REASON;
  if (!(await stat(xctestrun).catch(() => undefined))?.isFile()) return IOS_WDA_FILE_REASON;
  return (await usbmuxReachable(app)) ? null : IOS_USBMUX_REASON;
}

export async function iosPhysicalAvailable(app: FastifyInstance): Promise<boolean> {
  return (await iosPhysicalUnavailableReason(app)) === null;
}

/** Why a host that pairs phones cannot run an emulator: the panel's one
 * emulator setting left unset. Names the setting, as the iOS reasons do. */
export const ANDROID_EMULATOR_NOT_CONFIGURED_REASON =
  "Android emulators are not configured — set DEVICE_EMULATOR_PATH to the Android SDK's emulator binary.";

const PLATFORM_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  win32: "Windows",
  darwin: "macOS",
  linux: "Linux",
};

/** The Android half of {@link DeviceUnavailable}. */
export type AndroidUnavailable = Pick<
  DeviceUnavailable,
  "android" | "androidShort" | "androidEmulator"
>;

/**
 * Why this host offers no Android device, or only paired phones and no
 * emulator; `{}` when it offers both. The first match wins:
 *
 * 1. the platform cannot run any Android kind (Windows, from
 *    DEVICE_PLATFORM_CAPABILITIES) — sent even with the panel off, since
 *    turning it on would not help;
 * 2. the device panel is off (DEVICE_ENABLED);
 * 3. Android is not configured (an empty DEVICE_ADB_PATH, #3436);
 * 4. phones pair but emulators cannot run: the platform has no emulator
 *    support, or DEVICE_EMULATOR_PATH is empty (`androidEmulator`).
 *
 * The one place these reasons are built, so a change to one (say, a hint
 * about where an installed SDK was found) lands in every surface. Nothing on
 * the demo instance, whose Android kinds are fixtures.
 */
export function androidUnavailableReason(app: FastifyInstance): AndroidUnavailable {
  if (app.config.MULLION_DEMO) return {};
  if (!isDeviceKindSupported("physical") && !isDeviceKindSupported("emulator")) {
    const name = PLATFORM_NAMES[process.platform] ?? process.platform;
    return {
      android: `Android devices are not supported on ${name} hosts yet.`,
      androidShort: `not supported on ${name}`,
    };
  }
  if (!app.devicePanelEnabled) {
    return { android: app.devicePanelUnavailableMessage, androidShort: "device panel off" };
  }
  if (!app.deviceKinds.includes("physical")) {
    return { android: androidNotConfiguredMessage(app), androidShort: "Android not set up" };
  }
  // Panel off and Android unconfigured are handled above, so what is left is a
  // platform without emulator support (deviceKinds then lacks "emulator").
  if (!app.deviceKinds.includes("emulator")) {
    return { androidEmulator: app.deviceEmulatorUnavailableMessage };
  }
  if (app.config.DEVICE_EMULATOR_PATH.trim() === "") {
    return { androidEmulator: ANDROID_EMULATOR_NOT_CONFIGURED_REASON };
  }
  return {};
}

/** The device platforms this host can run right now: Android when any Android
 * kind is available, iOS when either iOS kind is available. Empty when the panel is off. */
export async function localDevicePlatforms(app: FastifyInstance): Promise<DevicePlatform[]> {
  if (!app.devicePanelEnabled) return [];
  const platforms: DevicePlatform[] = [];
  if (localDeviceKinds(app).length > 0) platforms.push("android");
  if ((await iosSimulatorAvailable(app)) || (await iosPhysicalAvailable(app)))
    platforms.push("ios");
  return platforms;
}

/** `{ unavailable }` to spread into a kinds answer, or nothing when there is no
 * reason: the key is omitted rather than sent empty. */
export function withUnavailable(unavailable: DeviceUnavailable | undefined): {
  unavailable?: DeviceUnavailable;
} {
  return unavailable && Object.keys(unavailable).length > 0 ? { unavailable } : {};
}

/** What this host can run, and why it does not offer a platform it could
 * (#3510): iOS on a macOS host, and Android anywhere
 * ({@link androidUnavailableReason}). One derivation feeds both `platforms` and
 * `unavailable`, so each iOS kind is probed once per answer. No simulator
 * reason is given when it is available or on a platform that cannot run iOS. The
 * platform is checked before the panel, so a Linux host with the panel off
 * reports no iOS reason — nor on the demo instance. */
export interface LocalDeviceSupport {
  deviceKinds: DeviceKind[];
  platforms: DevicePlatform[];
  /** Absent when the only iOS kind offered is the simulator. */
  iosKinds?: DeviceKind[];
  unavailable?: DeviceUnavailable;
  /** This host can pair a phone by QR code (#3745): it pairs physical phones
   * and its mDNS scanner runs. Absent otherwise, and from an agent that
   * predates QR pairing, which a primary reads as "cannot". */
  qrPairing?: true;
}

/** Whether this host can run a QR pairing session (#3745): the device panel is
 * on, it pairs physical phones, and the mDNS scanner that sees the scanning
 * phone was started at boot. */
export function localQrPairingAvailable(app: FastifyInstance): boolean {
  return (
    app.devicePanelEnabled &&
    app.bootDeviceDiscoveryEnabled &&
    localDeviceKinds(app).includes("physical")
  );
}

export async function localDeviceSupport(app: FastifyInstance): Promise<LocalDeviceSupport> {
  const deviceKinds = localDeviceKinds(app);
  const android = androidUnavailableReason(app);
  if (!app.devicePanelEnabled) {
    // The panel is the setting to change, and no probe runs while it is off.
    const iosPossible = !app.config.MULLION_DEMO && isDeviceKindSupported("ios-simulator");
    return {
      deviceKinds,
      platforms: [],
      ...withUnavailable({
        ...(iosPossible ? { ios: app.devicePanelUnavailableMessage } : {}),
        ...android,
      }),
    };
  }
  const [reason, physical] = await Promise.all([
    iosSimulatorUnavailableReason(app),
    iosPhysicalAvailable(app),
  ]);
  const platforms: DevicePlatform[] = [];
  if (deviceKinds.length > 0) platforms.push("android");
  if (reason === null || physical) platforms.push("ios");
  const iosKinds: DeviceKind[] = reason === null ? ["emulator", "physical"] : ["physical"];
  return {
    deviceKinds,
    platforms,
    ...(physical ? { iosKinds } : {}),
    ...withUnavailable({ ...(typeof reason === "string" ? { ios: reason } : {}), ...android }),
    ...(localQrPairingAvailable(app) ? { qrPairing: true as const } : {}),
  };
}
