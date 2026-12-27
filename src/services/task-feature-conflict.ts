// #4621 — a feature build's pull request that conflicts with the default branch
// goes back to its orchestrator, which merges the default branch in. The
// automatic rebase every other task gets would flatten the merged parts.
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { getPullRequestByNumber } from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { isTaskHostHeld } from "./session-live-info.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { parkOffBranch } from "./task-off-branch.js";
import { autoReturnTask } from "./task-reconciler-auto-return.js";
import { discardRecreatedWorktree, recreateDoneTaskWorktree } from "./task-reopen-worktree.js";
import { createRetryBackoff } from "./task-retry-backoff.js";
import { holdConflictingReview } from "./task-review-gate.js";
import { hasIngestedCurrentReview } from "./task-review-handle.js";
import { runTaskStep, runTaskWork } from "./task-slow-work.js";
import { recordTaskTransition } from "./task-state.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

const CHECK_MS = 2 * 60_000;
const checks = createRetryBackoff<number>({ ttlMs: CHECK_MS, maxTtlMs: CHECK_MS, maxEntries: 500 });

/** Approved already, so back to review first: only a task there can be returned.
 * The approval is not carried, as what is merged will not be what was approved. */
async function reopenDone(app: FastifyInstance, task: TaskRow, project: ProjectRow) {
  const label = "feature conflict";
  const recreated = await recreateDoneTaskWorktree(app, task, project, label);
  if (!recreated.ok) {
    if (recreated.broken) parkOffBranch(app, task, recreated.reason);
    return undefined;
  }
  const { worktree } = recreated;
  const reopened = app.db
    .update(tasks)
    .set({
      status: "reviewing",
      reviewingAt: new Date(),
      completedAt: null,
      mergeRequestedAt: null,
      openThreadsAccepted: null,
      mergeError: null,
      mergeWaiting: false,
      mergeOverrideHeadSha: null,
      staleBaseRefreshes: 0,
      worktreePath: worktree.path,
      branchName: worktree.branch,
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "done"), isNull(tasks.mergedAt)))
    .returning()
    .get();
  if (!reopened) {
    await discardRecreatedWorktree(app, task, project, worktree, label);
    return undefined;
  }
  recordTaskTransition(app, {
    taskId: task.id,
    projectId: task.projectId,
    from: "done",
    to: "reviewing",
    via: "feature-conflict",
  });
  await syncTaskTransition(app, reopened, project, "reopened", {
    message:
      "Back in review: the pull request conflicts with the default branch. The orchestrator is sent to merge it in.",
  });
  return reopened;
}

/** Whether this task's conflict is this sweep's: the review dispatch returns a
 * task that has no review yet, and a parked one waits for a person. */
function isDue(task: TaskRow): boolean {
  if (task.needsHumanReason === "off-branch") return false;
  if (task.status === "done") return task.endedSupersededAt === null;
  return (
    task.needsHumanReason === null &&
    task.pendingReviewReturn === null &&
    hasIngestedCurrentReview(task)
  );
}

export async function processFeatureConflicts(app: FastifyInstance): Promise<void> {
  const config = resolveTaskMasterConfig(app);
  if (!config.enabled) return;
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.featureMode, true),
        inArray(tasks.status, ["reviewing", "done"]),
        isNotNull(tasks.prNumber),
        isNull(tasks.mergedAt),
        isNull(tasks.archivedAt),
      ),
    )
    .all();
  for (const { task, project } of rows) {
    await runTaskStep(app, task.id, "featureConflicts", async () => {
      if (!isDue(task) || isTaskHostHeld(app, task)) return;
      if (!checks.shouldAttempt(task.id, Date.now())) return;
      if (await isProjectGitHubPaused(app, project)) return;
      checks.record(task.id, Date.now());
      try {
        const ref = await resolveRepoRef(app, project);
        const token = ref && (await resolveGitHubToken(app, ref, "read"));
        if (!token) return;
        const pr = await getPullRequestByNumber(token, ref.owner, ref.repo, task.prNumber!);
        if (pr.state !== "open" || pr.mergeableState !== "dirty") return;
        let reviewing: TaskRow | undefined = task;
        if (task.status === "done") {
          reviewing = undefined;
          await runTaskWork(app, task.id, async () => {
            reviewing = await reopenDone(app, task, project);
          });
        }
        if (!reviewing) return;
        await holdConflictingReview(app, reviewing, project, pr.baseRef, config, autoReturnTask);
      } catch (err) {
        app.log.warn({ err, taskId: task.id }, "task reconcile: feature conflict check failed");
      }
    });
  }
}
