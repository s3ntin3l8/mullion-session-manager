// The reviewing-PR-state safety net, split out of task-reconciler.ts (#3686).
// `reconcileTasks` (task-reconciler.ts) sequences it; the order is
// load-bearing.

import { isTaskHostHeld } from "./session-live-info.js";
import { runTaskStep } from "./task-slow-work.js";
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import {
  closedPrGraceTaskIds,
  endIfRebaseEmptied,
  endReviewingOnPrState,
  pruneClosedPrGrace,
} from "./task-review-end.js";
import { mergeRetryBackoff } from "./task-merge-backoff.js";
import { REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { autoApproveRetryBackoff } from "./task-reconciler-shared.js";
import { clearStaleNeedsHumanReasons } from "./task-stale-needs-human.js";

/**
 * #2103 — just the PR's lifecycle (state, merged, merge time): one REST call,
 * unlike `fetchCurrentCiStatus`, which also reads the Actions runs. For the
 * slow sweep, which only needs to know whether the PR ended.
 */
async function fetchPrLifecycle(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<{ prState: "open" | "closed"; merged: boolean; mergedAt: string | null } | null> {
  if (task.prNumber === null) return null;
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return null;
  const token = await resolveGitHubToken(app, repoRef, "read");
  if (!token) return null;
  const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
  return { prState: pr.state, merged: pr.merged, mergedAt: pr.mergedAt };
}

/**
 * #2103 — ends a reviewing task whose PR is merged/closed, then forgets its
 * retry bookkeeping. `current` is what `fetchCurrentCiStatus` already read.
 */
async function endReviewingFromPr(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: { prState: "open" | "closed"; merged: boolean; mergedAt: string | null },
): Promise<boolean> {
  const ended = await endReviewingOnPrState(app, task, project, {
    state: current.prState,
    merged: current.merged,
    mergedAt: current.mergedAt,
  });
  if (ended) {
    autoApproveRetryBackoff.clear(task.id);
    mergeRetryBackoff.clear(task.id);
  }
  return ended;
}

/**
 * #4327 — whether a kept review return must not restart the worker because the
 * PR has ended: the sweeps below may not have read it yet (the all-projects one
 * is throttled), and a missed webhook leaves `mergedAt` empty. Ends the task
 * when it can; a PR inside the closed grace window just waits.
 */
async function prEndedBeforeReturn(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<boolean> {
  if (await isProjectGitHubPaused(app, project, "read")) return false;
  // An unreadable PR must not hold the retry back for as long as GitHub is down.
  const current = await fetchPrLifecycle(app, task, project).catch((err: unknown) => {
    app.log.warn({ err, taskId: task.id }, "task reconcile: could not read the PR before a retry");
    return null;
  });
  if (!current || (current.prState === "open" && !current.merged)) return false;
  await endReviewingFromPr(app, task, project, current);
  return true;
}

// #2103 — how often the all-projects reviewing sweep re-reads one task's PR.
// Projects with autoApprove already read it every tick; this is the slow
// safety net for the rest, so a closed PR is noticed within minutes without a
// per-tick GitHub call per reviewing task.
const REVIEWING_PR_STATE_INTERVAL_MS = 10 * 60_000;
const MAX_REVIEWING_PR_STATE_CHECKS_PER_SWEEP = 10;
const reviewingPrStateCheckedAt = new Map<number, number>();

/**
 * #2103 — ends reviewing tasks whose PR was merged or closed without merging,
 * and tasks whose auto-rebase left nothing to merge, in projects that don't
 * run `autoApprove` (those are covered per tick by attemptAutoApprove), plus
 * any task waiting out a closed-PR grace window (#2140).
 */
async function processReviewingPrState(app: FastifyInstance): Promise<void> {
  if (!resolveTaskMasterConfig(app).enabled) return;
  // #2140 — forget closed-PR grace windows of tasks that left `reviewing`.
  pruneClosedPrGrace(app);
  await clearStaleNeedsHumanReasons(app);
  // A task waiting out a closed-PR grace window is read here whatever its
  // project's autoApprove: the auto-approve sweep skips some of its tasks
  // (a held review post), and a `closed` webhook only starts the window.
  const inGrace = closedPrGraceTaskIds();

  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        // `auto_approve` is nullable with no default, so a freshly created
        // project holds NULL: that is "off" too, and `= false` alone skips it.
        or(
          eq(projects.autoApprove, false),
          isNull(projects.autoApprove),
          inGrace.length > 0 ? inArray(tasks.id, inGrace) : undefined,
        ),
        isNotNull(tasks.prNumber),
      ),
    )
    .all();

  // Forget tasks that left `reviewing` by any path (approve/reject/give-up
  // included), so the throttle map never outlives the tasks it describes.
  const live = new Set(rows.map((r) => r.task.id));
  for (const id of reviewingPrStateCheckedAt.keys()) {
    if (!live.has(id)) reviewingPrStateCheckedAt.delete(id);
  }

  const now = Date.now();
  let checked = 0;
  for (const { task, project } of rows) {
    if (checked >= MAX_REVIEWING_PR_STATE_CHECKS_PER_SWEEP) return;
    await runTaskStep(app, task.id, "reviewingPrState", async () => {
      if (isTaskHostHeld(app, task)) return;
      const last = reviewingPrStateCheckedAt.get(task.id);
      if (last !== undefined && now - last < REVIEWING_PR_STATE_INTERVAL_MS) return;
      if (await isProjectGitHubPaused(app, project, "read")) return;
      checked++;
      reviewingPrStateCheckedAt.set(task.id, now);
      try {
        const current = await fetchPrLifecycle(app, task, project);
        if (current && (await endReviewingFromPr(app, task, project, current))) {
          reviewingPrStateCheckedAt.delete(task.id);
          return;
        }
        if (await endIfRebaseEmptied(app, task, project, now, REBASE_ATTEMPT_STALE_MS)) {
          reviewingPrStateCheckedAt.delete(task.id);
        }
      } catch (err) {
        app.log.warn(
          { err, taskId: task.id, prNumber: task.prNumber },
          "task reconcile: reviewing PR-state check failed — retrying later",
        );
      }
    });
  }
}

export { endReviewingFromPr, prEndedBeforeReturn, processReviewingPrState };
