import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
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

export type EnsureInstallJsonResult = "written" | "exists" | "skipped" | "failed";

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates `<home>/install.json` when it is absent. Never overwrites an
 * existing file (well-formed or not — it may carry `macosAppWrapper` state); a
 * malformed one is left in place with one warning. Never throws: a failure is
 * logged once and startup goes on.
 */
export async function ensureInstallJson(
  opts: EnsureInstallJsonOptions,
): Promise<EnsureInstallJsonResult> {
  const platform = opts.platform ?? process.platform;
  const home = (opts.home ?? "").trim();
  // Windows installs always have the file (deploy/windows/mullion-install.ps1).
  if (home === "" || (platform !== "darwin" && platform !== "linux")) return "skipped";
  const file = path.join(home, "install.json");
  try {
    const currentLink = path.join(home, "current");
    if (!(await pathExists(currentLink))) return "skipped";

    if (await pathExists(file)) {
      let malformed = false;
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
        malformed = typeof parsed !== "object" || parsed === null || Array.isArray(parsed);
      } catch {
        malformed = true;
      }
      if (malformed) {
        opts.log.warn({ path: file }, "install.json is not valid JSON; leaving it untouched");
      }
      return "exists";
    }

    // Only a symlink names a release; a real `current` directory has no version
    // to record, so there is nothing to repair (and nothing to warn about).
    let target: string;
    try {
      target = await fs.readlink(currentLink);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EINVAL") return "skipped";
      throw err;
    }
    const version = path.basename(target.replace(/[\\/]+$/, ""));
    const role = opts.role === "agent" ? "agent" : "primary";
    const node = process.execPath;
    const info: InstallJson = {
      role,
      home,
      envFile: path.join(home, ".env"),
      logFile: path.join(home, "logs", "mullion.log"),
      service: defaultServiceName(role, platform),
      node,
      hostCli: [node, path.join(home, "current", "dist", "cli", "host.mjs")],
      version,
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
