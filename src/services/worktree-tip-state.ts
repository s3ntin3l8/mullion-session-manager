// The evidence `branchHasNothingToMerge` (task-review-end.ts) needs before it
// may end a task as superseded (issue #2135), read on whichever host holds the
// worktree: served by /internal/git-worktree/tip-state on a remote agent.
// DB-less and never throws, so it runs unchanged on an agent.
import { getDefaultBaseRef, getDiffStats } from "./git-diff.js";
import { operationInProgress } from "./git-branch-ops.js";
import { resolveCommitSha } from "./git-refs.js";
import { isGitRepo } from "./git-status.js";

export interface WorktreeTipState {
  /** The worktree's HEAD; null when it does not resolve. */
  headSha: string | null;
  /** `refs/heads/<branch>`; null when the branch does not exist. */
  branchSha: string | null;
  /** A rebase, merge, cherry-pick or revert is stopped mid-way. */
  operationInProgress: boolean;
  /** The base the diff was taken against; null when none resolved. */
  baseRef: string | null;
  /** Files changed against `baseRef`; null when the diff could not be read. */
  filesChanged: number | null;
}

/**
 * HEAD, the branch tip, whether an operation is stopped mid-way, and the
 * number of files changed against `baseRef` (the repo's default base, read
 * without a fetch, when omitted). Anything unreadable is null rather than a
 * value a caller could mistake for an answer: in particular `filesChanged` is
 * never 0 for "could not tell".
 */
export async function readWorktreeTipState(
  cwd: string,
  branch: string,
  baseRef?: string,
): Promise<WorktreeTipState> {
  if (!isGitRepo(cwd)) {
    return {
      headSha: null,
      branchSha: null,
      operationInProgress: false,
      baseRef: null,
      filesChanged: null,
    };
  }
  const [headSha, branchSha, inProgress] = await Promise.all([
    resolveCommitSha(cwd, "HEAD"),
    resolveCommitSha(cwd, `refs/heads/${branch}`),
    operationInProgress(cwd),
  ]);
  const base = baseRef ?? (await getDefaultBaseRef(cwd, { fresh: true }));
  const baseSha = base === null ? null : await resolveCommitSha(cwd, base);
  const stats =
    base === null || baseSha === null ? null : await getDiffStats(cwd, base, { fresh: true });
  return {
    headSha,
    branchSha,
    operationInProgress: inProgress,
    baseRef: baseSha === null ? null : base,
    filesChanged: stats?.filesChanged ?? null,
  };
}
