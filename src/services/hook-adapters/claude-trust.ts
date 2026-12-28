import { execFileSync } from "node:child_process";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveClaudeConfigDir } from "./claude-config-dir.js";
import { GIT_NO_AUTO_GC, gitEnv } from "../git-env.js";

// Issue #2091 — Claude Code's "Do you trust this folder?" dialog is a SEPARATE
// gate from the tool-permission prompts `--dangerously-skip-permissions`
// covers (verified live: a `skipPermissions` child in a fresh Task Master /
// `--isolate` worktree on a remote host sat at it until a human answered).
// agy (`mergeAgyTrustedWorkspace`) and codex (`buildCodexTrustFlag`) already
// pre-trust the session's cwd under the same `skipPermissions` gate; this is
// Claude Code's counterpart.
//
// What Claude Code does, read from the installed 2.1.310 binary and confirmed
// by the entry it wrote when a worktree session's dialog was accepted:
//   - trust is `projects[<key>].hasTrustDialogAccepted` in its global config
//     file, `<CLAUDE_CONFIG_DIR || ~>/.claude.json` (a non-empty legacy
//     `<configDir>/.config.json` wins when it exists);
//   - inside a git repo the key is the repo's root, and a WORKTREE resolves
//     to its main checkout (that is the key Claude itself records), so
//     trusting the checkout once covers every worktree cut from it;
//   - outside a repo, any trusted ancestor directory counts.
// The file is guarded by a proper-lockfile style `<file>.lock` directory
// (stale after 10 s) that live Claude processes take for every write, and
// they re-read the file under it — so writing under the same lock, via an
// atomic rename, cooperates with them.

const LOCK_STALE_MS = 10_000;
// Pauses between rename attempts, 150 ms in all: the write is synchronous and
// on the server's main thread.
const RENAME_RETRY_MS = [10, 20, 40, 80];

// The shape Claude gives a project entry it creates itself. It reads an
// existing entry as-is rather than merging defaults, so a new one carries all
// of it. A function, so no call shares an array/object with another.
function defaultProjectEntry() {
  return {
    allowedTools: [],
    mcpContextUris: [],
    mcpServers: {},
    enabledMcpjsonServers: [],
    disabledMcpjsonServers: [],
    hasTrustDialogAccepted: false,
    hasClaudeMdExternalIncludesApproved: false,
    hasClaudeMdExternalIncludesWarningShown: false,
  };
}

interface ClaudeGlobalConfig {
  projects?: Record<string, { hasTrustDialogAccepted?: boolean; [key: string]: unknown }>;
  [key: string]: unknown;
}

export type ClaudeTrustResult = "written" | "already-trusted" | "no-config" | "locked";

/** Claude Code's global config file: `<CLAUDE_CONFIG_DIR || ~>/.claude.json`
 * (`-custom-oauth` suffix when `CLAUDE_CODE_CUSTOM_OAUTH_URL` is set), unless
 * a non-empty legacy `<configDir>/.config.json` exists, which it prefers. */
export function resolveClaudeGlobalConfigPath(): string {
  const legacy = path.join(resolveClaudeConfigDir(), ".config.json");
  try {
    const st = statSync(legacy);
    if (st.isFile() && st.size > 0) return legacy;
  } catch {
    // no legacy file — the normal case
  }
  const suffix = process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL ? "-custom-oauth" : "";
  return path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), `.claude${suffix}.json`);
}

// Claude compares project keys byte for byte. On macOS its key is the on-disk
// spelling of the directory (not the casing the path was reached by), composed
// to Unicode NFC. Observed with Claude Code 2.1.337 and 2.1.358, for a repo, a
// linked worktree and a plain directory reached by a differently-cased path:
// each wrote that key, and an entry in the wrong casing, or in NFD matching a
// decomposed name on disk, left the dialog up. So only the native realpath will
// do (Node's plain one keeps the given casing). Elsewhere the path is left as
// resolved, with only Windows separators rewritten, as Claude does. On Linux,
// observed with Claude Code 2.1.355 in a repo with a decomposed (NFD) name:
// it wrote the NFD key, an NFD entry suppressed the dialog and an NFC one did
// not. So do not compose there.
//
// Windows, observed with Claude Code 2.1.358: the key is the directory as the
// session was started (casing as given, not the on-disk one; no Unicode
// normalisation), with `/` separators. Claude records it under both `C:` and
// `c:` (see claudeTrustKeys) and, outside a worktree, an entry in the other
// drive-letter case leaves the dialog up.
function normalizeKey(p: string, platform: NodeJS.Platform): string {
  if (platform === "darwin") return p.normalize("NFC");
  return platform === "win32" ? p.replaceAll("\\", "/") : p;
}

/** The `projects` key Claude uses for the directory `p`. */
export function claudeTrustKey(
  p: string,
  platform: NodeJS.Platform = process.platform,
  realpath: (p: string) => string = platform === "darwin" ? realpathSync.native : realpathSync,
): string {
  return normalizeKey(realOrResolved(p, realpath), platform);
}

function realOrResolved(p: string, realpath: (p: string) => string = realpathSync): string {
  try {
    return realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/** Every `projects` key to write for the directory `p`: on Windows both cases
 * of the drive letter, as Claude does, so it does not matter which one the
 * session is started with. */
export function claudeTrustKeys(
  p: string,
  platform: NodeJS.Platform = process.platform,
  realpath?: (p: string) => string,
): string[] {
  const key = claudeTrustKey(p, platform, realpath);
  if (platform !== "win32" || !/^[a-z]:/i.test(key)) return [key];
  return [key[0]!.toUpperCase() + key.slice(1), key[0]!.toLowerCase() + key.slice(1)];
}

/** The directory Claude keys trust by for `cwd`: its git repo's main
 * checkout, or null when `cwd` is not inside a git repo. Both a worktree and
 * a plain subdirectory of the checkout resolve to it (each verified against
 * the real binary: an entry for the checkout suppresses the dialog for a
 * session started in either).
 *
 * This is a synchronous git spawn on the server's main thread, once per
 * launch, with a 1 s cap — deliberate: it has to finish before the child
 * reads its config (see mergeClaudeTrustedPath), and a cold git on a slow
 * mount can hold the event loop for up to that second. */
function gitCheckoutRoot(cwd: string): string | null {
  try {
    const common = execFileSync(
      "git",
      [...GIT_NO_AUTO_GC, "-C", cwd, "rev-parse", "--git-common-dir"],
      {
        encoding: "utf8",
        timeout: 1000,
        // Scrubbed: this runs inside the server and, in tests, inside a git
        // hook, where a leaked GIT_DIR would answer for the wrong repo.
        env: gitEnv(),
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const commonDir = path.resolve(cwd, common);
    // A bare repo or a separate git dir has no `.git` to take the parent of;
    // treat it as "not a checkout" (the cwd itself is then what gets trusted,
    // which is at worst one extra entry if Claude keys it differently).
    return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : null;
  } catch {
    return null;
  }
}

function isTrusted(config: ClaudeGlobalConfig, key: string, ancestors: boolean): boolean {
  let dir = key;
  for (;;) {
    if (config.projects?.[dir]?.hasTrustDialogAccepted === true) return true;
    if (!ancestors) return false;
    const parent = normalizeKey(path.dirname(dir), process.platform);
    if (parent === dir) return false;
    dir = parent;
  }
}

function readConfig(configPath: string): ClaudeGlobalConfig | null {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${configPath} is not valid JSON, leaving it untouched`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${configPath} is not a JSON object, leaving it untouched`);
  }
  const config = parsed as ClaudeGlobalConfig;
  if (
    config.projects !== undefined &&
    (typeof config.projects !== "object" ||
      config.projects === null ||
      Array.isArray(config.projects))
  ) {
    throw new Error(`${configPath}'s projects is not an object, leaving it untouched`);
  }
  return config;
}

/** Takes Claude Code's `<file>.lock` directory lock; false when a live
 * holder has it. A lock older than Claude's own stale window is broken once. */
function takeLock(lockPath: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lockPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let ageMs: number;
      try {
        ageMs = Date.now() - statSync(lockPath).mtimeMs;
      } catch {
        continue; // released between the mkdir and the stat — try again
      }
      if (ageMs <= LOCK_STALE_MS) return false;
      try {
        rmdirSync(lockPath);
      } catch {
        return false;
      }
    }
  }
  return false;
}

/** renameSync, retried briefly: Windows refuses to replace a file that anyone
 * has open (another Claude, a virus scanner). Never falls back to rewriting the
 * file in place, which could leave the user's login state partial. */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      const delay = RENAME_RETRY_MS[attempt];
      if (delay === undefined || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

/**
 * Marks the Claude Code project that owns `rawCwd` as trusted, so an
 * unattended session there does not stop at the folder-trust dialog.
 *
 * Fully SYNCHRONOUS on purpose: `managedInstall` runs as a microtask right
 * after the spawn (see applyHookAdapters), so only a write that finishes
 * before the first `await` beats the child's own startup read of this file —
 * the same race codex.ts documents. A lock held by a live process is not
 * retried ("locked"): the dialog appears, as it did before.
 *
 * A missing config file is a no-op (Claude has never run on this host; its
 * onboarding comes first anyway). An unparseable or wrong-shaped one throws
 * and is left untouched, as agy's trust write does.
 */
export function mergeClaudeTrustedPath(
  rawCwd: string,
  configPath = resolveClaudeGlobalConfigPath(),
): ClaudeTrustResult {
  const cwd = realOrResolved(rawCwd);
  const checkout = gitCheckoutRoot(cwd);
  const keys = claudeTrustKeys(checkout ?? cwd);
  // Windows: in a worktree reached by a spelling that is not the on-disk one,
  // Claude keys the worktree itself rather than its checkout, so write both.
  if (
    process.platform === "win32" &&
    checkout !== null &&
    realOrResolved(cwd, realpathSync.native).slice(1) !== cwd.slice(1)
  ) {
    keys.push(...claudeTrustKeys(cwd));
  }
  // In a repo only the checkout's own entry counts; outside one, any trusted
  // ancestor does (what Claude's own check does).
  const ancestors = checkout === null;
  const allTrusted = (config: ClaudeGlobalConfig) =>
    keys.every((key) => isTrusted(config, key, ancestors));

  const first = readConfig(configPath);
  if (first === null) return "no-config";
  if (allTrusted(first)) return "already-trusted";

  // Write through a symlinked config rather than replacing the link.
  const realConfig = realOrResolved(configPath);
  const lockPath = `${realConfig}.lock`;
  if (!takeLock(lockPath)) return "locked";
  try {
    // Re-read under the lock: a live Claude may have written since.
    const config = readConfig(configPath);
    if (config === null) return "no-config";
    if (allTrusted(config)) return "already-trusted";
    const projects = { ...config.projects };
    for (const key of keys) {
      const existing = projects[key];
      projects[key] = {
        ...defaultProjectEntry(),
        ...(typeof existing === "object" && existing !== null && !Array.isArray(existing)
          ? existing
          : {}),
        hasTrustDialogAccepted: true,
      };
    }
    const merged: ClaudeGlobalConfig = { ...config, projects };
    // An atomic replace: a failure throws, the temp file is removed, the
    // config is untouched and the dialog appears. The temp file is flushed
    // first, or a crash could publish it empty.
    const mode = statSync(realConfig).mode & 0o777;
    const tmp = `${realConfig}.tmp-${process.pid}`;
    try {
      const fd = openSync(tmp, "w", mode);
      try {
        writeFileSync(fd, `${JSON.stringify(merged, null, 2)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameWithRetry(tmp, realConfig);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // never created, or already renamed — nothing to clean up
      }
      throw err;
    }
    return "written";
  } finally {
    try {
      rmdirSync(lockPath);
    } catch {
      // already gone — nothing to release
    }
  }
}
