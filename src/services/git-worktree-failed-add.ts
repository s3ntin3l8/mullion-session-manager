// Issue #4272 — what a failed or half-finished `git worktree add -b` leaves
// behind, and what of it may be removed; and the one way an add is run. Used by
// git-worktree.ts and git-worktree-transfer.ts.
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { longPathArgs } from "./git-env.js";
import { listWorktrees } from "./git-refs.js";
import { runGitResult, type GitResult } from "./git-run.js";
import { WORKTREE_ADD_TIMEOUT_MS, WORKTREE_GIT_TIMEOUT_MS } from "./git-worktree-timeouts.js";

function git(cwd: string, args: string[]): Promise<GitResult> {
  return runGitResult({ cwd, args, timeoutMs: WORKTREE_GIT_TIMEOUT_MS });
}

export const WORKTREE_ADD_TIMEOUT_MESSAGE = `git worktree add did not finish within ${WORKTREE_ADD_TIMEOUT_MS / 1000} s; the host may be overloaded`;

/** Runs a `git worktree add` (`args` is the whole command). A timeout stops its
 * checkout subprocess too, so nothing is still writing during the cleanup. That
 * kill leaves git no chance to tidy up: the caller must, with removeFailedAdd. */
export function runWorktreeAdd(cwd: string, args: string[]): Promise<GitResult> {
  return runGitResult({ cwd, args, timeoutMs: WORKTREE_ADD_TIMEOUT_MS, onTimeout: "kill-tree" });
}

/** Runs an add at `worktreePath` (inside `baseDir`) that creates no branch. On a
 * timeout, what it left at the path is removed, so a retry neither collides with
 * it nor adopts a half-written checkout. */
export async function addWorktreeWithoutBranch(
  cwd: string,
  args: string[],
  baseDir: string,
  worktreePath: string,
): Promise<GitResult> {
  // A path outside `baseDir` counts as existing, so it is never removed.
  const target = path.resolve(worktreePath);
  const pathExisted = !target.startsWith(path.resolve(baseDir) + path.sep) || existsSync(target);
  const result = await runWorktreeAdd(cwd, args);
  if (result.timedOut && !pathExisted) {
    await removeFailedAdd(cwd, { baseDir, worktreePath, branch: null, baseSha: null });
  }
  return result;
}

/** The commit `ref` names, or null when it does not resolve. */
export async function commitOf(cwd: string, ref: string): Promise<string | null> {
  const result = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return result.code === 0 ? result.stdout.trim() : null;
}

/**
 * Deletes local `branch` only when it holds no commit beyond `baseRef` and no
 * worktree has it checked out. `update-ref -d <ref> <tip>` refuses if the
 * branch moved since it was read, so a commit landing in between survives.
 * True when the branch is gone.
 */
export async function deleteBranchWithoutCommits(
  cwd: string,
  branch: string,
  baseRef: string,
): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  const tip = await commitOf(cwd, ref);
  if (tip === null) return true;
  if ((await git(cwd, ["merge-base", "--is-ancestor", tip, baseRef])).code !== 0) return false;
  const worktrees = await listWorktrees(cwd);
  if (worktrees === null || worktrees.some((w) => w.branch === branch)) return false;
  return (await git(cwd, ["update-ref", "-d", ref, tip])).code === 0;
}

/**
 * Removes what a failed `git worktree add -b` created. git itself leaves the
 * new branch behind when the checkout fails, and the directory and its
 * registration too when it is killed. Only what was absent before the add is
 * touched: `worktreePath` is null when something was already at the path,
 * `branch` is null when the branch already existed. The directory is only ever
 * deleted from inside `baseDir`. Best-effort; never throws.
 */
export async function removeFailedAdd(
  cwd: string,
  {
    baseDir,
    worktreePath,
    branch,
    baseSha,
  }: {
    baseDir: string;
    worktreePath: string | null;
    branch: string | null;
    baseSha: string | null;
  },
): Promise<void> {
  try {
    if (worktreePath !== null) {
      // Twice --force: a killed add leaves its registration locked.
      const removed = await git(cwd, [
        ...longPathArgs(),
        "worktree",
        "remove",
        "--force",
        "--force",
        worktreePath,
      ]);
      if (removed.code !== 0) {
        // Resolve-then-prefix, inline: the shape CodeQL's js/path-injection
        // recognizes as a guard on both calls.
        const target = path.resolve(worktreePath);
        if (target.startsWith(path.resolve(baseDir) + path.sep) && existsSync(target)) {
          await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        }
        // Fails harmlessly when this add never registered the path.
        await git(cwd, [...longPathArgs(), "worktree", "unlock", worktreePath]);
        await git(cwd, ["worktree", "prune"]);
      }
    }
    if (branch !== null && baseSha !== null) {
      await deleteBranchWithoutCommits(cwd, branch, baseSha);
    }
  } catch {
    // A locked file (Windows) can refuse the removal. The add's own failure is
    // what the caller reports; the next claim's orphan clear tries again.
  }
}
