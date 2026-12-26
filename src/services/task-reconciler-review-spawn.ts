// The pending review-spawn sweep, split out of task-reconciler.ts (#3686).
// `reconcileTasks` (task-reconciler.ts) sequences it; the order is
// load-bearing.

import { runTaskStep } from "./task-slow-work.js";
import { and, eq, isNull, lt, lte, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import {
  clearReviewerWait,
  retryHeldReviewSessions,
  settleReviewerRelease,
  waitForLimitedReviewer,
} from "./task-review-session-hold.js";
import { resolveTaskWorkerHost, isTaskHostHeld } from "./session-live-info.js";
import { isAheadHeld } from "./task-ahead-hold.js";
import { holdForUnpushedHead } from "./task-unpushed-hold.js";
import { holdForBehindWorktree } from "./task-behind-worktree.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { clearConflictHold, holdConflictingReview, resolveReviewCi } from "./task-review-gate.js";
import { canSpawnReviewer } from "./task-approval-state.js";
import { resolveReviewAgentCommand } from "./task-agent-resolve.js";
import { resolveCliModel, resolveOpenCodeModel } from "./task-model-resolve.js";
import { resolveReviewerSmallModel } from "./task-model-patch.js";
import { commandIsOpencode, commandModelCli } from "./hook-adapters/index.js";
import { spawnReviewAgentNow } from "./task-review-spawn.js";
import { REBASE_ATTEMPT_STALE_MS, holdRateLimitedReviewingRebases } from "./task-auto-rebase.js";
import { pushFinishedRebases } from "./task-rebase-push.js";
import { autoReturnTask } from "./task-reconciler-auto-return.js";
import { draftPrRetryBackoff, maybeOpenDraftPR } from "./task-reconciler-draft-pr.js";
import { isParkedWithoutCommit } from "./task-unchanged-round.js";

/**
 * Review agent decision (this phase's binding design) — when a project or
 * the task's own issue configures one, entering "reviewing" spawns it IN
 * THE WORKER'S OWN WORKTREE (no new worktree — the worker's turn is
 * already over by the time this runs, so there's no concurrent-write
 * race), seeded with a review-focused prompt. Advisory only: its output is
 * surfaced via `tasks.reviewSessionId` for the panel to render as a
 * distinct, clearly-labeled card — it has no path to approve, reject, or
 * otherwise transition the task itself. Best-effort with respect to the
 * reviewing transition that already committed: a spawn failure here is
 * logged and swallowed, never rolled back into the (already-real) status
 * change, matching the "advisory, not required for the loop's
 * correctness" framing.
 *
 * #487 — unlike the worker claim (task-claim.ts), which refuses outright
 * when its resolved agent's adapter can't receive a seed (a correctness bug
 * for unattended work), a review agent is always spawned regardless: it's
 * advisory, and refusing to spawn it at all would remove the one artifact
 * (the empty session) a human could notice something's wrong from. Instead
 * this warns (matching the worker path's log posture) and records
 * `reviewSeedDelivered: false` on the task row, so a seedless review
 * session is visible without grepping logs — see the column's own doc
 * comment in schema.ts.
 *
 * Actually spawning — this function — is called only once
 * `processPendingReviewSpawns` below has already resolved a CI verdict (or
 * decided there's none to wait for) and CAS-claimed the slot. Unlike the
 * old inline version, a failed spawn now clears its own claim
 * (`clearReviewSpawnClaim`) so the next tick retries rather than leaving
 * the task with no reviewer forever — see schema.ts's
 * `reviewSpawnClaimedAt` doc comment.
 */
// Actually spawning — `spawnReviewAgentNow` and `clearReviewSpawnClaim` —
// live in task-review-spawn.ts.

/**
 * Spawns the review agent for every "reviewing" task that doesn't have one
 * yet (`reviewSessionId IS NULL`) — a separate pass from the `→ reviewing`
 * transition itself (both call sites below now only clear
 * `reviewSessionId`/`reviewSeedDelivered`/`reviewSpawnClaimedAt`, they no
 * longer spawn inline), so the spawn can hold until CI reports on the PR's
 * head commit instead of firing before the PR even exists — the gap a live
 * run against branchdam (#213782) exposed: the reviewer was spawned 5s
 * before the draft PR was opened, so it could never have seen CI regardless
 * of how long it waited on its own.
 *
 * Runs every tick this task's status/reviewSessionId match, independent of
 * the claimed/in_progress pass below — same reasoning as
 * `processReviewingTasks`/`retryStrandedDraftPRs` above.
 *
 * No first-deploy backfill concern: this selects on `reviewSessionId IS
 * NULL`, and every task that reached "reviewing" under the OLD inline-spawn
 * code already has a non-null `reviewSessionId` from that spawn. The only
 * rows this pass ever sees are ones that entered "reviewing" under this new
 * code (deliberately null) or ones whose original spawn attempt failed
 * under the old code (already stuck with no reviewer today) — never a burst
 * of already-reviewed tasks.
 */
// A claim survives only as long as the in-process work between claiming it
// and either spawning or clearing it (clearReviewSpawnClaim's own catch
// paths) — a process crash/redeploy mid-claim leaves it stuck non-null
// forever with no other code path that ever clears it (unlike
// reviewSessionId, nothing outside this pass's own CAS reads it). 10 minutes
// is generous relative to what's actually in that window (one CI lookup,
// one spawn), so a claim still standing past it is treated as abandoned and
// reclaimed on the next tick rather than the task quietly losing its
// reviewer forever to a redeploy that happened at the wrong instant.
const REVIEW_SPAWN_CLAIM_STALE_MS = 10 * 60_000;

async function processPendingReviewSpawns(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  // Same gate as the "→ reviewing" transition itself (Hermes review, PR
  // #480) used to cover transitively, back when it spawned the reviewer
  // inline: spawning a review-agent session is new autonomous work — a real
  // PTY session, optionally with skip-permissions — not the "already
  // claimed/in_progress" progression `pty.ts`'s ungated-tick comment carves
  // out. Splitting the spawn into this separate pass (#738 follow-up) lost
  // that transitive coverage; restored explicitly here, same posture as
  // `retryStrandedDraftPRs` above. A task left waiting here when disabled
  // still has reject/give-up as an escape hatch (both deliberately ungated,
  // same reasoning as the transition-site comment above) and picks up its
  // reviewer normally on the next tick once re-enabled.
  if (!resolvedTaskMaster.enabled) return;

  // This pass (and processHermesDispatch after it) skips a task whose rebase
  // worker is inside its window, so a rate-limited worker is judged here
  // rather than once the window lapses.
  await holdRateLimitedReviewingRebases(app);
  // A finished rebase worker that never called `mullion task push`: push it for it.
  await pushFinishedRebases(app);

  const now = Date.now();
  // #4610 — a held review whose reset passed is cleared here, to spawn below.
  await retryHeldReviewSessions(app, now);

  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        isNull(tasks.reviewSessionId),
        // A review dispatched to an external reviewer (#2369) is not "missing".
        isNull(tasks.reviewRunId),
        // Exclude tasks with an in-flight auto-rebase attempt (which runs a worker
        // in task.worktreePath). Spawning a reviewer concurrently would put two autonomous
        // agent PTYs writing to one worktree simultaneously.
        or(
          isNull(tasks.rebaseStartedAt),
          lte(tasks.rebaseStartedAt, new Date(now - REBASE_ATTEMPT_STALE_MS)),
        ),
      ),
    )
    .all();
  if (rows.length === 0) return;

  // Host-grouped and concurrent, same shape as retryStrandedDraftPRs above
  // — a CI lookup or a spawn on one host must not serialize behind a slow
  // or unreachable one. Unlike that pass, no per-task backoff state: every
  // waiting task resolves in at most `reviewCiWaitMinutes` /
  // `reconcileIntervalSeconds` ticks (2 GitHub calls each) — bounded and
  // self-terminating once it spawns, not an unbounded retry a backoff would
  // need to tame. That IS a real, if modest, standing cost at the default
  // 15-minute wait: a repo with no CI configured at all polls for the full
  // window on every task with a PR (null now waits too — see
  // resolveReviewCi's own doc comment), not just one whose CI is genuinely
  // `in_progress`. Acceptable at this tool's scale (a handful of concurrent
  // tasks, well under GitHub's rate limits); revisit with real backoff if
  // that scale assumption ever changes.
  // Grouped by the host that HOLDS the task's worktree — the worker
  // session's own host, which after placement is not necessarily the
  // project's host (#1724). These calls push to the worktree's repo, so
  // asking the project's host would push the wrong checkout.
  const byHost = new Map<string, typeof rows>();
  for (const row of rows) {
    const hostId = resolveTaskWorkerHost(app, row.task);
    const group = byHost.get(hostId) ?? [];
    group.push(row);
    byHost.set(hostId, group);
  }

  await Promise.all(
    [...byHost.values()].map(async (hostRows) => {
      for (const { task, project } of hostRows) {
        await runTaskStep(app, task.id, async () => {
          // Cheap, before the uncached reviewer resolution below.
          if (!task.worktreePath || isTaskHostHeld(app, task)) return;
          if (task.needsHumanReason === "off-branch") return; // #4523
          if (isParkedWithoutCommit(task)) return;
          if (isAheadHeld(task)) return; // not pushed yet: no review
          if (
            task.rebaseStartedAt !== null &&
            now - task.rebaseStartedAt.getTime() < REBASE_ATTEMPT_STALE_MS
          ) {
            return;
          }
          // A rapid-exit rebase abort nulls rebaseStartedAt (settleRapidRebaseExit)
          // and parks the retry until rapidExitRetryAfter. A reviewer spawned in
          // that gap would be terminated by the retry's pre-removal cleanup, so
          // hold until the backoff ends. attemptAutoRebase's own use of
          // rebaseStartedAt is unchanged.
          if (task.rapidExitRetryAfter !== null && now < task.rapidExitRetryAfter.getTime()) {
            return;
          }
          const reviewCommand = resolveReviewAgentCommand(app, {
            taskReviewAgent: task.reviewAgent,
            issueBody: task.body,
            projectDefaultReviewAgent: project.defaultReviewAgent,
          });
          // No reviewer configured for this task — never spawn one, exactly the
          // pre-#738-followup behavior. The SAME predicate `deriveReviewPhase`
          // (task-approval-state.ts) announces a coming review on, called with
          // the real values rather than relying on call order, so the board
          // cannot promise what this pass will not do. Cheap check, done before
          // any network call.
          const reviewerConfigured = reviewCommand !== null;
          if (
            !canSpawnReviewer(task, {
              taskMasterEnabled: resolvedTaskMaster.enabled,
              reviewerConfigured,
            }) ||
            // Narrows `reviewCommand` for the spawn below; `canSpawnReviewer`
            // has already refused the null case, so this never fires on its own.
            reviewCommand === null
          ) {
            clearReviewerWait(app, task);
            return;
          }
          if (waitForLimitedReviewer(app, task, reviewCommand, now)) return;

          const reviewCliModelAgent = commandModelCli(reviewCommand);
          const reviewModel = commandIsOpencode(reviewCommand)
            ? (resolveOpenCodeModel(app, {
                // Not task.model / modelOverride: those are the *worker's*
                // record and choice, and passing them here would outrank (and
                // so silently discard) the reviewer-role directive and setting.
                // The reviewer's own task-level choice is reviewerModel.
                taskModel: task.reviewerModel ?? null,
                issueBody: task.body,
                role: "reviewer",
              }) ?? undefined)
            : reviewCliModelAgent !== null
              ? (resolveCliModel(app, reviewCliModelAgent, {
                  taskModel: task.reviewerModel ?? null,
                  issueBody: task.body,
                  role: "reviewer",
                }) ?? undefined)
              : undefined;
          const reviewSmallModel = resolveReviewerSmallModel(app, task, reviewCommand);

          const ci = await resolveReviewCi(
            app,
            task,
            project,
            resolvedTaskMaster.reviewCiWaitMinutes,
            now,
            resolvedTaskMaster.reviewDuringCi,
          );
          if (ci === "wait") return;
          if (ci !== undefined && "conflict" in ci) {
            await holdConflictingReview(
              app,
              task,
              project,
              ci.conflict.baseRef,
              resolvedTaskMaster,
              autoReturnTask,
            );
            return;
          }
          clearConflictHold(app, task);

          // Claim the slot immediately before the spawn's own I/O (the CI
          // lookup above is read-only — nothing to protect there) — CAS
          // re-checks status/reviewSessionId/reviewSpawnClaimedAt all still
          // match what was read at the top of this pass, so a concurrent
          // reject/give-up/approve that landed while the CI lookup was in
          // flight wins outright instead of racing a spawn into existence
          // for a task that's already moved on. See schema.ts's
          // `reviewSpawnClaimedAt` doc comment. A claim older than
          // REVIEW_SPAWN_CLAIM_STALE_MS is treated as abandoned (a prior
          // attempt's process died mid-claim) and reclaimable, same as a null
          // one — see that constant's own doc comment.
          const claimed = app.db
            .update(tasks)
            .set({ reviewSpawnClaimedAt: new Date(now) })
            .where(
              and(
                eq(tasks.id, task.id),
                eq(tasks.status, "reviewing"),
                isNull(tasks.reviewSessionId),
                isNull(tasks.reviewRunId),
                or(
                  isNull(tasks.reviewSpawnClaimedAt),
                  lt(tasks.reviewSpawnClaimedAt, new Date(now - REVIEW_SPAWN_CLAIM_STALE_MS)),
                ),
              ),
            )
            .run();
          if (claimed.changes === 0) return;

          // #3639 — same hold as processHermesDispatch. A session reviewer
          // reads the worktree, including commits the pull request does not
          // have yet; dispatching it before the push lands reviews a round
          // GitHub will not see, and the next pass can park the task as
          // no-progress. Release the claim so the next tick can retry.
          const headSha = ci !== undefined && "headSha" in ci ? ci.headSha : null;
          const baseRef = ci !== undefined && "headSha" in ci ? ci.baseRef : undefined;
          if (
            headSha !== null &&
            ((await holdForUnpushedHead(
              app,
              task,
              headSha,
              now,
              {
                backoff: draftPrRetryBackoff,
                push: (compared) => maybeOpenDraftPR(app, task, project, compared),
              },
              baseRef,
            )) ||
              // #4468 — a behind worktree is fast-forwarded to the head first.
              (await holdForBehindWorktree(app, task, headSha)))
          ) {
            app.db
              .update(tasks)
              .set({ reviewSpawnClaimedAt: null })
              .where(
                and(
                  eq(tasks.id, task.id),
                  isNull(tasks.reviewSessionId),
                  isNull(tasks.reviewRunId),
                ),
              )
              .run();
            return;
          }

          await spawnReviewAgentNow(
            app,
            task,
            project,
            resolvedTaskMaster.skipPermissions,
            reviewCommand,
            ci,
            reviewModel,
            reviewSmallModel,
          );
          settleReviewerRelease(task.id);
        });
      }
    }),
  );
}

export { REVIEW_SPAWN_CLAIM_STALE_MS, processPendingReviewSpawns };
