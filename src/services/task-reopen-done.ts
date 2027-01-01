// The one way a sweep puts an approved (`done`) task back into `reviewing`, so
// that its own worker fixes what stops the merge: a check that first went red
// after approve (task-post-approve-ci-fix.ts), a conflicting feature build
// (task-feature-conflict.ts) and a conflict of any other task (below).
import { and, eq, isNull, type SQL } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import { commandSupportsSeed } from "./task-agent-resolve.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { CLEARED_NEEDS_HUMAN, recordMergeError } from "./task-merge-human.js";
import { isConflictSpent, noteRebaseConflict } from "./task-next-step-facts.js";
import { parkOffBranch } from "./task-off-branch.js";
import type { RebaseConflictInfo } from "./task-prompt-git.js";
import { discardRecreatedWorktree, recreateDoneTaskWorktree } from "./task-reopen-worktree.js";
import { parkConflict } from "./task-repair-round.js";
import { recordTaskTransition } from "./task-state.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

export const POST_APPROVE_CONFLICT = "post-approve-conflict";

/**
 * Recreates the worktree approve removed and moves the task `done` ->
 * `reviewing`. CAS on `done` and unmerged (and `where`): a merge or an archive
 * wins. `reason` says why the worktree could not be recreated, null for a lost
 * race.
 */
export async function reopenDoneTask(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  opts: {
    label: string;
    via: string;
    /** Posted on the linked issue. */
    message: string;
    context?: Record<string, unknown>;
    set?: Partial<typeof tasks.$inferInsert>;
    where?: SQL;
  },
): Promise<{ ok: true } | { ok: false; reason: string | null }> {
  const recreated = await recreateDoneTaskWorktree(app, task, project, opts.label);
  if (!recreated.ok) {
    if (recreated.broken) parkOffBranch(app, task, recreated.reason);
    return { ok: false, reason: recreated.reason };
  }
  const { worktree } = recreated;
  const reopened = app.db
    .update(tasks)
    .set({
      status: "reviewing",
      // Every path into `reviewing` stamps it; readers ("in review since", the
      // review gate's grace, Hermes' dispatch key) take it at face value.
      reviewingAt: new Date(),
      completedAt: null,
      endedSupersededAt: null,
      supersededByPrNumber: null,
      supersededLeftoverFiles: null,
      // The next approve sets it again where the project merges on approve.
      // Elsewhere a person asked for this merge, so the request stays. A feature
      // build is approved, and so merged, by a person again.
      ...(project.mergeOnApprove || task.featureMode ? { mergeRequestedAt: null } : {}),
      openThreadsAccepted: null,
      mergeError: null,
      mergeWaiting: false,
      mergeBlockedThreads: null,
      mergeOverrideHeadSha: null,
      // A hold left from the merge must not stop the round that ends it.
      ...CLEARED_NEEDS_HUMAN,
      staleBaseRefreshes: 0,
      worktreePath: worktree.path,
      branchName: worktree.branch,
      ...opts.set,
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "done"), isNull(tasks.mergedAt), opts.where))
    .returning()
    .get();
  if (!reopened) {
    // The worktree recreated above belongs to nothing now: take it back out.
    await discardRecreatedWorktree(app, task, project, worktree, opts.label);
    return { ok: false, reason: null };
  }
  recordTaskTransition(app, {
    taskId: task.id,
    projectId: task.projectId,
    from: "done",
    to: "reviewing",
    via: opts.via,
    context: opts.context,
  });
  await syncTaskTransition(app, reopened, project, "reopened", { message: opts.message });
  return { ok: true };
}

/**
 * An approved task whose pull request conflicts with its base goes back to its
 * own worker through the repair round, which carries the approval. Returns
 * false, with the reason as the merge error, when a person has to resolve it:
 * without `autoApprove`, and once `isConflictSpent` says another round would not
 * help. That bound is on the task row, so it holds across reopens.
 */
export async function reopenForConflict(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  baseRef: string,
  /** Mullion's own rebase met the conflict, which GitHub may not report. */
  rebase?: { headSha: string; conflicts?: RebaseConflictInfo },
): Promise<boolean> {
  // processFeatureConflicts reopens those, whatever `autoApprove` says.
  if (task.featureMode || task.needsHumanReason === "off-branch") return false;
  const hold = (why: string) =>
    recordMergeError(app, task.id, `Conflicts with ${baseRef} — ${why}`);
  if (!project.autoApprove) {
    hold("needs manual resolution");
    return false;
  }
  if (!task.agentCommand || !commandSupportsSeed(task.agentCommand)) {
    hold("no seed-capable agent recorded for this task, needs manual resolution");
    return false;
  }
  if (isConflictSpent(task)) {
    parkConflict(app, task, baseRef);
    return false;
  }
  const result = await reopenDoneTask(app, task, project, {
    label: "post-approve conflict",
    via: POST_APPROVE_CONFLICT,
    message: `Back in review: the pull request conflicts with ${baseRef}. The worker is sent to resolve it.`,
  });
  if (result.ok) {
    if (rebase) noteRebaseConflict(task.id, rebase.headSha, rebase.conflicts);
    return true;
  }
  if (result.reason !== null) hold(result.reason);
  return false;
}
