import { parkOffBranch, reattachBeforeRound } from "./task-off-branch.js";
import { isSweepRemovingTaskWorktree, whileTaskRebases } from "./task-worktree-busy.js";
import { CLEARED_BASE_CONFLICT_REPEATS } from "./task-base-conflict.js";
import { claimHostStep, withHostSteps } from "./host-holds.js";
import { and, eq, gt, inArray, isNotNull } from "drizzle-orm";
import { refreshSessionUsage } from "./task-usage.js";
import { forceRemoveCheckout } from "./checkout-removal.js";
import { checkHostTaskWorktree } from "./host-git.js";
import { ensureTaskWorktree } from "./task-worktree-repair.js";
import type { FastifyInstance } from "fastify";
import type { projects } from "../db/schema.js";
import { projects as projectsTable, sessions, tasks } from "../db/schema.js";
import type { SessionInfo } from "./pty-manager.js";
// createSessionRecord is pure business logic filed under services/
// (session-lifecycle.ts) precisely so a service can reuse it directly.
import { createSessionRecord, killSession } from "./session-lifecycle.js";
import {
  onTaskHost,
  resolveSessionHostId,
  resolveTaskWorkerHost,
  taskWorkerSessionName,
} from "./session-live-info.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
// closeSessionBrowserBindings — the same "confirmed-terminate" side effect
// reseedTaskIfSessionExited's own force path applies (task-reseed.ts); see
// attemptAutoRebase's stale-attempt-termination branch below for why this
// needs it too.
import { closeSessionBrowserBindings } from "./session-browsers.js";
import { resolveBackend, resolveSessionsDirWithFallback } from "./session-backend.js";
import { hasUnpushedRebase, pushRecordedRebase, readSpawnRecord } from "./task-rebase-tip.js";
import { runTaskStep } from "./task-slow-work.js";
import { getStoredSettings } from "./settings.js";
import {
  defaultDeriveStatusInfo,
  deriveSessionStatus,
  turnEndedOnApiError,
} from "./session-status.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { resolveWorkerSpawnModels } from "./task-model-resolve.js";
import { resolveWorkerDelegation } from "./task-delegation.js";
import { CLEARED_REVIEW_RUN, hasReviewHandle } from "./task-review-handle.js";
import { stopHermesRunQuietly } from "./hermes-task-review.js";
import { commandSupportsSeed, resolveSeedDelivered } from "./task-agent-resolve.js";
import { resolveTaskIssueContextSafe } from "./task-issue-context.js";
import { REVIEW_POST_FAILED_MARKER } from "./task-merge-human.js";
import { buildRebasePrompt, taskCommitTitlePath, type RebaseConflictInfo } from "./task-prompt.js";
import {
  MAX_RAPID_REBASE_ABORTS,
  MAX_REBASE_ATTEMPTS,
  MAX_REBASE_OUTRUNS,
  RAPID_EXIT_BACKOFF_MS,
  readPrHeadAndMergeability,
  readPrHeadSha,
  REBASE_ATTEMPT_STALE_MS,
  sessionEndedAt,
  workerExitedRapidly,
} from "./worker-rapid-exit.js";
import { recordMergeError } from "./task-merge-human.js";
import { logActualStep } from "./task-next-step-log.js";
import {
  currentRebaseOutage,
  describeRebaseOutage,
  giveBackInterruptedRebase,
  isInterruptedRebaseUnjudged,
  noteRebaseOutageError,
} from "./task-rebase-outage.js";
import { formatResetUtc, readSessionRateLimitReset } from "./rate-limit-reset.js";
import { deriveTaskBranchName, deriveWorktreePath } from "./git-worktree.js";

export const CLOCK_SKEW_TOLERANCE_MS = 5_000;

export { MAX_REBASE_ATTEMPTS, REBASE_ATTEMPT_STALE_MS };

/** Why a task with its rebase attempts spent is left to a human. With the
 * outrun refunds spent too, the base moving is what used them up (#4353). An
 * outage still on record used up the give-backs (#4285). */
export function rebaseExhaustedMessage(
  task: Pick<typeof tasks.$inferSelect, "rebaseOutrunCount" | "rebaseInterruptedBy">,
  baseRef: string,
): string {
  if (task.rebaseInterruptedBy !== null) {
    return `Conflicts with ${baseRef} — auto-rebase gave up: its attempts kept being interrupted (the last one while ${describeRebaseOutage(task.rebaseInterruptedBy, true)}), needs manual resolution`;
  }
  return task.rebaseOutrunCount >= MAX_REBASE_OUTRUNS
    ? `Conflicts with ${baseRef} — ${baseOutranMessage(task.rebaseOutrunCount)}`
    : `Conflicts with ${baseRef} — auto-rebase gave up after ${MAX_REBASE_ATTEMPTS} attempt(s), needs manual resolution`;
}

export function baseOutranMessage(outruns: number): string {
  return `the base branch kept moving ahead of the rebases (${outruns} times), needs manual resolution`;
}

// A rebase worker stopped by a provider rate limit whose reset it did not
// state: how long before the next attempt. Counted against
// MAX_RAPID_REBASE_ABORTS, so a quota that never says when it returns cannot
// spawn (and force-remove a worktree) forever.
export const RATE_LIMIT_UNKNOWN_RESET_BACKOFF_MS = 30 * 60_000;

// How long a rebase may be held back by findRebaseBlocker before it proceeds
// anyway. In memory (a restart restarts the clock — it only ever delays by one
// more window), keyed by task id.
export const REBASE_HOLD_MAX_MS = 30 * 60_000;
const rebaseHeldSince = new Map<number, number>();

/** Test hook: forget every hold clock. */
export function resetRebaseHolds(): void {
  rebaseHeldSince.clear();
}

/**
 * Why a rebase worker must not be spawned into the task's worktree right now,
 * or null. Another worker round (a task not yet `reviewing`/`done`, or a
 * suggestions round whose worker has not finished) or a pending review post
 * (which may still change the verdict) would race the rebase's push.
 */
async function findRebaseBlocker(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  backend: ReturnType<typeof resolveBackend>,
): Promise<string | null> {
  // The terminal failed marker is a hold, not an in-flight post: no verdict is
  // pending to change, so it does not block a rebase (every other marker does).
  if (task.reviewPostPending !== null && task.reviewPostPending !== REVIEW_POST_FAILED_MARKER) {
    return "a review post is pending";
  }
  if (task.status !== "reviewing" && task.status !== "done") {
    return `the task is ${task.status}, a worker round is in flight`;
  }
  // A rebase attempt of our own (past its window here) is not a suggestions round.
  // Nor is the session of a rebase worker the rapid-exit sweep itself aborted
  // (`rapidExitRetryAfter` is stamped by that abort and cleared only when the
  // retry spawns): its terminate is best-effort and may have thrown or been
  // skipped, leaving a dead session with a null `workFinishedAt` in the map,
  // which must not hold the retry for REBASE_HOLD_MAX_MS on top of the backoff.
  // The suggestions-round rapid-exit path stamps the same marker; that is safe
  // only because every live suggestions round starts through autoReturnTask,
  // which clears it (pinned by "resets the rapid-exit ledger whenever
  // autoReturnTask seeds a suggestions round"). A new path that re-seeds a
  // worker must clear it too, or this check skips for a live round.
  if (
    task.status === "reviewing" &&
    task.approvalCarriedAt !== null &&
    task.rebaseStartedAt === null &&
    task.rapidExitRetryAfter === null &&
    task.sessionId !== null
  ) {
    try {
      const idleMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
      const info = (await backend.liveStatus([String(task.sessionId)], idleMs))[
        String(task.sessionId)
      ];
      if (info && info.workFinishedAt === null) return "a suggestions round is in flight";
    } catch {
      // No signal: fail open rather than hold forever.
    }
  }
  return null;
}

/**
 * Judges the previous auto-rebase attempt once, when it has finished: a worker
 * that ended within RAPID_EXIT_MS of its spawn without moving the PR head (its
 * agent died at once, e.g. an exhausted quota) did not really try, so its
 * attempt is refunded and the next one waits RAPID_EXIT_BACKOFF_MS. After
 * MAX_RAPID_REBASE_ABORTS such aborts the refund stops and the normal give-up
 * applies. Fails open: an unreadable session or PR head leaves the attempt
 * counted. Returns "undetermined" when it could not reach a verdict (flaky or
 * still-computing read): the caller must then keep the in-flight marker so a
 * later tick judges again. An attempt a host outage or GitHub's rate limit
 * interrupted is given back once it has finished or its window has expired
 * (giveBackInterruptedRebase). Also refunds a finished attempt that landed a mergeable head
 * (main outran it), see MAX_REBASE_OUTRUNS: a push recorded as containing the base
 * tip is refunded even when the PR now conflicts; an unknown fact keeps the
 * mergeable read. A finished attempt is not judged while the worktree may hold
 * a rebase the PR lacks (hasUnpushedRebase), an unreadable PR head included, so
 * that refund waits for a readable one. Mutates `task` in memory like clearRebaseHoldIfWorkerFinished.
 */
export async function settleRapidRebaseExit(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  opts: { outrunOnly?: boolean } = {},
): Promise<"undetermined" | "settled"> {
  if (task.rebaseSpawnHeadSha === null || task.rebaseStartedAt === null) return "settled";
  const [session] =
    task.sessionId === null
      ? []
      : app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  // Not on the auto-approve tick's post-push read, which judges only an outrun.
  if (
    opts.outrunOnly !== true &&
    session !== undefined &&
    (await holdRateLimitedRebase(app, task, project, session, null))
  ) {
    return "settled";
  }
  // Past its window an interrupted attempt needs no word from its worker.
  if (
    opts.outrunOnly !== true &&
    Date.now() - task.rebaseStartedAt.getTime() >= REBASE_ATTEMPT_STALE_MS
  ) {
    const verdict = await giveBackInterruptedRebase(app, task, project);
    if (verdict !== "none") return verdict === "judged" ? "settled" : "undetermined";
  }
  if (session === undefined) return "settled";
  const hostId = resolveSessionHostId(app, session);
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  let info: SessionInfo | null | undefined;
  try {
    const liveMap = await resolveBackend(app, hostId).liveStatus(
      [String(session.id)],
      idleThresholdMs,
    );
    info = liveMap[String(session.id)];
  } catch (err) {
    noteRebaseOutageError(app, task, err);
    return "settled";
  }
  if (
    opts.outrunOnly !== true &&
    (await holdRateLimitedRebase(app, task, project, session, info ?? null))
  ) {
    return "settled";
  }
  // Still running (or no signal yet): judge it on a later tick.
  const derived = deriveSessionStatus({
    dbStatus: session.status,
    info: defaultDeriveStatusInfo(info ?? null),
  });
  if (
    !info ||
    !rebaseWorkerFinished(info, task, {
      gone: derived.status === "exited",
      apiError: turnEndedOnApiError(derived.status),
    })
  ) {
    return "settled";
  }
  const rapid = await workerExitedRapidly(app, task, project, {
    sessionId: session.id,
    spawnedAt: task.rebaseStartedAt,
    endedAt: sessionEndedAt(info),
    headAtSpawn: task.rebaseSpawnHeadSha,
    onReadError: (err) => noteRebaseOutageError(app, task, err),
  });
  // `outrunOnly` (the auto-approve tick's post-push read): judge only a
  // pushed, mergeable head. A rapid exit or an unmoved head is left for the
  // dirty tick, so this never clears a marker the hold-back still depends on.
  if (rapid && opts.outrunOnly) return "settled";
  if (!rapid) {
    // A finished rebase the PR does not carry yet keeps its record until it is
    // pushed (task-rebase-push.ts), and is judged then.
    if (await hasUnpushedRebase(app, task, project)) return "undetermined";
    if (opts.outrunOnly !== true) {
      const verdict = await giveBackInterruptedRebase(app, task, project);
      if (verdict !== "none") return verdict === "judged" ? "settled" : "undetermined";
    }
    // An attempt that pushed a head containing the then-current base tip did
    // its job: refund it (bounded by MAX_REBASE_OUTRUNS, once — this clears
    // the marker and the fact) even when the PR now conflicts or cannot be
    // read. A fact the server did not record (null) keeps the mergeable-read
    // refund; an explicit false is counted. An unreadable or still-computing
    // read of an unknown fact keeps the marker for a later tick.
    const headAtSpawn = task.rebaseSpawnHeadSha;
    const patch: Partial<typeof tasks.$inferSelect> = {
      rebaseSpawnHeadSha: null,
      rebasePushContainedBaseTip: null,
      rebaseInterruptedBy: null,
    };
    if (task.rebaseOutrunCount < MAX_REBASE_OUTRUNS && task.rebaseAttempts > 0) {
      const fact = task.rebasePushContainedBaseTip;
      if (fact === true) {
        patch.rebaseAttempts = task.rebaseAttempts - 1;
        patch.rebaseOutrunCount = task.rebaseOutrunCount + 1;
        app.log.info(
          { taskId: task.id, outruns: patch.rebaseOutrunCount },
          "task auto-rebase: the pushed head contained the base tip — refunding the attempt",
        );
      } else if (fact !== false) {
        const pr = await readPrHeadAndMergeability(app, task, project, (err) =>
          noteRebaseOutageError(app, task, err),
        );
        // Undetermined (unreadable, or GitHub still computing): keep the marker
        // so a later tick judges the attempt again instead of counting it for good.
        if (pr === null || (pr.headSha !== headAtSpawn && pr.mergeable === null)) {
          return "undetermined";
        }
        if (opts.outrunOnly && pr.headSha === headAtSpawn) return "undetermined";
        if (pr.headSha !== headAtSpawn && pr.mergeable) {
          patch.rebaseAttempts = task.rebaseAttempts - 1;
          patch.rebaseOutrunCount = task.rebaseOutrunCount + 1;
          app.log.info(
            { taskId: task.id, outruns: patch.rebaseOutrunCount },
            "task auto-rebase: the worker landed a mergeable head — refunding the attempt",
          );
        }
      }
    }
    app.db.update(tasks).set(patch).where(eq(tasks.id, task.id)).run();
    Object.assign(task, patch);
    return "settled";
  }
  const aborted = task.rebaseAbortedAttempts + 1;
  const exhausted = aborted >= MAX_RAPID_REBASE_ABORTS;
  // `rebaseSpawnHeadSha` is kept: it is the record of a rebase this worker may
  // have finished without pushing (#4260). With no start stamp it is not re-judged.
  const patch = {
    rebaseStartedAt: null,
    rebasePushContainedBaseTip: null,
    rebaseInterruptedBy: null,
    rebaseAbortedAttempts: aborted,
    // Exhausted: the task needs a human, so no backoff hold (it would only
    // delay a reviewer for a task that is not going to retry).
    rapidExitRetryAfter: exhausted ? null : new Date(Date.now() + RAPID_EXIT_BACKOFF_MS),
    // Its backoff is not a rate-limit hold: attemptAutoRebase words it by this.
    rateLimitMessage: null,
    rebaseAttempts: exhausted ? MAX_REBASE_ATTEMPTS : Math.max(0, task.rebaseAttempts - 1),
  };
  app.db.update(tasks).set(patch).where(eq(tasks.id, task.id)).run();
  Object.assign(task, patch);
  await stopRebaseWorkerSession(app, task.id, session, "rapid-exit");
  return "settled";
}

/** The dead agent's session still holds the worktree the next attempt
 * recreates; best effort, a failure only leaves the next attempt to report it. */
async function stopRebaseWorkerSession(
  app: FastifyInstance,
  taskId: number,
  session: typeof sessions.$inferSelect,
  why: "rapid-exit" | "rate-limited",
): Promise<void> {
  if (session.status !== "active") return;
  await refreshSessionUsage(app, session.id);
  try {
    await resolveBackend(app, resolveSessionHostId(app, session)).terminate(String(session.id));
    app.db.update(sessions).set({ status: "killed" }).where(eq(sessions.id, session.id)).run();
    closeSessionBrowserBindings(app, session.id);
  } catch (err) {
    app.log.warn(
      { err, taskId, sessionId: session.id },
      `task auto-rebase: could not stop the ${why} worker's session`,
    );
  }
}

/**
 * A rebase worker its provider rate-limited did not fail the rebase: its
 * attempt is refunded and the next one waits for the quota's reset (held in
 * `rapidExitRetryAfter`, with the provider's text in `rateLimitMessage` so
 * attemptAutoRebase can say so), the way the worker stage parks a
 * rate-limited task (task-rate-limit-park.ts).
 *
 * `info === null` is the durable read, run before the live one: a stop_failure
 * this session raised that states a reset still ahead. It does not look at the
 * session's status: once the in-memory error state is cleared
 * (`staleErrorSeconds`), an unattended Codex worker stuck at the limit reads as
 * `working` again (its last phase was `generating`), yet the provider refuses
 * every turn until the reset, so there is nothing to wait for. With `info`,
 * the live read: a current `rate_limit` api_error with no stated reset waits
 * RATE_LIMIT_UNKNOWN_RESET_BACKOFF_MS.
 *
 * Bounded both ways. Every hold counts in `rebaseAbortedAttempts` against
 * MAX_RAPID_REBASE_ABORTS (shared with rapid exits), and a reset beyond
 * `rateLimitMaxParkHours` is not waited for: the reviewer gates honour
 * `rapidExitRetryAfter` too, and a days-long hold would starve them. Either way
 * the worker is stopped and the budget is spent at once, so the card says the
 * quota (not a vague give-up) is why a human is needed. A worker that already
 * moved the PR head is not held: it pushed, and the outrun judge owns that.
 * Returns true when it acted.
 */
async function holdRateLimitedRebase(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  session: typeof sessions.$inferSelect,
  info: SessionInfo | null,
): Promise<boolean> {
  if (task.rebaseStartedAt === null) return false;
  const floor = task.rebaseStartedAt.getTime() - CLOCK_SKEW_TOLERANCE_MS;
  let reset: Date | null;
  let message: string;
  let expired = false;
  if (info === null) {
    const read = await readSessionRateLimitReset(app, session, floor);
    if (read.failure === null || read.failure.at < floor) return false;
    // A stated reset that has already passed (the merge sweep's backoff outlived
    // it): the quota is back, so the attempt is refunded and retried at once.
    if (read.reset === null && !read.expired) return false;
    expired = read.expired;
    reset = read.reset;
    message = read.failure.message ?? "rate limited";
  } else {
    const live =
      info.errorState === "api_error" &&
      info.errorDetail === "rate_limit" &&
      info.errorAt != null &&
      info.errorAt >= floor;
    if (!live) return false;
    reset = null;
    message = "rate limited";
  }
  if (task.rebaseSpawnHeadSha !== null) {
    const head = await readPrHeadSha(app, task, project, (err) =>
      noteRebaseOutageError(app, task, err),
    );
    if (head !== null && head !== task.rebaseSpawnHeadSha) return false;
  }

  const now = Date.now();
  const maxHoldMs = resolveTaskMasterConfig(app).rateLimitMaxParkHours * 3_600_000;
  const aborted = task.rebaseAbortedAttempts + 1;
  const retryAt = expired
    ? new Date(now)
    : (reset ?? new Date(now + RATE_LIMIT_UNKNOWN_RESET_BACKOFF_MS));
  const refund = aborted < MAX_RAPID_REBASE_ABORTS && retryAt.getTime() - now <= maxHoldMs;
  // An expired reset has nothing to wait for: refund, and the next tick retries.
  const hold = refund && !expired;
  // `rebaseSpawnHeadSha` is kept, as on a rapid exit (#4260).
  const patch: Partial<typeof tasks.$inferSelect> = {
    rebaseStartedAt: null,
    rebasePushContainedBaseTip: null,
    rebaseInterruptedBy: null,
    rebaseAbortedAttempts: aborted,
    // An expired reset names no live rate limit: nothing to say on the card.
    rateLimitMessage: expired ? null : message,
    rapidExitRetryAfter: hold ? retryAt : null,
    rebaseAttempts: refund ? Math.max(0, task.rebaseAttempts - 1) : MAX_REBASE_ATTEMPTS,
  };
  app.db.update(tasks).set(patch).where(eq(tasks.id, task.id)).run();
  Object.assign(task, patch);
  app.log.info(
    { taskId: task.id, sessionId: session.id, retryAt: retryAt.toISOString(), hold, expired },
    expired
      ? refund
        ? "task auto-rebase: the worker hit a rate limit whose reset has passed — refunding the attempt and retrying now"
        : "task auto-rebase: the worker hit a rate limit (reset passed) but the abort budget is spent — giving up"
      : refund
        ? "task auto-rebase: the worker hit the provider's rate limit — refunding the attempt and retrying after the reset"
        : "task auto-rebase: the worker hit the provider's rate limit beyond what the rebase may wait for — giving up",
  );
  await stopRebaseWorkerSession(app, task.id, session, "rate-limited");
  return true;
}

/**
 * Holds the in-flight rebase worker of every `reviewing` task still inside its
 * REBASE_ATTEMPT_STALE_MS window when its provider rate-limited it. A `done`
 * task's worker is judged every tick (attemptMerge → attemptAutoRebase settles
 * first), but a `reviewing` task that has no review yet is reached only by the
 * reviewer passes, which skip it until the window lapses: a rate-limited worker
 * sat there for up to 30 minutes before it was stopped and the retry parked
 * until the reset. Only the durable read (a stop_failure or Codex rollout that
 * states the limit): no live session lookup, and rapid exits stay with the
 * judges that already own them, so nothing else about an in-window attempt
 * changes. A row with no recorded rate limit costs one DB read; the PR head is
 * read from GitHub only once a limit is recorded, right before the hold.
 * Rows without a spawn head sha are skipped: without it the hold cannot tell a
 * worker that already pushed (and so must not be held) from one that did not.
 */
export async function holdRateLimitedReviewingRebases(app: FastifyInstance): Promise<void> {
  const now = Date.now();
  const rows = app.db
    .select({ task: tasks, project: projectsTable, session: sessions })
    .from(tasks)
    .innerJoin(projectsTable, eq(tasks.projectId, projectsTable.id))
    .innerJoin(sessions, eq(tasks.sessionId, sessions.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        eq(projectsTable.autoApprove, true),
        isNotNull(tasks.rebaseSpawnHeadSha),
        gt(tasks.rebaseStartedAt, new Date(now - REBASE_ATTEMPT_STALE_MS)),
      ),
    )
    .all();
  // Concurrent, like the neighbouring reviewer passes: a hold stops the worker's
  // session, and a slow or unreachable host must not stall the other rows.
  await Promise.all(
    rows.map(({ task, project, session }) =>
      // The hold may stop the worker: a slow kill lets the caller go on.
      runTaskStep(app, task.id, "rebaseRateLimitHolds", async () => {
        // Issue #4351 — a held host is left alone, so the worker's stop is
        // never refused halfway through; the next tick judges it again.
        await onTaskHost(app, task, () => holdRateLimitedRebase(app, task, project, session, null));
      }),
    ),
  );
}

/**
 * What an `attemptAutoRebase` call did: `spawned` a worker, is `waiting` (an
 * attempt in flight, a backoff or hold — a later tick retries), is `blocked`
 * (a session that must stop first could not be stopped; nothing changes until
 * a human acts, so a retry would only repeat the failure), or `declined` for
 * good (the rebase cannot run, or the cap is spent).
 */
export type RebaseOutcome = "spawned" | "waiting" | "blocked" | "declined";

/**
 * Spawns a worker to resolve a real merge conflict (`dirty` mergeableState)
 * found on a `done` or `reviewing` task's PR — attemptMerge's `case "dirty"` and
 * attemptAutoApprove call this instead of only recording the error. Never
 * transitions the task's status: it stays in its current status (`done` or
 * `reviewing`) throughout, with rebaseStartedAt bounding attempt staleness.
 *
 * Gated on `project.autoApprove`, the same "nobody is watching" opt-in
 * `attemptAutoApprove`/`attemptReturnRedCiToWorker` use — spawning an
 * unattended worker against a task nobody asked to be re-touched is exactly
 * the kind of action that opt-in exists to gate.
 */
export async function attemptAutoRebase(
  ...args: Parameters<typeof rebaseOnHost>
): Promise<RebaseOutcome> {
  const [app, task] = args;
  // #4621 — a rebase flattens a feature branch's merged parts; the conflict goes
  // back to the orchestrator (task-feature-conflict.ts).
  if (task.featureMode) return "declined";
  return withHostSteps(async () => {
    // Issue #4351 — one step, and none of it on a held host.
    const hostId = resolveTaskWorkerHost(app, task);
    if (!claimHostStep(hostId, `rebasing task #${task.issueNumber ?? task.id}`)) return "waiting";
    // #2220 — the worktree sweep is removing this task's worktree right now.
    if (isSweepRemovingTaskWorktree(task.id)) return "waiting";
    return whileTaskRebases(task.id, () => rebaseOnHost(...args));
  });
}

async function rebaseOnHost(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  baseRef: string,
  // The caller already judged the previous attempt this tick (settleRapidRebaseExit),
  // so judging it again would cost a second liveStatus call.
  opts: { alreadySettled?: boolean; conflicts?: RebaseConflictInfo } = {},
): Promise<RebaseOutcome> {
  if (!project.autoApprove) {
    recordMergeError(app, task.id, "Conflicts with main — needs manual resolution");
    return "declined";
  }

  if (opts.alreadySettled !== true) await settleRapidRebaseExit(app, task, project);
  const now = Date.now();
  // Issue #1724 — the auto-rebase worker works in the task's EXISTING
  // worktree, and that worktree lives on the host the worker was placed
  // on — not necessarily the project's own host any more. So the backend
  // AND the project root it resolves against both follow the worker.
  const workerHostId = resolveTaskWorkerHost(app, task);
  // The project root ON THE WORKER'S HOST — see task-claim.ts's retry path
  // for the same reasoning: null here means there is no directory to
  // resume the worktree in, which is a failure, not a silent fallback to a
  // path that does not exist on this host.
  //
  // Checked BEFORE the "an attempt is in progress" and "gave up" returns
  // below: those report a task as still working, and a task that can never
  // be rebased would then keep saying "in progress" until the rebase
  // window lapsed, with the real cause only in the log. This is the one
  // state the operator has to act on, so it is the one that has to be
  // VISIBLE.
  const workerCwd = projectCwdOnHost(project, workerHostId, parseHostCwds(project.hostCwds));
  if (workerCwd === null) {
    recordMergeError(
      app,
      task.id,
      "Conflicts with main — the worker's host has no path for this project, so the rebase cannot run there",
    );
    return "declined";
  }
  const backend = resolveBackend(app, workerHostId);

  if (task.rebaseStartedAt !== null) {
    const withinWindow = now - task.rebaseStartedAt.getTime() < REBASE_ATTEMPT_STALE_MS;
    if (withinWindow) {
      // Still within its window — wait for it rather than spawning a second
      // worker into the same worktree concurrently. Deliberately checked
      // BEFORE the attempts cap below: if this is the last allowed attempt
      // and it's still in flight, it should be allowed to finish, not be
      // reported as "gave up" while it may yet succeed.
      recordMergeError(
        app,
        task.id,
        "Conflicts with main — an auto-rebase attempt is in progress",
        undefined,
        null,
        true,
      );
      return "waiting";
    }
  }

  // A finished rebase that was never pushed is pushed rather than redone. If it
  // cannot be, the next attempt starts from the branch, which keeps its commits.
  if (await pushRecordedRebase(app, task, project)) return "waiting";

  // Its window is over (checked above), so only an unreadable pull request head
  // can have left an interrupted attempt unjudged: do not count it yet.
  if (isInterruptedRebaseUnjudged(task)) {
    recordMergeError(
      app,
      task.id,
      "Conflicts with main — auto-rebase waiting: the pull request head cannot be read, so the interrupted attempt is not judged yet",
    );
    return "waiting";
  }

  // Second review, PR #783 — checked before the stale-attempt termination
  // below, not after: terminating a possibly-still-working session only to
  // then immediately give up and never retry into a fresh one would be a
  // pointless, irreversible kill. A task already at the cap gets no more
  // attempts either way, so there's nothing to protect by keeping a stale
  // attempt's session alive past this point.
  if (task.rebaseAttempts >= MAX_REBASE_ATTEMPTS) {
    recordMergeError(
      app,
      task.id,
      task.rateLimitMessage !== null
        ? `Conflicts with main — auto-rebase gave up: its worker's provider is rate-limited (${task.rateLimitMessage}), needs manual resolution`
        : rebaseExhaustedMessage(task, "main"),
      "rebase-exhausted",
    );
    return "declined";
  }

  // The previous worker's agent died at once, or its provider rate-limited it
  // (holdRateLimitedRebase): wait out the backoff or the reset before spending
  // a worktree and a session on another try.
  if (task.rapidExitRetryAfter !== null && now < task.rapidExitRetryAfter.getTime()) {
    recordMergeError(
      app,
      task.id,
      task.rateLimitMessage !== null
        ? `Conflicts with main — the auto-rebase worker hit its provider's rate limit, retrying after ${formatResetUtc(task.rapidExitRetryAfter)}`
        : "Conflicts with main — the last auto-rebase worker exited at once, retrying shortly",
    );
    return "waiting";
  }

  // Checked before anything is terminated: killing a live round only to bail
  // here would be an irreversible kill with no replacement worker.
  if (!task.agentCommand || !commandSupportsSeed(task.agentCommand)) {
    recordMergeError(
      app,
      task.id,
      "Conflicts with main — no seed-capable agent recorded for this task, needs manual resolution",
    );
    return "declined";
  }

  // #4285 — an attempt started during an outage would only be interrupted.
  const outage = await currentRebaseOutage(app, project, workerHostId);
  if (outage !== null) {
    recordMergeError(
      app,
      task.id,
      `Conflicts with main — auto-rebase waiting: ${describeRebaseOutage(outage)}`,
    );
    return "waiting";
  }

  const blocker = await findRebaseBlocker(app, task, backend);
  if (blocker !== null) {
    const heldSince = rebaseHeldSince.get(task.id) ?? now;
    rebaseHeldSince.set(task.id, heldSince);
    if (now - heldSince < REBASE_HOLD_MAX_MS) {
      recordMergeError(app, task.id, `Conflicts with main — auto-rebase waiting: ${blocker}`);
      return "waiting";
    }
    app.log.warn(
      { taskId: task.id, blocker, heldMs: now - heldSince },
      "task auto-rebase: held back past the limit, proceeding anyway",
    );
  }
  rebaseHeldSince.delete(task.id);

  // #4523 — the worktree is removed and recreated below: a commit off the
  // branch must be on it first, or no worker starts and no attempt is spent.
  const { note } = await reattachBeforeRound(app, task, { conflictRound: true });
  if (note !== null) {
    parkOffBranch(app, task, note);
    return "declined";
  }

  // task.branchName should always be set by this point (Retry resets a
  // failed task with no branch to "ready" rather than resuming it, so a task
  // never reaches "done" without one), but fall back the same way task-claim.ts's resume
  // path does rather than crash on an unexpected null.
  const branchName = task.branchName ?? deriveTaskBranchName(task);

  // What a late push of this attempt's rebase is leased on and must contain
  // (#4260). Read before anything is terminated: with no starting head there is
  // no record to push from later, so the attempt is not started at all.
  const spawned = await readSpawnRecord(app, task, project, workerHostId, branchName, baseRef);
  if (spawned.headSha === null) {
    recordMergeError(
      app,
      task.id,
      "Conflicts with main — auto-rebase waiting: neither the pull request head nor the branch tip can be read",
    );
    return "waiting";
  }

  // The task's current worker is about to be replaced: the spawn below
  // overwrites tasks.sessionId, so a still-live one would be orphaned (no task
  // links it, so the sidebar's "Show task sessions" toggle can't hide it) with
  // its worktree force-removed from under it. That covers a stale prior attempt
  // (rebaseStartedAt set), an expired hold on a live worker round (blocker),
  // and a first attempt where the original worker sits idle (neither set).
  // Ending it precedes the non-retryable resumeTaskWorktree bail below: losing
  // the only worker there is intended, since its worktree is removed either way
  // and the task is surfaced for a human instead.
  if (task.sessionId !== null) {
    // Reaching here means rebaseStartedAt is past its window (the withinWindow
    // check above already returned otherwise) and a retry is going to happen
    // (the cap check above already returned otherwise) — so the previous
    // attempt is genuinely being superseded, and its session needs
    // terminating before its worktree is touched. "Past the window" is a
    // TIME check, not a liveness check (see REBASE_ATTEMPT_STALE_MS's own
    // doc comment on why session-exit can't answer "still working" here) — a
    // rebase-and-reverify round genuinely can run long on a large repo
    // without being stuck. Force-removing the worktree below while that
    // session is still actually alive would yank the directory out from
    // under a running process, not just leak one. Terminate it first if it's
    // still active, same posture as reseedTaskIfSessionExited's own
    // `force: true` path: confirm the kill succeeded before doing anything
    // destructive to its worktree, and don't proceed at all if the
    // terminate itself fails.
    const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
    if (session?.status === "active") {
      await refreshSessionUsage(app, task.sessionId);
      try {
        await backend.terminate(String(task.sessionId));
        app.db
          .update(sessions)
          .set({ status: "killed" })
          .where(eq(sessions.id, task.sessionId))
          .run();
        closeSessionBrowserBindings(app, task.sessionId);
      } catch (err) {
        // Word the message by how this block was entered.
        const priorAttempt = task.rebaseStartedAt !== null;
        app.log.warn(
          { err, taskId: task.id, sessionId: task.sessionId },
          blocker !== null
            ? "task auto-rebase: the worker round behind an expired rebase hold is still active and could not be terminated, leaving it for a later tick"
            : priorAttempt
              ? "task auto-rebase: a stale attempt's session is still active and could not be terminated, leaving it for a later tick"
              : "task auto-rebase: the task's previous worker is still active and could not be terminated, leaving it for a later tick",
        );
        recordMergeError(
          app,
          task.id,
          blocker !== null
            ? `Conflicts with main — the worker round behind the expired hold (${blocker}) could not be stopped, needs manual resolution`
            : priorAttempt
              ? "Conflicts with main — a previous auto-rebase attempt appears stuck and could not be stopped, needs manual resolution"
              : "Conflicts with main — the task's previous worker could not be stopped, needs manual resolution",
        );
        return "blocked";
      }
    }
  }

  // Pre-removal cleanup: terminate an active review session before force-removing
  // the worktree it is running in. On a reviewing task's first auto-rebase,
  // rebaseStartedAt is null, but task.reviewSessionId points to the active reviewer.
  // Terminating it before removeWorktree avoids removing the cwd from under a live process.
  // A Hermes review run is of the pre-rebase head and every path below clears
  // its columns, so it is stopped here; it holds no worktree to wait for.
  stopHermesRunQuietly(app, task.reviewRunId);
  if (task.reviewSessionId !== null) {
    const [reviewSession] = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, task.reviewSessionId))
      .all();
    if (reviewSession?.status === "active") {
      await refreshSessionUsage(app, task.reviewSessionId);
      try {
        await backend.terminate(String(task.reviewSessionId));
        app.db
          .update(sessions)
          .set({ status: "killed" })
          .where(eq(sessions.id, task.reviewSessionId))
          .run();
        closeSessionBrowserBindings(app, task.reviewSessionId);
      } catch (err) {
        app.log.warn(
          { err, taskId: task.id, reviewSessionId: task.reviewSessionId },
          "task auto-rebase: active review session appears stuck and could not be stopped, leaving it for a later tick",
        );
        recordMergeError(
          app,
          task.id,
          "Conflicts with main — active review session appears stuck and could not be stopped, needs manual resolution",
        );
        return "blocked";
      }
    }
  }

  // Clear any leftover worktree from a prior attempt first. resumeTaskWorktree
  // targets a deterministic path (deriveWorktreePath), so a second attempt at
  // the same path fails outright unless the first attempt's worktree is gone.
  // Unconditional force-remove: the worker's preamble says to commit and leave
  // the tree clean, so what an already-superseded attempt left is a contract
  // violation, not work to preserve. Through the checkout helper, because the
  // new worktree reuses this path and the old browser context is keyed to it.
  // The path is derived from the worker's root (where it was cut from), not
  // the project's, which may not exist on the worker's host.
  const stalePath = deriveWorktreePath(workerCwd, branchName);
  let removalError: string | undefined;
  await forceRemoveCheckout(app, project.id, workerHostId, stalePath, workerCwd).catch((err) => {
    removalError = err instanceof Error ? err.message : String(err);
    app.log.warn({ err, taskId: task.id, stalePath }, "auto-rebase: stale worktree kept");
  });

  // #4379 — a removal that stopped halfway leaves a folder git cannot add on.
  const left = await checkHostTaskWorktree(app, workerHostId, stalePath, workerCwd);
  let leftover: string | undefined;
  let repairNote: string | undefined;
  let hostCouldNotSay = false;
  let worktree: { path: string; branch: string } | null = null;
  if (left.ok && left.value.state === "broken" && left.value.content === "files") {
    const names = left.value.entries?.join(", ");
    leftover = `could not remove the old worktree: ${removalError ?? `files were left in ${stalePath}${names ? ` (${names})` : ""}`}`;
  }
  const ensured =
    left.ok && left.value.state === "usable"
      ? null
      : await ensureTaskWorktree(app, task, project, "task auto-rebase", {
          worktreePath: stalePath,
          hostId: workerHostId,
        });
  if (ensured?.outcome === "failed") {
    repairNote = ensured.note;
    // #4643 — held too long: parked here, a done task gets no conflict return.
    if (ensured.inUse) parkOffBranch(app, task, ensured.note);
  } else if (ensured?.outcome === "unknown") {
    hostCouldNotSay = true;
    repairNote = ensured.detail;
  } else if (ensured?.repaired) worktree = { path: stalePath, branch: branchName };
  else {
    worktree = await backend.resumeTaskWorktree(workerCwd, branchName).catch((err: unknown) => {
      app.log.warn({ err, taskId: task.id }, "task auto-rebase: could not resume the worktree");
      hostCouldNotSay = true;
      repairNote = "the worktree could not be recreated because the host did not answer";
      return null;
    });
  }
  if (!worktree) {
    if (hasReviewHandle(task)) {
      app.db
        .update(tasks)
        .set({ reviewSessionId: null, reviewSpawnClaimedAt: null, ...CLEARED_REVIEW_RUN })
        .where(eq(tasks.id, task.id))
        .run();
    }
    // Branch missing or checked out elsewhere — not retryable by spawning
    // again. Surface for a human rather than looping (mirrors the plan's
    // "returns null -> surface for a human, not a retry").
    recordMergeError(
      app,
      task.id,
      repairNote !== undefined
        ? `Conflicts with main — ${leftover === undefined ? "" : `${leftover}. `}${hostCouldNotSay ? "Auto-rebase waiting: " : ""}${repairNote}`
        : leftover !== undefined
          ? `Conflicts with main — ${leftover}`
          : `Conflicts with main — could not recreate the worktree for ${branchName} (branch missing or checked out elsewhere), needs manual resolution`,
    );
    // A host that could not say is tried again, not treated as a refusal.
    return hostCouldNotSay ? "waiting" : "declined";
  }

  const taskMasterConfig = resolveTaskMasterConfig(app);
  // #778 — resolved against the OWNING host's own sessionsDir; see
  // spawnReviewAgentNow's own comment above for the full rationale.
  const commitTitlePath = project.conventionalCommitTitles
    ? taskCommitTitlePath(
        await resolveSessionsDirWithFallback(app, backend, {
          taskId: task.id,
          hostId: workerHostId,
        }),
        task.id,
      )
    : undefined;
  const seedCapable = commandSupportsSeed(task.agentCommand);
  // #939/#1016 — resolved once per spawn, fail-open — see
  // task-issue-context.ts's own doc comment.
  const issueContext = await resolveTaskIssueContextSafe(app, task, project);
  const prompt = buildRebasePrompt({
    task: {
      ...task,
      comments: issueContext?.comments,
      parent: issueContext?.parent,
      siblings: issueContext?.siblings,
    },
    branchName: worktree.branch,
    worktreePath: worktree.path,
    budgetMinutes: taskMasterConfig.budgetMinutes,
    commitTitlePath,
    baseRef,
    conflicts: opts.conflicts,
    agentCommand: task.agentCommand,
    delegation: resolveWorkerDelegation(app, task.agentCommand, task, "rebase"),
    issueLabel: app.config.MULLION_TASK_LABEL,
    hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
  });
  const result = await createSessionRecord(app, {
    projectId: project.id,
    command: task.agentCommand,
    cwd: worktree.path,
    initialPrompt: seedCapable ? prompt : undefined,
    skipPermissions: taskMasterConfig.skipPermissions,
    // #9 — a rebase worker is still task #N's worker, just spawned via a
    // different path (attemptAutoRebase, #758) than the claim/retry spawns
    // — same naming/locking, same reasoning (see task-claim.ts's own
    // worker-spawn comment).
    name: taskWorkerSessionName(task.id),
    nameLocked: true,
    // Same "this is an unattended Task Master worker" marker as the
    // claim/retry spawns (see task-claim.ts's own worker-spawn comments).
    // The auto-rebase worker is just as exposed to the brainstorming-skill
    // failure mode as any other Task Master worker.
    taskId: task.id,
    roundReason: "rebase",
    // Issue #1724 — the rebase worker runs in the task's existing worktree
    // (`cwd: worktree.path`), so it joins the host that holds it.
    unattended: true,
    hostId: workerHostId,
    // A rebase worker is still task #N's worker: the claim's model, unless
    // `roundModels.rebase` names another.
    ...resolveWorkerSpawnModels(app, task.agentCommand, task, "rebase"),
  });
  // #2637 — an unknown outcome keeps the session row: adopt it below like a
  // successful spawn, so the next tick does not spawn a second rebase worker.
  // #4436 — a killed one is adopted the same way, so it is not spawned again.
  const kept =
    !result.ok && (result.reason === "outcome-unknown" || result.reason === "killed-during-launch")
      ? result.sessionId
      : undefined;
  if (!result.ok && kept === undefined) {
    if (hasReviewHandle(task)) {
      app.db
        .update(tasks)
        .set({ reviewSessionId: null, reviewSpawnClaimedAt: null, ...CLEARED_REVIEW_RUN })
        .where(eq(tasks.id, task.id))
        .run();
    }
    recordMergeError(
      app,
      task.id,
      `Conflicts with main — failed to spawn an auto-rebase worker (${result.reason}), needs manual resolution`,
    );
    return "declined";
  }
  const spawnedSessionId = result.ok ? result.row.id : kept!;
  const seedDelivered =
    result.ok && resolveSeedDelivered(seedCapable, workerHostId, result.initialPromptApplied);

  // CAS on status in ["done", "reviewing"] — guards against a concurrent transition
  // out of reviewing or done while spawning.
  const updated = app.db
    .update(tasks)
    .set({
      sessionId: spawnedSessionId,
      reviewSessionId: null,
      reviewFindingsIngestedSessionId: null,
      // #4624 — a claim with no review behind it reads as a review starting.
      reviewSpawnClaimedAt: null,
      ...CLEARED_REVIEW_RUN,
      worktreePath: worktree.path,
      branchName: worktree.branch,
      seedDelivered,
      rebaseAttempts: task.rebaseAttempts + 1,
      rebaseStartedAt: new Date(now),
      rebaseSpawnHeadSha: spawned.headSha,
      rebaseSpawnBaseSha: spawned.baseSha,
      // The previous attempt's push fact must not refund this one.
      rebasePushContainedBaseTip: null,
      rebaseInterruptedBy: null,
      ...CLEARED_BASE_CONFLICT_REPEATS,
      rapidExitRetryAfter: null,
      rateLimitMessage: null,
      mergeError: `Conflicts with main — an auto-rebase attempt is in progress${leftover === undefined ? "" : ` (${leftover})`}`,
      mergeWaiting: true,
    })
    .where(and(eq(tasks.id, task.id), inArray(tasks.status, ["done", "reviewing"])))
    .run();
  if (updated.changes === 0) {
    if (hasReviewHandle(task)) {
      app.db
        .update(tasks)
        .set({ reviewSessionId: null, reviewSpawnClaimedAt: null, ...CLEARED_REVIEW_RUN })
        .where(eq(tasks.id, task.id))
        .run();
    }
    app.log.warn(
      { taskId: task.id, newSessionId: spawnedSessionId },
      "task auto-rebase: lost a race with a concurrent transition — killing the freshly spawned session, nothing points at it",
    );
    // Same for a clean spawn and an adopted unknown-outcome one (#2637): the CAS
    // lost, so the task never took the session as its handle and no later tick
    // would find it.
    await killSession(app, spawnedSessionId);
    return "waiting";
  }

  app.log.info(
    { taskId: task.id, sessionId: spawnedSessionId, attempt: task.rebaseAttempts + 1 },
    "task auto-rebase: spawned a worker to resolve a merge conflict",
  );
  logActualStep(app, task.id, "rebase");
  return "spawned";
}

/**
 * True when the rebase worker's own work finished after the rebase began.
 * Same comparison as turnFinishedSinceClaim, anchored on `rebaseStartedAt`;
 * `workFinishedAt` (not `lastTurnEndedAt`) for the same #1735 reason.
 *
 * A worker that died without a turn-end hook is still visible to the
 * rapid-exit judgement through two fallbacks, each gated on the derived
 * status, because a bare `lastTurnEndedAt` also fires on a machine-woken,
 * mid-loop turn end and an `errorAt` goes stale once the agent recovers:
 * `lastTurnEndedAt` only when the session is gone (`gone`: derived
 * `exited`), `errorAt` when it is gone or currently `api_error`. Callers that
 * pass no derived status get `workFinishedAt` only.
 *
 * Why `lastTurnEndedAt` is gated on `exited` alone, not also on `finished`, a
 * shell-tail or `api_error` (a deliberate descope of #2820's first wording):
 * `deriveSessionStatus` returns `finished` for ANY non-null `lastTurnEndedAt`,
 * so a `finished` guard is the bare check again and cannot tell a mid-loop turn
 * end from a real one; a live `api_error` session is covered by `errorAt`.
 * Only a session that is no longer running makes the last turn end final.
 */
export function rebaseWorkerFinished(
  info: SessionInfo | null,
  task: { rebaseStartedAt: Date | null },
  derived: { gone?: boolean; apiError?: boolean } = {},
): boolean {
  if (info === null || task.rebaseStartedAt === null) return false;
  const floor = task.rebaseStartedAt.getTime() - CLOCK_SKEW_TOLERANCE_MS;
  const fresh = (t: number | null | undefined): boolean => t != null && t >= floor;
  if (fresh(info.workFinishedAt)) return true;
  // #1735: a bare turn end is not "finished" (a machine-woken, mid-loop turn
  // also ends); a recovered API error's errorAt goes stale the same way. Take
  // each fallback only when the derived status says the worker is gone. The
  // `exited`-only gate for lastTurnEndedAt is explained in the doc comment above.
  if (derived.gone === true && fresh(info.lastTurnEndedAt)) return true;
  return (derived.gone === true || derived.apiError === true) && fresh(info.errorAt);
}
