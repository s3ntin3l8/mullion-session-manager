import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { toolNodePath } from "../services/agent-exe.js";
import { defaultServiceName, type InstallJson } from "./layout.js";

// Issue #3913 — an install self-updated from a release older than 0.3.75 has no
// $MULLION_HOME/install.json (the old scripts/self-update.sh never wrote it),
// so the desktop tray cannot find `mullion-host`. The agent process is the only
// code guaranteed to run on such a host, so it recreates the file at startup.

/** The slice of a Fastify logger this module needs. */
export interface InstallJsonLog {
  warn(obj: object, msg: string): void;
}

export interface EnsureInstallJsonOptions {
  /** `MULLION_HOME`; empty or undefined means a dev checkout — nothing to do. */
  home: string | undefined;
  role: string;
  log: InstallJsonLog;
  platform?: NodeJS.Platform;
}

export type EnsureInstallJsonResult = "written" | "repaired" | "exists" | "skipped" | "failed";

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

/** The release `current` points at, or null when it is not a symlink/junction. */
async function currentRelease(currentLink: string): Promise<string | null> {
  let target: string;
  try {
    target = await fs.readlink(currentLink);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EINVAL") return null;
    throw err;
  }
  // A Windows junction reads back as `C:\...\releases\0.3.75`, possibly with a
  // `\\?\` prefix: split on either separator.
  return (
    target
      .split(/[\\/]+/)
      .filter(Boolean)
      .pop() ?? null
  );
}

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length >= 2 && v.every((x) => typeof x === "string" && x.trim() !== "");
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/**
 * Fills in what an older release's install.json lacks and refreshes a stale
 * `version`, touching nothing else (unknown keys, `macosAppWrapper`, order).
 * Returns the repaired object, or null when nothing needs to change.
 */
async function repairInfo(
  info: Record<string, unknown>,
  opts: { home: string; role: string; platform: NodeJS.Platform; release: string | null },
): Promise<Record<string, unknown> | null> {
  const next = { ...info };
  let changed = false;
  if (!isStringArray(info.hostCli)) {
    const node =
      isNonEmptyString(info.node) && (await isFile(info.node)) ? info.node : toolNodePath();
    // Base on the verified MULLION_HOME, and join in its own separator style:
    // the installer writes `C:/Users/...` (cygpath -m), a backslashed home
    // stays backslashed, a POSIX home stays POSIX.
    const base = opts.home;
    const p = base.includes("\\") ? path.win32 : path.posix;
    next.hostCli = [node, p.join(base, "current", "dist", "cli", "host.mjs")];
    changed = true;
  }
  if (!isNonEmptyString(info.service)) {
    const role = info.role === "agent" || info.role === "primary" ? info.role : opts.role;
    next.service = isNonEmptyString(info.taskName)
      ? info.taskName
      : defaultServiceName(role === "agent" ? "agent" : "primary", opts.platform);
    changed = true;
  }
  if (opts.release !== null && info.version !== opts.release) {
    next.version = opts.release;
    changed = true;
  }
  return changed ? next : null;
}

/**
 * Creates `<home>/install.json` when it is absent (not on Windows, where the
 * installer always writes it), and repairs an existing well-formed one that is
 * incomplete or stale (#3926). A malformed file is left in place with one
 * warning. Never throws: a failure is logged once and startup goes on.
 */
export async function ensureInstallJson(
  opts: EnsureInstallJsonOptions,
): Promise<EnsureInstallJsonResult> {
  const platform = opts.platform ?? process.platform;
  const home = (opts.home ?? "").trim();
  if (home === "") return "skipped";
  const file = path.join(home, "install.json");
  try {
    const currentLink = path.join(home, "current");
    if (!(await pathExists(currentLink))) return "skipped";
    const release = await currentRelease(currentLink);

    if (await pathExists(file)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await fs.readFile(file, "utf8"));
      } catch {
        parsed = undefined;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        opts.log.warn({ path: file }, "install.json is not valid JSON; leaving it untouched");
        return "exists";
      }
      const next = await repairInfo(parsed as Record<string, unknown>, {
        home,
        role: opts.role,
        platform,
        release,
      });
      if (next === null) return "exists";
      await writeAtomic(file, next, platform);
      return "repaired";
    }

    // Windows installs always have the file (deploy/windows/mullion-install.ps1);
    // and only a symlink names a release to record.
    if (platform !== "darwin" && platform !== "linux") return "skipped";
    if (release === null) return "skipped";
    const role = opts.role === "agent" ? "agent" : "primary";
    const node = toolNodePath();
    const info: InstallJson = {
      role,
      home,
      envFile: path.join(home, ".env"),
      logFile: path.join(home, "logs", "mullion.log"),
      service: defaultServiceName(role, platform),
      node,
      hostCli: [node, path.join(home, "current", "dist", "cli", "host.mjs")],
      version: release,
    };
    // A temp name self-update.sh's `install.json.tmp` cannot collide with.
    const tmp = `${file}.${process.pid}.repair.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(info, null, 2) + "\n", { mode: 0o644 });
      await fs.chmod(tmp, 0o644);
      // link() fails with EEXIST instead of replacing: if self-update.sh wrote
      // install.json since the check above, theirs wins.
      try {
        await fs.link(tmp, file);
      } catch (err) {
        // No hard links here (exFAT, CIFS, some FUSE): COPYFILE_EXCL still
        // refuses to clobber an existing file.
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") throw err;
        await fs.copyFile(tmp, file, fsConstants.COPYFILE_EXCL);
      }
    } finally {
      await fs.rm(tmp, { force: true });
    }
    return "written";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return "exists";
    opts.log.warn(
      { err, path: file },
      "could not write install.json; the desktop tray may not find this install",
    );
    return "failed";
  }
}

/**
 * Unique temp name + rename: a concurrent reader never sees half a file. A
 * concurrent self-update.sh write can be overwritten by this one; the file then
 * self-heals at the next start.
 */
async function writeAtomic(file: string, info: object, platform: NodeJS.Platform): Promise<void> {
  const tmp = `${file}.${process.pid}.repair.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(info, null, 2) + "\n", { mode: 0o644 });
    if (platform !== "win32") await fs.chmod(tmp, 0o644);
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
