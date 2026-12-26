// The in_progress -> reviewing handoff (issue #3284). Pulled out of
// task-reconciler.ts's worker sweep. Called only after the rate-limit
// grace decision has already captured lastRateLimitAt and parked (or
// declined to). Every former `continue` in this branch is a `return`:
// the sweep has nothing left to do for this task afterwards.

import { freshBudget } from "./task-budget.js";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects, type sessions } from "../db/schema.js";
import { killSession } from "./session-lifecycle.js";
import type { SessionBackend } from "./session-backend.js";
import type { SessionInfo } from "./pty-manager.js";
import type { SessionStatus } from "./session-status.js";
import { holdForBaseConflict } from "./task-base-conflict.js";
import { gateFailOrNudge } from "./task-gate-failure.js";
import { stopHermesRunQuietly } from "./hermes-task-review.js";
import { computeTaskDiffStat, syncTaskTransition } from "./task-github-sync.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { isApprovingVerdict, parseCommitTitle } from "./task-prompt.js";
import {
  CLEARED_REVIEW_RUN,
  hasIngestedCurrentReview,
  hasReviewHandle,
} from "./task-review-handle.js";
import { rereviewRequestKey } from "./task-review-signals.js";
import { reattachBeforeRound } from "./task-off-branch.js";
import { reseedTaskIfSessionExited } from "./task-reseed.js";
import { parkOffBranch } from "./task-off-branch.js";
import { isHostTransientError } from "./remote-host-errors.js";
import { recordTaskTransition } from "./task-state.js";
import {
  MAX_RAPID_SUGGESTION_EXITS,
  RAPID_EXIT_BACKOFF_MS,
  sessionEndedAt,
  workerExitedRapidly,
} from "./worker-rapid-exit.js";
import { turnEndedOnApiError } from "./session-status.js";
import { decideUnchangedRound, workerLastMessage } from "./task-unchanged-round.js";
import { NO_LOST_CONNECTION } from "./task-connection-lost.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

type ReviewingGate =
  | { ok: true; needsHumanReason?: "dirty-worktree" }
  | { ok: false; failureReason: string }
  | { ok: false; held: true };

export async function handoffInProgressWorker(args: {
  app: FastifyInstance;
  task: TaskRow;
  session: typeof sessions.$inferSelect;
  project: ProjectRow;
  backend: SessionBackend;
  info: SessionInfo;
  hostId: string;
  now: Date;
  shellTail: boolean;
  derivedStatus: SessionStatus;
  checkReviewingGate: (
    app: FastifyInstance,
    task: TaskRow,
    project: ProjectRow,
    info: SessionInfo | null,
    hostId: string,
  ) => Promise<ReviewingGate>;
  openDraftPr: (app: FastifyInstance, task: TaskRow, project: ProjectRow) => Promise<unknown>;
}): Promise<void> {
  const {
    app,
    task,
    session,
    project,
    backend,
    info,
    hostId,
    now,
    shellTail,
    derivedStatus,
    checkReviewingGate,
    openDraftPr,
  } = args;

  // #4523 — before the gate reads HEAD and before anything is pushed. A
  // refusal goes to reviewing for a human, with no gate, push or review.
  const offBranch = (await reattachBeforeRound(app, task)).note;
  const gate: ReviewingGate =
    offBranch !== null ? { ok: true } : await checkReviewingGate(app, task, project, info, hostId);
  if (!gate.ok) {
    // #3553 — nudged, or waiting on a nudge already sent. Stay put.
    if ("held" in gate) return;
    // Shell tail + no commits: mid-work behind a long job (pocket #1264); keep
    // waiting, nudging past SHELL_TAIL_NUDGE_MS so a stuck wait loop can be
    // killed while the budget deadline stays the backstop.
    await gateFailOrNudge(
      app,
      task,
      session,
      project,
      backend,
      gate.failureReason,
      now,
      info,
      shellTail,
      derivedStatus,
    );
    return;
  }
  // #4352 — a conflict round whose head conflicts again goes back to the live
  // worker. Not for a dirty tree, which already goes to a human.
  if (
    offBranch === null &&
    !gate.needsHumanReason &&
    (await holdForBaseConflict(app, task, info, hostId, derivedStatus, now))
  ) {
    return;
  }
  // #761 — read BEFORE the transition write below so the same write that
  // flips this task to "reviewing" also carries its title, and
  // task-promote.ts's createOrRecoverPR (called via openDraftPr just below)
  // sees it on its very first PR create. #778 — routed through SessionBackend
  // so a remote-hosted task's worker's title file is actually reachable.
  // Absent, unreadable, or malformed all fall back identically: `prTitle`
  // stays `null`, and task-promote.ts falls back to the raw task title.
  let prTitle: string | null = null;
  if (project.conventionalCommitTitles) {
    try {
      const content = await backend.readTaskCommitTitle(task.id);
      prTitle = content === null ? null : parseCommitTitle(content);
      if (content !== null && prTitle === null) {
        app.log.warn(
          { taskId: task.id },
          "task reconcile: worker's PR title file didn't parse as a Conventional Commits title — falling back to the raw task title",
        );
      }
    } catch (err) {
      app.log.warn(
        { err, taskId: task.id },
        "task reconcile: failed to read the worker's PR title file — falling back to the raw task title",
      );
    }
  }
  // A suggestions round (an APPROVED review's leftover nits) comes back here
  // with its approval carried: the review keeps its session pointer, so
  // nothing respawns, and the auto-approve gate sees the same ingested
  // verdict it already trusted. The worker can ask for a real review instead
  // by writing the re-review request file; an unreadable one is read as "no
  // request" — small nit fixes are exactly what the approval was granted for.
  // An escape-hatch re-review spends a round like any other review fix-up.
  let rereviewRequested = false;
  let carryApproval =
    offBranch === null &&
    task.approvalCarriedAt !== null &&
    hasReviewHandle(task) &&
    task.lastReviewVerdictAt !== null &&
    isApprovingVerdict(task.lastReviewVerdict);
  if (carryApproval) {
    try {
      const request = await backend.readTaskRereviewRequest(
        task.id,
        rereviewRequestKey(task.lastReviewVerdictAt!),
      );
      if (request !== null) {
        carryApproval = false;
        rereviewRequested = true;
        app.log.info(
          { taskId: task.id, reason: request },
          "task reconcile: suggestions-round worker asked for a re-review — not carrying the approval",
        );
      }
    } catch (err) {
      // A host that is merely unreachable or busy right now may well hold a
      // request the worker wrote: wait a tick rather than skip a review it
      // asked for. Anything else (a peer build with no such route, a 5xx)
      // will not heal by waiting, so carry.
      if (isHostTransientError(err)) {
        app.log.warn(
          { err, taskId: task.id },
          "task reconcile: host unreachable or busy reading the worker's re-review request — retrying next tick",
        );
        return;
      }
      app.log.warn(
        { err, taskId: task.id },
        "task reconcile: failed to read the worker's re-review request — carrying the approval",
      );
    }
  }
  // A suggestions round whose worker's agent died at once (a quota error
  // exits in seconds and reads as "done") applied nothing, so it must not
  // complete the round: wait out a backoff and re-seed once; a second rapid
  // exit hands the task to a human with the approval still carried.
  let rapidExitNeedsHuman = false;
  if (carryApproval && task.lastAutoReturnReason === "suggestions") {
    if (task.rapidExitRetryAfter !== null) {
      if (now.getTime() < task.rapidExitRetryAfter.getTime()) return;
      if (task.suggestionsSeedPrompt !== null) {
        const reseeded = await reseedTaskIfSessionExited(
          app,
          task,
          project,
          task.suggestionsSeedPrompt,
          "task suggestions round (rapid-exit re-seed)",
          {
            force: true,
            roundReason: "suggestions",
            onFailure: ({ offBranch }) => {
              if (offBranch !== undefined) parkOffBranch(app, task, offBranch);
            },
          },
        );
        app.db
          .update(tasks)
          .set(
            reseeded
              ? {
                  claimedAt: new Date(),
                  ...freshBudget(),
                  rapidExitRetryAfter: null,
                  ...NO_LOST_CONNECTION,
                }
              : { rapidExitRetryAfter: new Date(now.getTime() + RAPID_EXIT_BACKOFF_MS) },
          )
          .where(eq(tasks.id, task.id))
          .run();
        return;
      }
    } else if (
      await workerExitedRapidly(app, task, project, {
        sessionId: session.id,
        spawnedAt: task.claimedAt,
        // The rate-limit-grace admission (neither finished, shell tail nor
        // api_error) is excluded on purpose: it only falls through here when
        // the worker has commits past base, i.e. it made progress, and it
        // carries no end-of-session signal. Judging it rapid would discard
        // that work.
        endedAt:
          derivedStatus === "finished" || shellTail || turnEndedOnApiError(derivedStatus)
            ? sessionEndedAt(info)
            : null,
        headAtSpawn: task.lastReviewedHeadSha,
      })
    ) {
      const exits = task.suggestionsRapidExits + 1;
      if (exits < MAX_RAPID_SUGGESTION_EXITS && task.suggestionsSeedPrompt !== null) {
        app.db
          .update(tasks)
          .set({
            suggestionsRapidExits: exits,
            rapidExitRetryAfter: new Date(now.getTime() + RAPID_EXIT_BACKOFF_MS),
          })
          .where(eq(tasks.id, task.id))
          .run();
        return;
      }
      rapidExitNeedsHuman = true;
    }
  }
  // A verdict or "Send back" round that added no commit waits for a person.
  const unchanged = offBranch === null ? await decideUnchangedRound(app, task, hostId) : null;
  // Its last verdict stays. A review still in flight is superseded as usual.
  const keepReview = carryApproval || (unchanged !== null && hasIngestedCurrentReview(task));
  const updated = app.db
    .update(tasks)
    .set({
      status: "reviewing",
      reviewingAt: now,
      ...(rereviewRequested ? { autoReturnRounds: task.autoReturnRounds + 1 } : {}),
      ...(keepReview
        ? {}
        : {
            reviewSessionId: null,
            reviewSeedDelivered: null,
            reviewSpawnClaimedAt: null,
            // An external reviewer's run (#2369) is cleared whole, marker
            // included: unlike a session id, a run has no fresh number to
            // make the old marker stop matching.
            ...CLEARED_REVIEW_RUN,
            approvalCarriedAt: null,
            // A fresh review round earns its own automatic inconclusive-rearm
            // attempt, same reasoning as autoReturnCapAnnouncedAt's reset.
            inconclusiveReviewRearmCount: 0,
          }),
      // A fresh review is about to spawn off this write (processPendingReviewSpawns
      // has no cap check, by design), so any prior announcement is stale the
      // instant this lands.
      autoReturnCapAnnouncedAt: null,
      ...CLEARED_NEEDS_HUMAN,
      // The round is over either way: its stored seed prompt must not outlive
      // it and be replayed into an unrelated round.
      suggestionsSeedPrompt: null,
      // #3809 — same for the park-resume marker of every round reason.
      resumeSeedPrompt: null,
      // The backoff stamp is shared with the rebase consumer: a round that
      // ends must not leave it to delay a later auto-rebase.
      rapidExitRetryAfter: null,
      // …nor the auto-rebase's rate-limit marker beside it.
      rateLimitMessage: null,
      // Both rapid exits of a suggestions round: the nits were never applied.
      // The approval stays carried; "no-progress" is the nearest visible reason.
      ...(rapidExitNeedsHuman
        ? {
            autoReturnCapAnnouncedAt: new Date(),
            needsHumanReason: "no-progress" as const,
            suggestionsRapidExits: task.suggestionsRapidExits + 1,
          }
        : {}),
      // #4626 — a worker round ran, so the next verdict judges it as usual.
      humanPushRearmed: false,
      // The flag outlives the round only while it holds the task.
      roundOwesCommit: unchanged !== null,
      workerLastMessage: unchanged !== null ? workerLastMessage(info) : null,
      ...(unchanged !== null
        ? { needsHumanReason: unchanged, autoReturnCapAnnouncedAt: now, approvalCarriedAt: null }
        : {}),
      // #3553 — wins over the rapid-exit reason: the uncommitted files are
      // what a human has to deal with.
      ...(gate.needsHumanReason ? { needsHumanReason: gate.needsHumanReason } : {}),
      // #4523 — wins over both: nothing of this round can be delivered.
      ...(offBranch !== null
        ? { needsHumanReason: "off-branch" as const, ciHoldNote: offBranch }
        : {}),
      // #761 — `?? task.prTitle`, not a bare overwrite: a later round that
      // doesn't rewrite the title file must not erase an earlier round's
      // good title.
      prTitle: prTitle ?? task.prTitle,
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "in_progress")))
    .run();
  if (updated.changes > 0) {
    // The write above just nulled reviewSessionId — on a reject-and-re-review
    // cycle, `task.reviewSessionId` (captured before that write, still the
    // OLD value in memory) is the now-unreachable prior round's review
    // session. Kill it here. Best-effort, fire-and-forget — deliberately NOT
    // awaited, unlike failReviewingGate's own kill call: this one sits in
    // the MIDDLE of the "-> reviewing" transition, with recordTaskTransition
    // and syncTaskTransition still to come. A kill failure must not block
    // either of those.
    if (task.reviewSessionId !== null && !keepReview) {
      void killSession(app, task.reviewSessionId).catch((err) => {
        app.log.warn(
          { err, taskId: task.id, reviewSessionId: task.reviewSessionId },
          "task reconcile: failed to kill the superseded review session",
        );
      });
    }
    // A Hermes review run is superseded the same way (the write above nulled
    // its columns unless the review was kept).
    if (!keepReview) stopHermesRunQuietly(app, task.reviewRunId);
    recordTaskTransition(app, {
      taskId: task.id,
      projectId: project.id,
      from: "in_progress",
      to: "reviewing",
      via: "reconcile",
    });
    // #761 — carries the freshly-ingested `prTitle` (the DB write above may
    // have set it; `task` itself is still the pre-transition snapshot) so
    // openDraftPr's very first PR-create call already has it.
    const transitionedTask = {
      ...task,
      status: "reviewing" as const,
      reviewingAt: now,
      prTitle: prTitle ?? task.prTitle,
    };
    await syncTaskTransition(app, transitionedTask, project, "reviewing", {
      diffStat: await computeTaskDiffStat(app, task, project),
    });
    if (offBranch === null) await openDraftPr(app, transitionedTask, project);
  }
}
