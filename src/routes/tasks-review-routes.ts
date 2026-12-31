import {
  clearOffBranchHold,
  parkOffBranch,
  reattachBeforeRound,
} from "../services/task-off-branch.js";
import { ensureTaskWorktree } from "../services/task-worktree-repair.js";
import { onTaskHost } from "../services/session-live-info.js";
import type { FastifyInstance } from "fastify";
import {
  getTaskById,
  rearmStaleReview,
  retryProviderLimitedReview,
  updateTask,
  type getProjectById,
  type TASK_STATUSES,
} from "../services/task-store.js";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import { canTransition, recordTaskTransition } from "../services/task-state.js";
import { syncTaskTransition, postTrackingEpicWarning } from "../services/task-github-sync.js";
import { closeDraftPRForTask } from "../services/task-promote.js";
import { approveTask, cleanupTaskWorktree, cleanupTaskSessions } from "../services/task-approve.js";
import {
  beginRejectSpell,
  deliverRejectFeedback,
  reopenApprovedTaskForReject,
} from "../services/task-reject.js";
import { withReviewReturnHeld } from "../services/task-review-return-record.js";
import { readLiveWorkerState } from "../services/task-reseed.js";
import { killSession } from "../services/session-lifecycle.js";
import * as mergeHuman from "../services/task-merge-human.js";
import { CI_PARKS } from "../services/task-next-step-facts.js";
import { CLEARED_REVIEW_RUN, hasReviewHandle } from "../services/task-review-handle.js";
import { isReviewProviderLimited } from "../services/review-provider-limit.js";
import { releaseLimitedReviewSession } from "../services/task-review-session-hold.js";
import { isParkedWithoutCommit } from "../services/task-unchanged-round.js";
import { countOpenThreads, resolveAcceptedOpenThreads } from "../services/task-accepted-threads.js";
import { isApprovingVerdict } from "../services/task-prompt.js";

export function registerTaskReviewRoutes(
  app: FastifyInstance,
  deps: {
    getProjectOr404: (projectId: number) => NonNullable<ReturnType<typeof getProjectById>> | null;
    getLocalTaskOr404: (taskId: number) => NonNullable<ReturnType<typeof getTaskById>> | null;
  },
): void {
  const { getProjectOr404, getLocalTaskOr404 } = deps;

  // Phase 6 (6.2/#215, promotion added in 6.7/#220) — approve acts on a
  // task in "reviewing" (task-state.ts's canTransition table is the single
  // source of truth for legality, so a request against a task not in
  // "reviewing" 409s here the same way it would from any other
  // illegal-transition attempt). Push + PR creation (task-promote.ts) runs
  // BEFORE the local status write below and IS awaited — unlike the
  // best-effort label/comment sync further down, whether the task is
  // actually allowed to reach "done" depends on promotion having
  // succeeded, so there's nothing to fire-and-forget here. A failure
  // leaves the task in "reviewing", untouched and safely retryable —
  // never half-promoted.
  app.post<{ Params: { id: string } }>("/api/tasks/:id/approve", async (request, reply) => {
    // Same resolved-enabled gate as claim (independent review, PR #480) —
    // approve triggers promoteTaskToPR (a branch push, a PR, closing the
    // GitHub issue) and previously had NO server-side gate at all, relying
    // entirely on the Tasks panel disabling the button client-side. A
    // client that believes Task Master is enabled (e.g. a settings PATCH
    // still in flight, or one that silently failed) could otherwise push
    // real GitHub writes while the server's own resolved config says
    // otherwise.
    if (!resolveTaskMasterConfig(app).enabled) {
      return reply.forbidden(
        "Task Master is disabled (deploy-time default or a Settings → Task Master override)",
      );
    }
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const existing = getLocalTaskOr404(taskId);
    if (!existing) return reply.notFound();
    if (!canTransition(existing.status as (typeof TASK_STATUSES)[number], "done")) {
      return reply.conflict(`Cannot approve a task in status "${existing.status}"`);
    }
    const project = getProjectOr404(existing.projectId);
    if (!project) return reply.notFound("Project not found");

    const openThreads = (request.body as { openThreads?: unknown } | null | undefined)?.openThreads;
    if (openThreads !== undefined && openThreads !== "resolve" && openThreads !== "leave") {
      return reply.badRequest('openThreads must be "resolve" or "leave"');
    }

    // #1020 — advisory-only tracking-epic guard. An Approve that would close
    // a tracking epic (`subIssueTotal > 0`) with outstanding OPEN children
    // (`subIssueTotal - subIssueCompleted > 0`) used to close the parent
    // issue silently, leaving its children still open. Companion to #1016
    // (which auto-parks ingested epics in `backlog`); that guard is silent
    // by construction — this is the deliberate human-in-the-loop warning
    // before the close itself. Posts a heads-up comment on the issue (best-
    // effort: a failed comment doesn't suppress the 409) and returns 409
    // with a machine-readable `code` so the UI can re-prompt. `?force=true`
    // bypasses the warning for the case where a human deliberately wants
    // to close a deprioritized epic anyway — the route otherwise never
    // hard-blocks (a hard block would strand legitimate
    // deprioritization use cases; advisory-with-confirmation preserves the
    // human's call).
    const forceParam = (request.query as { force?: string }).force;
    const subIssueTotal = existing.subIssueTotal ?? 0;
    const subIssueCompleted = existing.subIssueCompleted ?? 0;
    const openSubIssues = subIssueTotal - subIssueCompleted;
    // A feature build's sub-issues are open until its pull request merges, and
    // approving it closes nothing by itself.
    const guarded = !existing.featureMode && forceParam !== "true";
    if (guarded && subIssueTotal > 0 && openSubIssues > 0) {
      await postTrackingEpicWarning(app, existing, project);
      const subIssueStatus = `${subIssueTotal} sub-issues, ${subIssueCompleted} completed, ${openSubIssues} open`;
      return reply.code(409).send({
        statusCode: 409,
        error: "Conflict",
        message:
          `This task's underlying issue is a tracking epic with ${subIssueStatus}. ` +
          `Closing it will leave ${openSubIssues} sub-issue${openSubIssues === 1 ? "" : "s"} still open. ` +
          `Re-issue with ?force=true to close anyway.`,
        code: "tracking-epic-with-open-sub-issues",
        subIssueStatus,
      });
    }

    // #4647 — approving over findings that are still open needs an answer.
    if (openThreads === undefined && !isApprovingVerdict(existing.lastReviewVerdict)) {
      const counts = await countOpenThreads(app, existing, project);
      if (counts && counts.own > 0) {
        return reply.code(409).send({
          statusCode: 409,
          error: "Conflict",
          message:
            `${counts.own} review conversation${counts.own === 1 ? "" : "s"} opened by Mullion ` +
            `${counts.own === 1 ? "is" : "are"} still open. ` +
            'Re-issue with openThreads "resolve" or "leave".',
          code: "open-review-threads",
          openThreads: counts,
        });
      }
    }

    // Issue #4351 — the promotion pushes from the task's host.
    const outcome = await onTaskHost(app, existing, () =>
      approveTask(app, existing, project, "approve", {
        resolveOpenThreads: openThreads === "resolve",
      }),
    );
    if (!outcome) {
      return reply.conflict("The task's host is being updated, approve again after it");
    }
    if (!outcome.ok) {
      switch (outcome.reason) {
        case "off-branch":
        case "dirty-tree":
          return reply.conflict(outcome.detail ?? "Worktree has uncommitted changes");
        case "no-worktree":
          return reply.badGateway(outcome.detail ?? "Task has no worktree to promote");
        case "no-token":
          return reply.badRequest(outcome.detail ?? "No GitHub token connected");
        case "no-repo":
          return reply.badGateway(outcome.detail ?? "Could not resolve the project's GitHub repo");
        case "push-failed":
        case "push-forbidden":
          return reply.badGateway(outcome.detail ?? "Failed to push the task's branch");
        case "pr-create-failed":
          return reply.badGateway(outcome.detail ?? "Failed to create the pull request");
        case "remote-not-supported":
          return reply.code(501).send({ error: "remote-not-supported", message: outcome.detail });
        case "rebase-needed":
          return reply.code(409).send({
            statusCode: 409,
            error: "Conflict",
            message: outcome.detail,
            code: "rebase-needed",
          });
        case "workflow-approval-required":
          return reply.code(409).send({
            statusCode: 409,
            error: "Conflict",
            message: outcome.detail,
            code: "workflow-approval-required",
          });
        case "cas-lost":
          // Promotion already succeeded (branch pushed, PR opened) but the
          // task moved out of "reviewing" before the CAS write could land —
          // a concurrent reject, most plausibly. The PR is real and left
          // open; nothing to roll back here (see task-promote.ts's own doc
          // comment on the narrower "PR already exists" retry case this is
          // adjacent to).
          return reply.conflict(
            `Task was no longer in reviewing by the time this ran — a PR was opened at ${outcome.prUrl} but the task's status was not updated`,
          );
      }
    }
    // With merge-on-approve off no sweep runs, so this is the one try.
    if (!project.mergeOnApprove) await resolveAcceptedOpenThreads(app, outcome.task, project);
    return outcome.task;
  });

  interface RejectBody {
    feedback?: string;
  }
  const rejectSchema = {
    body: {
      type: "object",
      additionalProperties: false,
      properties: { feedback: { type: "string" } },
    },
  };
  app.post<{ Params: { id: string }; Body: RejectBody }>(
    "/api/tasks/:id/reject",
    { schema: rejectSchema },
    async (request, reply) => {
      // Deliberately NOT gated on "enabled" (Hermes review, PR #480, fourth
      // pass), unlike claim/approve. The reconciler never advances a
      // finished task into "reviewing" while disabled (see the gate in
      // task-reconciler.ts), but a task already sitting in "reviewing" when
      // the toggle flips off is still possible — approve is the only other
      // resolver, and it's gated (it creates a real PR and closes the
      // GitHub issue, exactly the kind of consequential write the flag
      // should keep contained). Leaving reject open is the escape hatch:
      // it's a human decision to send an in-flight task back for another
      // attempt, not new autonomous work, and it's the one action that
      // keeps a disabled install from permanently stranding a reviewing
      // task. It types the feedback into the worker session, or re-seeds a
      // fresh one when that session can't take it (see
      // deliverRejectFeedback below) — a bounded continuation of
      // already-approved scope, not a new claim.
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const existing = getLocalTaskOr404(taskId);
      if (!existing) return reply.notFound();
      // Checked directly against "reviewing", not via canTransition(...,
      // "in_progress") — that table entry is also satisfied by "ready"
      // (ready -> in_progress is a legal edge on its own), which would
      // let this pass for a task that was never in review and then fall
      // through to a misleading "no longer in reviewing" 409 below.
      // An approved task still waiting on its merge ("Send back") is the one
      // other case: it is put back into reviewing first, below.
      const sendBack = existing.status === "done" && existing.prNumber !== null;
      if (existing.status !== "reviewing" && !sendBack) {
        return reply.conflict(`Cannot reject a task in status "${existing.status}"`);
      }
      // A worker blocked on a dialog can't take the feedback: Enter would
      // answer the dialog, and the only other way to deliver it is to
      // terminate the worker and lose its context. Refuse BEFORE the
      // transition instead, so nothing changes and the human can answer the
      // dialog and reject again. Only that: a "busy" worker (a stale background
      // shell job never settles) still takes a typed prompt, and reject is the
      // escape hatch out of a stranded review. (An unreachable host, an exited
      // session, or an agent that takes no typed prompt is handled after the
      // transition, by deliverRejectFeedback.)
      // Issue #4351 — refused before anything changes: a reject that cannot
      // reach the worker would fail the task.
      const outcome = await onTaskHost(app, existing, async () => {
        const worker = await withReviewReturnHeld(app, taskId, () =>
          readLiveWorkerState(app, existing),
        );
        if (worker.kind === "blocked") {
          const waiting = worker.status.replace(/^awaiting_/, "").replace(/_/g, " ");
          return reply.conflict(
            `The task's agent is waiting on a dialog (${waiting}) — answer it, then reject again`,
          );
        }
        const project = getProjectOr404(existing.projectId);
        const feedback = request.body.feedback ?? null;
        let target = existing;
        if (sendBack) {
          const reopened = await reopenApprovedTaskForReject(app, existing, project);
          if (!reopened.ok) return reply.conflict(reopened.reason);
          target = reopened.task;
        }
        // #4379 — also before the transition: a broken worktree is repaired,
        // and one that cannot be refuses the reject. A live worker on a host
        // that does not answer is left alone, as before.
        else if (project) {
          const worktree = await ensureTaskWorktree(app, target, project, "task reject");
          if (worktree.outcome === "failed") {
            parkOffBranch(app, target, worktree.note);
            return reply.conflict(worktree.note);
          }
          if (worktree.outcome === "unknown" && worker.kind !== "unreachable") {
            return reply.conflict(
              `The task's worktree could not be checked (${worktree.detail}), reject again shortly`,
            );
          }
        }
        // #4523 — before the transition: no worker starts on a worktree that
        // is off the task's branch, and no round is used up.
        const offBranch = (await reattachBeforeRound(app, target)).note;
        if (offBranch !== null) {
          parkOffBranch(app, target, offBranch);
          return reply.conflict(offBranch);
        }
        const { updated, prepared } = await beginRejectSpell(app, target, project, feedback, {
          whenUnmerged: sendBack,
        });
        if (!updated)
          return reply.conflict(
            "Task was merged or is no longer in reviewing by the time this ran",
          );
        recordTaskTransition(app, {
          taskId,
          projectId: updated.projectId,
          from: "reviewing",
          to: "in_progress",
          via: "reject",
        });
        if (project) {
          // Deliberately NOT awaited — same request-path latency reasoning
          // as approve's own sync call above.
          void syncTaskTransition(app, updated, project, "rejected", {
            feedback: request.body.feedback,
          });
          // Awaited, unlike the sync above: this can change `sessionId` on
          // the task row, and the response below should reflect that rather
          // than the pre-reseed snapshot.
          const reseeded = await deliverRejectFeedback(
            app,
            updated,
            project,
            feedback,
            worker,
            prepared,
          );
          if (!reseeded) {
            // Issue #987 — a re-seed was needed (the previous session had exited,
            // or could not take the feedback) AND it failed (spawn failure, a
            // failed terminate, or lost a race).
            // Leaving the task at "in_progress" here strands it with a dead
            // session and a stale `sessionId` permanently: nothing else ever
            // revisits it. Fail it explicitly instead, same CAS-guarded shape
            // task-reconciler.ts's failReviewingGate/budget-exceeded paths
            // use. Deliberately NOT calling removeWorktreeIfClean, unlike
            // those two — a human just wrote real reject feedback onto a
            // branch that may carry committed work worth a Retry (enqueueRetry,
            // then dispatchQueuedRetry) picking back up, so the worktree is left in place for that.
            const failedAt = new Date();
            const failed = updateTask(
              app,
              taskId,
              {
                status: "failed",
                failureReason: "re-seed spawn failed after reject",
                completedAt: failedAt,
                resumeSeedPrompt: null,
              },
              { whenStatus: "in_progress" },
            );
            if (failed) {
              recordTaskTransition(app, {
                taskId,
                projectId: project.id,
                from: "in_progress",
                to: "failed",
                via: "reject",
              });
              void syncTaskTransition(app, failed, project, "failed");
            }
          }
        }
        const final = getTaskById(app, taskId);
        return final ?? updated;
      });
      return outcome ?? reply.conflict("The task's host is being updated, reject again after it");
    },
  );

  // Issue #1345 — the operator-facing half of #1346's fix. That issue's own
  // automatic sweep, reannounceInconclusiveReviewsAfterGrace
  // (task-reconciler.ts), re-arms a task stuck on lastReviewVerdict ===
  // "inconclusive" once an hour after the verdict, bounded to
  // inconclusiveReviewRearmCount < 1 so a genuinely-broken review adapter
  // can't loop forever unattended. Once that one-shot budget is spent — or
  // before the hour has passed and a human wants to act now — nothing
  // re-arms the task at all; #1346's own investigation confirmed reject
  // doesn't already solve this (it resets the WORKER's claim, never touches
  // reviewSessionId/the review agent). This route does exactly what the
  // sweep does — kill the stale review session, null the same four columns
  // — with the two differences appropriate to a human explicitly choosing
  // this over the sweep's own conservative heuristics: no time grace, and
  // no inconclusiveReviewRearmCount upper bound (see this route's own CAS
  // below — it increments the same counter the sweep uses, purely as a
  // durable "this has been re-armed N times" audit trail, but never checks
  // it as a limit).
  app.post<{ Params: { id: string } }>("/api/tasks/:id/re-review", async (request, reply) => {
    // Deliberately NOT gated on "enabled" — same reasoning as reject/give-up
    // above (Hermes review, PR #480): a human decision to re-arm an
    // in-flight task, not new autonomous work, and it's the one action that
    // keeps a disabled install from permanently stranding a task stuck on
    // inconclusive.
    const taskId = Number(request.params.id);
    if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
    const existing = getLocalTaskOr404(taskId);
    if (!existing) return reply.notFound();
    // Direct field checks, not canTransition — status doesn't change here
    // (reviewing -> reviewing, mirroring reannounceInconclusiveReviewsAfterGrace's
    // own write, which likewise never calls recordTaskTransition since
    // there's no status edge to record), so canTransition's table has
    // nothing to say about this action at all. A task that isn't
    // "reviewing", or has no finished review to re-run, gets a 409.
    if (existing.status !== "reviewing") {
      return reply.conflict(`Cannot re-review a task in status "${existing.status}"`);
    }
    // #4523 — a review of a branch that lacks the worker's commit repeats the last one.
    const offBranch = (await reattachBeforeRound(app, existing)).note;
    if (offBranch !== null) {
      parkOffBranch(app, existing, offBranch);
      return reply.conflict(offBranch);
    }
    if (existing.needsHumanReason === "off-branch") await clearOffBranchHold(app, existing);
    // #4096 — a review the provider's rate limit cut short has no verdict and
    // no ingested run, so none of the checks below apply. Retrying it is just
    // clearing the held run; the next tick dispatches a fresh one (the fresh
    // `reviewingAt` keeps Hermes from replaying the failed run). Costs no round.
    if (isReviewProviderLimited(existing)) {
      const retried =
        existing.reviewRunId !== null
          ? retryProviderLimitedReview(app, taskId, existing.reviewRunId)
          : await releaseLimitedReviewSession(app, existing);
      if (!retried) return reply.conflict("Task's review state changed before this ran");
      return retried;
    }
    // Any FINISHED review can be re-run, not just an inconclusive one: a
    // changes-requested verdict the human disagrees with, or one made against a
    // head that has since moved ("stale"), has no other way to be asked again
    // short of sending the worker back. (A task that was never reviewed has
    // nothing to re-run.)
    if (existing.lastReviewVerdict === null) {
      return reply.conflict('Cannot re-review a task with no finished review (verdict "none")');
    }
    if (!hasReviewHandle(existing)) {
      return reply.conflict("Task has no review session to re-arm");
    }
    // The review is either a local session or a run on an external reviewer
    // (#2369); whichever it is decides which ingest marker to look at below.
    const reviewIsRun = typeof existing.reviewRunId === "string";
    // Hermes review finding — the automatic sweep's own eligibility query
    // (reannounceInconclusiveReviewsAfterGrace, task-late-findings.ts)
    // requires isNotNull(reviewFindingsIngestedSessionId), and this route
    // must too: a PRIOR re-review (this route, or the automatic sweep)
    // already nulled it, and a review agent's own findings-ingest is what
    // sets it again — atomically alongside lastReviewVerdict
    // (processReviewingTasks). Until that happens, reviewSessionId can
    // still point at a FRESH, not-yet-stalled review session (spawned to
    // replace the one this route or the sweep already killed) while
    // lastReviewVerdict is still the OLD "inconclusive" left over from
    // before — the two columns go stale independently. Without this check,
    // a second click during that window passes every other gate here and
    // kills a legitimately-running review agent for no reason.
    if (
      reviewIsRun
        ? existing.reviewRunIngestedId === null
        : existing.reviewFindingsIngestedSessionId === null
    ) {
      return reply.conflict(
        "Task's review session hasn't produced a result yet — nothing stale to re-arm",
      );
    }
    // The counter is the inconclusive sweep's own bound (it re-arms once on its
    // own); a re-run of a review that DID conclude doesn't spend it.
    const spendsRearm = existing.lastReviewVerdict === "inconclusive" ? 1 : 0;
    // One of these is null: the stale review is a session or a run, not both.
    const staleReviewSessionId = existing.reviewSessionId;
    const staleReviewRunId = existing.reviewRunId;
    const updated = rearmStaleReview(
      app,
      taskId,
      {
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        reviewSeedDelivered: null,
        reviewSpawnClaimedAt: null,
        ...CLEARED_REVIEW_RUN,
        inconclusiveReviewRearmCount: existing.inconclusiveReviewRearmCount + spendsRearm,
        // A person asked for a review of the same commit.
        ...(isParkedWithoutCommit(existing)
          ? {
              ...mergeHuman.CLEARED_NEEDS_HUMAN,
              autoReturnCapAnnouncedAt: null,
              roundOwesCommit: false,
              workerLastMessage: null,
            }
          : {}),
        // The retry answers a "review ended without a verdict" flag.
        ...(existing.needsHumanReason === "review-inconclusive"
          ? { ...mergeHuman.CLEARED_NEEDS_HUMAN, autoReturnCapAnnouncedAt: null }
          : {}),
        // #4327 — the new review's findings replace any still waiting to be sent.
        pendingReviewReturn: null,
        ...(existing.needsHumanReason === "review-return-failed"
          ? mergeHuman.CLEARED_NEEDS_HUMAN
          : {}),
        // Part of a Hermes dispatch's idempotency key: a human re-review at the same head
        // keeps round, rearms and head, so without a fresh entry time the second click
        // would replay the first run.
        reviewingAt: new Date(),
      },
      {
        lastReviewVerdict: existing.lastReviewVerdict,
        reviewSessionId: staleReviewSessionId,
        reviewRunId: staleReviewRunId,
        reviewIsRun,
      },
    );
    if (!updated) {
      return reply.conflict("Task's review state changed before this ran");
    }
    // Killed AFTER the CAS succeeds, not before — same ordering and race
    // reasoning as reannounceInconclusiveReviewsAfterGrace's own kill call
    // (task-reconciler.ts): a lost race against a concurrent approve/
    // reject/give-up must not leave a session killed out from under a row
    // this route no longer actually touched.
    if (staleReviewSessionId !== null) {
      void killSession(app, staleReviewSessionId).catch((err) => {
        app.log.warn(
          { err, taskId, reviewSessionId: staleReviewSessionId },
          "re-review: failed to kill the stale review session",
        );
      });
    }
    return updated;
  });

  interface GiveUpBody {
    reason?: string;
  }
  const giveUpSchema = {
    body: {
      type: "object",
      additionalProperties: false,
      properties: { reason: { type: "string" } },
    },
  };
  app.post<{ Params: { id: string }; Body: GiveUpBody }>(
    "/api/tasks/:id/give-up",
    { schema: giveUpSchema },
    async (request, reply) => {
      // #483 — the other resolver of a "reviewing" task, alongside
      // approve/reject. NOT gated on "enabled", same reasoning as reject:
      // a human decision to abandon an in-flight task, not new autonomous
      // work — and it's the escape hatch reject already is, just landing
      // on "failed" instead of "in_progress" when the answer is "give up
      // entirely" rather than "try again."
      const taskId = Number(request.params.id);
      if (!Number.isInteger(taskId)) return reply.badRequest("Invalid task id");
      const existing = getLocalTaskOr404(taskId);
      if (!existing) return reply.notFound();
      // Same direct-status check as reject, not canTransition(...,
      // "failed") — that table entry is also satisfied by several other
      // source statuses, which would let this pass for a task never in
      // review.
      if (existing.status !== "reviewing") {
        return reply.conflict(`Cannot give up on a task in status "${existing.status}"`);
      }
      const updated = updateTask(
        app,
        taskId,
        {
          status: "failed",
          failureReason: request.body.reason ?? "given up during review",
          completedAt: new Date(),
          pendingReviewReturn: null,
          ...(existing.needsHumanReason === "review-return-failed" ||
          existing.needsHumanReason === "off-branch" ||
          CI_PARKS.has(existing.needsHumanReason!)
            ? mergeHuman.CLEARED_NEEDS_HUMAN
            : {}),
        },
        { whenStatus: "reviewing" },
      );
      if (!updated) return reply.conflict("Task was no longer in reviewing by the time this ran");
      recordTaskTransition(app, {
        taskId,
        projectId: updated.projectId,
        from: "reviewing",
        to: "failed",
        via: "give-up",
      });
      const project = getProjectOr404(updated.projectId);
      if (project) {
        // Deliberately NOT awaited — same request-path latency reasoning
        // as approve/reject's own sync calls above.
        void syncTaskTransition(app, updated, project, "failed");
        // Leaves "reviewing" for a terminal state — cleanupTaskWorktree's
        // own doc comment already describes exactly this case (its other,
        // and previously only, call site is approve).
        cleanupTaskWorktree(app, updated, project);
        // Same reasoning as approveTask's own call — a task leaving
        // "reviewing" for good must not leave its worker/review sessions
        // running with nothing left to do.
        cleanupTaskSessions(app, updated);
        // A draft PR may already be open (task-promote.ts's
        // openDraftPRForTask, best-effort at "-> reviewing") — give-up is
        // the only route that resolves "reviewing" -> "failed" (a
        // budget/session-death failure never reaches "reviewing" in the
        // first place, so it never has one to close). Also not awaited,
        // same fire-and-forget posture as the sync call above.
        void closeDraftPRForTask(app, updated, project);
      }
      return updated;
    },
  );
}
