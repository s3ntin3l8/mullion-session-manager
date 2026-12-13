// A red NON-required check that first ran after the task was approved.
//
// Task Master keeps a task's PR in draft until approve (task-promote.ts, "the
// ONLY undraft point"), and a check that skips draft PRs (a visual or screenshot
// check, say) therefore runs for the first time on the un-draft, after the task
// is already `done`. The red-CI return only acts on `reviewing` tasks, so before
// this nothing ever showed that check to a worker: the merge sweep recorded
// "Held: a non-required check is red" and waited for a human (seen on
// branchDAM #710/#713, a red `visual / health`).
//
// So attemptMerge's `unstable` arm puts the task back into `reviewing`, with its
// worktree recreated (approve removed it). From there the ordinary red-CI return
// (`attemptReturnRedCiToWorker`) owns it exactly as it would have owned a check
// that ran before approve: one worker round, the approval carried through the
// fix as every CI round carries it (the worker can ask for a re-review), the
// rerun arm for a flake, and the park for a check no change can fix. Auto-approve
// then approves the fixed head and the merge request is re-armed.
//
// Bounded: once per head and MAX_POST_APPROVE_CI_FIXES per task, gated on
// `project.autoApprove` (the same "nobody is watching" opt-in), and never on a
// head a human already chose to merge past ("Merge anyway").
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { projects } from "../db/schema.js";
import { tasks } from "../db/schema.js";
import { forceRemoveCheckout } from "./checkout-removal.js";
import { deriveTaskBranchName, deriveWorktreePath } from "./git-worktree.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import { resolveBackend } from "./session-backend.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { commandSupportsSeed } from "./task-agent-resolve.js";
import { isCodeScanningCheck } from "./task-ci-return-hold.js";
import { REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { neutraliseCiHoldCommentText } from "./task-decisions.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { recordTaskTransition } from "./task-state.js";

/** Times a `done` task is put back into review for a post-approve red check. */
export const MAX_POST_APPROVE_CI_FIXES = 2;

export type PostApproveCiFixOutcome = "reopened" | "skipped";

type PostApproveCiFixInput = {
  headSha: string;
  redChecks: { name: string; app?: string | null }[];
};

/**
 * Put a `done` task whose PR is held by red non-required checks (`redChecks`,
 * already filtered to red by the caller) on `headSha` back into `reviewing`, so
 * the red-CI return sends its worker to fix them. Returns "skipped" — and the
 * caller records the hold exactly as before — when any guard says no or the
 * worktree cannot be recreated. Never throws: the hold must still be recorded.
 */
export async function reopenForPostApproveRedCheck(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: PostApproveCiFixInput,
): Promise<PostApproveCiFixOutcome> {
  try {
    // A code-scanning check is never the worker's: reopening for one would only
    // park the task again, and take "Merge anyway" away with it.
    const redChecks = current.redChecks.filter((c) => !isCodeScanningCheck(c));
    return await reopen(app, task, project, { ...current, redChecks });
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, headSha: current.headSha },
      "task post-approve CI fix: failed — leaving the hold to a human this tick",
    );
    return "skipped";
  }
}

/** The guards, in one place so the reasons stay readable. */
function mayReopen(
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: PostApproveCiFixInput,
  now: number,
  maxRounds: number,
): boolean {
  if (!project.autoApprove || task.status !== "done" || task.mergedAt !== null) return false;
  if (current.redChecks.length === 0) return false;
  if (task.postApproveCiFixHeadSha === current.headSha) return false;
  if (task.postApproveCiFixAttempts >= MAX_POST_APPROVE_CI_FIXES) return false;
  // The red-CI return that owns a reopened task shares the round cap and only
  // posts a cap notice at it: reopening then strands the task in `reviewing`
  // with no worker, no merge attempt and no "Merge anyway" (which needs `done`).
  if (task.autoReturnRounds >= maxRounds) return false;
  // A human chose to merge this head past its red checks: that decision stands.
  if (task.mergeOverrideHeadSha === current.headSha) return false;
  // The worker already had its round for this exact head while reviewing (the
  // check ran before approve, and a human approved past the park to use "Merge
  // anyway"): reopening would only park it again and undo that approve.
  if (task.ciReturnHeadSha === current.headSha) return false;
  // The CI return re-seeds the task's own agent; without one there is no worker.
  if (!task.agentCommand || !commandSupportsSeed(task.agentCommand)) return false;
  // An auto-rebase worker owns the worktree while its attempt is live.
  return !(
    task.rebaseStartedAt !== null && now - task.rebaseStartedAt.getTime() < REBASE_ATTEMPT_STALE_MS
  );
}

async function reopen(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: PostApproveCiFixInput,
): Promise<PostApproveCiFixOutcome> {
  const maxRounds = resolveMaxAutoReturnRounds(
    project,
    resolveTaskMasterConfig(app).maxAutoReturnRounds,
  );
  if (!mayReopen(task, project, current, Date.now(), maxRounds)) return "skipped";

  // Approve removed the worktree (cleanupTaskWorktree on `-> done`); the worker
  // round needs it back, on the host that holds it, the way auto-rebase does.
  const workerHostId = resolveTaskWorkerHost(app, task);
  const workerCwd = projectCwdOnHost(project, workerHostId, parseHostCwds(project.hostCwds));
  if (workerCwd === null) return "skipped";
  const backend = resolveBackend(app, workerHostId);
  const branchName = task.branchName ?? deriveTaskBranchName(task);
  const stalePath = deriveWorktreePath(workerCwd, branchName);
  await forceRemoveCheckout(app, project.id, workerHostId, stalePath, workerCwd).catch((err) => {
    app.log.warn({ err, taskId: task.id, stalePath }, "post-approve CI fix: stale worktree kept");
  });
  const worktree = await backend.resumeTaskWorktree(workerCwd, branchName);
  if (!worktree) {
    app.log.warn(
      { taskId: task.id, branchName },
      "task post-approve CI fix: could not recreate the worktree, leaving the hold to a human",
    );
    return "skipped";
  }

  // CAS on `done`, unmerged, and the attempt count read above: a merge, an
  // archive or a racing tick wins. The merge request is dropped here and
  // re-armed by the next approve (`approveTask` sets `mergeRequestedAt`).
  const updated = app.db
    .update(tasks)
    .set({
      status: "reviewing",
      // Every path into `reviewing` stamps it; readers ("in review since", the
      // review gate's grace, Hermes' dispatch key) take it at face value.
      reviewingAt: new Date(),
      completedAt: null,
      mergeRequestedAt: null,
      mergeError: null,
      mergeOverrideHeadSha: null,
      rebaseStartedAt: null,
      rebaseSpawnHeadSha: null,
      worktreePath: worktree.path,
      branchName: worktree.branch,
      postApproveCiFixHeadSha: current.headSha,
      postApproveCiFixAttempts: task.postApproveCiFixAttempts + 1,
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "done"),
        isNull(tasks.mergedAt),
        eq(tasks.postApproveCiFixAttempts, task.postApproveCiFixAttempts),
      ),
    )
    .run();
  if (updated.changes === 0) {
    // A merge or archive won the race: the worktree recreated above belongs to
    // nothing now, so take it back out. But a concurrent reopen of this same
    // task won with the same derived path and its worker is using it: leave it.
    const [now] = app.db
      .select({ status: tasks.status })
      .from(tasks)
      .where(eq(tasks.id, task.id))
      .all();
    if (now?.status === "reviewing") return "skipped";
    await forceRemoveCheckout(app, project.id, workerHostId, worktree.path, workerCwd).catch(
      (err) => {
        app.log.warn(
          { err, taskId: task.id, path: worktree.path },
          "post-approve CI fix: lost the reopen race and could not remove the recreated worktree",
        );
      },
    );
    return "skipped";
  }
  recordTaskTransition(app, {
    taskId: task.id,
    projectId: task.projectId,
    from: "done",
    to: "reviewing",
    via: "post-approve-ci",
    context: {
      headSha: current.headSha,
      checks: current.redChecks.map((c) => c.name),
      attempt: task.postApproveCiFixAttempts + 1,
    },
  });
  // Check names are not ours and the comment is markdown: neutralise mentions,
  // issue auto-links and markup, as the CI-hold comments do.
  const names = neutraliseCiHoldCommentText(current.redChecks.map((c) => c.name).join(", "));
  await syncTaskTransition(app, { ...task, status: "reviewing" }, project, "reopened", {
    message: `Back in review: ${names} first ran after approve (it skips draft pull requests) and is red. The worker is sent to fix it; the approval is carried.`,
  });
  return "reopened";
}
