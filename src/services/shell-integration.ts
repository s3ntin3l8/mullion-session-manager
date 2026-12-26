import {
  mkdirSync,
  openSync,
  writeSync,
  closeSync,
  readFileSync,
  renameSync,
  fstatSync,
  unlinkSync,
  constants as fsConstants,
} from "node:fs";
import path from "node:path";
import { hostLoad1m } from "./host-load.js";
import { computeAdaptiveWorkers, getAvailableHostCores } from "./host-resources.js";
import { shellPath } from "./session-workers-file.js";
import { BASH_ENV_CONTENT, ZSH_WORKERS_SNIPPET } from "./shell-workers-snippet.js";

// Injects an OSC 7 ("here is my current working directory") announcement
// into a session's interactive shell — issue: sidebar worktree display.
// Without this, PtyManager's Session.liveCwd (see attention-detect.ts's
// detectCwdChange) never updates: a shell never emits OSC 7 on its own, only
// when a shell-integration hook tells it to, the same mechanism VS Code's
// own terminal shell integration and tools like starship/direnv rely on.
//
// Only zsh (this host's default $SHELL, and the shell every launcher config
// in this repo assumes — see agent-detect.ts's KNOWN_SHELLS) is properly
// instrumented, via the ZDOTDIR shim below. bash gets a best-effort
// PROMPT_COMMAND injection with a known limitation (see
// applyShellIntegrationEnv's doc comment). Any other $SHELL (fish, sh,
// tcsh, ...) gets no injection at all — Session.liveCwd simply stays null
// for it, the same "nothing to show" fallback as a session whose shell
// suppresses/never draws a prompt.

const OSC7_ZSH_HOOK = `
# Mullion shell integration (issue: sidebar worktree display) — announces
# this shell's cwd on every prompt draw so the sidebar can show which git
# worktree (if any) this session is actually in. Appended after the user's
# own .zshrc is sourced above, not prepended, so a "precmd_functions" array
# the user's own config already populated isn't clobbered by an assignment
# ahead of it.
_mullion_osc7_precmd() { printf '\\033]7;file://%s%s\\033\\\\' "$HOST" "$PWD"; }
autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook precmd _mullion_osc7_precmd || precmd_functions+=(_mullion_osc7_precmd)
`;

// `.zshrc`'s content is special, unlike the other three shim files below:
// it restores `ZDOTDIR` to the user's real dotfiles directory BEFORE
// sourcing their real `.zshrc`, rather than just sourcing it in place. This
// is the ONE shim file safe to do that in — it's only ever read by the
// interactive shell, and only AFTER zsh has already committed (at file-open
// time) to reading `.zshrc` from the CURRENT `$ZDOTDIR` (this shim
// directory); restoring afterward only changes the shell's OWN `$ZDOTDIR`
// value from that point on, which is exactly what a user's real `.zshrc`
// (or anything it sources, e.g. `source "$ZDOTDIR/plugin.zsh"`) expects to
// see — leaving it pointed at the shim dir for the shell's whole lifetime
// would be a real, silent regression to any config that reads `$ZDOTDIR`.
// Restoring this early, in `.zshenv`/`.zprofile`/`.zlogin` instead, would be
// wrong: those run BEFORE zsh decides where to look for `.zshrc`, so an
// early restore there would point that lookup at the user's real
// directory — which knows nothing about this shim's OSC7 hook below,
// silently dropping it.
function zshrcContent(): string {
  return (
    'export ZDOTDIR="$MULLION_USER_ZDOTDIR"\n' +
    '[ -f "$ZDOTDIR/.zshrc" ] && source "$ZDOTDIR/.zshrc"\n' +
    OSC7_ZSH_HOOK
  );
}

// Bash has no ZDOTDIR equivalent (no single env var that relocates which
// rcfile an interactive shell reads), so this is injected via PROMPT_COMMAND
// instead — appended to, not overwriting, whatever this session's env
// already carries. Known limitation, not attempted to work around: a
// bashrc that itself does `PROMPT_COMMAND="..."` (a plain assignment,
// common in prompt frameworks like starship's `bash` init) overwrites this
// rather than appending to it, silently losing the announcement — same
// "some configurations just won't report a live cwd" posture as this file's
// other gaps.
const OSC7_BASH_SNIPPET = 'printf \'\\033]7;file://%s%s\\033\\\\\' "$HOSTNAME" "$PWD"';

/** Sources `$MULLION_USER_ZDOTDIR/<file>` if present, guarded so a user with
 * no such dotfile at all doesn't get a "no such file" error on shell start. */
function sourceUserDotfile(file: string): string {
  return `[ -f "$MULLION_USER_ZDOTDIR/${file}" ] && source "$MULLION_USER_ZDOTDIR/${file}"\n`;
}

/**
 * Writes the four zsh ZDOTDIR shim files under `<sessionsDir>/shell-
 * integration/zsh/`. Idempotent and cheap (a handful of small text files) —
 * called on every launch of a zsh session, and rewrites
 * any file whose content differs, so an upgraded Mullion's shim content is
 * always current rather than stuck on whatever version first wrote the directory.
 *
 * All FOUR startup files are shimmed, not just `.zshrc` — this is required,
 * not a stylistic choice. `ZDOTDIR` points at this shim directory from spawn
 * (see applyShellIntegrationEnv below) until `.zshrc` restores it (see
 * `zshrcContent`'s doc comment for why only there), so EVERY zsh startup-file
 * lookup up to that point — the outer login/non-interactive wrapper
 * (`zsh -lc "..."`, which reads `.zshenv`/`.zprofile`/`.zlogin`) and the
 * inner interactive shell it execs (which reads `.zshenv` then `.zshrc`) —
 * resolves here. A shim covering only `.zshrc` would leave the outer shell's
 * `.zshenv`/`.zprofile`/`.zlogin` lookup pointed at an empty directory,
 * silently dropping whatever PATH/env setup the user keeps in those files.
 */
export function ensureShellIntegrationFiles(sessionsDir: string): string {
  const zdotdir = path.join(sessionsDir, "shell-integration", "zsh");
  mkdirSync(zdotdir, { recursive: true });
  writeShimFileSync(
    path.join(zdotdir, ".zshenv"),
    sourceUserDotfile(".zshenv") + ZSH_WORKERS_SNIPPET,
  );
  writeShimFileSync(path.join(zdotdir, ".zprofile"), sourceUserDotfile(".zprofile"));
  writeShimFileSync(path.join(zdotdir, ".zlogin"), sourceUserDotfile(".zlogin"));
  writeShimFileSync(path.join(zdotdir, ".zshrc"), zshrcContent());
  return zdotdir;
}

/** Where the file `BASH_ENV` names lives, relative to the sessions directory. */
const BASH_ENV_SHIM = ["shell-integration", "bash", "bash_env"] as const;

/** Whether `value` is a `BASH_ENV` that a Mullion server set (this one or another). */
export function isShimBashEnv(value: string): boolean {
  return value.replaceAll("\\", "/").endsWith(`/${BASH_ENV_SHIM.join("/")}`);
}

function ensureBashEnvFile(sessionsDir: string): string {
  const file = path.join(sessionsDir, ...BASH_ENV_SHIM);
  mkdirSync(path.dirname(file), { recursive: true });
  writeShimFileSync(file, BASH_ENV_CONTENT);
  return file;
}

/**
 * The content of `filePath`, or undefined when there is no regular file to read.
 * Opened once and checked and read through that handle, so the file cannot change
 * between the two. No link is followed (Windows has no such flag, and there the
 * rename below still replaces a link rather than writing through it).
 */
function readRegularFileSync(filePath: string): string | undefined {
  let fd: number;
  try {
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fsConstants;
    fd = openSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes `content` to `filePath` through a temporary file and a rename: other
 * sessions' shells read these files at any moment, and must never see half of
 * one. Unchanged content is left alone.
 *
 * The shim's filenames are fixed and predictable (".zshenv", ".zshrc", ...), so
 * a symlink planted at one of them must not be followed (CodeQL's
 * js/insecure-temporary-file): only a regular file is read, the temporary file
 * is created exclusively, and the rename replaces a link instead of following it.
 */
function writeShimFileSync(filePath: string, content: string): void {
  const current = readRegularFileSync(filePath);
  if (current === content) return;
  const exists = current !== undefined;
  const temp = `${filePath}.${process.pid}.new`;
  try {
    unlinkSync(temp);
  } catch {
    // Nothing left over.
  }
  const fd = openSync(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, filePath);
  } catch (err) {
    unlinkSync(temp);
    // Windows refuses while a shell has the old file open: the next launch retries.
    if (!exists) throw err;
  }
}

/**
 * Injects resource governor variables and the OSC 7 shell-integration hook
 * for `shell` (the session's `$SHELL`, e.g. "/bin/zsh" or "zsh") into `env`
 * in place.
 *
 * Resource governor concurrency caps (`VITEST_MAX_WORKERS` and
 * `PYTEST_XDIST_AUTO_NUM_WORKERS`) are computed once at session launch from
 * host cores and 1-minute load (`hostLoad1m()`, host-load.ts) via
 * `computeAdaptiveWorkers()`, while `MAKEFLAGS` is sized to `-j <cores> -l <cores>`
 * from raw cores with make's native load-limiting backoff, preserving any
 * caller-pre-set values. `MULLION_HOST_CORES` is published as a convenience.
 *
 * A background session (`workers` set) starts with the resource manager's number
 * instead, in `-j` too, and gets what its command shells need to follow later
 * numbers: the file, `BASH_ENV`, and the zsh shim's snippet (#4346).
 *
 * Shell integration hook injection is a no-op for any shell this doesn't know
 * how to instrument (see this file's own doc comment). Must be called AFTER
 * `env.HOME` is already set to the real value (buildSessionEnv/session-env.ts
 * doesn't strip it) — `MULLION_USER_ZDOTDIR` captures whatever `env.ZDOTDIR`
 * already pointed at (or falls back to `env.HOME`) BEFORE this overwrites
 * `env.ZDOTDIR` with the shim directory, since that capture is what every shim
 * file (ensureShellIntegrationFiles above) uses to still reach the user's own
 * real dotfiles.
 */
export function applyShellIntegrationEnv(
  shell: string,
  env: NodeJS.ProcessEnv,
  sessionsDir: string,
  workers?: { file: string; number?: number },
): void {
  const totalCores = getAvailableHostCores();
  env.MULLION_HOST_CORES = String(totalCores);
  const initialWorkers = workers?.number ?? computeAdaptiveWorkers(totalCores, hostLoad1m());
  // What the caller set stays theirs, even when it equals Mullion's number.
  const kept = [
    env.VITEST_MAX_WORKERS && "vitest",
    env.PYTEST_XDIST_AUTO_NUM_WORKERS && "pytest",
    env.MAKEFLAGS && "make",
  ].filter(Boolean);
  if (!env.VITEST_MAX_WORKERS) {
    env.VITEST_MAX_WORKERS = String(initialWorkers);
  }
  if (!env.PYTEST_XDIST_AUTO_NUM_WORKERS) {
    env.PYTEST_XDIST_AUTO_NUM_WORKERS = String(initialWorkers);
  }
  if (!env.MAKEFLAGS) {
    // MAKEFLAGS uses raw core capacity for -j with -l load-limiting, so make itself backs off under load.
    env.MAKEFLAGS = `-j ${workers ? initialWorkers : totalCores} -l ${totalCores}`;
  }
  if (workers) {
    env.MULLION_WORKERS_FILE = shellPath(workers.file);
    env.MULLION_WORKERS_SET = String(initialWorkers);
    env.MULLION_WORKERS_KEEP = kept.join(" ");
    // Whatever the session's shell: an agent may run its commands in bash.
    if (env.BASH_ENV) env.MULLION_USER_BASH_ENV = env.BASH_ENV;
    env.BASH_ENV = shellPath(ensureBashEnvFile(sessionsDir));
  }

  // path.win32 splits on both separators, and ".exe" is dropped: on Windows
  // the session shell is Git Bash's C:\...\bin\bash.exe (issue #1728).
  const shellName = path.win32.basename(shell).replace(/\.exe$/i, "");
  if (shellName === "zsh") {
    env.MULLION_USER_ZDOTDIR = env.ZDOTDIR || env.HOME || "";
    env.ZDOTDIR = ensureShellIntegrationFiles(sessionsDir);
  } else if (shellName === "bash") {
    env.PROMPT_COMMAND = env.PROMPT_COMMAND
      ? `${env.PROMPT_COMMAND}; ${OSC7_BASH_SNIPPET}`
      : OSC7_BASH_SNIPPET;
  }
}
