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
import { isPassingCheckConclusion, isRedCheckConclusion, latestCheckRunsByName } from "./github.js";
import { isGitHubRateLimited } from "./github-fetch.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { classifyMergeReadiness } from "./merge-readiness.js";
import { readPrCheckRuns } from "./pr-check-runs.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { broadcastTaskEvent } from "./task-events.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { skipSweepIfGitHubRateLimited } from "./task-reconciler-shared.js";
import { worktreeAheadOfPr } from "./task-worktree-ahead.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

const CI_FAILED_REASONS = ["ci-unfixable", "ci-still-red", "ci-cancelled"] as const;
type CiFailedReason = (typeof CI_FAILED_REASONS)[number];

const STALE_CHECKABLE_REASONS = [
  "rebase-exhausted",
  "head-diverged",
  ...CI_FAILED_REASONS,
] as const;

type StaleCheckableReason = (typeof STALE_CHECKABLE_REASONS)[number];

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
  const patch =
    reason === "rebase-exhausted"
      ? {
          needsHumanReason: null,
          mergeError: null,
          mergeBlockedThreads: null,
          mergeOverrideHeadSha: null,
        }
      : isCiFailedReason(reason)
        ? { autoReturnCapAnnouncedAt: null, ciRerunCount: 0, ...CLEARED_NEEDS_HUMAN }
        : { needsHumanReason: null };

  const updated = app.db
    .update(tasks)
    .set(patch)
    .where(and(eq(tasks.id, task.id), eq(tasks.needsHumanReason, reason)))
    .run();
  if (updated.changes === 0) return false;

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

  const read = await readPrCheckRuns(app, task, token, repoRef, pr.headSha, "stale-reason-clear");
  if (!read.ok) return;
  const checkRuns = latestCheckRunsByName(read.runs);
  if (checkRuns.length === 0) return;

  const cleared =
    reason === "ci-cancelled"
      ? checkRuns.every((c) => c.conclusion === null || isPassingCheckConclusion(c.conclusion))
      : checkRuns.every((c) => !isRedCheckConclusion(c.conclusion));
  if (cleared) {
    clearReason(app, task, reason, pr.headSha, "failing check re-ran and is pending or green");
  }
}

export async function clearStaleNeedsHumanReasons(app: FastifyInstance): Promise<void> {
  if (!resolveTaskMasterConfig(app).enabled) return;
  if (skipSweepIfGitHubRateLimited(app, "clearStaleNeedsHumanReasons")) return;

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

  for (const { task, project } of rows) {
    if (isGitHubRateLimited()) return;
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
