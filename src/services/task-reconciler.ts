import { runTaskStep } from "./task-slow-work.js";
import { retryStrandedDispatches } from "./task-stranded-dispatch.js";
import { isHostHeld } from "./host-holds.js";
import { checkWorkerStarted, clearStoppedWorkerWarnings } from "./task-worker-start.js";
import { failActiveTaskWithDiagnostics } from "./task-active-failure.js";
import { formatNoCommitsFailureReason } from "./task-gate-failure.js";
import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, sessions, tasks } from "../db/schema.js";
import type { SessionInfo } from "./pty-manager.js";
// createSessionRecord is pure business logic filed under services/
// (session-lifecycle.ts) precisely so a service can reuse it directly.
import { sweepTaskSessions } from "./task-orphan-sessions.js";
import { repairExited, resolveTaskWorkerHost } from "./session-live-info.js";
import { retryUnpushedExistingPrs } from "./task-unpushed-pr.js";
import { countBudgetTime, isBudgetSpent } from "./task-budget.js";
import { returnSuggestionsRoundOnBudget } from "./task-suggestions-budget.js";
import { decideDirtyWorktree } from "./task-dirty-worktree.js";
import { TASK_WORKER_STATUSES } from "./session-adopt.js";
import { healUntrackedTaskSession } from "./session-adopt-remote.js";
import { resolveBackend } from "./session-backend.js";
import {
  defaultDeriveStatusInfo,
  deriveSessionStatus,
  turnEndedOnApiError,
} from "./session-status.js";
import { pushLateCommits } from "./task-late-commits.js";
import { sessionUsesCpu } from "./host-overload.js";
import { isShellTailHandoff, turnFinishedSinceClaim } from "./task-turn-signals.js";
import { getStoredSettings } from "./settings.js";
import { resolveTaskMasterConfig } from "./task-config.js";
// #2416 — the three-state "did the worker commit past the base" verdict.
// "unknown" (the worktree could not be read) is a state of its own here, not
// a synonym for "no commits"; see the module's header.
import { evaluateBudgetSalvage } from "./task-budget-salvage.js";
import { decideInProgressRateLimit, reviewingGateCompareSha } from "./task-in-progress-grace.js";
import { handoffInProgressWorker } from "./task-in-progress-handoff.js";
import { hasDeclaredDone, isFeaturePaused, taskBudgetMinutes } from "./task-feature-turn.js";
import { settleFeatureSlots } from "./task-child-slots.js";
import { isFeatureWorkerWaiting, sweepFeatureWorker } from "./task-feature-worker.js";
import { processConflictReturns } from "./task-conflict-return.js";
// #2416 — one throttle policy for the reconciler's "this state is stuck"
// warnings, instead of a copy per lookup.
import { nudgeStalledWorker } from "./task-nudge.js";
import { handleLostConnection } from "./task-connection-lost.js";
import { retryPendingReviewPosts } from "./task-review-post.js";
import { processPendingReviewReturns } from "./task-review-return.js";
import { reannounceInconclusiveReviewsAfterGrace } from "./task-late-findings.js";
export { resetMergeBackoff } from "./task-merge-backoff.js";
import { recheckAdoptedSeeds } from "./task-reseed.js";
import { REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";
import { resolveHostGitStatus } from "./host-git.js";
import { repollUnmergedDoneTasks } from "./task-merge-repoll.js";
import { isTaskInRateLimitGrace } from "./task-rate-limit-grace.js";
export { REBASE_ATTEMPT_STALE_MS };
import {
  notifyApprovalsAwaitingHuman,
  processAutoApprovals,
} from "./task-reconciler-auto-approve.js";
import {
  draftPrRetryBackoff,
  maybeOpenDraftPR,
  processAheadHolds,
  pushForReview,
  retryStrandedDraftPRs,
} from "./task-reconciler-draft-pr.js";
import { processHermesDispatch, processHermesRuns } from "./task-reconciler-hermes.js";
import { finishMergedDoneTask, processMergeRequests } from "./task-reconciler-merge.js";
import { resumeCiBlockedTasks } from "./task-ci-blocker.js";
import { processFeatureConflicts } from "./task-feature-conflict.js";
import { processTaskParts } from "./task-part-push.js";
import { processFeatureFinishes } from "./task-feature-finish.js";
import { processReviewingPrState } from "./task-reconciler-pr-state.js";
import { processBlockedPrs } from "./task-pr-blocked.js";
import {
  processConventionalTitlesAutoEnable,
  processReleaseRequests,
} from "./task-reconciler-release.js";
import {
  processReviewingTasks,
  reannounceCappedTasksAfterHumanPush,
} from "./task-reconciler-review-ingest.js";
import { processPendingReviewSpawns } from "./task-reconciler-review-spawn.js";
import { resetAutoApproveBackoff } from "./task-reconciler-shared.js";
import { runAsGitHubCaller } from "./github-request-stats.js";

/**
 * #722's fix — decides whether a "-> reviewing" transition (both call sites
 * below) may actually fire. `derived.status === "finished"` alone isn't
 * enough: a `stop_failure` (e.g. a rate-limit) produces the exact same
 * "phase: done" signal as a real completion, and both call sites used to
 * advance to "reviewing" either way — the task 213765 incident this fixes,
 * where the transition fired with 8 modified files, 1 untracked file, and
 * zero commits on the branch.
 *
 * The discriminating signal is deliberately "commits ahead of `baseSha`",
 * NOT dirtiness: a task barely out of its worker's last turn very often has
 * an untracked scratch file (see maybeOpenDraftPR's own doc comment above)
 * even when its real work IS committed — failing on dirtiness alone would
 * turn every such stray file into a hard failure, a far bigger blast radius
 * than the bug this fixes. Only "HEAD is still at baseSha" — genuinely no
 * commits at all — blocks the transition; a dirty-but-committed tree still
 * advances normally, exactly as before, and picks up its draft PR via
 * `maybeOpenDraftPR`/the stranded-task retry sweep once the tree is clean.
 *
 * Fails OPEN (`{ ok: true }`, advances normally) whenever this can't be
 * determined — no `baseSha` recorded (an older task row), the worktree
 * isn't reachable, or the host doesn't support the git-status proxy yet
 * (#484) — this check must never itself be the reason a healthy task gets
 * stuck.
 *
 * Runs for every host now, not just LOCAL_HOST_ID (issue #1100 — the
 * previous local-only restriction existed solely because
 * `failReviewingGate` below could only salvage a WIP commit on the local
 * host; that proxied git-commit route now exists — see `commitHostWipChanges`
 * in host-git.ts). `failReviewingGate` itself is what decides whether a
 * remote host's version skew or unreachability should fail this gate open —
 * it probes `commitHostWipChanges` BEFORE its status CAS lands, so an
 * unsupported/unreachable remote host still can't get stranded with a
 * dirty worktree and a task stuck in "failed".
 *
 * Exported for its own test (test/services/task-failure-reason.test.ts) —
 * the reconciler's own test file is at the file-size ratchet's ceiling, and
 * this function's failure REASON (not the transition around it) is what
 * issue #2505 is about.
 */
export async function checkReviewingGate(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  info: SessionInfo | null,
  // Issue #1724 — the host that HOLDS the task's worktree: the review
  // session's own host, which after placement is the worker's and not
  // necessarily the project's. Asking the project's host about a
  // directory it does not have would always report "no commits".
  hostId: string,
): Promise<
  | { ok: true; needsHumanReason?: "dirty-worktree" }
  | { ok: false; failureReason: string }
  | { ok: false; held: true }
> {
  if (!task.baseSha || !task.worktreePath) return { ok: true };

  const statusResult = await resolveHostGitStatus(app, hostId, task.worktreePath);
  if (!statusResult.ok || !statusResult.value.isRepo || statusResult.value.status === null) {
    return { ok: true };
  }
  const { hash } = statusResult.value.status;
  // A null hash is not "no commits" and not "dirty with commits" — fail open.
  if (hash === null) return { ok: true };
  // #3553 — commits past the compared SHA with a dirty tree are not ready
  // to review. #3807 — a round that ended in a rate limit is measured from
  // the commit it started from, not the original base.
  if (!reviewingGateCompareSha(task).startsWith(hash)) {
    return decideDirtyWorktree(app, task, info, statusResult.value.status, new Date());
  }

  // Format the failure reason (including infrastructure-failure classification
  // for transient GitHub timeouts) in task-gate-failure.ts to keep this file
  // under its line-count ratchet ceiling.
  return { ok: false, failureReason: formatNoCommitsFailureReason(task, info) };
}

/**
 * Phase 6 Task Master (6.2/#215) — the automatic-transition half of the
 * state machine (task-state.ts owns the legal-transition table; this is
 * what actually walks it). Polls every task in "claimed"/"in_progress" and:
 *
 *  - flips it to "reviewing" once its worker session's derived status is
 *    "finished" (the same "turn is over" signal session-status.ts already
 *    derives — see deriveSessionStatus's own precedence rules; not a new
 *    heuristic) — but only while Task Master is enabled. Hermes review, PR
 *    #480 (second pass): approve/reject are the only routes that can
 *    resolve a "reviewing" task, and both are gated on the same "enabled"
 *    flag, so entering "reviewing" while disabled would strand the task
 *    with no way out short of re-enabling. A finished session while
 *    disabled is left in claimed/in_progress instead — still reachable by
 *    the budget force-fail below, and it transitions normally on the next
 *    tick once re-enabled.
 *  - does NOT flip "claimed" to "in_progress" — that transition used to
 *    live here (on the session showing any signal beyond pure idle
 *    silence), but task-claim queueing (the rate-limit-storm fix) moved it
 *    into dispatch's own reservation transaction, synchronous with the
 *    claim itself. A "claimed" row therefore never has a session by the
 *    time this loop's own query (an INNER JOIN on `sessions`) could
 *    observe one — see this loop's own comment further down, at its
 *    former call site, for the detail (also why task-state.ts's
 *    `claimed -> reviewing` edge, while still legal for the type system,
 *    is unreachable via this path today).
 *  - flips it to "failed" (and terminates the session) once
 *    MULLION_TASK_BUDGET_MINUTES of counted time (task-budget.ts: only time in
 *    which the worker's host answered) is used up, regardless of
 *    what the session is doing — the budget is a hard backstop, not a
 *    negotiation with the agent's own judgment — or early (`via:
 *    "worker-stalled"`) when `nudgeStalledWorker` sees an open mid-turn
 *    worker stay silent past `WORKER_STALL_MS` and then past
 *    `NUDGE_TURN_GRACE_MS` after a stall nudge.
 *  - on entering "reviewing" (either path above), opens a draft PR
 *    (maybeOpenDraftPR, task-reconciler-draft-pr.ts — best-effort, never
 *    blocks the transition) and spawns the configured review agent if one
 *    is set (see processPendingReviewSpawns,
 *    task-reconciler-review-spawn.ts) — advisory only, in the worker's own
 *    worktree.
 *
 * Does NOT otherwise touch "reviewing" tasks — the roadmap's own
 * distinction: a reviewing task's session exiting doesn't fail it (the turn
 * is over, the work is committed on its branch, still promotable), so
 * reviewing tasks have no liveness/budget dependency here. That's #282's
 * job for claimed/in_progress specifically (session-reconciler.ts), and
 * approve/reject/give-up's job for reviewing. `processReviewingTasks`
 * (task-reconciler-review-ingest.ts) is the one narrow exception — it reads
 * a finished REVIEW session's output, never the worker session's, and
 * never fails or terminates anything.
 *
 * Grouped one liveStatus call per host, same shape as
 * session-reconciler.ts's reconcileExitedSessions — a host that's merely
 * unreachable right now is skipped entirely for this pass, never treated as
 * "every task on it should fail."
 */
export function reconcileTasks(app: FastifyInstance): Promise<void> {
  return runAsGitHubCaller("task-reconciler", async () => {
    await reconcileTasksSweep(app);
    // #4636 — display only, so it reads GitHub after every sweep that acts,
    // and after the ones that end a task.
    await sweep(app, "blockedPrs", processBlockedPrs);
  });
}

/** One sweep's failure must not keep the later sweeps of the tick from running. */
async function sweep(
  app: FastifyInstance,
  name: string,
  run: (app: FastifyInstance) => unknown,
): Promise<void> {
  try {
    await run(app);
  } catch (err) {
    app.log.warn({ err, sweep: name }, "task reconcile: a sweep failed");
  }
}

async function reconcileTasksSweep(app: FastifyInstance): Promise<void> {
  // Independent of the claimed/in_progress pass below — must not sit behind
  // its own `rows.length === 0` early return, or a reviewing task's
  // findings would never be processed on a tick with no claimed/in_progress
  // work at all.
  // #2637 — alongside the Hermes sweep: a re-seed adopted after an unknown spawn
  // outcome gets its seed typed if it never arrived (never spawns anything).
  await Promise.all([
    sweep(app, "hermesRuns", processHermesRuns),
    sweep(app, "adoptedSeeds", recheckAdoptedSeeds),
  ]);
  // #4629 — who of each feature build is working, then the parts that wait.
  await sweep(app, "featureSlots", settleFeatureSlots);
  // #4408 — a stranded dispatch whose left-over worker was not yet stopped.
  await sweep(app, "strandedDispatches", retryStrandedDispatches);
  // #4353 — before every sweep that could rebase, park or return a task whose
  // conflict round just ended: it decides whether the budget is given back.
  await sweep(app, "conflictReturns", processConflictReturns);
  await sweep(app, "reviewingTasks", processReviewingTasks);
  // #4327 — after ingest (a return that just failed is not due yet), before the
  // sweeps that could return the worker for something else.
  await sweep(app, "reviewReturns", processPendingReviewReturns);
  await sweep(app, "reviewPosts", () => retryPendingReviewPosts(app, resetAutoApproveBackoff));
  // #4570 — after ingest, so a review that just ended no longer holds the push,
  // and before auto-approve, so its verdict is not spent on the new head.
  await sweep(app, "lateCommits", pushLateCommits);
  // Runs right after processReviewingTasks, same tick — both re-read from
  // the DB, so a verdict ingested earlier in this pass is already visible
  // and can be acted on immediately, not deferred to the next tick.
  await sweep(app, "autoApprovals", processAutoApprovals);
  // #2103 — the slow, all-projects safety net for a PR merged/closed under a
  // reviewing task (projects without autoApprove never reach the call above).
  await sweep(app, "reviewingPrState", processReviewingPrState);
  // #2252 — after the auto-approve and merged-PR sweeps, so a task either
  // just took, or whose PR already ended, is not announced.
  await sweep(app, "approvalNotices", notifyApprovalsAwaitingHuman);
  // Same independence reasoning — a stranded "reviewing" task with no PR
  // needs to keep being retried regardless of whether anything is currently
  // claimed/in_progress.
  await sweep(app, "strandedDraftPrs", retryStrandedDraftPRs);
  // #3385 — a reviewing task that already has a PR, once a session review is
  // attached or its Hermes run has ended, is invisible to the sweep above and
  // to the pre-dispatch hold. An approved workflow change still has to be pushed.
  await sweep(app, "unpushedPrs", () =>
    retryUnpushedExistingPrs(app, {
      backoff: draftPrRetryBackoff,
      push: (task, project) => maybeOpenDraftPR(app, task, project),
    }),
  );
  // Same independence reasoning again — a "done" task with a merge
  // outstanding needs to keep being retried regardless of what's currently
  // claimed/in_progress.
  await sweep(app, "mergeRequests", processMergeRequests);
  // Right after the merges, so a push held for one of them goes out this tick
  // and its review is dispatched below.
  await sweep(app, "aheadHolds", processAheadHolds);
  // A hand-merge never sets mergeRequestedAt, so the sweep above never sees it
  // and only the (best-effort) webhook would close the issue: poll for it.
  await sweep(app, "mergeRepoll", () => repollUnmergedDoneTasks(app, finishMergedDoneTask));
  // #744 — runs right after processMergeRequests, same tick and same
  // independence reasoning: a project with tasks awaiting autorelease needs
  // to keep being retried regardless of what's currently claimed/in_progress.
  await sweep(app, "releaseRequests", processReleaseRequests);
  // #4621 — a feature build's merged parts, and a conflict of its own PR.
  await sweep(app, "taskParts", processTaskParts);
  await sweep(app, "featureFinishes", processFeatureFinishes);
  await sweep(app, "featureConflicts", processFeatureConflicts);
  await sweep(app, "cappedHumanPush", reannounceCappedTasksAfterHumanPush);
  // A `ci-unfixable` park waiting on a root-cause issue resumes once it closes.
  await sweep(app, "ciBlockedTasks", resumeCiBlockedTasks);
  // #2804 — safety net for a task session nothing links to (or whose task is
  // archived). Not awaited: a slow terminate must not hold the tick; the sweep
  // never throws and drops an overlapping call.
  void sweepTaskSessions(app);
  // Task 409707 — same independence reasoning as the sweeps above: a task
  // stuck on a silently-stalled, never-capped inconclusive review needs to
  // keep being retried regardless of what's currently claimed/in_progress.
  await sweep(app, "inconclusiveReviews", reannounceInconclusiveReviewsAfterGrace);
  await sweep(app, "conventionalTitles", processConventionalTitlesAutoEnable);

  await sweep(app, "stoppedWorkerWarnings", clearStoppedWorkerWarnings);
  await sweep(app, "workerTasks", processWorkerTasks);

  // Deliberately LAST, not alongside processReviewingTasks/
  // retryStrandedDraftPRs above: this needs to see tasks that transitioned
  // into "reviewing" during the claimed/in_progress loop just above, in
  // THIS SAME tick — the exact "freshly re-spawned session, not yet visible
  // to an earlier pass in the same call" ordering hazard
  // processReviewingTasks's own mockFinishedSessionIds doc comment
  // describes, just for the opposite pass. Running it first would only ever
  // see reviewing tasks left over from a PRIOR tick, and a task's own
  // "→ reviewing" transition — which is what actually nulls
  // reviewSessionId — hasn't happened yet at that point in this function.
  // One call covers both: a same-tick transition AND a leftover task a
  // previous tick decided to "wait" on (still `reviewSessionId IS NULL`
  // either way) — no separate leftover-specific pass needed.
  await sweep(app, "reviewSpawns", processPendingReviewSpawns);
  await sweep(app, "hermesDispatch", processHermesDispatch);
}

/** The claimed/in_progress pass of the sweep above. */
async function processWorkerTasks(app: FastifyInstance): Promise<void> {
  const rows = app.db
    .select({ task: tasks, session: sessions, project: projects })
    .from(tasks)
    .innerJoin(sessions, eq(tasks.sessionId, sessions.id))
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(inArray(tasks.status, [...TASK_WORKER_STATUSES]))
    .all();
  if (rows.length > 0) {
    const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
    // Settings-backed override of MULLION_TASK_BUDGET_MINUTES (Task Master
    // Settings UI follow-up) — see task-config.ts's doc comment. Resolved
    // once per pass and reused below for maybeSpawnReviewAgent's own gate.
    const resolvedTaskMaster = resolveTaskMasterConfig(app);

    // Grouped by the host that RUNS the session — the worker's own host,
    // which after placement is not necessarily the project's host (#1724).
    // The liveness below is read from that host, so asking the project's
    // would report a placed worker as not running.
    const byHost = new Map<string, typeof rows>();
    for (const row of rows) {
      const hostId = resolveTaskWorkerHost(app, row.task);
      const group = byHost.get(hostId) ?? [];
      group.push(row);
      byHost.set(hostId, group);
    }

    await Promise.all(
      [...byHost.entries()].map(async ([hostId, hostRows]) => {
        const backend = resolveBackend(app, hostId);
        let liveMap: Record<string, SessionInfo | null>;
        try {
          liveMap = await backend.liveStatus(
            hostRows.map((r) => String(r.session.id)),
            idleThresholdMs,
          );
        } catch (err) {
          app.log.warn({ hostId, err }, "task reconcile: host unreachable, skipping its tasks");
          return;
        }

        // #4559 — counted here, for every task of this host at once, so that no
        // step below that is skipped, fails or returns early can lose time.
        const checkedAt = new Date();
        for (const { task } of hostRows) {
          task.budgetUsedMs = countBudgetTime(app, task.id, checkedAt);
        }

        for (const row of hostRows) {
          await runTaskStep(app, row.task.id, "workerTasks", async () => {
            const { task, session, project } = row;
            const now = new Date();
            const budgetMinutes = taskBudgetMinutes(task, resolvedTaskMaster);

            // Issue #4351 — status was read above; every step below waits for
            // the release of a host that is being updated.
            if (isHostHeld(hostId)) return;

            // #2929 — null means not adopted yet. Adopt before the budget check
            // so a finished worker is salvaged. An unverifiable scope retries
            // next tick unless the budget has already expired.
            if (
              await healUntrackedTaskSession(app, {
                hostId,
                session,
                project,
                liveMap,
                idleThresholdMs,
                backend,
                pastDeadline: isBudgetSpent(task, budgetMinutes),
                since: task.claimedAt,
              })
            ) {
              return;
            }

            // Budget check first — an expired task is failed regardless of
            // what its session is currently doing. 0 = unlimited (opt out).
            if (budgetMinutes > 0) {
              const spent = isBudgetSpent(task, budgetMinutes);
              // Salvage a worker that already finished: its turn ended since
              // the claim (cleanly, or behind a stuck background shell job —
              // see SHELL_TAIL_GRACE_MS) and the branch has commits. Failing
              // it now would throw away completed work; skip the budget
              // failure so the normal handoff below moves it to reviewing
              // (checkReviewingGate re-verifies the commits there).
              let salvage = false;
              let failureSuffix = ""; // #3111 / #2459 — why, beyond the budget
              // #4620 — a feature build is salvaged only once it said "done".
              if (spent && task.featureMode) {
                const liveInfo = liveMap[String(session.id)];
                salvage = hasDeclaredDone(task) && !!liveInfo && liveInfo.workFinishedAt !== null;
              } else if (spent && task.status === "in_progress") {
                const liveInfo = liveMap[String(session.id)];
                if (liveInfo) {
                  // Shell-tail / finished salvage, including the commits read.
                  // Computed before the failure write below.
                  const decision = await evaluateBudgetSalvage({
                    app,
                    task,
                    hostId,
                    liveInfo,
                    dbStatus: session.status,
                    taskMasterEnabled: resolvedTaskMaster.enabled,
                    nowMs: now.getTime(),
                  });
                  // #2459 — the worktree could not be read: stay in_progress.
                  if (decision.defer) return;
                  ({ salvage, failureSuffix } = decision);
                }
              }
              const failureReason = `budget exceeded after ${budgetMinutes} minutes${failureSuffix}`;
              // #2930 — a worker inside rate-limit grace is not failed for the
              // budget. Parking it until the provider reset is #2940, not this.
              if (
                spent &&
                !salvage &&
                !isFeaturePaused(task) &&
                !isTaskInRateLimitGrace(task, resolvedTaskMaster.rateLimitGraceMinutes)
              ) {
                // #3552 — a suggestions round already has an approved head.
                // Falling back to it must happen before the failure write, and
                // only that path continues: anything else still fails below.
                if (
                  await returnSuggestionsRoundOnBudget(app, {
                    task,
                    session,
                    project,
                    hostId,
                    backend,
                    now,
                    budgetMinutes,
                  })
                ) {
                  return;
                }
                await failActiveTaskWithDiagnostics(app, {
                  task,
                  session,
                  project,
                  hostId,
                  backend,
                  now,
                  failureReason,
                  via: "budget-exceeded",
                  context: { sessionId: session.id, budgetMinutes },
                  label: "over-budget",
                });
                return;
              }
            }

            // A key this reachable host's response omitted is "unknown," not
            // "idle" — same posture as session-reconciler.ts's own
            // "alive === undefined -> skip, don't guess" rule.
            const info = liveMap[String(session.id)];
            if (info === undefined) return;

            const derived = deriveSessionStatus({
              dbStatus: session.status,
              info: defaultDeriveStatusInfo(info),
            });
            if (info !== null && info.alive !== false) {
              await checkWorkerStarted(
                app,
                task,
                session,
                hostId,
                backend,
                resolvedTaskMaster.workerStartTimeoutMinutes,
                now,
              );
            }

            // The session already exited — #282's hook in
            // session-reconciler.ts owns flipping this task to failed (it runs
            // against the session row directly, and needs to coordinate with
            // worktree cleanup); this pass must not race it with a conflicting
            // write, so it just leaves an exited-session task alone.
            if (await repairExited(app, hostId, task.id, session, derived.status)) return;

            // A worker that lost the model provider is continued before
            // anything else reads its ended turn.
            const connection = resolvedTaskMaster.enabled
              ? await handleLostConnection(app, task, info, derived.status, now)
              : "proceed";
            if (connection === "hold") return;

            // Nudge, then fail early, a worker whose turn is in flight with no
            // output past WORKER_STALL_MS (and no outstanding background job or
            // rate-limit grace).
            // #4620 — a feature build that waits is silent on purpose.
            const stall =
              task.featureMode && (await isFeatureWorkerWaiting(app, task))
                ? ({ action: "none" } as const)
                : await nudgeStalledWorker(app, task, info, now);
            if (stall.action === "nudged") return;
            if (stall.action === "fail") {
              await failActiveTaskWithDiagnostics(app, {
                task,
                session,
                project,
                hostId,
                backend,
                now,
                failureReason: `worker stalled: no output for ${stall.silentMinutes} minutes`,
                via: "worker-stalled",
                context: { sessionId: session.id, silentMinutes: stall.silentMinutes },
                label: "stalled",
              });
              return;
            }

            // A "claimed" task's own reconciliation (both "-> reviewing" on a
            // fast-finishing first turn, and "-> in_progress" on any other
            // real activity) used to live here. Task-claim queueing
            // (rate-limit-storm fix) removed it as dead code: "claimed" is now
            // the queue state (task-claim.ts's enqueueTask/dispatchClaimedTask
            // split), so a "claimed" row never has a session — `rows`/
            // `hostRows` above are built from an INNER JOIN on `sessions`,
            // which such a row can never satisfy. Dispatch itself now flips
            // "claimed" -> "in_progress" synchronously (inside its own
            // reservation transaction, task-claim.ts), so a task with a live
            // session is always already "in_progress" by the time this sweep
            // could ever observe it — the "claimed -> reviewing" direct edge
            // (task-state.ts's transition table) stays legal for the type
            // system but is unreachable via this path now.
            // #4570 — a job still using the processor is waited for, unless the
            // task's time budget is spent.
            const shellTail = isShellTailHandoff(
              derived.status,
              info,
              task,
              now.getTime(),
              () =>
                !(budgetMinutes > 0 && isBudgetSpent(task, budgetMinutes)) &&
                sessionUsesCpu(app, hostId, session.id),
            );
            // #4620 — a feature build ends turns to wait, so it has its own rule.
            if (task.featureMode) {
              if (task.status === "in_progress" && resolvedTaskMaster.enabled && info !== null) {
                await sweepFeatureWorker({
                  app,
                  task,
                  session,
                  info,
                  derivedStatus: derived.status,
                  shellTail,
                  connectionGivenUp: connection === "give-up",
                  graceMinutes: resolvedTaskMaster.rateLimitGraceMinutes,
                  now,
                  handoff: () =>
                    handoffInProgressWorker({
                      app,
                      task,
                      session,
                      project,
                      backend,
                      info,
                      hostId,
                      now,
                      shellTail,
                      derivedStatus: derived.status,
                      checkReviewingGate,
                      openDraftPr: pushForReview,
                    }),
                });
              }
              return;
            }
            if (
              task.status === "in_progress" &&
              (connection === "give-up" ||
                derived.status === "finished" ||
                shellTail ||
                turnEndedOnApiError(derived.status) ||
                // Hermes review (PR #1027, round 2) — the durable
                // lastRateLimitAt column is the only signal that
                // survives PtyManager.clearStaleErrorIfOlderThan (default
                // 30 min). A `stop_failure` never sets lastTurnEndedAt, so
                // once the session's error state TTLs, the session
                // derives to a non-`api_error`/non-`finished` status
                // (idle/working/etc.) and would otherwise strand
                // in_progress — the very behavior the grace window exists
                // to prevent. Widening the outer gate to a third
                // `(finished || api_error || in_grace)` branch lets a
                // post-TTL session's task still get re-checked against
                // checkReviewingGate on every tick.
                isTaskInRateLimitGrace(task, resolvedTaskMaster.rateLimitGraceMinutes)) &&
              resolvedTaskMaster.enabled &&
              info !== null &&
              // Fresh-signal guard. turnFinishedSinceClaim prevents the
              // finished-latch snap-back (RC5, #722/#726) for the "finished"
              // path; for the api_error path, errorAt IS the fresh signal
              // (errorState is set/cleared atomically by stop_failure/
              // turn_start hooks — no stale-latch problem to guard against),
              // and lastTurnEndedAt is null because stop_failure is its own
              // hook event that does NOT set lastTurnEndedAt — see
              // hook-handlers.ts's stop_failure handler. The third
              // (in-grace) branch reads lastRateLimitAt directly, so it
              // has no need for a stale-signal guard — the column is
              // only ever written by a fresh hook event and never
              // mutated by the session's in-memory sweep.
              (connection === "give-up" ||
                (derived.status === "finished"
                  ? turnFinishedSinceClaim(info, task)
                  : turnEndedOnApiError(derived.status)
                    ? info.errorAt !== null
                    : true))
            ) {
              // Capture lastRateLimitAt before the grace check; a park
              // returns before the reviewing-gate handoff.
              if (
                (await decideInProgressRateLimit({
                  app,
                  task,
                  info,
                  sessionId: session.id,
                  projectId: project.id,
                  hostId,
                  derivedStatus: derived.status,
                  shellTail,
                  graceMinutes: resolvedTaskMaster.rateLimitGraceMinutes,
                })) === "continue"
              ) {
                return;
              }
              await handoffInProgressWorker({
                app,
                task,
                session,
                project,
                backend,
                info,
                hostId,
                now,
                shellTail,
                derivedStatus: derived.status,
                checkReviewingGate,
                openDraftPr: pushForReview,
              });
            }
          });
        }
      }),
    );
  }
}

export {
  notifyApprovalsAwaitingHuman,
  resetUnstableRunsUnreadableWarningsForTests,
} from "./task-reconciler-auto-approve.js";
export {
  DEFAULT_MAX_AUTO_RETURN_ROUNDS,
  autoReturnTask,
  resolveMaxAutoReturnRounds,
  type AutoReturnReason,
} from "./task-reconciler-auto-return.js";
export {
  resetDraftPrRetryBackoff,
  retryPermanentPushFailuresNow,
} from "./task-reconciler-draft-pr.js";
export { MERGE_UNCONFIRMED_PREFIX, finishTaskForMergedPr } from "./task-reconciler-merge.js";
export { resetAutoApproveBackoff } from "./task-reconciler-shared.js";
