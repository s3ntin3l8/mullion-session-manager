// Issue #4329 — the git limits of the worktree operations, on the host that runs
// them.
import { GIT_TREE_KILL_WAIT_MS } from "./git-run.js";

/** One git command of a worktree operation, other than the ones below. */
export const WORKTREE_GIT_TIMEOUT_MS = 15_000;
/** `git worktree add`: 2-3 s normally, far longer on a loaded host. */
export const WORKTREE_ADD_TIMEOUT_MS = 120_000;
export const WORKTREE_REBASE_TIMEOUT_MS = 60_000;
/** `git worktree remove` (#4643): a slow host needs far longer than a git read,
 * and a removal cut off halfway leaves a folder git cannot add on. */
export const WORKTREE_REMOVE_TIMEOUT_MS = 120_000;
/** removeFailedAdd's worst case: worktree remove, unlock, prune, then
 * rev-parse, merge-base, worktree list and update-ref for the branch. */
const FAILED_ADD_CLEANUP_MS = 7 * WORKTREE_GIT_TIMEOUT_MS;
/** One add that times out and is cleaned up. */
export const WORKTREE_ADD_ATTEMPT_MS =
  WORKTREE_ADD_TIMEOUT_MS + GIT_TREE_KILL_WAIT_MS + FAILED_ADD_CLEANUP_MS;

/** The waits between attempts to rename a folder that is still in use (#4643),
 * about 10 s in all. */
export const TASK_WORKTREE_RENAME_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 3_000, 3_250];

/** git-branch-ops.ts's own limits: one git command, and one fetch. */
export const BRANCH_OP_GIT_TIMEOUT_MS = 10_000;
export const BRANCH_OP_FETCH_TIMEOUT_MS = 30_000;
/** How long a conflicted rebase keeps starting blob reads to mark generated
 * files. Up to two reads per file would otherwise add minutes on a slow host. */
export const GENERATED_SCAN_BUDGET_MS = 60_000;
