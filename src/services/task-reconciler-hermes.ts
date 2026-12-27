// The Hermes review dispatch and run-poll sweeps, split out of task-reconciler.ts (#3686).
// `reconcileTasks` (task-reconciler.ts) sequences it; the order is
// load-bearing.

import { onTaskHost, isTaskHostHeld } from "./session-live-info.js";
import { runTaskStep } from "./task-slow-work.js";
import { and, eq, isNotNull, isNull, lt, lte, ne, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { isAheadHeld } from "./task-ahead-hold.js";
import { holdForUnpushedHead, setBounded } from "./task-unpushed-hold.js";
import { resolveBackend } from "./session-backend.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { clearConflictHold, holdConflictingReview, resolveReviewCi } from "./task-review-gate.js";
import {
  dispatchTaskReview,
  parseTerminalReply,
  isUnsentRunId,
  pollTaskReview,
  stopHermesRunQuietly,
  unsentRunId,
} from "./hermes-task-review.js";
import { resolveReviewer } from "./task-agent-resolve.js";
import { listTaskParts } from "./task-parts.js";
import { buildReviewPrompt } from "./task-prompt.js";
import { priorRoundFor } from "./task-prior-round.js";
import { REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveGitHubToken } from "./github-integration.js";
import { GitHubRateLimitError } from "./github-fetch.js";
import { getPullRequestByNumber } from "./github-write.js";
import { CLEARED_REVIEW_RUN } from "./task-review-handle.js";
import { classifyProviderLimit, providerRetryDue } from "./review-provider-limit.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import { settleReviewerRelease } from "./task-review-session-hold.js";
import { autoReturnTask } from "./task-reconciler-auto-return.js";
import { draftPrRetryBackoff, maybeOpenDraftPR } from "./task-reconciler-draft-pr.js";
import { ingestReviewOutcome } from "./task-reconciler-review-ingest.js";
import { REVIEW_SPAWN_CLAIM_STALE_MS, reviewerChoiceUnchanged } from "./task-reviewer-choice.js";
import { isParkedWithoutCommit } from "./task-unchanged-round.js";

// ---------------------------------------------------------------------------
// Hermes as the review agent (#2369). A review there is an HTTP run stored on
// the task (`reviewRunId`), not a session: `processHermesDispatch` starts it,
// `processHermesRuns` polls it and feeds the reply through the same
// `ingestReviewOutcome` a session review ends in.
// ---------------------------------------------------------------------------

// Dispatch keeps retrying while Hermes is unreachable; this long after the round's first
// failed attempt it gives up and records an inconclusive review, so the
// one automatic re-arm (and then a human) takes over. No CLI fallback.
const HERMES_DISPATCH_GIVE_UP_MS = 30 * 60_000;
// A run that has not finished this long after it was dispatched is stopped.
const HERMES_RUN_MAX_MS = 60 * 60_000;
// Hermes forgets a run after its window; one "gone" answer could be a blip.
const HERMES_GONE_POLLS = 3;
// Process-local, like the draft-PR retry state: a restart only restarts the count.
const HERMES_STATE_MAX_ENTRIES = 500;
const hermesGonePolls = new Map<string, number>();
const hermesDispatchFailures = new Map<number, number>();
// When the current round's dispatch first failed, keyed by task. `enteredMs` is
// the task's `reviewingAt` the entry belongs to: a task that re-enters `reviewing`
// (a re-review after a rebase) is a new round and must not inherit a stale clock.
// `heldSinceMs` is set while a GitHub rate limit holds the dispatch: that wait is
// added to `firstFailedMs` on the next real failure, so it is not counted against Hermes.
// The clock is process-local: a restart restarts the window.
const hermesDispatchFirstFailure = new Map<
  number,
  { enteredMs: number; firstFailedMs: number; heldSinceMs?: number }
>();

function bumpBounded<K>(map: Map<K, number>, key: K): number {
  const next = (map.get(key) ?? 0) + 1;
  setBounded(map, key, next, HERMES_STATE_MAX_ENTRIES);
  return next;
}

/** Ends a round whose run never produced a reply, as an inconclusive review. */
async function ingestHermesInconclusive(
  app: FastifyInstance,
  row: { task: typeof tasks.$inferSelect; project: typeof projects.$inferSelect },
  runId: string,
  reason: string,
  now: number,
): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  await ingestReviewOutcome(app, {
    ...row,
    parsed: null,
    finished: false,
    noFindingsReason: reason,
    now,
    backend: resolveBackend(app, resolveTaskWorkerHost(app, row.task)),
    resolvedTaskMaster,
    latch: { kind: "run", runId },
    reviewedHeadSha: row.task.reviewRunHeadSha ?? undefined,
    cleanupFindingsFile: async () => {},
  });
}

/**
 * #4096 — the opt-in automatic retry of a review the provider's rate limit cut
 * short. Due when the setting is on, the limit's reset time is known and past
 * (plus a margin) and no attempt was spent on that reset window yet. It only
 * clears the run handle, with a fresh `reviewingAt` so Hermes does not replay
 * the failed run under the old idempotency key; `processHermesDispatch`'s own
 * claim slot then starts the run, so this can never queue a second one behind
 * a run in flight (the CAS requires the limited run to still be the task's).
 */
async function retryProviderLimitedReviews(app: FastifyInstance, now: number): Promise<void> {
  if (!resolveTaskMasterConfig(app).reviewProviderAutoRetry) return;
  const rows = app.db
    .select({ task: tasks })
    .from(tasks)
    .where(
      and(
        eq(tasks.status, "reviewing"),
        isNotNull(tasks.reviewRunId),
        eq(tasks.reviewProviderLimitedRunId, tasks.reviewRunId),
      ),
    )
    .all();
  for (const { task } of rows) {
    await runTaskStep(app, task.id, "hermesRetries", async () => {
      const runId = task.reviewRunId;
      if (runId === null || !providerRetryDue(task, now)) return;
      const cleared = app.db
        .update(tasks)
        .set({
          ...CLEARED_REVIEW_RUN,
          reviewProviderRetriedResetAt: task.reviewProviderResetAt,
          reviewSpawnClaimedAt: null,
          reviewingAt: new Date(now),
        })
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.status, "reviewing"),
            eq(tasks.reviewRunId, runId),
            eq(tasks.reviewProviderLimitedRunId, runId),
          ),
        )
        .run();
      if (cleared.changes > 0) {
        app.log.info(
          { taskId: task.id, runId },
          "task reconcile: review provider rate limit has reset — retrying the review once",
        );
      }
    });
  }
}

/**
 * Starts the review run for every `reviewing` task whose reviewer resolves to
 * Hermes and which has none yet. Awaited AFTER `processPendingReviewSpawns`
 * (same CI wait, same rebase hold-back, same claim slot), so a task that
 * entered `reviewing` earlier in this tick is dispatched in it.
 */
async function processHermesDispatch(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  if (!resolvedTaskMaster.enabled) return;
  const now = Date.now();
  await retryProviderLimitedReviews(app, now);
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        isNull(tasks.reviewSessionId),
        isNull(tasks.reviewRunId),
        isNotNull(tasks.prNumber),
        or(
          isNull(tasks.rebaseStartedAt),
          lte(tasks.rebaseStartedAt, new Date(now - REBASE_ATTEMPT_STALE_MS)),
        ),
      ),
    )
    .all();
  if (rows.length === 0) return;

  await Promise.all(
    rows.map(async ({ task, project }) => {
      await runTaskStep(app, task.id, "hermesDispatch", async () => {
        if (task.needsHumanReason === "off-branch") return; // #4523
        if (isParkedWithoutCommit(task)) return;
        if (!task.worktreePath || task.prNumber === null || isAheadHeld(task)) return;
        if (isTaskHostHeld(app, task)) return;
        // Same rapid-exit rebase backoff hold as processPendingReviewSpawns: a
        // Hermes run started in that gap would be stopped by the retry.
        if (task.rapidExitRetryAfter !== null && now < task.rapidExitRetryAfter.getTime()) return;
        const reviewer = resolveReviewer(app, {
          taskReviewAgent: task.reviewAgent,
          issueBody: task.body,
          projectDefaultReviewAgent: project.defaultReviewAgent,
        });
        if (reviewer?.kind !== "hermes") return;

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

        // Same claim slot and stale rule as the session spawn.
        const claimed = app.db
          .update(tasks)
          // A wait on a session reviewer's limit (#4610) ends with a new reviewer.
          .set({ reviewSpawnClaimedAt: new Date(now), reviewProviderLimitedSessionId: null })
          .where(
            and(
              eq(tasks.id, task.id),
              eq(tasks.status, "reviewing"),
              isNull(tasks.reviewSessionId),
              isNull(tasks.reviewRunId),
              reviewerChoiceUnchanged(task), // #4624
              or(
                isNull(tasks.reviewSpawnClaimedAt),
                lt(tasks.reviewSpawnClaimedAt, new Date(now - REVIEW_SPAWN_CLAIM_STALE_MS)),
              ),
            ),
          )
          .run();
        if (claimed.changes === 0) return;
        // The review a human asked for goes to Hermes: nothing left to release.
        settleReviewerRelease(task.id);

        const releaseClaim = (): void => {
          app.db
            .update(tasks)
            .set({ reviewSpawnClaimedAt: null })
            .where(and(eq(tasks.id, task.id), isNull(tasks.reviewRunId)))
            .run();
        };
        try {
          const repoRef = await resolveRepoRef(app, project);
          if (!repoRef) throw new Error("the project's GitHub repository could not be resolved");
          const { headSha, baseRef } =
            ci ??
            (await (async () => {
              const token = await resolveGitHubToken(app, repoRef, "read");
              if (!token) throw new Error("no GitHub token to read the pull request head");
              return await getPullRequestByNumber(
                token,
                repoRef.owner,
                repoRef.repo,
                task.prNumber!,
              );
            })());
          // The run reviews a clone of the PR's head, so a head the worktree
          // does not match (a failed push, a dirty tree, a tip that is not
          // the PR's) would be reviewed as the old head and the round
          // reported as "no progress" (#3639). Hold, retrying the push when
          // the branch is ahead or its tree matches, until the two heads match.
          if (
            await holdForUnpushedHead(
              app,
              task,
              headSha,
              now,
              {
                backoff: draftPrRetryBackoff,
                push: (compared) => maybeOpenDraftPR(app, task, project, compared),
              },
              baseRef,
            )
          ) {
            releaseClaim();
            return;
          }
          const priorRound = priorRoundFor(task, headSha);
          const roundsRemaining = Math.max(
            0,
            resolveMaxAutoReturnRounds(project, resolvedTaskMaster.maxAutoReturnRounds) -
              task.autoReturnRounds,
          );
          const prompt = buildReviewPrompt({
            task,
            ci,
            roundsRemaining,
            priorRound,
            featureParts: task.featureMode ? listTaskParts(app.db, task.id) : undefined,
            output: "reply",
            workspace: "clone",
            remote: {
              owner: repoRef.owner,
              repo: repoRef.repo,
              headSha,
              baseSha: priorRound?.reviewedSha ?? undefined,
              prNumber: task.prNumber,
            },
          });
          const run = await dispatchTaskReview(app, {
            taskId: task.id,
            round: task.autoReturnRounds,
            rearms: task.inconclusiveReviewRearmCount,
            // Every path into `reviewing` stamps `reviewingAt`; the fallbacks
            // keep the key defined if one ever does not.
            enteredAt: Math.floor(
              (task.reviewingAt ?? task.claimedAt ?? task.createdAt).getTime() / 1000,
            ),
            target: {
              owner: repoRef.owner,
              repo: repoRef.repo,
              prNumber: task.prNumber,
              headSha,
              baseSha: priorRound?.reviewedSha ?? undefined,
            },
            prompt,
            previousFindings: task.reviewFindings,
          });
          const attached = app.db
            .update(tasks)
            .set({
              reviewRunId: run.runId,
              reviewRunDispatchedAt: new Date(now),
              reviewRunHeadSha: headSha,
              reviewSpawnClaimedAt: null,
            })
            .where(
              and(
                eq(tasks.id, task.id),
                eq(tasks.status, "reviewing"),
                isNull(tasks.reviewSessionId),
                isNull(tasks.reviewRunId),
              ),
            )
            .run();
          if (attached.changes === 0) {
            // The task moved on while the dispatch was in flight; nothing will
            // ever read this run, so stop it rather than let it review for no one.
            app.log.warn(
              { taskId: task.id, runId: run.runId },
              "task reconcile: task left 'reviewing' while its Hermes review was dispatching — stopping the orphaned run",
            );
            stopHermesRunQuietly(app, run.runId);
            return;
          }
          hermesDispatchFailures.delete(task.id);
          hermesDispatchFirstFailure.delete(task.id);
          app.log.info(
            { taskId: task.id, runId: run.runId, replayed: run.replayed },
            "task reconcile: Hermes review dispatched",
          );
        } catch (err) {
          releaseClaim();
          const failures = bumpBounded(hermesDispatchFailures, task.id);
          // First failure and then every tenth: a down Hermes would otherwise
          // log once per task per tick.
          if (failures === 1 || failures % 10 === 0) {
            app.log.warn(
              { err, taskId: task.id, failures },
              "task reconcile: Hermes review dispatch failed — will retry",
            );
          }
          // A GitHub rate limit is a known, bounded wait, not an outage: retry on a
          // later tick without recording anything. Outage time already accrued in this
          // round is kept; only the held interval is excluded from the give-up window.
          if (err instanceof GitHubRateLimitError) {
            const held = hermesDispatchFirstFailure.get(task.id);
            if (held && held.heldSinceMs === undefined) held.heldSinceMs = now;
            return;
          }
          // The give-up window runs from this round's first failed attempt, not from
          // `reviewingAt`, which is hours old on a re-review after a rebase. Every
          // path into `reviewing` stamps `reviewingAt`; the fallbacks keep the key defined.
          const enteredMs = (task.reviewingAt ?? task.claimedAt ?? task.createdAt).getTime();
          let window = hermesDispatchFirstFailure.get(task.id);
          if (!window || window.enteredMs !== enteredMs) {
            window = { enteredMs, firstFailedMs: now };
            setBounded(hermesDispatchFirstFailure, task.id, window, HERMES_STATE_MAX_ENTRIES);
          }
          if (window.heldSinceMs !== undefined) {
            window.firstFailedMs += now - window.heldSinceMs;
            window.heldSinceMs = undefined;
          }
          if (now - window.firstFailedMs < HERMES_DISPATCH_GIVE_UP_MS) return;

          // Give up: record an inconclusive review against a stand-in run id so
          // the one automatic re-arm retries it.
          const standIn = unsentRunId({
            taskId: task.id,
            round: task.autoReturnRounds,
            rearms: task.inconclusiveReviewRearmCount,
          });
          const written = app.db
            .update(tasks)
            .set({
              reviewRunId: standIn,
              reviewRunDispatchedAt: new Date(now),
              reviewRunHeadSha: null,
            })
            .where(
              and(
                eq(tasks.id, task.id),
                eq(tasks.status, "reviewing"),
                isNull(tasks.reviewSessionId),
                isNull(tasks.reviewRunId),
              ),
            )
            .run();
          if (written.changes === 0) {
            hermesDispatchFirstFailure.delete(task.id);
            return;
          }
          hermesDispatchFailures.delete(task.id);
          hermesDispatchFirstFailure.delete(task.id);
          await ingestHermesInconclusive(
            app,
            { task: { ...task, reviewRunId: standIn, reviewRunHeadSha: null }, project },
            standIn,
            `Hermes could not be reached to start the review (${err instanceof Error ? err.message : String(err)})`,
            now,
          );
        }
      });
    }),
  );
}

/**
 * Polls every in-flight Hermes review run and, once it has an outcome, ingests
 * it. Awaited immediately BEFORE `processReviewingTasks`, so the auto-approve
 * pass later in the same tick sees the verdict. Ungated by the setting and by
 * the Task Master switch's reviewer choice: a run already in flight finishes
 * even if Hermes was turned off since, and the poll needs only the stored URL
 * and key. An unreadable run keeps waiting; the 60-minute cap bounds it.
 */
async function processHermesRuns(app: FastifyInstance): Promise<void> {
  const now = Date.now();
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        isNotNull(tasks.reviewRunId),
        or(isNull(tasks.reviewRunIngestedId), ne(tasks.reviewRunIngestedId, tasks.reviewRunId)),
      ),
    )
    .all();
  if (rows.length === 0) return;

  await Promise.all(
    rows.map(async (row) => {
      await runTaskStep(app, row.task.id, "hermesRuns", async () => {
        // Issue #4351 — one step on the host: the verdict is not latched unless the
        // return to the worker that follows can also be sent.
        await onTaskHost(app, row.task, async () => {
          const { task } = row;
          const runId = task.reviewRunId;
          if (runId === null || isUnsentRunId(runId)) return;
          // A run the provider's rate limit already ended: waiting for the reset.
          if (task.reviewProviderLimitedRunId === runId) return;
          const dispatchedMs = task.reviewRunDispatchedAt?.getTime() ?? now;
          const overdue = now - dispatchedMs >= HERMES_RUN_MAX_MS;
          try {
            const poll = await pollTaskReview(app, runId);

            if (poll.gone) {
              const seen = bumpBounded(hermesGonePolls, runId);
              if (seen < HERMES_GONE_POLLS) return;
              hermesGonePolls.delete(runId);
              await ingestHermesInconclusive(
                app,
                row,
                runId,
                "Hermes no longer knows the review run",
                now,
              );
              return;
            }
            hermesGonePolls.delete(runId);

            if (!poll.terminal) {
              if (!overdue) return;
              stopHermesRunQuietly(app, runId);
              await ingestHermesInconclusive(
                app,
                row,
                runId,
                "The Hermes review did not finish within 60 minutes",
                now,
              );
              return;
            }

            const { parsed, reason } = parseTerminalReply(poll, {
              ignorePrevious: task.lastReviewVerdict === "approved-with-suggestions",
            });
            // #4096 — a provider rate limit is an outage, not a review: no verdict,
            // no round comment and no return to the worker. Hold the run instead.
            const limit = parsed === null ? classifyProviderLimit(poll, new Date(now)) : null;
            if (limit !== null) {
              const held = app.db
                .update(tasks)
                .set({
                  reviewProviderLimitedRunId: runId,
                  reviewProviderResetAt: limit.resetAt,
                })
                .where(
                  and(
                    eq(tasks.id, task.id),
                    eq(tasks.status, "reviewing"),
                    eq(tasks.reviewRunId, runId),
                    or(
                      isNull(tasks.reviewRunIngestedId),
                      ne(tasks.reviewRunIngestedId, tasks.reviewRunId),
                    ),
                  ),
                )
                .run();
              if (held.changes > 0) {
                app.log.warn(
                  { taskId: task.id, runId, resetAt: limit.resetAt?.toISOString() ?? null },
                  "task reconcile: the review provider is rate-limited — review held, not ingested",
                );
              }
              return;
            }
            await ingestReviewOutcome(app, {
              ...row,
              parsed,
              finished: poll.status === "completed",
              noFindingsReason: reason,
              now,
              backend: resolveBackend(app, resolveTaskWorkerHost(app, task)),
              resolvedTaskMaster: resolveTaskMasterConfig(app),
              latch: { kind: "run", runId },
              reviewedHeadSha: task.reviewRunHeadSha ?? undefined,
              cleanupFindingsFile: async () => {},
            });
          } catch (err) {
            // Unreachable or erroring Hermes: keep waiting, unless the cap is up.
            app.log.warn(
              { err, taskId: task.id, runId },
              "task reconcile: Hermes review poll failed",
            );
            if (!overdue) return;
            stopHermesRunQuietly(app, runId);
            await ingestHermesInconclusive(
              app,
              row,
              runId,
              "The Hermes review could not be read within 60 minutes",
              now,
            ).catch((ingestErr: unknown) => {
              app.log.warn(
                { err: ingestErr, taskId: task.id },
                "task reconcile: Hermes ingest failed",
              );
            });
          }
        });
      });
    }),
  );
}

export { processHermesDispatch, processHermesRuns };
