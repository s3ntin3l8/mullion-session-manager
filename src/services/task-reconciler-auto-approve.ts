// The sweep over `reviewing` tasks that acts on the next-step decision, split out of
// task-reconciler.ts (#3686).
// `reconcileTasks` (task-reconciler.ts) sequences it; the order is
// load-bearing.

import { isAheadHeld } from "./task-ahead-hold.js";
import { runTaskStep, runTaskWork } from "./task-slow-work.js";
import { and, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, sessions, tasks } from "../db/schema.js";
import type { SessionInfo } from "./pty-manager.js";
import { resolveSessionHostId, isTaskHostHeld, onTaskHost } from "./session-live-info.js";
import { clearDirtyWorktreeHold, noteAutoApproveWorktree } from "./task-dirty-worktree.js";
import { resolveBackend } from "./session-backend.js";
import { defaultDeriveStatusInfo, deriveSessionStatus } from "./session-status.js";
import { isShellTailHandoff } from "./task-turn-signals.js";
import { getStoredSettings } from "./settings.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { createThrottledWarn } from "./throttled-warn.js";
import { readPrCheckRuns } from "./pr-check-runs.js";
import { fetchCurrentCiStatus } from "./task-review-gate.js";
import { canSpawnReviewer, deriveApprovalState } from "./task-approval-state.js";
import { isReviewProviderLimited } from "./review-provider-limit.js";
import { hasIngestedCurrentReview, hasReviewHandle } from "./task-review-handle.js";
import { notifyTaskNeedsAttention } from "./push-delivery.js";
import { resolveReviewer } from "./task-agent-resolve.js";
import { holdsForReviewPost } from "./task-review-post.js";
import { endIfRebaseEmptied } from "./task-review-end.js";
import { isApprovingVerdict } from "./task-prompt.js";
import { holdCiForHuman, startRepairRound, type CurrentPr } from "./task-repair-round.js";
import { collectedNitsNote, recordCollectedNits } from "./task-collected-nits.js";
import { readNewPrComments, type PrCommentRead } from "./task-pr-comments.js";
import { shouldReadCheckRuns } from "./task-ci-failures.js";
import { approveTask } from "./task-approve.js";
import { CLEARED_MERGE_ERROR, CLEARED_NEEDS_HUMAN, recordMergeError } from "./task-merge-human.js";
import { mergeRetryBackoff } from "./task-merge-backoff.js";
import {
  MAX_REBASE_ATTEMPTS,
  rebaseExhaustedMessage,
  REBASE_ATTEMPT_STALE_MS,
  attemptAutoRebase,
  rebaseWorkerFinished,
  settleRapidRebaseExit,
} from "./task-auto-rebase.js";
import { hasUnpushedLateCommits } from "./task-late-commits.js";
import { isInterruptedRebaseUnjudged } from "./task-rebase-outage.js";
import { resolveGitHubToken } from "./github-integration.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { holdForCodeScanning, liftCiPark } from "./task-ci-return-hold.js";
import { ciAllowsAutoApprovalOrRecover } from "./task-ci-approval-gate.js";
import { holdForUnreadComments, readAllReviewComments } from "./task-review-comments-gate.js";
import {
  ciHoldReason,
  clearHoldOnNewHead,
  recordAutoApproveHold,
} from "./task-auto-approve-hold.js";
import { decideNextStep } from "./task-next-step.js";
import {
  CI_PARKS,
  codeScanningNote,
  logDecision,
  nextStepFacts,
  pruneNextSteps,
} from "./task-next-step-facts.js";
import { PERMANENT_FAILURE_ATTEMPTS, permanentFailureTaskIds } from "./task-reconciler-draft-pr.js";
import { endReviewingFromPr } from "./task-reconciler-pr-state.js";
import {
  MAX_AUTO_APPROVALS_PER_SWEEP,
  autoApproveRetryBackoff,
  recordAutoApprovePureWait,
  resetAutoApproveBackoff,
} from "./task-reconciler-shared.js";
import type { AutoApproveHoldReason } from "../shared/types.js";
import { isParkedWithoutCommit } from "./task-unchanged-round.js";

// Auto-approve sweep — a per-project projects.autoApprove setting has a
// "reviewing" task approve itself, no human click, once ALL of these hold:
//   1. Task Master is enabled.
//   2. The task's CURRENT review round has actually been ingested
//      (reviewFindingsIngestedSessionId === reviewSessionId — the latest
//      round's verdict, never a stale one from an earlier round).
//   3. That round's verdict (tasks.lastReviewVerdict, written alongside
//      ingestion in processReviewingTasks above) is "clean", and the review
//      finished (#3348). A Hermes run that hit its turn cap is parsed like a
//      completed one, so the verdict can read approving while areas were
//      `not-checked`. `lastReviewUnfinished` is set only for that run. A
//      session review that exits after writing findings is a supported
//      completion and is not this flag. The hold is the last check before
//      approveTask — after the dirty/rebase branch — so a conflicted PR is
//      still auto-rebased and only the merge is held.
//   4. CI on the PR head reads an explicit "success" AND the latest run of
//      every check name on the head satisfies GitHub's merge gate
//      (`ciAllowsAutoApproval`). The aggregate alone is not enough: it
//      EXCLUDES a cancelled workflow run, so a cancelled required check
//      leaves it green while GitHub's own merge gate still refuses the head
//      (#3591). A cancelled check is re-run, then parked as `ci-cancelled`
//      (`holdCancelledCi`, #3604) — nothing else would ever re-run it.
//   5. The task is still "reviewing" at the moment of the write — enforced
//      by approveTask's own CAS, not checked here; a human racing the
//      sweep simply wins.
// Anything else leaves the task in "reviewing", or `decideNextStep` sends it
// back to its worker for one repair round (task-repair-round.ts). Rounds are the
// same with `autoApprove` off; only the approval is then a person's.
//
// Gate 4 deliberately has NO deadline, unlike resolveReviewCi's own
// wait-then-proceed-anyway posture for spawning the reviewer in the first
// place: a repo with no CI configured at all must never auto-approve,
// since the whole point of this gate is to BE a gate, not a formality that
// eventually rubber-stamps itself. "in_progress"/null status, no
// resolvable repo/token, or a thrown lookup are all simply "not yet" here
// — forever, until CI genuinely reports success. The `success` path is not
// taken on the aggregate alone either: the latest run of every check name
// must satisfy the merge gate (`success`, `skipped` or `neutral`), since the
// aggregate EXCLUDES a cancelled run and would read green while GitHub's
// merge gate refuses the head. The one exception is a
// failed CodeQL / Dependency Review workflow run that no check run backs (a
// run GitHub lost): `ciAllowsAutoApproval` (task-ci-approval-gate.ts) decides,
// and logs why whenever it holds.

// The check list of an `unstable` PR is not read when the Actions-runs lookup
// did not answer, so a repo whose `/actions/runs` never answers (a
// permanent 403/404, not a blip) would never get a round for a red check, with
// nothing in the log saying so. Warn once per task per hour: this runs every sweep tick.
const warnUnstableRunsUnreadable = createThrottledWarn(60 * 60_000);

/** Exported for tests only — the throttle state is module-scope. */
export function resetUnstableRunsUnreadableWarningsForTests(): void {
  warnUnstableRunsUnreadable.reset();
}

/** The head's check runs, for the decision and the approval gate alike. */
async function readCheckRuns(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  current: CurrentPr,
): Promise<void> {
  if (current.mergeableState === "unstable" && !current.runsAnswered) {
    warnUnstableRunsUnreadable(
      app,
      task.id,
      { taskId: task.id },
      "task reconcile: the PR is `unstable` but the Actions runs lookup did not answer, so its checks are not read (a round would risk pushing while Actions is mid-run); a failing non-Actions check will not return the worker until the lookup answers",
    );
  }
  if (current.checkRuns || !shouldReadCheckRuns(current)) return;
  try {
    const { repoRef, headSha } = current;
    const token = await resolveGitHubToken(app, repoRef, "read");
    if (!token) return;
    current.checkRuns = await readPrCheckRuns(app, task, token, repoRef, headSha, "red-ci-return");
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "task reconcile: could not read the check runs");
  }
}

/** New PR comments that are all collectable: stored, and marked as handled. */
function collectNits(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  read: PrCommentRead,
): void {
  if (read.kind !== "read" || !read.nits) return;
  recordCollectedNits(app, task, read.nits);
  const note = collectedNitsNote(read.nits);
  app.db
    .update(tasks)
    .set({
      lastPrReviewCommentAt: read.newestCommentAt,
      reviewFindings: task.reviewFindings ? `${task.reviewFindings}\n\n${note}` : note,
    })
    .where(eq(tasks.id, task.id))
    .run();
}

/**
 * Ends the auto-rebase review hold-back (clears `rebaseStartedAt`) once the
 * rebase worker (`task.sessionId`) has finished its work, so the next
 * processPendingReviewSpawns sweep spawns the reviewer instead of idling out
 * REBASE_ATTEMPT_STALE_MS. Any missing signal — unreachable host, no live
 * info, no `workFinishedAt`, a session still working — leaves the stamp
 * alone, so the time-based window stays the fallback. Never throws.
 */
async function clearRebaseHoldIfWorkerFinished(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
): Promise<void> {
  if (task.rebaseStartedAt === null || task.sessionId === null) return;
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  if (session === undefined) return;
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
    app.log.warn(
      { hostId, err, taskId: task.id },
      "task reconcile: host unreachable, keeping the auto-rebase review hold-back",
    );
    return;
  }
  if (!info || !rebaseWorkerFinished(info, task)) return;
  const derived = deriveSessionStatus({
    dbStatus: session.status,
    info: defaultDeriveStatusInfo(info),
  });
  const settled =
    derived.status === "finished" ||
    isShellTailHandoff(derived.status, info, { claimedAt: task.rebaseStartedAt }, Date.now());
  if (!settled) return;
  app.db
    .update(tasks)
    .set({ rebaseStartedAt: null, rebaseInterruptedBy: null })
    .where(eq(tasks.id, task.id))
    .run();
  task.rebaseStartedAt = null;
  task.rebaseInterruptedBy = null;
  app.log.info(
    { taskId: task.id, sessionId: session.id },
    "task reconcile: rebase worker finished — ending the auto-rebase review hold-back",
  );
}

/**
 * Is a task with no ingested verdict only waiting for one? Not when no review
 * is in flight and none can start, nor when the review is held for a provider's
 * quota or a CI read failed on this visit: those keep the ordinary backoff.
 */
function isAwaitingReview(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: NonNullable<Awaited<ReturnType<typeof fetchCurrentCiStatus>>>,
): boolean {
  if (!current.runsAnswered || current.checkRuns?.ok === false) return false;
  if (isReviewProviderLimited(task)) return false;
  if (hasReviewHandle(task)) return true;
  // A diverged head holds every review until a human acts.
  if (task.needsHumanReason === "head-diverged") return false;
  const reviewer = resolveReviewer(app, {
    taskReviewAgent: task.reviewAgent,
    issueBody: task.body,
    projectDefaultReviewAgent: project.defaultReviewAgent,
  });
  // The sweep only runs with Task Master on.
  return canSpawnReviewer(task, { taskMasterEnabled: true, reviewerConfigured: reviewer !== null });
}

/**
 * One visit of a `reviewing` task: read the pull request, decide the next step,
 * act on it. Returns "pure-wait" when it ended only because something is still
 * pending (#4279): the review, CI, or GitHub's `mergeable`. Everything else
 * returns nothing and counts toward the retry backoff.
 */
async function attemptAutoApprove(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  config: ReturnType<typeof resolveTaskMasterConfig>,
  /** GitHub is not asked while the project's requests are paused. */
  paused: boolean,
): Promise<"pure-wait" | undefined> {
  let current: CurrentPr | null = null;
  try {
    if (!paused) current = await fetchCurrentCiStatus(app, task, project);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: auto-approve CI lookup failed — waiting to retry",
    );
  }

  // Every return below that does not approve records why, for the board.
  const held = async (reason: AutoApproveHoldReason): Promise<undefined> => {
    await recordAutoApproveHold(app, task, project, reason, current?.headSha);
  };

  if (current) {
    // #2103 — a PR that was merged or closed is the end of this task; without
    // this the sweep polled it forever (and kept resetting its own backoff).
    if (await endReviewingFromPr(app, task, project, current)) return held("pr-closed");
    // #2140 — a PR closed without merging that is still inside its grace window
    // is left alone: it ends, or resumes once reopened, on a later tick.
    if (current.prState === "closed" && !current.merged) return held("pr-closed");
    // The branch a rebase emptied (the change landed on the base another way)
    // keeps an OPEN PR with nothing in it.
    if (await endIfRebaseEmptied(app, task, project, Date.now(), REBASE_ATTEMPT_STALE_MS)) {
      autoApproveRetryBackoff.clear(task.id);
      mergeRetryBackoff.clear(task.id);
      return;
    }
    await readCheckRuns(app, task, current);
  }

  // Not tied to the lookup above: GitHub meters REST and GraphQL separately.
  const comments: PrCommentRead =
    paused && task.prNumber !== null
      ? { kind: "unreadable" }
      : await readNewPrComments(app, task, project).catch((err: unknown): PrCommentRead => {
          app.log.warn({ err, taskId: task.id }, "task reconcile: PR comment read failed");
          return { kind: "unreadable" };
        });
  collectNits(app, task, comments);

  const cap = config.maxAutoReturnRounds;
  const facts = nextStepFacts(task, project, current, Date.now(), cap, comments);
  const decision = decideNextStep(facts);
  logDecision(app, task.id, current?.headSha ?? null, facts, decision);

  // The one place a CI or code-scanning hold ends: the decision no longer gives
  // it. On a new head it is left to `reannounceCappedTasksAfterHumanPush`, which
  // also asks for a new review.
  if (decision.reason === "code-scanning") {
    const note = codeScanningNote(current, comments);
    if (current && note) holdForCodeScanning(app, task, current.headSha, note);
  } else if (
    decision.reason !== "operator" &&
    CI_PARKS.has(task.needsHumanReason!) &&
    current?.headSha === task.lastReviewedHeadSha
  ) {
    liftCiPark(app, task);
  }

  // A conflict on its own keeps the rebase path below, and the dispatch gate's
  // before the review.
  if (decision.sources.some((s) => s.source !== "conflict")) {
    const hold = facts.ci === "failed" ? "ci-failing" : "pr-comments";
    if (decision.step === "repair" || decision.reason === "round-limit") {
      await startRepairRound(app, task, project, decision, { current, comments, config });
    }
    await held(hold);
    return decision.step === "wait" ? "pure-wait" : undefined;
  }

  const parked = task.needsHumanReason;
  if (decision.step === "merge" && (parked === "cap" || parked === "review-return-failed")) {
    // What could not be sent to the worker is no longer open.
    const lifted = {
      autoReturnCapAnnouncedAt: null,
      pendingReviewReturn: null,
      ...CLEARED_NEEDS_HUMAN,
    };
    app.db
      .update(tasks)
      .set(lifted)
      .where(and(eq(tasks.id, task.id), eq(tasks.needsHumanReason, parked)))
      .run();
    Object.assign(task, lifted);
  }
  if (!current) return task.prNumber === null ? undefined : held("github-unavailable");

  const redCi = project.autoApprove ? await holdCiForHuman(app, task, project, current) : null;
  // A CI park goes on to the gates: a conflicted head is still rebased.
  if (decision.reason === "operator" && !CI_PARKS.has(task.needsHumanReason!)) return;
  if (comments.kind === "truncated" && project.autoApprove && task.mergeError === null) {
    holdForUnreadComments(app, task);
  }

  // If a previous auto-rebase attempt resolved the conflict (PR is now cleanly
  // mergeable), clear mergeError and reset the auto-approve backoff so the
  // task gets an immediate attempt without being throttled by the
  // dirty-period backoff.
  //
  // Deliberately does NOT clear rebaseStartedAt the instant mergeable flips
  // true. GitHub can compute mergeable: true before the rebase worker's own
  // session actually finishes — it may still be running post-push
  // verification in the same worktree a freshly-spawned reviewer would target
  // (processPendingReviewSpawns gates its spawn on rebaseStartedAt being
  // null/stale, exactly to keep a reviewer out of that worktree while a
  // rebase attempt might still be in flight). Clearing it then would race two
  // agent PTYs into one worktree — the hazard rebaseStartedAt exists to
  // prevent. Session status alone can't substitute for this check either (see
  // REBASE_ATTEMPT_STALE_MS's own doc comment: a Task Master worker stays
  // "active" long after finishing).
  //
  // What CAN end the wait early is the worker's own `workFinishedAt` stamp
  // (#1735) — "the agent's work is done", unlike "a turn ended" — newer than
  // rebaseStartedAt, with the derived status settled at `finished` (or a
  // stuck shell tail). See clearRebaseHoldIfWorkerFinished. Without that
  // signal rebaseStartedAt ages out via REBASE_ATTEMPT_STALE_MS, the
  // time-based fallback every other "is an attempt still in flight" check in
  // this file trusts; approveTask clears it for good once the task is
  // approved.
  if (
    task.rebaseStartedAt !== null &&
    current.mergeable === true &&
    current.mergeableState !== "dirty"
  ) {
    app.db.update(tasks).set(CLEARED_MERGE_ERROR).where(eq(tasks.id, task.id)).run();
    task.mergeError = null;
    // Reset the backoff so the auto-approve attempt on the next tick is not
    // throttled by the attempts accumulated during the dirty/rebase period.
    resetAutoApproveBackoff(task.id);
    // Judge the finished attempt while this post-push read is clean: main may
    // outrun the head before a later (dirty) tick could see it.
    const verdict = project.autoApprove
      ? await settleRapidRebaseExit(app, task, project, { outrunOnly: true })
      : "settled";
    // An undetermined read keeps the hold-back (rebaseStartedAt) too: every
    // later judge is gated on it, so ending it now would lose the refund.
    if (verdict !== "undetermined") await clearRebaseHoldIfWorkerFinished(app, task);
  }

  if (!hasIngestedCurrentReview(task)) {
    return isAwaitingReview(app, task, project, current) ? "pure-wait" : undefined;
  }
  if (!isApprovingVerdict(task.lastReviewVerdict)) return;
  // Without `autoApprove`, approving is a person's step, and so is a conflict
  // that comes up while the task waits for it.
  if (!project.autoApprove) return;

  if (current.mergeable === false || current.mergeableState === "dirty") {
    // Judge a finished attempt first: a rapid exit is refunded, which can
    // take the task back under the cap.
    await settleRapidRebaseExit(app, task, project);
    // Before the rebase: whatever it resets also clears this.
    await held("merge-conflict");
    if (task.rebaseAttempts < MAX_REBASE_ATTEMPTS || isInterruptedRebaseUnjudged(task)) {
      await attemptAutoRebase(app, task, project, current.baseRef, { alreadySettled: true });
      return;
    }
    recordMergeError(
      app,
      task.id,
      task.rebaseAttempts >= MAX_REBASE_ATTEMPTS
        ? rebaseExhaustedMessage(task, current.baseRef)
        : `Conflicts with ${current.baseRef} — needs manual resolution`,
      task.rebaseAttempts >= MAX_REBASE_ATTEMPTS ? "rebase-exhausted" : undefined,
    );
    return;
  }

  // #4619 — a person approves a feature build. A conflict of its
  // own goes back to the orchestrator (task-feature-conflict.ts).
  if (task.featureMode) return;

  // #1334 — `mergeable === null` ("unknown", GitHub still computing after a
  // push) is neither confirmed-clean nor confirmed-dirty. The clearing block
  // above already requires `=== true` before trusting a resolved conflict as
  // gone; this gate mirrors that strictness rather than falling through on
  // merely `!== false`, so an unconfirmed state can't get auto-approved.
  // Same posture as the merge sweep's own "computing" case: wait and retry
  // on a later tick, no error recorded — this is a common, transient window,
  // not a stuck task.
  if (current.mergeable !== true) {
    await held("mergeability-pending");
    return current.mergeable === null ? "pure-wait" : undefined;
  }

  const ci = await ciAllowsAutoApprovalOrRecover(app, task, project, current);
  if (!ci.ok) {
    // `pending` wins over the refusal's name: a head with no workflow runs can
    // still have a check run in progress.
    // A cancelled job fails its workflow run (#4290): the gate reads that as
    // failed, but nothing on the head is red.
    const refusal = redCi === "cancelled" ? "check-run-cancelled" : ci.reason;
    await held(ci.pending ? "ci-pending" : ciHoldReason(refusal));
    return ci.pending ? "pure-wait" : undefined;
  }

  // #3348 — every other gate passed, including a conflicted PR's auto-rebase
  // above. A turn-capped Hermes verdict can still read as approving; it must
  // not merge. Sitting here, and not before the rebase branch, is deliberate:
  // the hold stops the merge, not the rebase.
  if (task.lastReviewUnfinished) {
    app.log.info(
      { taskId: task.id },
      "task reconcile: auto-approve held — the approving review did not finish",
    );
    return held("review-unfinished");
  }

  const allRead = await readAllReviewComments(app, task, project);
  if (allRead !== "read") {
    return held(allRead === "unavailable" ? "github-unavailable" : `review-comments-${allRead}`);
  }
  // Here, after the gates: a cancelled check beside the alerts is still re-run.
  if (decision.reason === "code-scanning") return held("pr-comments");
  // A read failed for the decision and answered here: decide again first.
  if (decision.step === "wait") {
    return held(decision.reason === "ci-pending" ? "ci-pending" : "review-comments-unreadable");
  }

  // #4570 — approving pushes the branch: not with commits this verdict never saw.
  if (await hasUnpushedLateCommits(app, task, current.headSha)) return held("unpushed-commits");

  const outcome = await approveTask(app, task, project, "auto-approve");
  if (outcome.ok) {
    app.log.info(
      { taskId: task.id, prNumber: task.prNumber, prUrl: outcome.task.prUrl },
      "task reconcile: auto-approved",
    );
    // Hermes review, PR #768 — drop the retry-state entry rather than
    // leaving it to linger until the 500-cap evicts it (same fix as the
    // merge sweep's own clearMergeState, PR #763's Hermes finding). Not
    // strictly load-bearing the way it was there (this task's status just
    // flipped to "done", dropping it out of this sweep's own `status =
    // "reviewing"` WHERE clause on the next tick regardless), but keeping
    // the ledger to live-in-flight candidates only is worth the one line.
    autoApproveRetryBackoff.clear(task.id);
    clearDirtyWorktreeHold(app, task.id);
    return;
  }

  // #3553 — three dirty-tree attempts park the task; a clean tree clears it.
  noteAutoApproveWorktree(app, task, outcome.reason);

  // What happens once `approveTask` actually runs — the check above says
  // WHEN to attempt; this says what to do with each `ApproveOutcome`. In a
  // sweep there's no human reading a 409, so every reason needs a named
  // disposition, same posture as the merge sweep's own per-`mergeableState`
  // table above.
  switch (outcome.reason) {
    case "cas-lost":
      // A human approved, rejected or re-requested the review in the same
      // window — silent no-op, not an error. The backoff entry counts for the
      // old state, so drop it.
      autoApproveRetryBackoff.clear(task.id);
      return;
    case "dirty-tree":
      // A review agent leaving a scratch file behind looks permanent but
      // is genuinely transient. Back off and retry indefinitely; never
      // mark anything failed.
      app.log.warn(
        { taskId: task.id },
        "task reconcile: auto-approve blocked on a dirty worktree — retrying",
      );
      return held("dirty-tree");
    case "remote-not-supported":
      // Permanent for this host — logged once per attempt (the backoff
      // below still bounds how often that is). #760 made review-findings
      // ingestion remote-capable, so a remote-hosted task CAN now reach a
      // "clean" verdict and land here for real, not just for completeness.
      app.log.warn(
        { taskId: task.id },
        "task reconcile: auto-approve not supported for this task's host",
      );
      return held("host-unsupported");
    case "off-branch":
      // approveTask has already held the task for a human (#4523).
      return;
    case "workflow-approval-required":
      // Waiting on the operator, not failing: nothing was pushed and the
      // hold is on the task row (task-workflow-gate.ts). The ordinary
      // backoff retry picks the push up once the change is approved.
      app.log.info(
        { taskId: task.id },
        "task reconcile: auto-approve held — workflow change needs operator approval",
      );
      return held("workflow-approval-required");
    case "rebase-needed":
      // Waiting on a rebase (a human's, or the auto-rebase worker the push
      // already handed off to), not failing: nothing was pushed. The
      // ordinary backoff retry picks the push up once the branch is rebased.
      app.log.info(
        { taskId: task.id, detail: outcome.detail },
        "task reconcile: auto-approve held — the branch needs a rebase onto the default branch's workflow changes",
      );
      return held("rebase-needed");
    case "push-forbidden":
      // Permanent until the operator fixes the App installation (the task
      // already carries the actionable githubSyncError): warn, and go
      // straight to the slowest cadence instead of stepping up to it.
      app.log.warn(
        { taskId: task.id, detail: outcome.detail },
        "task reconcile: auto-approve push refused (403) — the GitHub App cannot write to this repository",
      );
      permanentFailureTaskIds.add(task.id);
      // Parked at the ceiling, so the next attempt waits the full slowest
      // cadence instead of climbing the doubling ramp.
      autoApproveRetryBackoff.record(task.id, Date.now(), { attempts: PERMANENT_FAILURE_ATTEMPTS });
      return held("push-forbidden");
    case "no-worktree":
    case "no-repo":
    case "no-token":
    case "push-failed":
    case "pr-create-failed":
      // Back off and retry indefinitely, same posture as every other
      // GitHub-write path in this file.
      app.log.warn(
        { taskId: task.id, reason: outcome.reason, detail: outcome.detail },
        "task reconcile: auto-approve attempt failed — retrying",
      );
      return held(
        outcome.reason === "no-worktree"
          ? "no-worktree"
          : outcome.reason === "no-repo" || outcome.reason === "no-token"
            ? "github-unavailable"
            : "push-failed",
      );
    default: {
      // Hermes review, PR #768 — exhaustiveness guard: if ApproveOutcome's
      // failure-reason union ever grows, this line fails to typecheck
      // instead of silently falling through the switch with no log and no
      // named disposition, the exact gap the missing "no-worktree" case
      // above was.
      const exhaustiveCheck: never = outcome;
      app.log.warn(
        { taskId: task.id, outcome: exhaustiveCheck },
        "task reconcile: auto-approve failed with an unrecognized reason — retrying",
      );
      return;
    }
  }
}

const CI_PARK_VISIT_MS = 10 * 60_000;
const MAX_APPROVAL_NOTIFICATIONS_PER_SWEEP = 20;

/**
 * #2252 — push once when a review approves a task that now waits for a human.
 * Reads the same predicate the board's "approved, needs your approval" state
 * uses (`deriveApprovalState`), so the two cannot disagree. A sweep rather
 * than a call inside verdict ingestion: it sees exactly the state the board
 * shows, and a verdict about to go back to the worker is never announced
 * because the next tick sees it as returned.
 *
 * Once per verdict, durably: `approvalNotifiedVerdictAt` holds the
 * `lastReviewVerdictAt` already announced, recorded BEFORE the send with a
 * compare-and-set, so a restart or an overlapping tick never doubles up
 * (a lost push beats a duplicated one: a verdict is also spent when nobody is
 * subscribed yet; with the push channel off nothing is recorded). Both columns are second-resolution
 * timestamps, so the update compares them to each other, not to a clock; two
 * verdicts in the same second would not re-arm, unreachable in practice.
 * An `auto-pending` task is never announced, even if the auto-approve sweep
 * keeps declining it (red CI): the board shows it, this push does not.
 * The body is generic on purpose (see notifyTaskNeedsAttention).
 */
export async function notifyApprovalsAwaitingHuman(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  if (!resolvedTaskMaster.enabled) return;
  // Delivery is impossible with the push channel off; recording a verdict
  // then would lose the nudge for good instead of re-arming when it comes on.
  if (!getStoredSettings(app.db).notifications.channels.push) return;

  const rows = app.db
    .select({ task: tasks, projectAutoApprove: projects.autoApprove })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(tasks.status, "reviewing"), isNotNull(tasks.lastReviewVerdictAt)))
    .all();

  let sent = 0;
  for (const { task, projectAutoApprove } of rows) {
    if (sent >= MAX_APPROVAL_NOTIFICATIONS_PER_SWEEP) return;
    await runTaskStep(app, task.id, "approvalNotices", async () => {
      if (deriveApprovalState({ ...task, projectAutoApprove }, true) !== "awaiting-human") return;

      const claimed = app.db
        .update(tasks)
        .set({ approvalNotifiedVerdictAt: sql`${tasks.lastReviewVerdictAt}` })
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.status, "reviewing"),
            isNotNull(tasks.lastReviewVerdictAt),
            or(
              isNull(tasks.approvalNotifiedVerdictAt),
              ne(tasks.approvalNotifiedVerdictAt, tasks.lastReviewVerdictAt),
            ),
          ),
        )
        .run();
      if (claimed.changes === 0) return;

      sent++;
      try {
        await notifyTaskNeedsAttention(
          app,
          task.id,
          `Task #${task.id}: approved, needs your approval`,
        );
      } catch (err) {
        app.log.warn({ err, taskId: task.id }, "task reconcile: approval notification failed");
      }
    });
  }
}

async function processAutoApprovals(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  if (!resolvedTaskMaster.enabled) return;

  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(eq(tasks.status, "reviewing"))
    .all();
  pruneNextSteps(rows.map((r) => r.task.id));
  if (rows.length === 0) return;

  for (const { task, project } of rows) {
    await runTaskStep(app, task.id, "clearReviewHolds", () =>
      clearHoldOnNewHead(app, task, project),
    );
  }

  const now = Date.now();
  let attempted = 0;

  for (const { task, project } of rows) {
    if (attempted >= MAX_AUTO_APPROVALS_PER_SWEEP) return;
    await runTaskStep(app, task.id, "autoApprovals", async () => {
      if (task.needsHumanReason === "off-branch") return; // #4523
      // A person sent the approved work back and nothing changed: theirs to decide.
      if (isParkedWithoutCommit(task) && isApprovingVerdict(task.lastReviewVerdict)) return;
      // The round is not on GitHub yet: nothing to approve or return.
      if (isAheadHeld(task)) return;
      // An approving verdict whose review has not landed on GitHub yet: GitHub
      // may still hold an older CHANGES_REQUESTED, so approving now would run
      // into it (retryPendingReviewPosts clears the marker once it lands).
      if (holdsForReviewPost(task)) {
        await recordAutoApproveHold(app, task, project, "review-post-pending");
        return;
      }
      if (isTaskHostHeld(app, task)) return;

      // While a rebase is in flight (rebaseStartedAt !== null), the backoff
      // accumulated during the dirty period would otherwise block
      // attemptAutoApprove — preventing it from ever seeing the resolved
      // mergeable:true state and clearing rebaseStartedAt. Reset before the gate
      // on every tick so attemptAutoApprove remains reachable throughout the
      // rebase window. The blast radius of the extra getPullRequestByNumber
      // polls is bounded by the pause check below. The single
      // reset inside attemptAutoApprove's clearing block (mergeable===true path)
      // handles the post-conflict immediate-attempt case.
      // #2103 — only while the attempt is inside its window. A stale
      // `rebaseStartedAt` (its worker is long gone) used to keep resetting the
      // backoff here, so the task was re-polled on every tick forever.
      if (
        task.rebaseStartedAt !== null &&
        now - task.rebaseStartedAt.getTime() < REBASE_ATTEMPT_STALE_MS
      ) {
        resetAutoApproveBackoff(task.id);
      }

      // #759 — see the draft-PR sweep's own comment. Ahead of the backoff, so a
      // task still waiting out a retry delay says it is the limit holding it.
      // Findings to send back need no GitHub: like any failed read, the pause
      // delays them for the collecting time at most.
      const paused = task.prNumber !== null && (await isProjectGitHubPaused(app, project));
      if (paused) {
        await recordAutoApproveHold(app, task, project, "github-rate-limited");
        if (task.openReviewPoints === null) return;
      }
      // The limit has lifted: try now, so the card does not name it until the
      // backoff runs out.
      if (task.autoApproveHold === "github-rate-limited") resetAutoApproveBackoff(task.id);

      if (!autoApproveRetryBackoff.shouldAttempt(task.id, now)) return;

      attempted++;
      autoApproveRetryBackoff.record(task.id, now);

      // Recorded before the visit so one that throws still counts.
      await runTaskWork(app, task.id, async () => {
        const result = await onTaskHost(app, task, () =>
          attemptAutoApprove(app, task, project, resolvedTaskMaster, paused),
        );
        const held = app.db.select().from(tasks).where(eq(tasks.id, task.id)).get();
        // Lifting a CI hold must not wait out the growing backoff.
        if (held?.status === "reviewing" && CI_PARKS.has(held.needsHumanReason!)) {
          recordAutoApprovePureWait(task.id, now, CI_PARK_VISIT_MS);
        } else if (result === "pure-wait") {
          recordAutoApprovePureWait(task.id, now);
        }
      });
    });
  }
}

export { processAutoApprovals };
