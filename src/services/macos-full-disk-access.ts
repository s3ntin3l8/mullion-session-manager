import fs from "node:fs";

// Issue #3959: whether THIS process holds macOS Full Disk Access. Only the
// running server can know: macOS judges a probe run by the CLI or the desktop
// app as that program, not as the server.

export type FullDiskAccess = "granted" | "denied" | "unknown";

/** Readable only with Full Disk Access. Opened, never read. */
export const TCC_DB_PATH = "/Library/Application Support/com.apple.TCC/TCC.db";
export const FULL_DISK_ACCESS_CACHE_MS = 30_000;

export interface FullDiskAccessDeps {
  platform?: NodeJS.Platform;
  open?: (file: string, flags: "r") => number;
  close?: (fd: number) => void;
  now?: () => number;
}

/** A probe with its own cache; it answers undefined off macOS and never throws. */
export function createFullDiskAccessProbe(
  deps: FullDiskAccessDeps = {},
): () => FullDiskAccess | undefined {
  const platform = deps.platform ?? process.platform;
  const open = deps.open ?? ((file, flags) => fs.openSync(file, flags));
  const close = deps.close ?? ((fd) => fs.closeSync(fd));
  const now = deps.now ?? Date.now;
  let cached: { at: number; value: FullDiskAccess } | null = null;

  const probe = (): FullDiskAccess => {
    let fd: number;
    try {
      fd = open(TCC_DB_PATH, "r");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return code === "EPERM" || code === "EACCES" ? "denied" : "unknown";
    }
    try {
      close(fd);
    } catch {
      // The open already answered the question.
    }
    return "granted";
  };

  return () => {
    if (platform !== "darwin") return undefined;
    const at = now();
    // A clock stepped backwards must not pin an old answer.
    if (!cached || at < cached.at || at - cached.at >= FULL_DISK_ACCESS_CACHE_MS) {
      cached = { at, value: probe() };
    }
    return cached.value;
  };
}

export const macosFullDiskAccess = createFullDiskAccessProbe();
