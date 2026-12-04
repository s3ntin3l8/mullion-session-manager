import { spawn as spawnChild } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { GIT_NO_AUTO_GC, gitReadOnlyEnv } from "./git-env.js";
import { isSafeAbsolutePath } from "./safe-path.js";
// GitFileStatusCode/GitFileStatus/GitStatus now physically live in
// src/shared/types.ts (hand-mirrored 1:1 on the frontend — see
// frontend/src/api.ts's own re-export). Re-exported below so every existing
// backend importer of this module keeps working unchanged.
import type { GitFileStatusCode, GitFileStatus, GitStatus } from "../shared/types.js";

export type { GitFileStatusCode, GitFileStatus, GitStatus };

// The repo's first `git` CLI shell-out (issue #76) — everything else that
// reads git state (git-remote.ts, git-branch.ts) is a pure filesystem read.
// `git status` genuinely needs git's own index/ignore-rule handling (a
// worktree, a submodule, a repo with a non-default `.git` layout — git
// itself resolves a worktree checkout's `.git`-file redirect correctly,
// unlike a hand-rolled fs parse, which is exactly why git-branch.ts's own
// readGitBranch deliberately does NOT follow that redirect), so this can't
// follow those files' no-shell-out discipline. It still follows their
// *posture*: best-effort, never throws, a missing/non-repo cwd is exactly
// "nothing to show" (null), not an error.
//
// Always invoked with an argv array (`spawn`, never a shell string) — see
// routes/internal.ts's own comment on why: "spawn/stop always use an argv
// array, never a shell string" is this repo's standing injection guard for
// every child_process call, not just PtyManager's.

const GIT_TIMEOUT_MS = 5_000;
// B9 — grace period after the initial SIGTERM before escalating to SIGKILL,
// shared by every runGit-shaped helper in this file's sibling group
// (git-refs.ts, git-worktree.ts, git-branch-delete.ts, git-diff.ts). Without
// this, a process that ignores SIGTERM (a hung filesystem call, a signal
// handler that swallows it) never actually dies — `child.kill()` alone only
// requests termination, it doesn't guarantee it.
const KILL_ESCALATION_MS = 2_000;

/** Why a `git status` run produced nothing, for callers that want to tell the
 * user more than "not a git repository" (issue #1602). */
export type GitStatusFailureReason = "bare-repo" | "timeout" | "failed";
export interface GitStatusFailure {
  reason: GitStatusFailureReason;
  message: string;
}

/** `/internal/git-status`'s `{ isRepo, status }` envelope plus the optional
 * failure reason (issue #1612) — shared by the agent route, the remote client
 * and the primary's routes so the shape can't drift. */
export interface GitStatusResult {
  isRepo: boolean;
  status: GitStatus | null;
  problem?: GitStatusFailure;
}

/** `git status` exits 128 with this when `core.bare = true` is set on a
 * checkout that has a work tree — the failure mode behind issue #1602. */
const BARE_REPO_STDERR = "must be run in a work tree";

// Last failure per cwd; cleared by the next successful run. Never grows past
// the number of distinct project/session cwds.
const failures = new Map<string, GitStatusFailure>();

/** The most recent failure for `cwd`, or null if its last `git status`
 * succeeded (or none has run). Only meaningful once `isGitRepo(cwd)`. */
export function getGitStatusFailure(cwd: string): GitStatusFailure | null {
  return failures.get(cwd) ?? null;
}

const FAILURE_REASONS: readonly string[] = ["bare-repo", "timeout", "failed"];
const MAX_FAILURE_MESSAGE_LENGTH = 300;

/** Validates a `problem` received from a remote agent's `/internal/git-status`
 * (issue #1612): only a known `reason` and a string `message` survive, with
 * the message capped, so a malformed or skewed payload can't inject arbitrary
 * shapes into the batch route's `problems`. */
export function toGitStatusFailure(raw: unknown): GitStatusFailure | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { reason, message } = raw as Record<string, unknown>;
  if (typeof reason !== "string" || !FAILURE_REASONS.includes(reason)) return undefined;
  if (typeof message !== "string" || message === "") return undefined;
  return {
    reason: reason as GitStatusFailureReason,
    message: message.slice(0, MAX_FAILURE_MESSAGE_LENGTH),
  };
}

function classifyFailure(stderr: string): GitStatusFailure {
  if (stderr.includes(BARE_REPO_STDERR)) {
    return {
      reason: "bare-repo",
      message:
        "This checkout is configured as a bare repository (core.bare = true), so git status can't run. Fix with: git config core.bare false",
    };
  }
  const line = stderr.trim().split("\n")[0].slice(0, 200);
  return { reason: "failed", message: line ? `git status failed: ${line}` : "git status failed" };
}

/** Runs `git -C <cwd> -c core.quotepath=false status --porcelain=v2 --branch -uall`,
 * capturing stdout on `'close'` (not `'exit'`) — the same stdout-delivery race
 * documented in session-process.ts's isMasterAliveStateBatch and
 * agent-detect.ts's probe(): `'exit'` only guarantees the process ended, not
 * that every stdout chunk has been delivered. `-uall` expands untracked
 * directories into individual file paths and `-c core.quotepath=false` keeps
 * non-ASCII filenames unquoted so paths round-trip cleanly into `getFileDiff`
 * (`git diff` and `git ls-files -z`). Resolves `null` on any non-zero exit,
 * spawn error, or timeout — "git failed" and "not a git repo" are both just
 * "nothing to show" here.
 *
 * Captures stderr (unlike the original version of this function, which
 * discarded it) purely for the `console.debug` below — a repo whose `.git`
 * exists but whose `git status` still fails transiently (e.g. `.git/index
 * .lock` contention from a concurrent git operation) previously failed
 * silently, with nothing to root-cause the ~10s-periodic failures users saw
 * in the sidebar. Same capture shape as git-worktree.ts's own
 * `runGit`. */
function runGitStatus(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawnChild(
      "git",
      [
        ...GIT_NO_AUTO_GC,
        "-C",
        cwd,
        "-c",
        "core.quotepath=false",
        "status",
        "--porcelain=v2",
        "--branch",
        "-uall",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: gitReadOnlyEnv(),
      },
    );

    const onStdoutData = (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    };
    const onStderrData = (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    };
    child.stdout?.on("data", onStdoutData);
    child.stderr?.on("data", onStderrData);

    // B9 — armed only once the timeout fires (see below); cleared in
    // 'close'/'error' regardless of whether finish() has already settled,
    // since it guards the actual OS process, not the promise.
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // B9 — without this, a wedged process (killed but not yet reaped, or
      // one that outright ignores SIGTERM) keeps its 'data' listeners live
      // and keeps appending to `stdout`/`stderr` that nothing will ever read
      // again.
      child.stdout?.off("data", onStdoutData);
      child.stderr?.off("data", onStderrData);
      resolve(value);
    };

    const timer = setTimeout(() => {
      child.kill(); // SIGTERM
      console.debug("[git-status] git status timed out", { cwd, timeoutMs: GIT_TIMEOUT_MS });
      failures.set(cwd, { reason: "timeout", message: "git status timed out" });
      finish(null);
      // B9 — escalate to SIGKILL if still alive after a grace period.
      // `child.killed` only reflects whether a signal was successfully
      // *sent*, not whether the process actually died, so check
      // exitCode/signalCode instead.
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, KILL_ESCALATION_MS);
    }, GIT_TIMEOUT_MS);

    child.on("error", (err) => {
      clearKillTimer();
      console.debug("[git-status] git status spawn error", { cwd, err: String(err) });
      failures.set(cwd, { reason: "failed", message: "git could not be started" });
      finish(null);
    });
    child.on("close", (code) => {
      clearKillTimer();
      if (!settled) {
        if (code === 0) failures.delete(cwd);
        else failures.set(cwd, classifyFailure(stderr));
      }
      if (code !== 0) {
        console.debug("[git-status] git status exited non-zero", {
          cwd,
          code,
          stderr: stderr.trim(),
        });
      }
      finish(code === 0 ? stdout : null);
    });
  });
}

// `--porcelain=v2 --branch` line shapes:
//   # branch.oid <sha>|(initial)
//   # branch.head <name>|(detached)
//   # branch.upstream <upstream>        (only when an upstream is set)
//   # branch.ab +<ahead> -<behind>      (only when an upstream is set)
//   1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>              (ordinary)
//   2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <score> <path>\t<orig>  (rename/copy)
//   u <XY> <sub> <m1> <m2> <m3> <mW> <hH> <hI> <hM> <path>    (unmerged)
//   ? <path>                                                   (untracked)
//   ! <path>                                                   (ignored — not emitted without --ignored)
function parsePorcelainV2(output: string): GitStatus {
  let branch = "HEAD";
  let hash: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFileStatus[] = [];
  let hasConflicts = false;

  for (const line of output.split("\n")) {
    if (line === "") continue;
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      hash = oid === "(initial)" ? null : oid.slice(0, 7);
    } else if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const match = line.match(/^# branch\.ab \+(\d+) -(\d+)/);
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      // split(" ")+slice+join reconstructs a path containing single spaces
      // correctly, but collapses any *consecutive* spaces in a real
      // filename down to one — an edge case rare enough (and only ever
      // cosmetic, degrading the displayed path rather than misattributing
      // it to the wrong file) not to warrant a porcelain-v2-aware
      // fixed-column extractor here (Hermes review, PR #149).
      const fields = line.split(" ");
      const xy = fields[1] ?? "..";
      const filePath = line.startsWith("2 ")
        ? (line.split("\t")[0]?.split(" ").slice(9).join(" ") ?? "")
        : (fields.slice(8).join(" ") ?? "");
      files.push({ path: filePath, status: classifyXY(xy) });
    } else if (line.startsWith("u ")) {
      hasConflicts = true;
      const fields = line.split(" ");
      files.push({ path: fields.slice(10).join(" "), status: "U" });
    } else if (line.startsWith("? ")) {
      files.push({ path: line.slice(2), status: "?" });
    }
  }

  // Detached HEAD: `branch.head` is the literal string "(detached)" rather
  // than a name — fall back to the short oid, matching git-branch.ts's own
  // short-SHA convention for a detached checkout.
  if (branch === "(detached)") branch = hash ?? "HEAD";

  return {
    branch,
    hash,
    ahead,
    behind,
    files,
    isClean: files.length === 0,
    hasConflicts,
  };
}

/** Collapses a two-char XY status code (staged, worktree) down to this
 * feature's simplified single-code taxonomy — prefers the worktree half
 * when both are set (that's the state most visibly "still needs attention"
 * to a user glancing at a badge), falls back to the staged half otherwise. */
function classifyXY(xy: string): GitFileStatusCode {
  const [staged, worktree] = [xy[0] ?? ".", xy[1] ?? "."];
  const active = worktree !== "." ? worktree : staged;
  switch (active) {
    case "A":
      return "A";
    case "D":
      return "D";
    case "M":
    case "R":
    case "C":
    case "T":
      return "M";
    default:
      // Deliberate catch-all, not just the M/R/C/T set above: git's own XY
      // vocabulary for an ordinary changed entry ("1"/"2" line) is a closed
      // set today, but a future git version adding a new code here should
      // degrade to "modified" rather than this function throwing or a file
      // silently vanishing from the list (Hermes review, PR #149).
      return "M";
  }
}

/** In-memory `{ cwd → { ts, result } }` cache, mirroring
 * remote-host-sessions.ts's live-status cache shape — a ~5s TTL (issue
 * #76, raised from 3s in #166 to span the frontend's 4s live-refresh
 * interval so the batch endpoint and an open Source Control don't each pay for
 * their own `git status` shell-out on every tick). Concurrent misses on
 * the same cwd (a poll tick landing mid-flight of another caller's
 * request) share one child process rather than each spawning their own,
 * same as the live-status read's in-flight dedup. */
const CACHE_TTL_MS = 5_000;
const cache = new Map<string, { ts: number; result: GitStatus | null }>();
const inFlight = new Map<string, Promise<GitStatus | null>>();

/**
 * Cheap, synchronous "is this a git repo" check — the same absolute-path +
 * no-".."-segment guard as `getGitStatus` below, plus the `.git` existence
 * check it already did internally, now exposed so callers (the
 * `/api/projects/:id/git-status` route and its `/internal/git-status`
 * remote-host twin) can tell "not a repo" (durable — no point ever calling
 * `getGitStatus` here) apart from "repo exists but `git status` itself
 * failed" (transient — the caller should treat a `null` result as
 * "unavailable right now", not "nothing to show"). Never throws.
 *
 * `cwd` here carries the exact same trust guarantee as `getGitStatus`'s own
 * (an already-resolved project cwd or an agent-side value already passed
 * through `resolveWithinRoots`, never a raw request value) — this function
 * simply extracted the guard+existence-check `getGitStatus` already did
 * inline, so it inherits that guarantee rather than introducing a new one.
 * The guard is the shared isSafeAbsolutePath (safe-path.ts): a relative cwd,
 * or one with a ".." segment, is "not a repo" (issue #3762). CodeQL's
 * js/path-injection query flags the `existsSync` call below regardless
 * (alert #48) — it did so under the old inline `path.normalize` shape too,
 * as it did git-remote.ts's (alerts #12/#13): neither shape is one the query
 * models as a sanitizer. Dismissed in GHAS as a false positive rather than
 * reshaping working, already-reviewed code to satisfy the tool.
 */
export function isGitRepo(cwd: string): boolean {
  if (!isSafeAbsolutePath(cwd)) {
    return false;
  }
  return existsSync(path.join(cwd, ".git"));
}

/**
 * Best-effort git status for `cwd`: branch, short hash, ahead/behind vs.
 * upstream, per-file status, and clean/conflict flags — or `null` when
 * `cwd` isn't a git repo (or `git` itself fails). Never throws. Cached for
 * `CACHE_TTL_MS`. Callers that need to distinguish "not a repo" from "git
 * itself failed" should check `isGitRepo(cwd)` first (or alongside) rather
 * than inferring it from this function's `null`, which collapses both cases.
 *
 * `opts.forceFresh` bypasses the cache read (a fresh result is still
 * written to it, so it also refreshes what subsequent cached callers see)
 * — for a caller like task-promote.ts's dirty-tree gate, where a stale
 * "clean" read served from up to CACHE_TTL_MS ago could let a push
 * silently exclude work an agent committed moments before approve ran.
 * Every other caller (the sidebar polls) keeps the cached read;
 * this is opt-in, not a behavior change for them.
 */
export async function getGitStatus(
  cwd: string,
  opts: { forceFresh?: boolean } = {},
): Promise<GitStatus | null> {
  if (!isGitRepo(cwd)) return null;

  if (!opts.forceFresh) {
    const cached = cache.get(cwd);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return cached.result;
    }
  }
  const pending = inFlight.get(cwd);
  if (pending) return pending;

  const promise = runGitStatus(cwd)
    .then((output) => {
      if (output === null) return null;
      const result = parsePorcelainV2(output);
      cache.set(cwd, { ts: Date.now(), result });
      return result;
    })
    .finally(() => {
      inFlight.delete(cwd);
    });
  inFlight.set(cwd, promise);
  return promise;
}

/** Exported for tests only — production never needs to clear this. */
export function clearGitStatusCacheForTests(): void {
  failures.clear();
  cache.clear();
  inFlight.clear();
}
