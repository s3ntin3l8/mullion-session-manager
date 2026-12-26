// Issue #4329 — how long the worktree operations may take on the host that runs
// them, and so how long a primary must wait for a remote one. Kept free of
// service imports: the remote-host clients derive their request limits here.
import { GIT_TREE_KILL_WAIT_MS } from "./git-run.js";

/** One git command of a worktree operation, other than the ones below. */
export const WORKTREE_GIT_TIMEOUT_MS = 15_000;
/** `git worktree add`: 2-3 s normally, far longer on a loaded host. */
export const WORKTREE_ADD_TIMEOUT_MS = 120_000;
export const WORKTREE_REBASE_TIMEOUT_MS = 60_000;
/** `git worktree remove` (#4643): a slow host needs far longer than a git read,
 * and a removal cut off halfway leaves a folder git cannot add on. */
export const WORKTREE_REMOVE_TIMEOUT_MS = 120_000;
/** Deleting what git left behind cannot be cut off; this is what a request
 * waits for it. */
const LEFTOVER_REMOVE_ALLOWANCE_MS = 120_000;
/** removeWorktree: the removal, the leftover delete, then the prune. */
export const WORKTREE_REMOVE_WORST_CASE_MS =
  WORKTREE_REMOVE_TIMEOUT_MS +
  GIT_TREE_KILL_WAIT_MS +
  LEFTOVER_REMOVE_ALLOWANCE_MS +
  WORKTREE_GIT_TIMEOUT_MS +
  GIT_TREE_KILL_WAIT_MS;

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

/** The waits between attempts to rename a folder that is still in use (#4643),
 * about 10 s in all. */
export const TASK_WORKTREE_RENAME_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 3_000, 3_250];

/** repairTaskWorktree: two 10 s git calls to check the folder, counted twice to
 * leave room for a slow host, the rename retries, then a resume, which may be
 * `fromOrigin`. */
export const TASK_WORKTREE_REPAIR_WORST_CASE_MS =
  4 * 10_000 +
  TASK_WORKTREE_RENAME_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) +
  WORKTREE_RESUME_WORST_CASE_MS;

/** git-branch-ops.ts's own limits: one git command, and one fetch. */
export const BRANCH_OP_GIT_TIMEOUT_MS = 10_000;
export const BRANCH_OP_FETCH_TIMEOUT_MS = 30_000;
/** How long a conflicted rebase keeps starting blob reads to mark generated
 * files. Up to two reads per file would otherwise add minutes on a slow host. */
export const GENERATED_SCAN_BUDGET_MS = 60_000;
/** rebaseRemoteBranch: a fetch, one add, a rebase, up to 12 other git commands
 * around them, and the generated-file scan: its budget, plus the one read that
 * may have started just inside it. */
export const REBASE_REMOTE_WORST_CASE_MS =
  BRANCH_OP_FETCH_TIMEOUT_MS +
  WORKTREE_ADD_ATTEMPT_MS +
  WORKTREE_REBASE_TIMEOUT_MS +
  12 * BRANCH_OP_GIT_TIMEOUT_MS +
  GENERATED_SCAN_BUDGET_MS +
  BRANCH_OP_GIT_TIMEOUT_MS;
