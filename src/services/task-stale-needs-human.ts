// Clears stale `tasks.needsHumanReason` holds when the PR's live state on
// GitHub (mergeability, head SHA, check runs) no longer matches the hold.
//
// Runs from `reconcileTasks` on every tick, before the worker-status loop so
// tasks in `reviewing`/`done` are checked even when nothing is claimed or in
// progress. Every failure (rate limit, 502, unreadable worktree, missing
// token/repo) leaves the recorded reason untouched.
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import {
  computeCiStatus,
  fetchRunsForHeadChecked,
  isPassingCheckConclusion,
  latestCheckRunsByName,
} from "./github.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { classifyMergeReadiness } from "./merge-readiness.js";
import { readPrCheckRuns } from "./pr-check-runs.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { broadcastTaskEvent } from "./task-events.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { clearOffBranchHold } from "./task-off-branch.js";
import { worktreeAheadOfPr } from "./task-worktree-ahead.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

const CI_FAILED_REASONS = [
  "ci-unfixable",
  "ci-still-red",
  "ci-cancelled",
  "code-scanning-alerts",
] as const;
type CiFailedReason = (typeof CI_FAILED_REASONS)[number];

const STALE_CHECKABLE_REASONS = [
  "rebase-exhausted",
  "head-diverged",
  ...CI_FAILED_REASONS,
] as const;

type StaleCheckableReason = (typeof STALE_CHECKABLE_REASONS)[number];

// Match the sibling `processReviewingPrState` sweep: long-parked holds wait
// for a human indefinitely, so throttle per task and cap per sweep to avoid
// burning the install-wide GitHub budget.
const STALE_CHECK_INTERVAL_MS = 10 * 60_000;
const MAX_STALE_CHECKS_PER_SWEEP = 10;
const staleCheckedAt = new Map<number, number>();

/** Test-only reset for the per-task throttle map. */
export function resetStaleNeedsHumanChecksForTests(): void {
  staleCheckedAt.clear();
}

function isCiFailedReason(reason: string): reason is CiFailedReason {
  return (CI_FAILED_REASONS as readonly string[]).includes(reason);
}

function clearReason(
  app: FastifyInstance,
  task: TaskRow,
  reason: StaleCheckableReason,
  headSha: string,
  detail: string,
): boolean {
  const ciHold = isCiFailedReason(reason);
  const patch =
    reason === "rebase-exhausted"
      ? {
          needsHumanReason: null,
          mergeError: null,
          mergeWaiting: false,
          mergeBlockedThreads: null,
          mergeOverrideHeadSha: null,
        }
      : ciHold
        ? { autoReturnCapAnnouncedAt: null, ciRerunCount: 0, ...CLEARED_NEEDS_HUMAN }
        : { needsHumanReason: null };

  const conditions = [eq(tasks.id, task.id), eq(tasks.needsHumanReason, reason)];
  if (ciHold) {
    conditions.push(eq(tasks.lastReviewedHeadSha, headSha));
  }

  const updated = app.db
    .update(tasks)
    .set(patch)
    .where(and(...conditions))
    .run();
  if (updated.changes === 0) return false;
  staleCheckedAt.delete(task.id);

  app.log.info(
    {
      taskId: task.id,
      projectId: task.projectId,
      prNumber: task.prNumber,
      reason,
      headSha,
      via: "stale-reason-clear",
      detail,
    },
    "task reconcile: cleared stale needs-human reason",
  );
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "ingested",
    ts: Date.now(),
  });
  return true;
}

async function checkAndClearTask(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  reason: StaleCheckableReason,
): Promise<void> {
  const repoRef = await resolveRepoRef(app, project);
  const token = repoRef ? await resolveGitHubToken(app, repoRef, "read") : null;
  if (!repoRef || !token || task.prNumber === null) return;

  const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
  if (pr.merged || pr.state === "closed") return;

  if (reason === "rebase-exhausted") {
    const readiness = classifyMergeReadiness(pr);
    if (
      pr.mergeable === true &&
      readiness !== "dirty" &&
      readiness !== "computing" &&
      readiness !== "already-done"
    ) {
      clearReason(app, task, reason, pr.headSha, `PR is mergeable (${readiness})`);
    }
    return;
  }

  if (reason === "head-diverged") {
    const { tip } = await worktreeAheadOfPr(app, task, pr.headSha);
    if (tip !== null && tip === pr.headSha) {
      clearReason(app, task, reason, pr.headSha, "local head matches PR head");
    }
    return;
  }

  // Leave a CI park stamped on an older head to `reannounceCappedTasksAfterHumanPush`.
  if (task.lastReviewedHeadSha !== pr.headSha) return;

  // Match `releaseGreenRedCiPark`: read the Actions workflow-run aggregate
  // first so a workflow-only failure (no red check run) keeps the hold, and
  // require every latest check run to have completed passing so a pending
  // re-run or cancelled run does not lift the park only to re-park next tick.
  const { ok: runsAnswered, runs } = await fetchRunsForHeadChecked(
    token,
    repoRef.owner,
    repoRef.repo,
    pr.headSha,
  );
  if (!runsAnswered) return;
  const status = computeCiStatus(runs);
  if (status !== "success" && status !== null) return;

  const read = await readPrCheckRuns(app, task, token, repoRef, pr.headSha, "stale-reason-clear");
  if (!read.ok) return;
  const checkRuns = latestCheckRunsByName(read.runs);
  if (checkRuns.length === 0) return;

  if (checkRuns.every((c) => isPassingCheckConclusion(c.conclusion))) {
    clearReason(app, task, reason, pr.headSha, "all latest checks passed on parked head");
  }
}

export async function clearStaleNeedsHumanReasons(app: FastifyInstance): Promise<void> {
  if (!resolveTaskMasterConfig(app).enabled) return;

  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        inArray(tasks.status, ["reviewing", "done"]),
        isNotNull(tasks.prNumber),
        isNull(tasks.mergedAt),
        isNull(tasks.archivedAt),
        inArray(tasks.needsHumanReason, [...STALE_CHECKABLE_REASONS]),
      ),
    )
    .all();

  // `off-branch` (#4523) asks the worktree, not GitHub, and may have no PR yet.
  const offBranch = app.db
    .select()
    .from(tasks)
    .where(
      and(
        // A refused retry parks a `failed` task, a refused auto-rebase a `done`
        // one, and an issue closed or unlabeled meanwhile keeps the hold.
        inArray(tasks.status, ["reviewing", "done", "failed", "cancelled"]),
        isNull(tasks.archivedAt),
        eq(tasks.needsHumanReason, "off-branch"),
      ),
    )
    .all();

  const live = new Set([...rows.map((r) => r.task.id), ...offBranch.map((t) => t.id)]);
  for (const id of staleCheckedAt.keys()) {
    if (!live.has(id)) staleCheckedAt.delete(id);
  }

  const now = Date.now();
  // Its own count: these cost no GitHub calls and must not use up that budget.
  let offBranchChecked = 0;
  let checked = 0;
  for (const task of offBranch) {
    if (offBranchChecked >= MAX_STALE_CHECKS_PER_SWEEP) break;
    const last = staleCheckedAt.get(task.id);
    if (last !== undefined && now - last < STALE_CHECK_INTERVAL_MS) continue;
    staleCheckedAt.set(task.id, now);
    offBranchChecked++;
    await clearOffBranchHold(app, task);
  }
  for (const { task, project } of rows) {
    if (checked >= MAX_STALE_CHECKS_PER_SWEEP) return;
    const last = staleCheckedAt.get(task.id);
    if (last !== undefined && now - last < STALE_CHECK_INTERVAL_MS) continue;
    if (await isProjectGitHubPaused(app, project, "read")) continue;
    checked++;
    staleCheckedAt.set(task.id, now);
    const reason = task.needsHumanReason as StaleCheckableReason;
    try {
      await checkAndClearTask(app, task, project, reason);
    } catch (err) {
      app.log.warn(
        { err, taskId: task.id, prNumber: task.prNumber, reason },
        "task reconcile: stale needs-human check failed — leaving reason alone",
      );
    }
  }
}
