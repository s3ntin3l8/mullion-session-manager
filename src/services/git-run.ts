// The git-invocation contract Mullion's git helpers share (issue #3692): `runGit` and its
// return-shape adapters below, plus `runGitCommand`, the credentialed runner
// push/clone/fetch share (extracted from git-push.ts so they all go through the
// same never-throws, always-redacted plumbing; `headerValue: null` runs git
// without an `http.extraHeader`, as a public clone does).
//
// Imports node and git-env.ts only: remote-host-client.ts and the DB-less
// modules that run on a remote agent depend on that.
import { spawn as spawnChild, type StdioOptions } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.js";
import { fetchCwd, groupAlive, openFetchWindow } from "./git-fetch-orphans.js";

/** Strips every given secret from `text`, in order — used for both the raw
 * token and the base64-encoded `http.extraHeader` value derived from it
 * (Hermes review, PR #475: the encoded form is the same credential in a
 * different shape, and redact() previously only covered the raw one). */
export function redact(text: string, ...secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join("[redacted]");
  }
  return result;
}

// ---------------------------------------------------------------------------
// The one git-invocation contract (issue #3692).
//
// Twelve modules used to spawn git through their own private helper, and the
// copies drifted apart: different timeouts, environments, output caps and
// kill policies. They all go through `runGit` below now. What still differs
// between them is not hidden in a copy any more — it is a NAMED option on
// `GitInvocation`, and each call site states the value it had:
//
//   timeoutMs / onTimeout   how long a call may run, and what happens then
//   env / extraEnv          gitEnv() by default; the read-only env, the
//                           strict-history env or an identity on top
//   capture                 which of stdout/stderr is piped
//   maxStdoutBytes          the output cap (git-log)
//   input                   stdin (git-doctor)
//   lockRetryDelaysMs       the lock retry around a write (git-pull)
//
// Every spawn here carries GIT_NO_AUTO_GC first, so the "Mullion never
// triggers an auto-gc" invariant holds for every caller of the contract by
// construction. (A few readers still spawn git themselves — git-diff's
// runDiffProcess and spawnSync probes, git-ignore, tracked-lockfiles — and
// carry the override on their own; test/git-env-guard.test.ts checks both.)
// ---------------------------------------------------------------------------

/** How long a timed-out git process gets to die on SIGTERM before SIGKILL. */
export const GIT_KILL_ESCALATION_MS = 2_000;

/** How long a Windows tree kill (`kill-tree`) may take before the call resolves
 * anyway. */
export const GIT_TREE_KILL_WAIT_MS = 10_000;

/**
 * What happens when a call outruns `timeoutMs`:
 *
 * - `settle-then-escalate` (the default): resolve at once with what arrived
 *   so far (`code: null`), SIGTERM the child, and SIGKILL it after
 *   GIT_KILL_ESCALATION_MS if it is still alive.
 * - `await-close-escalate`: SIGTERM, keep waiting for 'close' (so the outcome
 *   carries the real exit), SIGKILL after GIT_KILL_ESCALATION_MS. The timers
 *   are unref'd: a CLI run (git-doctor) must not be held open by them.
 * - `native`: node's own `timeout` spawn option, which SIGTERMs once and
 *   nothing more; the outcome is whatever 'close' reports (git-fetch,
 *   git-init).
 * - `kill-group`: the child is spawned `detached` (its own process group), and
 *   the whole group is SIGKILLed at once and the call resolved — a pre-push
 *   hook's own children die with it (runGitCommand).
 * - `kill-tree`: `kill-group`, except on Windows, which has no process groups
 *   (and where `detached` opens a console): `taskkill /T /F` stops the whole
 *   tree first, and the call resolves only once that has ended (`git worktree
 *   add`, whose checkout subprocess would otherwise keep writing).
 */
export type GitTimeoutPolicy =
  "settle-then-escalate" | "await-close-escalate" | "native" | "kill-group" | "kill-tree";

/** One git invocation. */
export interface GitInvocation {
  /** `-C <cwd>`; null when `args` carries its own `-C` (git-doctor). */
  cwd: string | null;
  args: readonly string[];
  /** Global options placed after GIT_NO_AUTO_GC and before `-C` (GIT_STRICT_HISTORY). */
  globalArgs?: readonly string[];
  timeoutMs: number;
  onTimeout?: GitTimeoutPolicy;
  /** A line appended to stderr the moment the timeout fires. */
  timeoutNote?: string;
  /** The child's whole environment. Defaults to gitEnv(). */
  env?: NodeJS.ProcessEnv;
  /** Merged over `env` (an identity, GIT_STRICT_HISTORY_ENV). */
  extraEnv?: NodeJS.ProcessEnv;
  /** Which output is piped; the rest goes to /dev/null. Defaults to both. */
  capture?: "stdout+stderr" | "stdout" | "none";
  /** Past this many stdout bytes the child is killed and the call resolved, `overflowed`. */
  maxStdoutBytes?: number;
  /** Written to stdin, which is then closed. */
  input?: string;
  /**
   * Re-run a call that failed on a lock another git process holds (see
   * isLockError) after each of these pauses, in order. Absent: no retry.
   * Reads stderr, so it needs `capture: "stdout+stderr"` (the default).
   */
  lockRetryDelaysMs?: readonly number[];
}

/** What one invocation produced. Never a rejection. */
export interface GitOutcome {
  /** The exit code; null when it was killed, timed out or never started. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  overflowed: boolean;
  /** Set when git could not be started at all. */
  spawnError: Error | null;
}

/** The `{ code, stdout, stderr }` shape most git helpers return. */
export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set only when the timer fired; `stderr` may still hold progress output. */
  timedOut?: true;
}

// A transient lock held by another git process (an agent's commit or fetch in
// a sibling worktree). Retrying after a short pause is the right answer; the
// lock file is never deleted, since it may belong to a live process.
const LOCK_ERROR =
  /index\.lock|cannot lock ref|Unable to create '[^']*\.lock'|Another git process/i;

/** The pauses git-pull waits between attempts at a locked write (~2.6 s in all). */
export const GIT_LOCK_RETRY_DELAYS_MS: readonly number[] = [300, 800, 1500];

export function isLockError(stderr: string): boolean {
  return LOCK_ERROR.test(stderr);
}

/** The stdio for `capture`, with stdin piped when there is `input` to write. */
function stdioFor(capture: NonNullable<GitInvocation["capture"]>, input: boolean): StdioOptions {
  const stdin = input ? "pipe" : "ignore";
  if (capture === "none") return input ? [stdin, "ignore", "ignore"] : "ignore";
  return [stdin, "pipe", capture === "stdout" ? "ignore" : "pipe"];
}

/** A fetch is spawned in its own process group, so a timeout can stop git's
 * index-pack and transport children too, and its partial `tmp_pack_*` is removed
 * once they are really gone (git-fetch-orphans.ts, issue #4061). */
async function spawnOnce(inv: GitInvocation): Promise<GitOutcome> {
  const argv = [
    ...(inv.globalArgs ?? []),
    ...(inv.cwd === null ? [] : ["-C", inv.cwd]),
    ...inv.args,
  ];
  const dir = fetchCwd(argv, null);
  const env = { ...(inv.env ?? gitEnv()), ...inv.extraEnv };
  const win = dir === null || process.platform === "win32" ? null : await openFetchWindow(dir, env);
  try {
    return await spawnRaw(inv, dir !== null, win);
  } catch (err) {
    win?.end({ failed: false, pid: null }); // spawn threw: never leave the window open
    throw err;
  }
}

function spawnRaw(
  inv: GitInvocation,
  fetching: boolean,
  win: Awaited<ReturnType<typeof openFetchWindow>>,
): Promise<GitOutcome> {
  // Process groups are POSIX: elsewhere a fetch keeps the plain policy.
  if (process.platform === "win32") fetching = false;
  return new Promise((resolve) => {
    let policy = inv.onTimeout ?? "settle-then-escalate";
    if (policy === "kill-tree" && process.platform !== "win32") policy = "kill-group";
    const stdio = stdioFor(inv.capture ?? "stdout+stderr", inv.input !== undefined);
    const argv = [
      ...(inv.globalArgs ?? []),
      ...(inv.cwd === null ? [] : ["-C", inv.cwd]),
      ...inv.args,
    ];
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let settled = false;
    let timedOut = false;
    let killingTree = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const child = spawnChild("git", [...GIT_NO_AUTO_GC, ...argv], {
      stdio,
      env: { ...(inv.env ?? gitEnv()), ...inv.extraEnv },
      ...(policy === "native" && !fetching ? { timeout: inv.timeoutMs } : {}),
      ...(policy === "kill-group" || fetching ? { detached: true } : {}),
    });
    // A fetch's signals go to its whole group: SIGTERM to the parent alone leaves
    // the stalled transport (and index-pack) running with the partial pack open.
    const signal = (sig: NodeJS.Signals) => {
      if (!fetching || !child.pid) {
        child.kill(sig);
        return;
      }
      try {
        process.kill(-child.pid, sig);
      } catch {
        // group already gone
      }
    };

    const outText = new StringDecoder("utf8");
    const errText = new StringDecoder("utf8");
    const onStdout = (chunk: Buffer) => {
      if (inv.maxStdoutBytes !== undefined) {
        bytes += chunk.length;
        if (bytes > inv.maxStdoutBytes) {
          terminate();
          finish({ code: null, overflowed: true });
          return;
        }
      }
      stdout += outText.write(chunk);
    };
    const onStderr = (chunk: Buffer) => {
      stderr += errText.write(chunk);
    };
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);

    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    // B9 — SIGTERM, then SIGKILL if it is still alive after a grace period.
    // `child.killed` only says a signal was SENT, so exitCode/signalCode is
    // what tells whether the process actually died.
    const terminate = () => {
      if (fetching) signal("SIGTERM");
      else if (policy === "await-close-escalate") child.kill("SIGTERM");
      else child.kill(); // SIGTERM
      killTimer = setTimeout(() => {
        // A fetch's group can outlive its parent; signal it only while it still exists
        // (a gone group's id may already belong to someone else).
        if (
          fetching && child.pid
            ? groupAlive(child.pid)
            : child.exitCode === null && child.signalCode === null
        )
          signal("SIGKILL");
      }, GIT_KILL_ESCALATION_MS);
      if (policy === "await-close-escalate" || fetching) killTimer.unref?.();
    };

    const finish = (
      outcome: { code: number | null } & Partial<Pick<GitOutcome, "overflowed" | "spawnError">>,
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // B9 — a wedged process (killed but not yet reaped, or one that
      // ignores SIGTERM) must not keep appending to output nobody reads.
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      resolve({
        code: outcome.code,
        stdout: stdout + outText.end(),
        stderr: stderr + errText.end(),
        timedOut,
        overflowed: outcome.overflowed ?? false,
        spawnError: outcome.spawnError ?? null,
      });
    };

    // Windows: stop git and everything under it BEFORE the parent is killed
    // (/T walks the tree from a live parent), and resolve only afterwards.
    const killTree = () => {
      killingTree = true;
      let ended = false;
      let bound: ReturnType<typeof setTimeout> | null = null;
      const end = () => {
        if (ended) return;
        ended = true;
        if (bound) clearTimeout(bound);
        child.kill(); // a no-op once taskkill got it
        finish({ code: null });
      };
      if (!child.pid) return end();
      bound = setTimeout(end, GIT_TREE_KILL_WAIT_MS);
      const killer = spawnChild("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", end);
      killer.on("close", end);
    };

    const timer =
      policy === "native" && !fetching
        ? null
        : setTimeout(() => {
            timedOut = true;
            if (inv.timeoutNote !== undefined) stderr += inv.timeoutNote;
            if (policy === "kill-group") {
              try {
                if (child.pid) process.kill(-child.pid, "SIGKILL");
                else child.kill("SIGKILL");
              } catch {
                // Process (group) may already be gone — nothing more to do.
              }
              finish({ code: null });
              return;
            }
            if (policy === "kill-tree") return killTree();
            terminate();
            if (policy === "settle-then-escalate") finish({ code: null });
          }, inv.timeoutMs);
    if (policy === "await-close-escalate") timer?.unref?.();

    child.on("error", (err: Error) => {
      clearKillTimer();
      win?.end({ failed: false, pid: null });
      if (killingTree) return;
      finish({ code: null, spawnError: err });
    });
    // 'exit', not 'close': the call may have resolved already, and the group wait
    // in the window is what knows when the children are gone.
    child.on("exit", (code: number | null) => {
      win?.end({ failed: timedOut || code !== 0, pid: child.pid ?? null });
    });
    child.on("close", (code: number | null) => {
      // A fetch keeps its escalation: the group may outlive the parent.
      if (!fetching) clearKillTimer();
      // The tree kill resolves the call itself, once taskkill has ended.
      if (killingTree) return;
      finish({ code });
    });

    // Git may exit before it has read its input; the exit code reports that.
    if (inv.input !== undefined) child.stdin?.on("error", () => undefined).end(inv.input);
  });
}

/**
 * Runs `git [GIT_NO_AUTO_GC] [globalArgs] [-C cwd] <args>` and resolves with
 * what it produced. Never rejects: a spawn error, a timeout and an oversize
 * output are all in the outcome. With `lockRetryDelaysMs`, a failure whose
 * stderr names a lock is retried after each pause in turn.
 */
export async function runGit(inv: GitInvocation): Promise<GitOutcome> {
  let outcome = await spawnOnce(inv);
  for (const delay of inv.lockRetryDelaysMs ?? []) {
    if (outcome.code === 0 || !isLockError(outcome.stderr)) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    outcome = await spawnOnce(inv);
  }
  return outcome;
}

/**
 * `runGit` as `{ code, stdout, stderr }`: a timeout keeps `code: null` and
 * the output so far; a spawn error is `code: null` with the error as stderr.
 */
export async function runGitResult(inv: GitInvocation): Promise<GitResult> {
  const out = await runGit(inv);
  if (out.spawnError) return { code: null, stdout: out.stdout, stderr: String(out.spawnError) };
  return {
    code: out.code,
    stdout: out.stdout,
    stderr: out.stderr,
    ...(out.timedOut ? { timedOut: true as const } : {}),
  };
}

/** `runGit` as stdout on a clean exit, null on anything else. */
export async function runGitStdout(inv: GitInvocation): Promise<string | null> {
  const out = await runGit(inv);
  return out.code === 0 && !out.timedOut && !out.overflowed && !out.spawnError ? out.stdout : null;
}

/**
 * `runGit` as `{ success, error? }` (git-fetch, git-init): the error is the
 * spawn error's message, or `git <sub> exited with code <code>`.
 */
export async function runGitSuccess(
  inv: GitInvocation,
): Promise<{ success: boolean; error?: string; timedOut?: true }> {
  const out = await runGit(inv);
  if (out.spawnError) return { success: false, error: out.spawnError.message };
  if (out.code === 0) return { success: true };
  const error = out.timedOut
    ? `git ${inv.args[0]} timed out`
    : `git ${inv.args[0]} exited with code ${out.code}`;
  return { success: false, error, ...(out.timedOut ? { timedOut: true as const } : {}) };
}

/** Runs one git subcommand against `cwd` with the shared credential header,
 * env, and timeout/kill-group handling — shared by `pushBranch`'s pre-push
 * fetch, its sha lookup, and the push itself, so all three go through the
 * exact same never-throws, always-redacted plumbing. On success resolves
 * `{ ok: true, stdout }`; every failure path (spawn error, non-zero exit,
 * timeout) resolves `{ ok: false, detail }` with `detail` already redacted
 * of the token. */
export async function runGitCommand(
  cwd: string,
  args: string[],
  headerValue: string | null,
  token: string,
  encodedCredential: string,
  timeoutMs: number,
): Promise<{ ok: true; stdout: string } | { ok: false; detail: string; timedOut?: true }> {
  const out = await runGit({
    cwd,
    args: [...(headerValue === null ? [] : ["-c", `http.extraHeader=${headerValue}`]), ...args],
    timeoutMs,
    onTimeout: "kill-group",
  });
  if (out.spawnError) {
    return {
      ok: false,
      detail: redact(
        `git ${args[0]} failed to start: ${out.spawnError.message}`,
        token,
        encodedCredential,
      ),
    };
  }
  if (out.timedOut) return { ok: false, detail: `git ${args[0]} timed out`, timedOut: true };
  if (out.code === 0) return { ok: true, stdout: out.stdout };
  return {
    ok: false,
    detail: redact(
      out.stderr.trim() || `git ${args[0]} exited ${out.code}`,
      token,
      encodedCredential,
    ),
  };
}

/** One `git clone` — generous: a large repo over a slow link. Lives here, not
 * in git-clone.ts, so remote-host-client.ts can derive its request timeout from
 * it without importing the service (and its host-registry dependency). */
export const GIT_CLONE_TIMEOUT_MS = 10 * 60_000;

/** One background or manual `git fetch` — generous: a force-pushed history of
 * hundreds of MB must be able to finish (issue #4061; 30 s never let it). Lives
 * here so remote-host-git.ts derives its request timeout from it. */
export const GIT_FETCH_TIMEOUT_MS = 5 * 60_000;
