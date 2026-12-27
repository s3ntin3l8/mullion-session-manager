import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { shellQuote, resolveForwarderShimSourcePath } from "./shared.js";
import { findGitBash } from "../session-shell.js";

// Issue: dev/prod worktree collision on host-global agent hook configs.
//
// agy and Codex (agy.ts's mergeAgyHooks, codex.ts's mergeCodexHooks) both
// merge Mullion's hook registration into a HOST-GLOBAL, persistent config
// file (`~/.gemini/config/hooks.json`, `~/.codex/hooks.json`) shared by
// EVERY Mullion instance on the host — a production install and any number
// of `.wt/<slug>` dev worktrees running `make dev` all write into the same
// file. Embedding `resolveForwarderPath()`'s checkout-specific absolute
// path directly in that file (as both adapters used to) means whichever
// instance launched an agy/Codex session LAST wins, and if that instance
// was a dev worktree that later gets `git worktree remove`d, EVERY agy/
// Codex session on the host — including ones the production install
// launched — starts failing "Cannot find module" on its own PreToolUse
// hook. agy treats a non-zero PreToolUse exit as a hard tool-call abort, so
// this doesn't degrade gracefully: it silently breaks `run_command` for
// every project on the host.
//
// The fix: the value written into that host-global file is this module's
// `resolveForwarderShimPath()` — a FIXED, host-stable, checkout-independent
// location — never the live forwarder path. Each session instead resolves
// its OWN real forwarder at run time, from the `MULLION_FORWARDER_PATH`/
// `MULLION_FORWARDER_NODE` env vars launch-plan.ts injects per-session
// (same seam as MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN). A dev instance and
// the production install can then run agy/Codex sessions concurrently
// without clobbering each other, and `git worktree remove`ing a dev
// worktree can never dangle a host-global config again.
//
// The shim script itself (src/hooks/forwarder-shim.sh) is deliberately
// POSIX `sh`, not JS — it must be able to fail open (print the correct
// JSON decision, exit 0) even when node itself is missing, which a
// node-based shim structurally cannot do. See that file's own header
// comment for its full contract.

// resolveForwarderShimSourcePath() (imported above, from shared.ts) resolves
// the PACKAGED shim script's own source location — same dev(`src/`)/
// prod(`dist/`) resolution as resolveForwarderPath(). It's read ONCE,
// synchronously, by the CURRENTLY RUNNING instance to seed
// ensureForwarderShim()'s target file below — unlike resolveForwarderPath(),
// that source path is never itself persisted into a config file, so it
// carries none of the dangling-path risk this whole module exists to
// eliminate. Not to be confused with resolveForwarderShimPath() just below,
// the FIXED, host-stable location the shim is installed AT.

/** The fixed, host-stable, per-user location the shim is installed at —
 * outside every checkout and every versioned release directory, so it
 * survives both a `git worktree remove` and a release bump. Deliberately
 * NOT under `$MULLION_HOME` (dev instances never set it — the whole point
 * is that dev and prod resolve to the SAME constant) and deliberately NOT
 * honoring `$XDG_CONFIG_HOME`/`$XDG_STATE_HOME`: those routinely differ
 * between an interactive dev shell and the `systemd --user` unit running
 * the production install, which would defeat the one property this design
 * depends on — every writer producing the identical path. */
export function resolveForwarderShimPath(): string {
  return path.join(os.homedir(), ".mullion", "hooks", "mullion-forwarder-shim.sh");
}

// `m` flag: the version header is the SECOND line of the shim (after the
// `#!/bin/sh` shebang on line 1), so `^` must match the start of any line,
// not just the start of the whole string.
const SHIM_VERSION_HEADER = /^#\s*mullion-forwarder-shim\s+v(\d+)/m;
const CURRENT_SHIM_VERSION = 1;

function parseShimVersion(content: string): number | null {
  const match = SHIM_VERSION_HEADER.exec(content);
  if (!match) return null;
  const version = Number(match[1]);
  return Number.isInteger(version) ? version : null;
}

/** Installs (or updates) the forwarder shim at its fixed host-stable
 * location, idempotently and safely under concurrent writers.
 *
 * - No-ops when the on-disk copy already has identical content — the
 *   common case on every launch after the first, since every writer (any
 *   release, any dev worktree) produces byte-identical bytes for a given
 *   shim version.
 * - Never downgrades: if the on-disk shim's version header is NEWER than
 *   `CURRENT_SHIM_VERSION`, an older release must not stomp a newer one.
 * - Writes atomically (`<target>.<pid>.tmp` + `renameSync`, same directory
 *   so the rename is atomic) so a reader can never observe a torn file —
 *   the concurrent-write race is a real possibility (two Mullion instances
 *   launching agy sessions at once), and this makes it benign rather than
 *   merely rare.
 *
 * "Never downgrades" is best-effort, not fully atomic against a concurrent
 * writer (Hermes review, PR #861): the version check is re-run immediately
 * before the final `renameSync` to narrow the race window as far as
 * possible without OS-level locking, but a newer release's write landing in
 * the gap between that re-check and this process's own `renameSync` could
 * still be overwritten. Accepted rather than adding a lock file, for two
 * reasons: every writer today ships byte-identical v1 content, so the race
 * is unreachable until a v2 ever exists; and even then it's self-healing —
 * `ensureForwarderShim` runs on every agy/Codex launch, so any instance
 * still running v2 corrects a lost race on its own very next launch.
 *
 * Read failures (permissions, a directory where the file should be) are
 * treated as "absent" and overwritten — same posture as agy.ts's/codex.ts's
 * own "a missing config is not an error" handling; a shim we can't verify
 * is a shim we should just replace. */
export function ensureForwarderShim(
  sourcePath: string = resolveForwarderShimSourcePath(),
  targetPath: string = resolveForwarderShimPath(),
): string {
  const content = readFileSync(sourcePath, "utf8");

  function readExisting(): string | null {
    try {
      return readFileSync(targetPath, "utf8");
    } catch {
      return null;
    }
  }

  function isNewerThanOurs(existing: string | null): boolean {
    if (existing === null) return false;
    const existingVersion = parseShimVersion(existing);
    return existingVersion !== null && existingVersion > CURRENT_SHIM_VERSION;
  }

  const existing = readExisting();
  if (existing !== null && existing === content) return targetPath;
  if (isNewerThanOurs(existing)) return targetPath;

  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content, { mode: 0o755 });
  // Re-check immediately before the rename — narrows, without fully
  // closing, the TOCTOU window described above.
  if (isNewerThanOurs(readExisting())) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort scratch-file cleanup — a leftover `.<pid>.tmp` file is
      // harmless (never read by anything) and not worth failing this call
      // over.
    }
    return targetPath;
  }
  renameSync(tmpPath, targetPath);
  return targetPath;
}

/** Builds the fallback JSON a fail-open path must print for `agent`+`kind`
 * — mirrors forwarder.mjs's own main() fallback (forwarder.mjs:107-123) and
 * the shim's own `_mullion_fallback()` exactly. Exported so tests can
 * assert the two never drift apart. */
export function forwarderFallbackJson(agent: string, kind: string): string {
  return agent === "agy" && kind === "PreToolUse" ? `{"decision":"allow"}` : `{}`;
}

/** The `sh` the Windows hook commands run the shim with: Git for Windows'
 * `sh.exe`, next to the `bash.exe` that sessions already run in. With no Git
 * Bash found, a bare `sh`, so the command still fails open if there is none.
 *
 * The result goes into the host-global config, and Codex ties hook trust to the
 * command text, so every instance on the host has to resolve the same one.
 * `SHELL` and `CLAUDE_CODE_GIT_BASH_PATH` differ between instances (a dev
 * server started from Git Bash against a service), so they count only when the
 * install locations and `git` on `PATH` turn up nothing. The keys are picked
 * one by one because a spread of `process.env` loses Windows' case-insensitive
 * lookup. */
export function resolveWindowsSh(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
): string {
  const hostStable: NodeJS.ProcessEnv = {
    ProgramFiles: env.ProgramFiles,
    ProgramW6432: env.ProgramW6432,
    "ProgramFiles(x86)": env["ProgramFiles(x86)"],
    LOCALAPPDATA: env.LOCALAPPDATA,
    PATH: env.Path ?? env.PATH,
  };
  const bash = findGitBash(hostStable, exists) ?? findGitBash(env, exists);
  if (!bash) return "sh";
  const sh = path.win32.join(path.win32.dirname(bash), "sh.exe");
  return exists(sh) ? sh : bash;
}

// PowerShell also reads the typographic single quotes as quote characters.
function powershellQuote(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
}

// The fixed text around `<sh> <shim> <agent> <kind>` in Codex's Windows
// command, shared with isForwarderHookCommand so the two cannot drift.
const POWERSHELL_HEAD = "try { & ";
function powershellTail(fallback: string): string {
  return `; if ($LASTEXITCODE -ne 0) { '${fallback}' } } catch { '${fallback}' }; exit 0`;
}

/** Builds the command a host-global hook config (agy's `hooks.json`, Codex's
 * `hooks.json`) should invoke for `agent`+`kind` — the shim's fixed path plus
 * argv, with a guard that prints the fallback JSON and exits 0 for the failures
 * the shim itself can't cover: the shim or `sh` being missing or not runnable.
 * The shell that reads the string depends on the platform and, on Windows, on
 * the CLI:
 *
 * - POSIX: agy and Codex both run it in a POSIX shell (agy: documented; Codex:
 *   `codex-rs/hooks/src/engine/command_runner.rs`'s `default_shell_command`).
 *   `shellQuote` plus `|| printf`.
 * - Windows, agy: `cmd /s /c "<command>"`, the command passed through verbatim,
 *   inner `"` included (observed with agy 1.6.4). Double quotes plus
 *   `|| echo`, which prints the JSON as written.
 * - Windows, Codex: `pwsh -NoProfile -Command <command>` (observed with
 *   codex-cli 0.180.0). Windows PowerShell 5.1 has no `||`, so single quotes
 *   plus `try`/`catch` and `$LASTEXITCODE`, which both versions read.
 *
 * On Windows the shim path goes to `sh` with forward slashes. */
export function forwarderHookCommand(
  agent: string,
  kind: string,
  shimPath: string = resolveForwarderShimPath(),
  platform: NodeJS.Platform = process.platform,
  windowsSh?: string,
): string {
  const fallback = forwarderFallbackJson(agent, kind);
  if (platform !== "win32") {
    return (
      `${shellQuote(shimPath)} ${agent} ${kind}` + ` || printf '%s\\n' ${shellQuote(fallback)}`
    );
  }
  const sh = windowsSh ?? resolveWindowsSh();
  const script = shimPath.replace(/\\/g, "/");
  if (agent === "codex") {
    const call = `${powershellQuote(sh)} ${powershellQuote(script)} ${agent} ${kind}`;
    return `${POWERSHELL_HEAD}${call}${powershellTail(fallback)}`;
  }
  return `"${sh}" "${script}" ${agent} ${kind} || echo ${fallback}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True if `command` has the whole shape forwarderHookCommand writes for Codex
 * on `platform` — anchored start to end, so a user's own command that only
 * mentions the shim does not match.
 *
 * The POSIX pattern's `[^']*` does not understand an escaped single quote, so a
 * shim path containing `'` is not recognised there (PR #464). That fails safe. */
export function isForwarderHookCommand(
  command: string,
  agent: "codex",
  kind: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const argv = `${agent} ${escapeRegExp(kind)}`;
  if (platform !== "win32") {
    return new RegExp(
      `^'[^']*mullion-forwarder-shim\\.sh'\\s+${argv}(?:\\s+\\|\\|\\s+printf\\b.*)?$`,
    ).test(command);
  }
  const quoted = "'(?:[^']|'')*";
  const head = escapeRegExp(POWERSHELL_HEAD);
  const tail = escapeRegExp(powershellTail(forwarderFallbackJson(agent, kind)));
  return new RegExp(
    `^${head}${quoted}' ${quoted}mullion-forwarder-shim\\.sh' ${argv}${tail}$`,
  ).test(command);
}

/** Exported for tests only. */
export const __testing = {
  resolveForwarderShimSourcePath,
  parseShimVersion,
  CURRENT_SHIM_VERSION,
};
