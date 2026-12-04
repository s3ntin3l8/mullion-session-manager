// The autorelease and conventional-titles sweeps, split out of task-reconciler.ts (#3686).
// `reconcileTasks` (task-reconciler.ts) sequences it; the order is
// load-bearing.

import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { createRetryBackoff } from "./task-retry-backoff.js";
import { maybeAutoEnableConventionalTitles } from "./project-release-please.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveGitHubToken } from "./github-integration.js";
import { detectReleaseWorkflow } from "./github-write.js";
import { isGitHubRateLimited } from "./github-fetch.js";
import { resolveReleaseMerge } from "./release-merge.js";
import type { ReleaseMergeResult } from "../shared/types.js";
import { skipSweepIfGitHubRateLimited } from "./task-reconciler-shared.js";

// Autorelease sweep (#744's automatic half) — a per-project
// projects.autoTagRelease setting has this sweep merge the repo's own open
// release-please PR once every task armed since the last release has been
// quiet for RELEASE_QUIET_MS, closing the last manual step of the loop: task
// PR merges (attemptMerge's own case "clean" above arms
// tasks.releaseRequestedAt) -> release-please's `on: push` regenerates the
// release PR -> this sweep merges it (resolveReleaseMerge,
// services/release-merge.ts — the same decision logic
// POST .../release/merge uses).
//
// Intent is armed per-task, but this sweep groups by project and acts once
// per project per tick — a burst of N task merges coalesces into ONE release
// PR merge attempt, not N. The quiet window is what makes that safe without a
// "was the release PR regenerated after the newest task landed" check of its
// own: it has to outlast both release-please's own run (well under a minute,
// measured on this repo) and GitHub's async mergeable_state recompute after
// the regenerating push (seconds) by a wide margin.
//
// Deliberately does NOT gate on "no task on this project has
// mergeRequestedAt set" — attemptMerge never clears that column for a task PR
// stuck on dirty/blocked/unstable (see its own comment: never give up), so a
// single permanently-conflicted task PR would silently block autorelease on
// that project forever if this waited for it to clear first.
const RELEASE_QUIET_MS = 10 * 60 * 1000;
const RELEASE_RETRY_TTL_MS = 60 * 1000;
const RELEASE_RETRY_MAX_TTL_MS = 30 * 60 * 1000;
const MAX_RELEASE_ATTEMPTS_PER_SWEEP = 20;
const MAX_RELEASE_RETRY_ENTRIES = 500;
// Keyed by PROJECT id, not task id: this sweep groups by project and acts
// once per project per tick (a burst of N task merges coalesces into ONE
// release PR merge attempt), so the rate limiter is per project too.
const releaseRetryBackoff = createRetryBackoff<number>({
  ttlMs: RELEASE_RETRY_TTL_MS,
  maxTtlMs: RELEASE_RETRY_MAX_TTL_MS,
  maxEntries: MAX_RELEASE_RETRY_ENTRIES,
});

function recordReleaseError(app: FastifyInstance, taskIds: number[], message: string): void {
  app.db.update(tasks).set({ releaseError: message }).where(inArray(tasks.id, taskIds)).run();
}

function releaseMergeErrorMessage(result: ReleaseMergeResult): string {
  switch (result.reason) {
    case "no-release-pr":
      return "No open release-please PR yet — waiting for it to be generated";
    case "draft":
      return "Release PR is a draft — mark it ready for review";
    case "computing":
      return "GitHub is still computing the release PR's mergeability";
    case "behind":
      return "Release PR is behind main — waiting for release-please to regenerate it";
    case "blocked":
      return "Required checks on the release PR are red or still pending";
    case "unstable":
      return "A non-required check on the release PR is failing or still running";
    case "dirty":
      return "Release PR has a merge conflict with main";
    case "merge-failed":
    default:
      return result.detail ?? "Release PR merge failed";
  }
}

async function attemptRelease(
  app: FastifyInstance,
  project: typeof projects.$inferSelect,
  taskIds: number[],
): Promise<void> {
  // Hermes review, PR #818 — unlike attemptMerge's own repoRef/token
  // resolution above (which silently no-ops on either failure), these two
  // record a releaseError: every OTHER branch in this function does, and a
  // project whose repo ref/token happens to be momentarily unavailable
  // would otherwise leave every armed task showing "Release pending"
  // forever, indistinguishable from a release that's genuinely still
  // waiting on its quiet window or on GitHub.
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) {
    recordReleaseError(app, taskIds, "Could not resolve this project's GitHub repo");
    return;
  }
  const token = await resolveGitHubToken(app, repoRef, "read");
  if (!token) {
    recordReleaseError(app, taskIds, "No GitHub token available for this project");
    return;
  }

  // Distinguish "genuinely not configured" (give up, clear the intent —
  // retrying forever against a misconfigured toggle is pointless noise) from
  // every other detection outcome, which self-heals or is worth retrying (a
  // scope problem may get fixed; a transient failure resolves on its own) —
  // same split detectReleaseWorkflow's own doc comment describes.
  let detection;
  try {
    detection = await detectReleaseWorkflow(token, repoRef.owner, repoRef.repo);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    recordReleaseError(app, taskIds, `Release workflow detection failed: ${detail}`);
    return;
  }
  if (detection.kind === "not-configured") {
    // Give up (unlike every other branch here, which retries indefinitely):
    // clear the durable intent AND the backoff entry (same as
    // clearReleaseState), but — UNLIKE clearReleaseState — leave a message
    // behind rather than nulling releaseError too, so the human sees WHY
    // autorelease stopped instead of the row just silently going quiet.
    app.db
      .update(tasks)
      .set({
        releaseRequestedAt: null,
        releaseError:
          "Project has no release-please workflow — turn off Auto-tag release, or add one",
      })
      .where(inArray(tasks.id, taskIds))
      .run();
    releaseRetryBackoff.clear(project.id);
    return;
  }
  if (detection.kind === "no-actions-scope") {
    recordReleaseError(app, taskIds, "GitHub token can't list Actions workflows");
    return;
  }

  // resolveReleaseMerge itself clears tasks.releaseRequestedAt/releaseError
  // for every task on this project on a `merged: true` outcome (see its own
  // doc comment) — the same call the manual Merge route makes, so the DB
  // side of "release shipped" only happens in one place regardless of which
  // caller triggered it. Only the in-memory backoff entry is this sweep's
  // own to clear.
  const result = await resolveReleaseMerge(app, repoRef, token, project.id);
  if (result.merged) {
    releaseRetryBackoff.clear(project.id);
    return;
  }
  recordReleaseError(app, taskIds, releaseMergeErrorMessage(result));
}

// Bounds one tick's worth of GitHub round trips for the sweep below — each
// project costs at most one real detection attempt ever (it stamps
// conventionalCommitTitlesResolvedAt on any definite outcome, see
// project-release-please.ts), so this only matters on the handful of ticks
// right after an install accumulates several never-resolved projects at
// once (e.g. right after upgrading to the version that introduced this
// column). Same value and reasoning as MAX_RELEASE_ATTEMPTS_PER_SWEEP above.
const MAX_CONVENTIONAL_TITLES_AUTO_ENABLE_PER_SWEEP = 20;

/**
 * The existing-project half of the release-please auto-enable feature — new
 * projects get this at create time (routes/projects.ts's POST handler); this
 * sweep is what gets it for every project that already existed before this
 * shipped. Runs once per project, ever: `conventionalCommitTitlesResolvedAt
 * IS NULL` is the same one-shot gate `maybeAutoEnableConventionalTitles`
 * checks itself, so a project a PREVIOUS tick already resolved (positively
 * or negatively) never appears in this query again.
 *
 * Deliberately NOT gated on `resolvedTaskMaster.enabled` the way the merge/
 * release sweeps above are — this only ever WRITES `conventionalCommitTitles`
 * true (or stamps a negative), it never touches live GitHub PR/merge state,
 * so there's no "Task Master is off, this shouldn't be doing anything
 * outward-facing" concern the enabled-gate exists to enforce elsewhere in
 * this file. Still worth having on for its own sake: a project adopts this
 * setting before its first task ever claims, not after.
 */
async function processConventionalTitlesAutoEnable(app: FastifyInstance): Promise<void> {
  if (skipSweepIfGitHubRateLimited(app, "processConventionalTitlesAutoEnable")) return;

  const rows = app.db
    .select()
    .from(projects)
    .where(isNull(projects.conventionalCommitTitlesResolvedAt))
    .limit(MAX_CONVENTIONAL_TITLES_AUTO_ENABLE_PER_SWEEP)
    .all();
  if (rows.length === 0) return;

  for (const project of rows) {
    if (isGitHubRateLimited()) return; // #759 — see the draft-PR sweep's own comment
    await maybeAutoEnableConventionalTitles(app, project);
  }
}

async function processReleaseRequests(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  // Same gate as processMergeRequests above — a release merge is real GitHub
  // state, not a passive read.
  if (!resolvedTaskMaster.enabled) return;
  if (skipSweepIfGitHubRateLimited(app, "processReleaseRequests")) return;

  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(isNotNull(tasks.releaseRequestedAt), eq(projects.autoTagRelease, true)))
    .all();
  if (rows.length === 0) return;

  // Group by project — the coalescing: N tasks armed on the same project
  // become ONE attemptRelease call per tick, not N.
  const byProject = new Map<
    number,
    { project: typeof projects.$inferSelect; taskIds: number[]; maxRequestedAt: number }
  >();
  for (const { task, project } of rows) {
    const requestedAt = task.releaseRequestedAt?.getTime() ?? 0;
    const existing = byProject.get(project.id);
    if (existing) {
      existing.taskIds.push(task.id);
      existing.maxRequestedAt = Math.max(existing.maxRequestedAt, requestedAt);
    } else {
      byProject.set(project.id, { project, taskIds: [task.id], maxRequestedAt: requestedAt });
    }
  }

  const now = Date.now();
  let attempted = 0;

  for (const { project, taskIds, maxRequestedAt } of byProject.values()) {
    if (attempted >= MAX_RELEASE_ATTEMPTS_PER_SWEEP) return;
    if (isGitHubRateLimited()) return; // #759 — see the draft-PR sweep's own comment

    // Quiet gate: wait until no task on this project has landed for
    // RELEASE_QUIET_MS since the MOST RECENT one — a fresh landing resets the
    // window, so a steady trickle of merges never fires until it stops.
    if (now - maxRequestedAt < RELEASE_QUIET_MS) continue;

    if (!releaseRetryBackoff.shouldAttempt(project.id, now)) continue;

    attempted++;
    releaseRetryBackoff.record(project.id, now);

    await attemptRelease(app, project, taskIds);
  }
}

export { processConventionalTitlesAutoEnable, processReleaseRequests };
