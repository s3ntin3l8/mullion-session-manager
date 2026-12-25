// A task worktree that is behind its pull request (#4468). `pushBranch` leaves
// such a worktree on its older commit and reports success (#4326), while a
// session reviewer reads the worktree: the pull request head would be marked
// as reviewed without anyone having read it.
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { tasks } from "../db/schema.js";
import { adoptHostRemoteHead } from "./host-git.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { recordGithubSyncError } from "./task-github-sync.js";
import { worktreeAheadOfPr } from "./task-worktree-ahead.js";

type TaskRow = typeof tasks.$inferSelect;

export const BEHIND_HOLD_ERROR_PREFIX =
  "The worktree is behind the pull request and could not be fast-forwarded";

function clearBehindHold(app: FastifyInstance, task: TaskRow): void {
  if (!task.githubSyncError?.startsWith(BEHIND_HOLD_ERROR_PREFIX)) return;
  app.db.update(tasks).set({ githubSyncError: null }).where(eq(tasks.id, task.id)).run();
}

/**
 * Fast-forwards a behind worktree to `prHeadSha` before a session reviewer
 * starts. True means hold the review: the worktree is not on that head and
 * could not be moved there. A worktree with commits of its own is left to
 * `holdForUnpushedHead`.
 */
export async function holdForBehindWorktree(
  app: FastifyInstance,
  task: TaskRow,
  prHeadSha: string,
): Promise<boolean> {
  const { tip, carriesCommits } = await worktreeAheadOfPr(app, task, prHeadSha);
  if (tip === null || tip === prHeadSha || carriesCommits) {
    clearBehindHold(app, task);
    return false;
  }
  // `tip` is only non-null for a task with both of these.
  if (!task.worktreePath || !task.branchName) return false;
  // Re-checks under strict history that nothing local would be discarded.
  const adopted = await adoptHostRemoteHead(
    app,
    resolveTaskWorkerHost(app, task),
    task.worktreePath,
    task.branchName,
    prHeadSha,
  );
  const outcome = adopted.ok ? adopted.value : null;
  // Diverged after all (the comparison above could not tell): not this hold's case.
  const diverged = outcome?.outcome === "refused" && outcome.reason === "local-only-commits";
  if (outcome?.outcome === "adopted" || outcome?.outcome === "already-in-sync" || diverged) {
    if (outcome.outcome === "adopted") {
      app.log.info(
        { taskId: task.id, tip, prHeadSha },
        "task reconcile: fast-forwarded a behind worktree before the review",
      );
    }
    clearBehindHold(app, task);
    return false;
  }
  const why = !adopted.ok
    ? adopted.reason
    : adopted.value.outcome === "refused"
      ? adopted.value.reason
      : adopted.value.outcome === "failed"
        ? adopted.value.error
        : adopted.value.outcome;
  const message = `${BEHIND_HOLD_ERROR_PREFIX} (${why}). The review is held until the worktree is on the pull request head.`;
  if (task.githubSyncError !== message) {
    app.log.warn({ taskId: task.id, tip, prHeadSha, why }, `task reconcile: ${message}`);
    recordGithubSyncError(app, task.id, message);
  }
  return true;
}

/**
 * The commit a session review covered, given the pull request head at ingest:
 * the worktree's own tip when it lacks that head (it moved during the review).
 */
export async function sessionReviewedHead(
  app: FastifyInstance,
  task: TaskRow,
  prHeadSha: string,
): Promise<string> {
  const { tip, carriesCommits } = await worktreeAheadOfPr(app, task, prHeadSha);
  return tip !== null && !carriesCommits ? tip : prHeadSha;
}
