import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * An identifier of the host's current boot — constant for the life of one boot,
 * different after the next. A session's persisted state records it, so a
 * session whose process is gone can be told apart as "the host rebooted under
 * it" (worth offering a restore) from "the program exited on its own".
 *
 * Linux reads `/proc/sys/kernel/random/boot_id`; macOS asks for
 * `kern.bootsessionuuid` (not `kern.boottime`, which moves when the clock is
 * adjusted). `null` on any other platform and on any error — a caller must treat
 * `null` as "unknown, do not claim a reboot", never as a boot of its own.
 *
 * Not to be confused with `PtyManager.bootId`, which is a per-PROCESS id for
 * the event-cursor protocol and changes on every Mullion restart.
 */
export const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

const SYSCTL_PATH = "/usr/sbin/sysctl";
const SYSCTL_TIMEOUT_MS = 2000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the read depends on, injectable so a test can be any platform. */
export interface HostBootIdProbe {
  platform: NodeJS.Platform;
  run: (file: string, args: string[], timeoutMs: number) => string;
}

const hostProbe: HostBootIdProbe = {
  platform: process.platform,
  run: (file, args, timeoutMs) =>
    execFileSync(file, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
    }),
};

let cached: string | null | undefined;

function read({ platform, run }: HostBootIdProbe): string | null {
  if (platform === "linux") return readFileSync(BOOT_ID_PATH, "utf8").trim() || null;
  if (platform === "darwin") {
    const value = run(SYSCTL_PATH, ["-n", "kern.bootsessionuuid"], SYSCTL_TIMEOUT_MS).trim();
    return UUID.test(value) ? value : null;
  }
  return null;
}

export function readHostBootId(probe: HostBootIdProbe = hostProbe): string | null {
  if (cached !== undefined) return cached;
  try {
    cached = read(probe);
  } catch {
    cached = null;
  }
  return cached;
}

/** Test seam: drop the cached value, or pin one. */
export function resetHostBootIdForTest(value?: string | null): void {
  cached = value;
}
