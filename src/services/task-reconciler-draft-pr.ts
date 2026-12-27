// The draft-PR open and stranded-retry sweep, split out of task-reconciler.ts (#3686).
// `reconcileTasks` (task-reconciler.ts) sequences it; the order is
// load-bearing.

import { isTaskHostHeld } from "./session-live-info.js";
import { holdForTaskAhead, isAheadHeld } from "./task-ahead-hold.js";
import { runTaskStep, runTaskWork } from "./task-slow-work.js";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { onTaskHost, resolveTaskWorkerHost } from "./session-live-info.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { createRetryBackoff } from "./task-retry-backoff.js";
import type { ComparedPush } from "./git-push.js";
import { openDraftPRForTask } from "./task-promote.js";
import { reconcileHeldWorkflowChanges } from "./task-workflow-gate.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { autoApproveRetryBackoff } from "./task-reconciler-shared.js";

/**
 * Opens (or, on a second "-> reviewing", pushes new commits to) a draft PR
 * for the task — best-effort, mirroring maybeSpawnReviewAgent's own posture
 * exactly: a failure here is logged and swallowed, never rolled back into
 * the reviewing transition that already committed. task-promote.ts's
 * openDraftPRForTask already records tasks.githubSyncError for every
 * failure reason that's an actual sync problem (and deliberately doesn't
 * for the ones that aren't — dirty-tree, no-worktree, an undeterminable
 * base branch, or remote-not-supported), so this only needs to log, not
 * duplicate that bookkeeping.
 */
async function maybeOpenDraftPR(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  compared?: ComparedPush,
): Promise<string | null> {
  // #4523 — the branch does not hold the worker's commit: push nothing.
  if (task.needsHumanReason === "off-branch") return null;
  const hostId = resolveTaskWorkerHost(app, task);
  const result = await openDraftPRForTask(app, task, project, hostId, compared);
  if (!result.ok && result.reason === "push-forbidden") {
    // Permanent until the operator fixes the App installation: say so at warn
    // (it is not a routine skip) and wait the full ceiling before trying again.
    app.log.warn(
      { taskId: task.id, detail: result.detail },
      "task reconcile: draft PR not opened — the GitHub App cannot push to this repository",
    );
    permanentFailureTaskIds.add(task.id);
    setDraftPrRetryState(task.id, PERMANENT_FAILURE_ATTEMPTS, Date.now());
    return result.reason;
  }
  if (!result.ok) {
    // dirty-tree/no-worktree/remote-not-supported are ordinary, expected
    // outcomes here (a task barely out of its worker's last turn very
    // often has an untracked scratch file, its host was briefly
    // unreachable, or — #484 — its host's agent build predates the proxy
    // routes promotion needs) — logged at info, not warn, so this doesn't
    // read as an operational alert on every routine skip.
    app.log.info(
      { taskId: task.id, reason: result.reason, detail: result.detail },
      "task reconcile: draft PR not opened",
    );
    return result.reason;
  }
  // CAS'd on `status = "reviewing"` (independent review, PR #725) — the
  // retry sweep below awaits a real network call (openDraftPRForTask) per
  // task, which is long enough for a concurrent give-up/approve/reject to
  // resolve the task out from under it. Without this guard, a give-up that
  // lands mid-call flips the task to "failed" and its own
  // closeDraftPRForTask no-ops (prNumber was still null when it ran) — this
  // write would then land anyway, leaving a "failed" task with an open
  // draft PR nothing will ever close.
  const updated = app.db
    .update(tasks)
    .set({ prUrl: result.prUrl, prNumber: result.prNumber, aheadHoldNote: null })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "reviewing")))
    .run();
  if (updated.changes === 0) {
    app.log.info(
      { taskId: task.id, prUrl: result.prUrl },
      "task reconcile: draft PR opened but the task left 'reviewing' before this could record it — leaving the PR as-is for a human to notice",
    );
    return null;
  }
  app.log.info({ taskId: task.id, prUrl: result.prUrl }, "task reconcile: draft PR opened");
  return null;
}

/**
 * The push at the step to `reviewing`: held while an approved task that changes
 * the same files is about to merge (task-ahead-hold.ts).
 */
async function pushForReview(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<void> {
  if (await holdForTaskAhead(app, task.id, project)) return;
  await maybeOpenDraftPR(app, task, project);
}

/** Asks again for every held push, and pushes the ones whose hold ended. */
async function processAheadHolds(app: FastifyInstance): Promise<void> {
  if (!resolveTaskMasterConfig(app).enabled) return;
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(isNotNull(tasks.aheadHoldNote))
    .all();
  for (const { task, project } of rows) {
    // Left `reviewing` while held (approved, rejected, given up): drop the line.
    if (!isAheadHeld(task)) {
      app.db.update(tasks).set({ aheadHoldNote: null }).where(eq(tasks.id, task.id)).run();
      continue;
    }
    await runTaskStep(app, task.id, "aheadHolds", async () => {
      if (isTaskHostHeld(app, task)) return;
      // Its own slow work: the release may rebase on the worker's host.
      await runTaskWork(app, task.id, async () => {
        await onTaskHost(app, task, async () => {
          // A push still owed after a rebase is retried on the draft-PR backoff.
          if (task.aheadHoldEndedAt === null) draftPrRetryBackoff.clear(task.id);
          else if (!draftPrRetryBackoff.shouldAttempt(task.id, Date.now())) return;
          if (await holdForTaskAhead(app, task.id, project)) return;
          draftPrRetryBackoff.record(task.id, Date.now());
          const fresh = app.db.select().from(tasks).where(eq(tasks.id, task.id)).get();
          if (fresh?.status === "reviewing") await maybeOpenDraftPR(app, fresh, project);
        });
      });
    });
  }
}

// Stranded draft-PR retry sweep (#722's investigation, task 213765) — a
// "reviewing" task with no PR only ever gets ONE draft-open attempt today,
// made inline at the "-> reviewing" transition (maybeOpenDraftPR above, both
// call sites below). If that attempt fails — the tree was still dirty right
// after the worker's last turn, the host was briefly unreachable, the push
// itself failed transiently — nothing ever retries it: the main sweep below
// only selects "claimed"/"in_progress" rows, and processReviewingTasks is
// joined on the REVIEW session, not the worker, so a "reviewing" task with
// no review agent (task 213765 had none) is invisible to it too. A worker
// that later cleans up its own worktree and ends its turn again, believing
// "Mullion pushes the branch and opens the PR" (task-prompt.ts's own
// framing), has nothing left to trigger that — the transition already fired
// once and never fires again. This sweep is the fix: keep retrying any
// "reviewing" task with no PR until one opens.
//
// Per-task attempt state is process-local (module state, not a DB column) —
// same posture as task-watcher.ts's own parentTitleFetchAttempts: losing
// this on a restart just costs one extra attempt, which is harmless. A DB
// column would need a schema migration for what is, in effect, a rate
// limiter with no durability requirement.
const DRAFT_PR_RETRY_TTL_MS = 5 * 60 * 1000;
// Hermes review, PR #725 — a permanently-stuck reason (remote-not-supported,
// a worktree deleted out from under the task) would otherwise retry every
// 5 minutes forever. Deliberately NOT a give-up cap: a hard cap would mean a
// task that becomes resolvable again after a long time (a host comes back
// after an extended outage, a human finally cleans up a dirty tree) never
// gets picked up again short of a process restart — exactly the "stranded
// forever" failure mode this sweep exists to fix. Doubling the backoff each
// consecutive failed attempt, capped at this ceiling, keeps retrying
// indefinitely while cutting steady-state noise/git-status calls roughly
// 12x for a task that's been stuck a while.
const DRAFT_PR_RETRY_MAX_TTL_MS = 60 * 60 * 1000;
// Global cap for the whole sweep (mirrors task-watcher.ts's own per-tick
// caps, e.g. MAX_DEPENDENCY_CHECKS_PER_SWEEP) — a backstop against a
// pathological install with many simultaneously-stranded "reviewing" tasks
// all hitting the same host's git/GitHub calls in one tick.
const MAX_DRAFT_PR_RETRIES_PER_SWEEP = 20;
// Bounds the attempt-state ledger itself; nothing else would. Simple
// oldest-inserted eviction (Map iteration order === insertion order) — this
// ledger's entries self-expire via the TTL above far faster than 500 distinct
// tasks could realistically accumulate, so eviction policy sophistication
// (see the parentTitleFetchAttempts precedent) isn't worth it here.
const MAX_DRAFT_PR_RETRY_ENTRIES = 500;
// Keyed by task id. The ledger owns the eviction, the backoff curve and the
// attempt counter; the policy (TTL, ceiling, cap) stays here.
//
// `attempts` is stored post-increment (1 after the very first attempt), so
// the exponent is `attempts - 1`: the first wait is exactly
// DRAFT_PR_RETRY_TTL_MS (2**0), then it doubles from there. Independent
// review, PR #726 — using `attempts` directly made the very first backoff
// 10 minutes, not the 5 the constant name implies. The ledger applies that
// curve to every retry site in this file.
const draftPrRetryBackoff = createRetryBackoff<number>({
  ttlMs: DRAFT_PR_RETRY_TTL_MS,
  maxTtlMs: DRAFT_PR_RETRY_MAX_TTL_MS,
  maxEntries: MAX_DRAFT_PR_RETRY_ENTRIES,
});
// An attempt count high enough that either backoff curve is already at its
// ceiling: how a permanent failure (a 403 push) skips the doubling ramp.
const PERMANENT_FAILURE_ATTEMPTS = 64;
// Tasks parked at that ceiling, so a credential change can wake them at once
// instead of leaving them idle for up to the full ceiling.
const permanentFailureTaskIds = new Set<number>();

/** Bounded insert into the draft-PR retry ledger (oldest-first eviction). */
function setDraftPrRetryState(taskId: number, attempts: number, now: number): void {
  draftPrRetryBackoff.record(taskId, now, { attempts });
}

/**
 * #2104 — wakes every task parked on a permanent push failure (a 403): called
 * when the operator re-saves the GitHub credential, the one signal Mullion has
 * that the cause may be fixed. Without it they would idle for the full ceiling.
 */
export function retryPermanentPushFailuresNow(): void {
  for (const id of permanentFailureTaskIds) {
    draftPrRetryBackoff.clear(id);
    autoApproveRetryBackoff.clear(id);
  }
  permanentFailureTaskIds.clear();
}

async function retryStrandedDraftPRs(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  // Same gate as the transition itself (Hermes review, PR #480) — a retry
  // is still "real GitHub state," not a passive read.
  if (!resolvedTaskMaster.enabled) return;
  // Re-evaluate held workflow-change approvals before the rate-limit guard:
  // clearing a stale hold only inspects git, never the GitHub REST API.
  await reconcileHeldWorkflowChanges(app);

  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(tasks.status, "reviewing"), isNull(tasks.prNumber)))
    .all();
  if (rows.length === 0) return;

  // Grouped by host and run concurrently (independent review, PR #725) —
  // same shape as the claimed/in_progress sweep and processReviewingTasks
  // below. Each `maybeOpenDraftPR` call can now legitimately take up to
  // GIT_TIMEOUT_MS (120s, git-push.ts) for a single push; a flat sequential
  // loop over every stranded task regardless of host would let one slow or
  // unreachable host serialize into a multi-minute stall of this sweep,
  // ahead of (and inside the same taskReconcileRunning-guarded tick as) the
  // budget force-fail for unrelated claimed/in_progress tasks on OTHER
  // hosts — the kind of "hard backstop, not a negotiation" that sweep's own
  // doc comment describes.
  // Grouped by the host that HOLDS the task's worktree — see the CI-wait
  // sweep's own comment: the draft PR is pushed from the worktree's repo,
  // so the host has to be the one that has it (#1724).
  const byHost = new Map<string, typeof rows>();
  for (const row of rows) {
    const hostId = resolveTaskWorkerHost(app, row.task);
    const group = byHost.get(hostId) ?? [];
    group.push(row);
    byHost.set(hostId, group);
  }

  const now = Date.now();
  // Shared across every host's concurrent loop below on purpose — this is
  // still one sweep-wide cap, not a per-host one. Safe without a lock: JS
  // only interleaves at `await` points, and every check-then-increment
  // below is synchronous, so two host loops can never both pass the check
  // before either increments.
  let attempted = 0;

  await Promise.all(
    [...byHost.values()].map(async (hostRows) => {
      for (const { task, project } of hostRows) {
        if (attempted >= MAX_DRAFT_PR_RETRIES_PER_SWEEP) return;
        await runTaskStep(app, task.id, "strandedDraftPrs", async () => {
          // processAheadHolds asks for a held push; it is no failed attempt.
          if (isTaskHostHeld(app, task) || isAheadHeld(task)) return;
          if (!draftPrRetryBackoff.shouldAttempt(task.id, now)) return;
          // #759 — per task, so a limit that lands mid-pass counts, and before
          // the attempt is recorded: a paused repository costs no backoff or slot.
          if (await isProjectGitHubPaused(app, project)) return;
          // Not an attempt either, so it takes no slot and no backoff.
          if (await holdForTaskAhead(app, task.id, project)) return;
          // Re-checked after the awaits above, for the other hosts' loops.
          if (attempted >= MAX_DRAFT_PR_RETRIES_PER_SWEEP) return;

          attempted++;
          draftPrRetryBackoff.record(task.id, now);

          // maybeOpenDraftPR already re-reads the task's current git status
          // and is idempotent/best-effort (it's the exact same call the
          // "-> reviewing" transition makes) — nothing here duplicates that
          // logic. A successful open sets tasks.prNumber, which drops the
          // task out of this sweep's own WHERE clause on the next tick, so
          // there's no need to reset `attempts` back to 0 here on success —
          // it simply never gets read again.
          await maybeOpenDraftPR(app, task, project);
        });
      }
    }),
  );
}

/** Lets the next sweep retry a task's push at once (an operator just approved
 * the workflow change that was holding it). */
export function resetDraftPrRetryBackoff(taskId: number): void {
  draftPrRetryBackoff.clear(taskId);
}

export {
  PERMANENT_FAILURE_ATTEMPTS,
  draftPrRetryBackoff,
  maybeOpenDraftPR,
  permanentFailureTaskIds,
  processAheadHolds,
  pushForReview,
  retryStrandedDraftPRs,
};
