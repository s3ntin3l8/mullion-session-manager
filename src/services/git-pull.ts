import fs from "node:fs";
import { gitEnv, gitReadOnlyEnv } from "./git-env.js";
import { GIT_LOCK_RETRY_DELAYS_MS, isLockError, runGitResult, type GitResult } from "./git-run.js";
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
export const PULL_MERGE_TIMEOUT_MS = 10_000;
export const PULL_STATUS_TIMEOUT_MS = 5_000;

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

function runGitWithLockRetry(cwd: string, args: string[], timeoutMs: number): Promise<GitResult> {
  return runGitResult({ cwd, args, timeoutMs, lockRetryDelaysMs: GIT_LOCK_RETRY_DELAYS_MS });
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
 * - `dirty-tree`: uncommitted changes or merge conflicts present
 * - `no-upstream`: current branch has no configured tracking branch
 * - `not-fast-forward`: local branch has diverged from upstream
 * - `already-up-to-date`: behind count is 0 (no-op success)
 * - `busy`: a git lock stayed held after a few retries (try again shortly)
 * - `stale-lock`: the held lock file is over 10 minutes old (likely orphaned)
 * - `pull-failed`: unexpected fetch or merge error
 */
export async function runGitPull(cwd: string): Promise<GitPullResult> {
  let branch: string | undefined;
  const result = await pullCheckedOutBranch(cwd, (name) => {
    branch = name;
  });
  return branch === undefined ? result : { ...result, branch };
}

async function pullCheckedOutBranch(
  cwd: string,
  onBranch: (name: string) => void,
): Promise<GitPullResult> {
  if (!isGitRepo(cwd)) {
    return { pulled: false, reason: "not-a-repo" };
  }

  // Pre-flight status check before making network calls
  const statusRes = await runGit(
    cwd,
    ["status", "--porcelain=v2", "--branch"],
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

  const lines = statusRes.stdout.split("\n");
  let isUnborn = false;
  let isDetached = false;
  let hasUpstream = false;
  let isClean = true;
  let hasConflicts = false;

  for (const line of lines) {
    if (line.startsWith("# branch.oid (initial)")) {
      isUnborn = true;
    } else if (line.startsWith("# branch.head (detached)")) {
      isDetached = true;
    } else if (line.startsWith("# branch.head ")) {
      onBranch(line.slice("# branch.head ".length).trim());
    } else if (line.startsWith("# branch.upstream ")) {
      hasUpstream = true;
    } else if (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("? ")) {
      isClean = false;
    } else if (line.startsWith("u ")) {
      isClean = false;
      hasConflicts = true;
    }
  }

  if (isUnborn) {
    return { pulled: false, reason: "unborn-head", detail: "Current branch has no commits" };
  }
  if (isDetached) {
    return { pulled: false, reason: "detached-head", detail: "Cannot pull with detached HEAD" };
  }
  if (!isClean || hasConflicts) {
    return {
      pulled: false,
      reason: "dirty-tree",
      detail: hasConflicts
        ? "Worktree has unresolved merge conflicts"
        : "Worktree has uncommitted changes",
    };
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
    return { pulled: true, reason: "already-up-to-date" };
  }

  // Fast-forward merge upstream
  const mergeRes = await runGitWithLockRetry(
    cwd,
    ["merge", "--ff-only", "@{u}"],
    PULL_MERGE_TIMEOUT_MS,
  );
  if (mergeRes.code === 0) {
    return { pulled: true };
  }

  if (isLockError(mergeRes.stderr)) return busyResult(mergeRes.stderr);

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
