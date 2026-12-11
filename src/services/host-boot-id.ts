import { readFileSync } from "node:fs";

/**
 * An identifier of the host's current boot — constant for the life of one boot,
 * different after the next. A session's persisted state records it, so a
 * session whose process is gone can be told apart as "the host rebooted under
 * it" (worth offering a restore) from "the program exited on its own".
 *
 * Linux only (`/proc/sys/kernel/random/boot_id`). `null` anywhere it cannot be
 * read — a caller must treat `null` as "unknown, do not claim a reboot", never
 * as a boot of its own.
 *
 * Not to be confused with `PtyManager.bootId`, which is a per-PROCESS id for
 * the event-cursor protocol and changes on every Mullion restart.
 */
export const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

let cached: string | null | undefined;

export function readHostBootId(): string | null {
  if (cached !== undefined) return cached;
  try {
    const value = readFileSync(BOOT_ID_PATH, "utf8").trim();
    cached = value.length > 0 ? value : null;
  } catch {
    cached = null;
  }
  return cached;
}

/** Test seam: drop the cached value, or pin one. */
export function resetHostBootIdForTest(value?: string | null): void {
  cached = value;
}
