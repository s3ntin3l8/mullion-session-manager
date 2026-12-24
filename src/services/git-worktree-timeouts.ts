// Issue #4329 — how long the worktree operations may take on the host that runs
// them, and so how long a primary must wait for a remote one. Kept free of
// service imports: the remote-host clients derive their request limits here.
import { GIT_TREE_KILL_WAIT_MS } from "./git-run.js";

/** One git command of a worktree operation, other than the ones below. */
export const WORKTREE_GIT_TIMEOUT_MS = 15_000;
/** `git worktree add`: 2-3 s normally, far longer on a loaded host. */
export const WORKTREE_ADD_TIMEOUT_MS = 120_000;
export const WORKTREE_REBASE_TIMEOUT_MS = 60_000;

/** removeFailedAdd's worst case: worktree remove, unlock, prune, then
 * rev-parse, merge-base, worktree list and update-ref for the branch. */
const FAILED_ADD_CLEANUP_MS = 7 * WORKTREE_GIT_TIMEOUT_MS;
/** One add that times out and is cleaned up. */
export const WORKTREE_ADD_ATTEMPT_MS =
  WORKTREE_ADD_TIMEOUT_MS + GIT_TREE_KILL_WAIT_MS + FAILED_ADD_CLEANUP_MS;

/** createWorktree: two rev-parse checks, then the add. */
export const WORKTREE_CREATE_WORST_CASE_MS = 2 * WORKTREE_GIT_TIMEOUT_MS + WORKTREE_ADD_ATTEMPT_MS;
/** checkoutBranchWorktree: a prune, then the add. */
export const WORKTREE_CHECKOUT_WORST_CASE_MS = WORKTREE_GIT_TIMEOUT_MS + WORKTREE_ADD_ATTEMPT_MS;
/** resumeTaskWorktree with `fromOrigin` on a diverged branch: two adds (the
 * temporary rebase worktree and the task's), a rebase and its abort, and up to
 * 12 other git commands around them. */
export const WORKTREE_RESUME_WORST_CASE_MS =
  2 * WORKTREE_ADD_ATTEMPT_MS + 2 * WORKTREE_REBASE_TIMEOUT_MS + 12 * WORKTREE_GIT_TIMEOUT_MS;
