import { LOCAL_HOST_ID } from "../../src/shared/constants.js";
import type { PlacementCapability, PlacementPlatform } from "../../src/shared/constants.js";

export const PLATFORM_LABELS: Record<PlacementPlatform, string> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};

export const CAPABILITY_LABELS: Record<PlacementCapability, string> = {
  xcode: "Needs Xcode (iOS Simulator)",
  "android-emulator": "Needs an Android emulator",
};

/**
 * Why pre-provisioning will never clone onto `host`, from settings alone, or
 * null. Mirrors the setting-driven skips of `preProvisionTargets`
 * (src/services/pre-provision.ts). Left out: temporary states (offline, no
 * projects roots reported yet), and what only the server knows for sure (the
 * required capabilities, and a platform the host has not reported).
 */
export function preProvisionSkipReason(
  host: { id: string; role?: string; drained?: boolean; platform?: string | null },
  flags: { allowBurst: boolean; hosts: string[]; platforms: PlacementPlatform[] },
): string | null {
  if (host.drained) return "it is parked";
  if (flags.hosts.length > 0 && !flags.hosts.includes(host.id)) {
    return "it is not one of the allowed hosts";
  }
  if (host.role === "burst" && !flags.allowBurst && !flags.hosts.includes(host.id)) {
    return 'it is a burst host; turn on "Allow burst hosts"';
  }
  if (host.platform && flags.platforms.length > 0) {
    if (!(flags.platforms as string[]).includes(host.platform)) {
      return "its platform is not allowed";
    }
  }
  return null;
}

/** Whether two project-id selections hold the same ids (order and null/empty aside). */
export function sameIds(a: number[], b: number[] | null | undefined): boolean {
  const other = b ?? [];
  return a.length === other.length && a.every((id) => other.includes(id));
}

/** The non-empty, trimmed entries of an editable per-host path map. */
export function normalizeHostPaths(paths: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [hostKey, value] of Object.entries(paths)) {
    const trimmed = value.trim();
    if (trimmed !== "") out[hostKey] = trimmed;
  }
  return out;
}

export function sameHostPaths(a: Record<string, string>, b: Record<string, string>): boolean {
  const ak = Object.keys(a);
  return ak.length === Object.keys(b).length && ak.every((k) => a[k] === b[k]);
}

// Issue #2901 — the Display name becomes the last segment of the path the
// modal fills in: the trimmed name with every whitespace run collapsed into a
// single dash, and the path separators dropped so a name can never escape the
// base folder it is appended to ("my project" → "my-project", "a/b" → "ab").
// An empty result (a blank name, or one made only of separators) means "no
// segment" — the path falls back to the base folder alone.
export function slugifyProjectName(raw: string): string {
  return raw.trim().replace(/\s+/g, "-").replace(/[/\\]/g, "");
}

export const trailingSegment = (p: string) =>
  p
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || "my-project";

const bareFolder = (v: string) => v.trim().replace(/\/+$/, "");

/**
 * Is the path in the create-project dialog one the Display name generated
 * (`<base>/<slug>`) rather than one the user chose? Only then does adding the
 * project create the folder. `userOwned` is true when the path cannot be the
 * name's work: an edit or a hand-typed / browsed path. A remote host is never
 * name-made either: the autofill base is this machine's. The base is compared
 * without its trailing slash, because the autofill writes from a slash-stripped
 * base, so the bare base folder stays the untouched default.
 */
export function fromName(path: string, basePath: string, userOwned: boolean, hostId: string) {
  return !userOwned && hostId === LOCAL_HOST_ID && bareFolder(path) !== bareFolder(basePath);
}
