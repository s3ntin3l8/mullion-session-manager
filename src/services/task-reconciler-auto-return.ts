// Auto-return: sending a reviewing task back to its worker, split out of
// task-reconciler.ts (#3686). Shared by every auto-return trigger.

import { freshBudget } from "./task-budget.js";
import { parkOffBranch } from "./task-off-branch.js";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { projects } from "../db/schema.js";
import { tasks } from "../db/schema.js";
import { stopHermesRunQuietly } from "./hermes-task-review.js";
import { resolveHostGitStatus } from "./host-git.js";
import { CLEARED_BASE_CONFLICT_REPEATS } from "./task-base-conflict.js";
import { hasIngestedCurrentReview } from "./task-review-handle.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { recordTaskTransition } from "./task-state.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { reseedTaskIfSessionExited } from "./task-reseed.js";
import { ensureTaskWorktree } from "./task-worktree-repair.js";
import { resetAutoApproveBackoff } from "./task-reconciler-shared.js";
import { logActualStep } from "./task-next-step-log.js";
import {
  deferredReturnRecord,
  isReturnCurrent,
  isReturnDue,
  isReviewReturnHeld,
  pendingReturnPatch,
  sameReviewConditions,
} from "./task-review-return-record.js";
import type { AutoReturnReason } from "../db/pending-review-return.js";

// #772's roadmap follow-up — a task's auto-return budget was previously
// hardcoded to exactly one round, gated on a changes-requested review
// verdict alone. This is the shared model every automatic "send it back to
// the worker" trigger now registers against, so the cap/give-up posture and
// the DB write itself exist in exactly one place rather than drifting
// across a growing list of triggers (review feedback here; a red
// CI check and an unresolved PR review comment are later triggers on the
// same model — see the roadmap plan).
export type { AutoReturnReason };

// `via` naming for recordTaskTransition — kept distinct from
// AutoReturnReason itself (rather than reusing the reason string directly)
// so a future reason can pick its own `via` wording without also having to
// match a stable enum value stored durably on the row.
const AUTO_RETURN_VIA: Record<AutoReturnReason, string> = {
  review: "review-feedback",
  ci: "ci-feedback",
  "pr-comment": "pr-comment-feedback",
  suggestions: "suggestions-feedback",
  conflict: "conflict-feedback",
};

// The round cap lives in its own module: the review spawner needs it too, and
// it used to import THIS module for the sake of one helper — an import cycle
// between two services (issue #2414). Re-exported here, so every existing
// importer keeps its path.
import {
  DEFAULT_MAX_AUTO_RETURN_ROUNDS,
  resolveMaxAutoReturnRounds,
} from "./task-auto-return-rounds.js";
import { NO_LOST_CONNECTION } from "./task-connection-lost.js";
export { DEFAULT_MAX_AUTO_RETURN_ROUNDS, resolveMaxAutoReturnRounds };

/**
 * The commit a new worker spell starts from (#3807).
 *
 * The worktree HEAD is the answer: a human push moves the pull request, not
 * this directory, and ingest has not moved the worktree either. The porcelain
 * hash is short; `resolveCommitsPastBase` compares with `startsWith`, so a
 * short hash still matches the same commit. A caller-supplied head (or the
 * row's `lastReviewedHeadSha`) is the fallback when the worktree cannot be
 * read — failing open to "unknown" only when neither is available.
 *
 * `hostId`, when set, is the host to read instead of `resolveTaskWorkerHost`.
 * The retry dispatch snapshots before the new session exists; a re-placed
 * retry's previous worker session names the host the branch was abandoned on.
 */
export async function resolveRoundStartHeadSha(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  supplied?: string | null,
  hostId?: string,
): Promise<string | null> {
  const fallback = supplied !== undefined ? supplied : task.lastReviewedHeadSha;
  if (!task.worktreePath) return fallback;
  try {
    const resolvedHost = hostId ?? resolveTaskWorkerHost(app, task);
    const status = await resolveHostGitStatus(app, resolvedHost, task.worktreePath);
    const hash = status.ok && status.value.isRepo ? (status.value.status?.hash ?? null) : null;
    return hash ?? fallback;
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: could not read the worktree head to record the round start — the rate-limit check will fail open if no reviewed head is recorded",
    );
    return fallback;
  }
}

/**
 * Sends a "reviewing" task back to its worker for one automatic round —
 * the mechanism shared by every auto-return trigger (see `AutoReturnReason`
 * above). Callers decide WHETHER a round is affordable
 * (`resolveMaxAutoReturnRounds` vs. `task.autoReturnRounds`) before calling
 * this; it does not check the cap itself and always spends one round once
 * it runs.
 *
 * CAS on `status = "reviewing"` — a concurrent approve/reject/give-up
 * racing this call simply wins outright; this function then does nothing
 * further and returns `{ ok: false }`.
 *
 * On a failed re-seed (`reseedTaskIfSessionExited` returning `false` —
 * terminate/spawn error, or ITS OWN lost race against a still-later
 * transition), BOTH the round increment and the "reviewing" -> "in_progress"
 * status write are rolled back, CAS'd on the exact `autoReturnRounds` value
 * this call itself just wrote, so a genuinely later attempt can still use
 * the round. Issue #973 — this used to leave `status` at "in_progress" (a
 * quirk carried over from the review-feedback loop this function was
 * extracted from, Hermes review PR #580, deliberately preserved rather than
 * fixed at the time) while `sessionId` still pointed at the OLD session
 * `reseedTaskIfSessionExited` was trying to replace. task-state.ts treats
 * "in_progress" as session-liveness-dependent ("agent's turn ended / session
 * died") but "reviewing" as not, so an "in_progress" task left pointing at a
 * dead-or-dying `sessionId` for any length of time is exposed to
 * session-reconciler.ts's session-death hook flipping it to "failed" with a
 * misleading "session exited" reason that has nothing to do with the real
 * re-seed failure. Rolling `status` back too undoes every write THIS call
 * itself made (status, the round, `lastAutoReturnReason`, `roundStartHeadSha`) — not
 * `reviewFindings`/`lastReviewVerdict`/the posted PR comment from an
 * earlier, already-committed step, which correctly survive — landing the
 * task back in "reviewing", invisible to the liveness/budget checks that
 * only run against "claimed"/"in_progress". For a level-triggered reason
 * ("ci", "pr-comment" — re-evaluated against live external state every
 * sweep) the next tick calls this function again as long as the underlying
 * condition persists. A return from a review's ingest is edge-triggered
 * (the findings file is already unlinked and ingest-marked by the time this
 * runs), so `processPendingReviewReturns` (task-review-return.ts) calls this
 * function again with the stored prompt (#4327).
 *
 * Every failed re-seed writes `pendingReviewReturn` in that same rollback
 * (#4488): a call made before the next attempt is due, or after the attempts
 * have stopped, returns `{ ok: false, skipped: true }` without writing a
 * transition or asking the host for anything. A "conflict" return is never
 * retried from a record (its caller parks on a real failure), so it only counts
 * against a record another trigger already left.
 *
 * This closes the INDEFINITE version of that exposure (a re-seed that fails
 * outright and returns), but on its own did not close the WINDOW between
 * the forward CAS above and this rollback — which spans the entire re-seed
 * attempt, `force: true`'s own terminate-then-spawn included. The incident
 * this fixes (task 258971, PR #136, 2026-09-02) actually raced inside that
 * window, not after it: `reseedTaskIfSessionExited`'s `terminate()` call
 * hung for a full 90s systemd `TimeoutStopSec` (the prior session's process
 * wasn't responding to SIGTERM) before being SIGKILLed, and a concurrent
 * `reconcileExitedSessions` tick landed 27s into that hang and treated the
 * scope's `deactivating` state identically to "genuinely gone." That tick
 * flipped the task to "failed" via session-death 63 seconds before this
 * function's own rollback ran, AND removed the task's worktree via
 * `removeWorktreeIfClean`. The re-seed's OWN spawn — already in flight,
 * re-seeding into that exact SAME worktree path per this function's own doc
 * comment above — then ran with a `cwd` that no longer existed, surfacing as
 * the misleading "spawn systemd-run ENOENT" the original bug report opened
 * on (Node/libuv blames the command, not a missing `cwd`); systemd-run
 * itself was never missing.
 *
 * Two changes since have closed the mechanism that produced the incident.
 * #1001 (issues #987/#988's first pass): `reseedTaskIfSessionExited`'s force
 * path now flips the still-active session to "killed" — CAS'd — BEFORE
 * awaiting `terminate()`, not after, so it drops out of
 * `reconcileExitedSessions`'s own `status = "active"` candidate query for
 * the entire stop window rather than just after it; and the liveness
 * primitives (`isMasterAliveState`/`isMasterAliveStateBatch`, formerly
 * `isMasterAlive`/`isMasterAliveBatch` — session-process.ts) now treat
 * `deactivating` as alive, a second layer for any termination that doesn't
 * go through that kill-CAS. #988's follow-up closes the specific
 * SELECT-vs-kill-CAS staleness those two left open: `reconcileExitedSessions`'s
 * own SELECT can still cache an "active" snapshot of this exact session a
 * moment before the kill-CAS above lands, and if the terminating process
 * responds to SIGTERM fast enough, its later liveness check
 * legitimately observes "not alive" against that stale snapshot.
 * `session-reconciler.ts` now CASes its own flip-to-"exited" write on
 * `status = "active"` too, and skips the task-failure/worktree-removal block
 * entirely when that CAS loses — the "in flight" recording this comment used
 * to say was missing, implemented as the session row's own status rather
 * than a new column. This does NOT claim every theoretical interleaving is
 * closed — e.g. a `terminate()` call that itself throws (a remote host RPC
 * failure, not a slow-but-successful stop) reverts the kill-CAS back to
 * "active" so the standard reconciler can determine the truth on its own;
 * if that reconciler's own liveness check then genuinely reports "not
 * alive" for the same session, failing the task via session-death is the
 * correct outcome (the process really is gone), not a race this fix needs
 * to prevent — re-seeding already gave up by that point.
 *
 * By the time this function's own rollback runs today, `status:
 * "in_progress"` in its CAS below still correctly no-ops if the task
 * somehow already left `in_progress` some other way — belt-and-suspenders,
 * not the load-bearing fix anymore.
 *
 * Deliberately does NOT call `syncTaskTransition` for this rollback (unlike
 * the real "in_progress -> reviewing" transition elsewhere in this file,
 * which does): the forward "reviewing -> in_progress" write just above
 * ALSO skips it, so GitHub's own labels/comments never left "reviewing" in
 * the first place — syncing here would post a duplicate "Task ready for
 * review" comment for a review that was already announced.
 */
export async function autoReturnTask(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  opts: {
    reason: AutoReturnReason;
    /** A function is only called once the attempt is known to go ahead, so a
     * skipped one does none of the work of building the prompt. */
    seedPrompt: string | (() => Promise<string>);
    carryApproval?: boolean;
    /**
     * The commit this spell starts from. The review-ingest caller passes the
     * head it just recorded: its in-memory `task.lastReviewedHeadSha` is the
     * previous spell's, because the ingest write landed before this call.
     * Omitted, the row's `lastReviewedHeadSha` is that head (CI, PR comment,
     * conflict — those callers have not just overwritten it).
     */
    roundStartHeadSha?: string | null;
    /**
     * A return from a review's ingest: the review its prompt came from. The
     * forward write requires it to still be the task's, so a review armed while
     * the prompt was being built or the worktree read wins. Its presence also
     * says nothing else will raise this return again.
     */
    expectedReview?: { reviewSessionId: number | null; reviewRunId: string | null };
  },
): Promise<{ ok: boolean; skipped?: boolean }> {
  // A suggestions round (an approved review's leftover nits) spends nothing:
  // it's not a fix-up the cap is rationing, and it must stay possible even on
  // a task that has used every round it had. It also marks the approval as
  // carried, so the worker's return skips the review (see the
  // `in_progress -> reviewing` transition).
  // A "conflict" return (a PR that cannot merge, handed back before its review
  // was dispatched) spends nothing either: no review ran, so no fix-up round
  // was used. Unlike a suggestions round it carries no approval — the head the
  // worker pushes has never been reviewed.
  const readRow = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get() ?? task;
  const replay = opts.expectedReview !== undefined;
  // #4488 — an earlier attempt failed and the next is not due (or none will
  // be): nothing is written and the host is not asked for anything.
  const early = readRow();
  const waiting = early.pendingReviewReturn;
  if (waiting && isReturnCurrent(waiting, early) && !isReturnDue(app, waiting)) {
    if (replay && typeof opts.seedPrompt === "string") {
      app.db
        .update(tasks)
        .set({
          pendingReviewReturn: deferredReturnRecord(waiting, early, {
            reason: opts.reason,
            seedPrompt: opts.seedPrompt,
            roundStartHeadSha: opts.roundStartHeadSha ?? null,
            replay,
          }),
        })
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.status, "reviewing"),
            ...sameReviewConditions(opts.expectedReview!),
          ),
        )
        .run();
    }
    return { ok: false, skipped: true };
  }
  // #4523 — held until the worktree is back on the branch; nothing is spent.
  if (readRow().needsHumanReason === "off-branch") return { ok: false, skipped: true };
  // A due retry yields to a human's Approve or Send back that is still at work.
  if (waiting && isReviewReturnHeld(app, task.id)) return { ok: false, skipped: true };
  const seedPrompt =
    typeof opts.seedPrompt === "string" ? opts.seedPrompt : await opts.seedPrompt();
  const spendsRound = opts.reason !== "suggestions" && opts.reason !== "conflict";
  const roundAfter = task.autoReturnRounds + (spendsRound ? 1 : 0);
  // #3807 — freeze the head this spell starts from. Ingest and a human-push
  // re-arm rewrite lastReviewedHeadSha for the same head later, so a read
  // of that column cannot answer "did this spell add a commit?". The
  // worktree HEAD is that commit; a caller-supplied head (the review just
  // covered) is only the fallback when the worktree cannot be read. Null
  // is a recorded "unknown", not the previous spell's head left in place.
  // #4379 — before the head is read: a broken worktree answers with the main
  // checkout's. The re-seed below acts on a refusal.
  const worktree = await ensureTaskWorktree(
    app,
    task,
    project,
    `task auto-return (${opts.reason})`,
  );
  // #4643 — a conflict return parks on a failed re-seed, so a folder still in
  // use is left for a later tick before anything is written.
  if (opts.reason === "conflict" && worktree.outcome === "unknown" && worktree.inUse) {
    return { ok: false, skipped: true };
  }
  const roundStartHeadSha = await resolveRoundStartHeadSha(
    app,
    worktree.outcome === "ready" ? task : { ...task, worktreePath: null },
    opts.roundStartHeadSha,
  );
  // The row the failure's count continues from. Held is asked again: an action
  // can have started during the awaits above.
  const previous = readRow();
  if (previous.pendingReviewReturn && isReviewReturnHeld(app, task.id)) {
    return { ok: false, skipped: true };
  }
  const updated = app.db
    .update(tasks)
    .set({
      status: "in_progress",
      // Issue #4016 — re-entering in_progress takes a host slot again; a NULL
      // here would let this worker run uncounted against the host's limit.
      workerHostId: resolveTaskWorkerHost(app, task, { hostId: project.hostId }),
      autoReturnRounds: roundAfter,
      approvalCarriedAt:
        (opts.carryApproval ?? false) || opts.reason === "suggestions" ? new Date() : null,
      lastAutoReturnReason: opts.reason,
      roundOwesCommit: opts.reason === "review",
      workerLastMessage: null,
      // #4353 — a new conflict return is judged afresh.
      ...(opts.reason === "conflict" ? { conflictReturnProgress: null } : {}),
      // This round takes up the review's open points.
      ...(opts.reason === "review" || opts.reason === "suggestions"
        ? { openReviewPoints: null }
        : {}),
      // Issue #1038 — every caller of autoReturnTask already gated on
      // !capReached, so this is null already in every designed path; clear
      // it explicitly anyway so this write is the one place that can never
      // leave a stale announcement behind if that invariant ever slips.
      autoReturnCapAnnouncedAt: null,
      ...CLEARED_NEEDS_HUMAN,
      // #4327 — any return supersedes findings still waiting to be sent.
      pendingReviewReturn: null,
      // #4352 — a new round gets its own base-conflict repeats.
      ...CLEARED_BASE_CONFLICT_REPEATS,
      // Issue #1357 — this is a fresh worker spell (a new session, per
      // reseedTaskIfSessionExited's force:true just below), same reasoning
      // as reject's own claimedAt reset (routes/tasks.ts): leaving the
      // ORIGINAL claimedAt here would let the budget-exceeded check
      // (below, in the main reconcile loop) measure its deadline from
      // whenever the task first entered in_progress — potentially hours
      // before this review round even started — and fail the freshly
      // re-seeded session before it ever gets a turn. claimedAt's own doc
      // comment (schema.ts) calls this "when did its current spell start";
      // this IS a new spell.
      claimedAt: new Date(),
      ...freshBudget(),
      ...NO_LOST_CONNECTION,
      roundStartHeadSha,
      // #3809 — every reason keeps its seed, so a rate-limit park's resume
      // (dispatchQueuedRetry) replays this round instead of a retry prompt.
      // Cleared when the round ends (handoffInProgressWorker).
      resumeSeedPrompt: seedPrompt,
      resumeRoundReason: opts.reason,
      // A suggestions round starts its rapid-exit ledger over, for every
      // caller that seeds one (nits and approved comment batches alike), and
      // keeps its prompt so a rapid exit can re-seed the same text. The
      // backoff stamp is shared with the rebase consumer, so it is cleared too.
      ...(opts.reason === "suggestions"
        ? {
            suggestionsSeedPrompt: seedPrompt,
            suggestionsRapidExits: 0,
            rapidExitRetryAfter: null,
            rateLimitMessage: null,
          }
        : {}),
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        // A merged PR can still read "reviewing" for a moment.
        isNull(tasks.mergedAt),
        isNull(tasks.archivedAt),
        ...(opts.expectedReview ? sameReviewConditions(opts.expectedReview) : []),
      ),
    )
    .run();
  if (updated.changes === 0) return { ok: false };
  // The auto-approve retry backoff is per review round: attempts made while
  // the previous round was still waiting on its verdict/CI must not carry
  // into the next `reviewing` stint.
  resetAutoApproveBackoff(task.id);
  logActualStep(app, task.id, `return:${opts.reason}`);

  recordTaskTransition(app, {
    taskId: task.id,
    projectId: project.id,
    from: "reviewing",
    to: "in_progress",
    via: AUTO_RETURN_VIA[opts.reason],
  });

  // #4161 — a red check or a new PR comment can return the worker while the
  // review is still going. Its result would never be ingested. Read afresh:
  // the ingest path's `task` predates its own ingest marker.
  const current = app.db.select().from(tasks).where(eq(tasks.id, task.id)).get() ?? task;
  const reviewInFlight = !hasIngestedCurrentReview(current);

  let hostTransient = false;
  let offBranch: string | undefined;
  // force: true — nobody is watching an automated auto-return round the way
  // a human reviewing a reject is; see reseedTaskIfSessionExited's own doc
  // comment on why force is the right default for every unattended caller.
  const reseeded = await reseedTaskIfSessionExited(
    app,
    task,
    project,
    seedPrompt,
    `task auto-return (${opts.reason})`,
    {
      force: true,
      endReviewSessionId: reviewInFlight ? current.reviewSessionId : null,
      roundReason: opts.reason,
      worktree,
      onFailure: (failure) => {
        hostTransient = failure.hostTransient;
        offBranch = failure.offBranch;
      },
    },
  );
  // An external run holds no worktree, so it is stopped only once the round
  // has really started: a rolled-back return keeps waiting on it.
  if (reseeded && reviewInFlight) stopHermesRunQuietly(app, current.reviewRunId);
  if (!reseeded) {
    const rolledBack = app.db
      .update(tasks)
      .set({
        // Issue #973 — restores "reviewing", not just the round: see this
        // function's own doc comment on why leaving "in_progress" behind
        // with a stale `sessionId` let an unrelated session-death event
        // clobber the task with the wrong failure reason.
        status: "reviewing",
        autoReturnRounds: task.autoReturnRounds,
        approvalCarriedAt: task.approvalCarriedAt,
        // Fresh subagent review, PR #774 — a rolled-back attempt means no
        // auto-return round actually completed, so leaving this set to
        // whatever reason the earlier CAS just wrote would contradict this
        // column's own doc comment (schema.ts): "which trigger most
        // recently drove an auto-return round" — this one didn't.
        lastAutoReturnReason: task.lastAutoReturnReason,
        conflictReturnProgress: task.conflictReturnProgress,
        // From the row read before the write: the ingest's `task` predates it.
        openReviewPoints: previous.openReviewPoints,
        // Issue #1038 — status and the round roll back together; this rides
        // along for the same reason (see the main write's own comment
        // above) — restores the pre-attempt value rather than assuming
        // null, though every designed caller already had it null here.
        autoReturnCapAnnouncedAt: task.autoReturnCapAnnouncedAt,
        needsHumanReason: task.needsHumanReason,
        ciHoldNote: task.ciHoldNote,
        ciBlockerIssue: task.ciBlockerIssue,
        baseConflictRepeats: task.baseConflictRepeats,
        baseConflictRepeatAt: task.baseConflictRepeatAt,
        baseConflictRepeatTurnEnd: task.baseConflictRepeatTurnEnd,
        // #4327, #4488 — spaces and counts the next attempts.
        ...pendingReturnPatch(app, previous, current, {
          reason: opts.reason,
          seedPrompt,
          roundStartHeadSha,
          replay,
          hostTransient,
        }),
        // Issue #1357 — claimedAt rolls back too: a failed re-seed means no
        // new spell actually started, so the clock the budget check reads
        // must not have moved either. Same "roll back together" reasoning
        // as every other field in this write.
        claimedAt: task.claimedAt,
        budgetUsedMs: task.budgetUsedMs,
        budgetCheckedAt: task.budgetCheckedAt,
        roundStartHeadSha: task.roundStartHeadSha,
        roundOwesCommit: task.roundOwesCommit,
        workerLastMessage: task.workerLastMessage,
        resumeSeedPrompt: task.resumeSeedPrompt,
        resumeRoundReason: task.resumeRoundReason,
        // The suggestions rapid-exit ledger rolls back with the round: a
        // round that never started leaves no ledger behind.
        ...(opts.reason === "suggestions"
          ? {
              suggestionsSeedPrompt: task.suggestionsSeedPrompt,
              suggestionsRapidExits: task.suggestionsRapidExits,
              rapidExitRetryAfter: task.rapidExitRetryAfter,
            }
          : {}),
      })
      // Adding `status = "in_progress"` here (issue #973) is a real
      // semantic change, not just a tighter guard: status and the round now
      // roll back TOGETHER or not at all. If a concurrent transition
      // already moved the task off "in_progress" (approve/reject/give-up
      // landing in the gap between the CAS above and here), this CAS loses
      // and the round stays spent — weakening #580's original "a failed
      // re-seed must never silently burn the round" promise for that one
      // race. That's the right trade: the alternative would be writing
      // `status: "reviewing"` back onto a task a concurrent call already
      // moved to "failed"/"done"/elsewhere, resurrecting a resolved task
      // out from under whoever resolved it — worse than losing one round.
      .where(
        and(
          eq(tasks.id, task.id),
          eq(tasks.status, "in_progress"),
          eq(tasks.autoReturnRounds, roundAfter),
        ),
      )
      .run();
    if (rolledBack.changes > 0) {
      if (offBranch !== undefined) parkOffBranch(app, task, offBranch);
      recordTaskTransition(app, {
        taskId: task.id,
        projectId: project.id,
        from: "in_progress",
        to: "reviewing",
        via: "reconcile",
        context: { reason: opts.reason },
      });
    }
    app.log.warn(
      { taskId: task.id, reason: opts.reason, rolledBack: rolledBack.changes > 0 },
      "task reconcile: auto-return re-seed failed — rolled back the spent auto-return round and status so a later attempt can still use it",
    );
  }
  return { ok: reseeded };
}
