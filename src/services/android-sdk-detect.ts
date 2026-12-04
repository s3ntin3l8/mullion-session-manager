import { accessSync, constants as fsConstants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

/**
 * Android SDK auto-detection (DEVICE_ANDROID_AUTODETECT).
 *
 * Every Android DEVICE_* path defaults to "" ("not configured", #3436), and
 * only an ansible-provisioned host fills them in. A host where Android Studio
 * installed an SDK (a developer's Mac) would otherwise offer no Android at all.
 * At boot, with the device panel on and DEVICE_ADB_PATH empty, this looks for
 * an installed SDK and fills the EMPTY paths from it, writing them into
 * `app.config` — so every consumer (the device plugin, the AVD routes, the
 * storage report, the host capability probe) reads a detected value exactly
 * the way it reads a configured one. An explicit value is never overwritten.
 */

/** The config keys detection may fill, each relative to the SDK root ("" is
 * the root itself). Order is the order they are reported in. */
const SDK_PATHS = [
  ["DEVICE_ADB_PATH", path.join("platform-tools", "adb")],
  ["DEVICE_EMULATOR_PATH", path.join("emulator", "emulator")],
  ["DEVICE_AVDMANAGER_PATH", path.join("cmdline-tools", "latest", "bin", "avdmanager")],
  ["DEVICE_SDKMANAGER_PATH", path.join("cmdline-tools", "latest", "bin", "sdkmanager")],
  ["DEVICE_ANDROID_SDK_ROOT", ""],
] as const;

export type AndroidSdkConfigKey = (typeof SDK_PATHS)[number][0];

export type AndroidSdkConfig = Record<AndroidSdkConfigKey, string>;

/** One place detection looked: `label` is how the operator would name it
 * (`ANDROID_HOME`, `~/Library/Android/sdk`), `dir` the absolute path. */
export interface AndroidSdkCandidate {
  label: string;
  dir: string;
}

export interface AndroidSdkDetection {
  /** Where detection looked, in order. Empty when it did not run. */
  searched: AndroidSdkCandidate[];
  /** The SDK root that won, or null when none had an executable adb. */
  root: string | null;
  /** The config keys this filled from `root` (an explicit value is never one). */
  filled: AndroidSdkConfigKey[];
}

export interface AndroidSdkDetectInputs {
  platform: NodeJS.Platform;
  homeDir: string;
  /** The ANDROID_HOME / ANDROID_SDK_ROOT values (from app.config); "" = unset. */
  androidHome: string;
  androidSdkRoot: string;
  /** An explicit DEVICE_ANDROID_SDK_ROOT ("" = unset). When set it is the ONLY
   * candidate: the tools must come from the SDK the operator named, never
   * from a second SDK found elsewhere. */
  configuredSdkRoot?: string;
}

/** Where to look, in order: an explicit DEVICE_ANDROID_SDK_ROOT alone when
 * set; otherwise the SDK's own variables first, then the default install
 * location Android Studio uses on this platform. The first with an adb wins,
 * even if a later one has more of the SDK (an ANDROID_HOME that holds only
 * platform-tools fills adb alone). None on Windows,
 * where the device panel does not run Android at all. Duplicates (ANDROID_HOME
 * pointing at the default location) are listed once. */
export function androidSdkCandidates(inputs: AndroidSdkDetectInputs): AndroidSdkCandidate[] {
  if (inputs.platform === "win32") return [];
  const configured = inputs.configuredSdkRoot?.trim() ?? "";
  if (configured !== "")
    return [{ label: "DEVICE_ANDROID_SDK_ROOT", dir: path.resolve(configured) }];
  const candidates: AndroidSdkCandidate[] = [];
  const add = (label: string, dir: string) => {
    const trimmed = dir.trim();
    if (trimmed === "") return;
    const resolved = path.resolve(trimmed);
    if (!candidates.some((c) => c.dir === resolved)) candidates.push({ label, dir: resolved });
  };
  add("ANDROID_HOME", inputs.androidHome);
  add("ANDROID_SDK_ROOT", inputs.androidSdkRoot);
  if (inputs.platform === "darwin") {
    add("~/Library/Android/sdk", path.join(inputs.homeDir, "Library", "Android", "sdk"));
  } else if (inputs.platform === "linux") {
    add("~/Android/Sdk", path.join(inputs.homeDir, "Android", "Sdk"));
  }
  return candidates;
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function exists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the first candidate SDK with an executable `platform-tools/adb` and
 * fills every EMPTY key of `config` whose path exists under it, in place.
 * A non-empty value (after trimming) is the operator's and is left alone.
 */
export function detectAndroidSdk(
  config: AndroidSdkConfig,
  inputs: AndroidSdkDetectInputs,
): AndroidSdkDetection {
  const searched = androidSdkCandidates({
    ...inputs,
    configuredSdkRoot: inputs.configuredSdkRoot ?? config.DEVICE_ANDROID_SDK_ROOT,
  });
  const winner = searched.find((c) => isExecutableFile(path.join(c.dir, "platform-tools", "adb")));
  if (!winner) return { searched, root: null, filled: [] };
  const filled: AndroidSdkConfigKey[] = [];
  for (const [key, rel] of SDK_PATHS) {
    if (config[key].trim() !== "") continue;
    const target = rel === "" ? winner.dir : path.join(winner.dir, rel);
    // A binary must be runnable, not merely present: a non-executable one
    // recorded here would only fail later, at spawn. The root just has to exist.
    if (rel === "" ? !exists(target) : !isExecutableFile(target)) continue;
    config[key] = target;
    filled.push(key);
  }
  return { searched, root: winner.dir, filled };
}

/** What `app.androidSdkDetection` holds when detection did not run (the panel
 * is off, DEVICE_ADB_PATH is set, or DEVICE_ANDROID_AUTODETECT=false). */
export const ANDROID_SDK_DETECTION_SKIPPED: AndroidSdkDetection = Object.freeze({
  searched: [],
  root: null,
  filled: [],
}) as AndroidSdkDetection;

/**
 * Runs detection once, at boot, when it applies, logs what it found, and
 * returns the result for `app.androidSdkDetection`. Called from the device
 * plugin before it reads any DEVICE_* path.
 */
export function applyAndroidSdkDetection(
  app: FastifyInstance,
  inputs: Partial<AndroidSdkDetectInputs> = {},
): AndroidSdkDetection {
  const config = app.config;
  if (
    !config.DEVICE_ENABLED ||
    !config.DEVICE_ANDROID_AUTODETECT ||
    config.DEVICE_ADB_PATH.trim() !== ""
  ) {
    return ANDROID_SDK_DETECTION_SKIPPED;
  }
  const detection = detectAndroidSdk(config, {
    platform: inputs.platform ?? process.platform,
    homeDir: inputs.homeDir ?? os.homedir(),
    androidHome: inputs.androidHome ?? config.ANDROID_HOME,
    androidSdkRoot: inputs.androidSdkRoot ?? config.ANDROID_SDK_ROOT,
  });
  if (detection.root) {
    app.log.info(
      { root: detection.root, filled: detection.filled },
      `[device] android sdk detected at ${detection.root}`,
    );
  } else if (detection.searched.length > 0) {
    app.log.info(
      { searched: detection.searched.map((c) => c.dir) },
      "[device] no android sdk found — Android devices are not configured",
    );
  }
  return detection;
}

/**
 * The "Android is not configured" reason, saying where detection looked when
 * it ran and found nothing, e.g. "Android devices are not configured — no
 * Android SDK found in ANDROID_HOME or ~/Library/Android/sdk; set
 * DEVICE_ADB_PATH." Null when detection did not run or found an SDK, so a
 * caller falls back to its own wording.
 */
export function androidSdkNotFoundReason(detection: AndroidSdkDetection): string | null {
  if (detection.root !== null || detection.searched.length === 0) return null;
  const labels = detection.searched.map((c) => c.label);
  const where =
    labels.length === 1
      ? labels[0]
      : `${labels.slice(0, -1).join(", ")} or ${labels[labels.length - 1]}`;
  return `Android devices are not configured — no Android SDK found in ${where}; set DEVICE_ADB_PATH.`;
}
