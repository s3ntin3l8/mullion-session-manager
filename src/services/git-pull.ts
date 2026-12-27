import fs from "node:fs";
import { gitEnv, gitReadOnlyEnv } from "./git-env.js";
import {
  GIT_LOCK_RETRY_DELAYS_MS,
  GIT_TREE_KILL_WAIT_MS,
  isLockError,
  runGitResult,
  type GitResult,
  type GitTimeoutPolicy,
} from "./git-run.js";
import {
  clearPullTarget,
  inspectInterruptedPull,
  listUnexpectedFiles,
  PULL_CHECK_TIMEOUT_MS,
  recordPullTarget,
  removeKilledGitLock,
  type InterruptedPull,
} from "./git-pull-interrupted.js";
import { isGitRepo } from "./git-status.js";
import type { GitPullReason, GitPullResult } from "../shared/types.js";

export type { GitPullReason, GitPullResult };

// Git Pull (issue #745) — the mutating counterpart to git-fetch.ts.
// Fetch only updates remote-tracking refs, while Pull advances the local working
// tree using strict --ff-only semantics. A UI Pull must NEVER auto-create a
// merge commit or auto-rebase; any diverged history is a refusal.
//
// Same absolute-path + no-".."-segment guard, gitEnv(), and timeout posture
// as git-fetch.ts and git-branch-delete.ts.

export const PULL_FETCH_TIMEOUT_MS = 30_000;
// Also the finish action's `reset --hard`. A checkout far behind on a busy host
// writes thousands of files (#4549).
export const PULL_MERGE_TIMEOUT_MS = 300_000;
export const PULL_STATUS_TIMEOUT_MS = 5_000;
/** The reads and ref writes around the merge: the record, the cut-off check
 * and the tree-is-clean check, each at most PULL_CHECK_TIMEOUT_MS. */
const PULL_CHECKS_WORST_CASE_MS = 10 * PULL_CHECK_TIMEOUT_MS;
/** A pull's longest run: status, fetch, status, merge, the checks around it,
 * both lock-retry backoffs and a tree kill. */
export const PULL_WORST_CASE_MS =
  2 * PULL_STATUS_TIMEOUT_MS +
  PULL_FETCH_TIMEOUT_MS +
  PULL_MERGE_TIMEOUT_MS +
  PULL_CHECKS_WORST_CASE_MS +
  2 * GIT_LOCK_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) +
  GIT_TREE_KILL_WAIT_MS;
/** The finish action: the check, its file hashing and the reset, then a pull. */
export const PULL_FINISH_WORST_CASE_MS =
  PULL_WORST_CASE_MS + PULL_CHECKS_WORST_CASE_MS + PULL_MERGE_TIMEOUT_MS + GIT_TREE_KILL_WAIT_MS;

const INTERRUPTED_DETAIL = "An earlier pull was cut off before it finished.";

function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 10_000,
  env: NodeJS.ProcessEnv = gitEnv(),
): Promise<GitResult> {
  return runGitResult({ cwd, args, timeoutMs, env });
}

// The lock retry is the contract's own `lockRetryDelaysMs` option (#3692);
// isLockError moved with it and is re-exported here for existing importers.
export { isLockError };

function runGitWithLockRetry(
  cwd: string,
  args: string[],
  timeoutMs: number,
  onTimeout?: GitTimeoutPolicy,
): Promise<GitResult> {
  return runGitResult({
    cwd,
    args,
    timeoutMs,
    lockRetryDelaysMs: GIT_LOCK_RETRY_DELAYS_MS,
    ...(onTimeout ? { onTimeout } : {}),
  });
}

/** For a git command that writes files: the call returns only once git has
 * really ended, so the clone is not released while it still writes. */
function runGitOnWorktree(cwd: string, args: string[], timeoutMs: number): Promise<GitResult> {
  return runGitWithLockRetry(
    cwd,
    args,
    timeoutMs,
    process.platform === "win32" ? "kill-tree" : "await-close-escalate",
  );
}

export interface GitPullOptions {
  /** Finish a cut-off pull first. `confirm` names the files that may be
   * overwritten although they match neither version. */
  finish?: { confirm?: string[] };
  mergeTimeoutMs?: number;
}

// How old a lock file must be before Pull calls it orphaned. A deliberate
// heuristic, separate from the ~2.6 s retry budget above: real fetch/merge/commit
// locks are held for seconds, so anything this old almost certainly belongs to a
// killed process. The trade-off: an orphaned lock younger than this still
// reports `busy` until it crosses the threshold.
export const STALE_LOCK_AGE_MS = 10 * 60_000;
const LOCK_PATH = /Unable to create '([^']*\.lock)'/;

function formatAge(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

// A fresh object per call (a caller may annotate it). The lock stderr goes to
// the debug log, since the UI's `busy` copy does not render `detail`: an
// orphaned lock from a killed process stays diagnosable. A lock file that the
// stderr names and that is old enough is reported as `stale-lock` with its path
// and age so the user can remove it; it is never deleted here, since it may
// still belong to a live process.
function busyResult(stderr: string, now = Date.now()): GitPullResult {
  console.debug(`git pull: repository lock still held after retries: ${stderr.trim()}`);
  const lockPath = LOCK_PATH.exec(stderr)?.[1];
  if (lockPath) {
    try {
      const age = now - fs.statSync(lockPath).mtimeMs;
      if (age > STALE_LOCK_AGE_MS) {
        return {
          pulled: false,
          reason: "stale-lock",
          detail: `${lockPath} (${formatAge(age)} old)`,
        };
      }
    } catch {
      // Vanished between the failure and the stat: treat as plain contention.
    }
  }
  return {
    pulled: false,
    reason: "busy",
    detail: "Another git process is using this repository",
  };
}

/**
 * Executes a fast-forward git pull (`git merge --ff-only @{u}`) after fetching
 * from upstream. Never throws.
 *
 * Refusal reasons:
 * - `not-a-repo`: cwd is not a safe absolute path or not a git repository
 * - `unborn-head`: HEAD has no commits yet
 * - `detached-head`: checkout is in detached HEAD state
 * - `dirty-tree`: modified, staged, deleted or conflicted files, or untracked
 *   files the merge would overwrite; `detail` names them. Other untracked
 *   files do not stop a pull.
 * - `interrupted`: the changes are what an earlier, cut-off pull left behind
 * - `no-upstream`: current branch has no configured tracking branch
 * - `not-fast-forward`: local branch has diverged from upstream
 * - `already-up-to-date`: behind count is 0 (no-op success)
 * - `busy`: a git lock stayed held after a few retries (try again shortly)
 * - `stale-lock`: the held lock file is over 10 minutes old (likely orphaned)
 * - `pull-failed`: unexpected fetch or merge error
 */
export async function runGitPull(
  cwd: string,
  options: GitPullOptions = {},
): Promise<GitPullResult> {
  let branch: string | undefined;
  const result = await pullCheckedOutBranch(cwd, options, (name) => {
    branch = name;
  });
  return branch === undefined ? result : { ...result, branch };
}

/** Brings a cut-off pull's checkout to its target. Null when it did; otherwise
 * the answer to give, with nothing changed unless the reset itself failed. */
async function finishInterruptedPull(
  cut: InterruptedPull,
  confirm: string[],
  timeoutMs: number,
): Promise<GitPullResult | null> {
  const files = await listUnexpectedFiles(cut);
  if (files === null) {
    return {
      pulled: false,
      reason: "pull-failed",
      detail: "Could not compare the files with the cut-off pull's target",
    };
  }
  const named = new Set(confirm);
  if (named.size !== files.length || !files.every((file) => named.has(file))) {
    return { pulled: false, reason: "interrupted", detail: INTERRUPTED_DETAIL, files };
  }
  const reset = await runGitOnWorktree(
    cut.top,
    ["reset", "--quiet", "--hard", "--no-recurse-submodules", cut.target],
    timeoutMs,
  );
  if (reset.code !== 0) {
    if (reset.timedOut) await removeLockIfStillBehind(cut.top, cut.target);
    if (isLockError(reset.stderr)) return busyResult(reset.stderr);
    return {
      pulled: false,
      reason: "pull-failed",
      detail: reset.timedOut ? "git reset timed out" : reset.stderr.trim().slice(0, 300),
    };
  }
  await clearPullTarget(cut.top);
  return null;
}

/** For a merge or reset to `target` that hit its limit. HEAD moves last, so
 * one that had not moved leaves that git's own lock, whatever it had written. */
async function removeLockIfStillBehind(cwd: string, target: string): Promise<void> {
  const head = await runGit(cwd, ["rev-parse", "HEAD"], PULL_CHECK_TIMEOUT_MS, gitReadOnlyEnv());
  if (head.code === 0 && head.stdout.trim() !== target) await removeKilledGitLock(cwd);
}

/** A `dirty-tree` answer naming up to three of the files. */
function dirtyTree(what: string, files: string[]): GitPullResult {
  const more = files.length - 3;
  const listed = files.slice(0, 3).join(", ") + (more > 0 ? ` and ${more} more` : "");
  return { pulled: false, reason: "dirty-tree", detail: `${what}: ${listed}` };
}

/** git's refusals to overwrite or delete untracked files; it has changed nothing. */
const UNTRACKED_IN_THE_WAY =
  /untracked working tree files would be (overwritten|removed)|would lose untracked files/;

/** After a merge that did not succeed: "interrupted" when it left a half
 * written tree, else the record goes if the tree is clean. */
async function afterFailedMerge(
  cwd: string,
  target: string,
  merge: GitResult,
): Promise<GitPullResult | null> {
  if (merge.timedOut) await removeLockIfStillBehind(cwd, target);
  // A merge stopped by a lock wrote nothing: a user's untracked file in the
  // way must not pass for its remains.
  if (!isLockError(merge.stderr) && (await inspectInterruptedPull(cwd))) {
    return { pulled: false, reason: "interrupted", detail: INTERRUPTED_DETAIL };
  }
  // Only a merge cut off at its limit can have left new, untracked files.
  const status = await runGit(
    cwd,
    ["status", "--porcelain", ...(merge.timedOut ? [] : ["--untracked-files=no"])],
    PULL_CHECK_TIMEOUT_MS,
    gitReadOnlyEnv(),
  );
  if (status.code === 0 && status.stdout === "") await clearPullTarget(cwd);
  return null;
}

async function pullCheckedOutBranch(
  cwd: string,
  { finish, mergeTimeoutMs = PULL_MERGE_TIMEOUT_MS }: GitPullOptions,
  onBranch: (name: string) => void,
): Promise<GitPullResult> {
  if (!isGitRepo(cwd)) {
    return { pulled: false, reason: "not-a-repo" };
  }

  // Pre-flight status check before making network calls
  const statusRes = await runGit(
    cwd,
    ["status", "--porcelain=v2", "--branch", "-z"],
    PULL_STATUS_TIMEOUT_MS,
    gitReadOnlyEnv(),
  );
  if (statusRes.code !== 0) {
    return {
      pulled: false,
      reason: "pull-failed",
      detail: statusRes.stderr.trim().slice(0, 300) || "Failed to inspect git status",
    };
  }

  const records = statusRes.stdout.split("\0");
  let isUnborn = false;
  let isDetached = false;
  let hasUpstream = false;
  let hasUntracked = false;
  const changed: string[] = [];
  const conflicted: string[] = [];

  for (let i = 0; i < records.length; i++) {
    const line = records[i];
    if (line.startsWith("# branch.oid (initial)")) {
      isUnborn = true;
    } else if (line.startsWith("# branch.head (detached)")) {
      isDetached = true;
    } else if (line.startsWith("# branch.head ")) {
      onBranch(line.slice("# branch.head ".length).trim());
    } else if (line.startsWith("# branch.upstream ")) {
      hasUpstream = true;
    } else if (line.startsWith("1 ")) {
      changed.push(line.split(" ").slice(8).join(" "));
    } else if (line.startsWith("2 ")) {
      changed.push(line.split(" ").slice(9).join(" "));
      i++; // the path it was renamed from is a record of its own
    } else if (line.startsWith("u ")) {
      conflicted.push(line.split(" ").slice(10).join(" "));
    } else if (line.startsWith("? ")) {
      hasUntracked = true;
    }
  }

  if (isUnborn) {
    return { pulled: false, reason: "unborn-head", detail: "Current branch has no commits" };
  }
  if (isDetached) {
    return { pulled: false, reason: "detached-head", detail: "Cannot pull with detached HEAD" };
  }
  if (conflicted.length > 0) return dirtyTree("Unresolved merge conflicts", conflicted);
  let finished = false;
  // Untracked files alone are no reason to refuse, but they can be all that a
  // cut-off pull left.
  const cut = changed.length > 0 || hasUntracked ? await inspectInterruptedPull(cwd) : null;
  if (cut) {
    if (!finish) return { pulled: false, reason: "interrupted", detail: INTERRUPTED_DETAIL };
    const refused = await finishInterruptedPull(cut, finish.confirm ?? [], mergeTimeoutMs);
    if (refused) return refused;
    finished = true;
  } else if (changed.length > 0) {
    return dirtyTree("Uncommitted changes", changed);
  } else if (!hasUntracked) {
    // A record left by a pull that was repaired some other way.
    await clearPullTarget(cwd);
  }
  if (!hasUpstream) {
    return {
      pulled: false,
      reason: "no-upstream",
      detail: "No upstream tracking branch configured",
    };
  }

  // Fetch remote-tracking refs
  const fetchRes = await runGitWithLockRetry(
    cwd,
    ["fetch", "--quiet", "--prune"],
    PULL_FETCH_TIMEOUT_MS,
  );
  if (fetchRes.code !== 0) {
    if (isLockError(fetchRes.stderr)) return busyResult(fetchRes.stderr);
    const trimmed = fetchRes.stderr.trim();
    return {
      pulled: false,
      reason: "pull-failed",
      detail: trimmed.length > 0 ? trimmed.slice(0, 300) : "git fetch failed",
    };
  }

  // Inspect status after fetch
  const postFetchStatus = await runGit(
    cwd,
    ["status", "--porcelain=v2", "--branch"],
    PULL_STATUS_TIMEOUT_MS,
    gitReadOnlyEnv(),
  );
  if (postFetchStatus.code !== 0) {
    return {
      pulled: false,
      reason: "pull-failed",
      detail:
        postFetchStatus.stderr.trim().slice(0, 300) || "Failed to inspect git status after fetch",
    };
  }

  let behind = 0;
  for (const line of postFetchStatus.stdout.split("\n")) {
    if (line.startsWith("# branch.ab ")) {
      const match = line.match(/^# branch\.ab \+(\d+) -(\d+)/);
      if (match) {
        behind = Number(match[2]);
      }
    }
  }

  if (behind === 0) {
    return finished ? { pulled: true } : { pulled: true, reason: "already-up-to-date" };
  }

  // The merge's target is recorded first, so that a cut-off merge can be told
  // apart from the user's own changes. That commit is what gets merged: a fetch
  // by someone else cannot move it in between.
  const upstream = await runGit(cwd, ["rev-parse", "--verify", "@{u}^{commit}"]);
  if (upstream.code !== 0) {
    return { pulled: false, reason: "pull-failed", detail: upstream.stderr.trim().slice(0, 300) };
  }
  const target = upstream.stdout.trim();
  const record = await recordPullTarget(cwd, target);
  if (record.code !== 0) {
    if (isLockError(record.stderr)) return busyResult(record.stderr);
    return { pulled: false, reason: "pull-failed", detail: record.stderr.trim().slice(0, 300) };
  }

  // Fast-forward merge upstream
  const mergeRes = await runGitOnWorktree(
    cwd,
    ["-c", "core.quotePath=false", "merge", "--ff-only", target],
    mergeTimeoutMs,
  );
  if (mergeRes.code === 0) {
    await clearPullTarget(cwd);
    return { pulled: true };
  }

  // Before looking for a cut-off pull: the files in the way are the user's own,
  // yet would pass for what this pull writes.
  if (UNTRACKED_IN_THE_WAY.test(mergeRes.stderr)) {
    await clearPullTarget(cwd);
    const files = mergeRes.stderr.split("\n").filter((line) => line.startsWith("\t"));
    return dirtyTree(
      "Untracked files in the way",
      files.map((line) => line.slice(1)),
    );
  }

  const cutOff = await afterFailedMerge(cwd, target, mergeRes);
  if (cutOff) return cutOff;
  if (isLockError(mergeRes.stderr)) return busyResult(mergeRes.stderr);
  if (mergeRes.timedOut) {
    return { pulled: false, reason: "pull-failed", detail: "git merge timed out" };
  }

  const stderr = mergeRes.stderr.trim();
  if (/Not possible to fast-forward|not fast-forward/i.test(stderr)) {
    return {
      pulled: false,
      reason: "not-fast-forward",
      detail: "Branch has diverged from upstream",
    };
  }

  return {
    pulled: false,
    reason: "pull-failed",
    detail: stderr.length > 0 ? stderr.slice(0, 300) : undefined,
  };
}
