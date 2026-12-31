import { parkOffBranch, reattachBeforeRound } from "./task-off-branch.js";
import { hostUpdatingReason, isHostHeld, withHostSteps } from "./host-holds.js";
import { isSweepRemovingTaskWorktree } from "./task-worktree-busy.js";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { startMaterialize } from "./checkout-materialize.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { decideRetryHost } from "./task-retry-host.js";
import { holdRetry } from "./task-retry-hold.js";
import { failQueuedTask } from "./task-queue-fail.js";

import { resolveBackend, type SessionBackend } from "./session-backend.js";
import { HostRequestError } from "./remote-host-client.js";
import { removeCheckoutIfClean } from "./checkout-removal.js";
import { ensureRemoteHostProtocols } from "./host-agents.js";
import { getStoredSettings } from "./settings.js";
import { parkResumeSeed } from "./task-rate-limit-park.js";
import { resolveRoundStartHeadSha } from "./task-reconciler-auto-return.js";
import { deriveWorktreePath } from "./git-worktree.js";
import { ensureTaskWorktree } from "./task-worktree-repair.js";

import {
  TASK_LAUNCH_NEEDS,
  type DispatchHooks,
  type DispatchTaskOutcome,
} from "./task-claim-types.js";
import { holdForWorkerSlot } from "./task-worker-slots.js";
import {
  hostLabel,
  hostWait,
  isInStartQueue,
  launchNeeds,
  startCheck,
} from "./task-start-check.js";
import { createOverlapGate } from "./task-file-overlap.js";
import { sendBackEditedProposal } from "./task-queue-fail.js";
import { countSlots } from "./task-slot-usage.js";
import { isSameCommit } from "./task-unchanged-round.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import {
  readyHost,
  recordCheckoutFailure,
  releaseStart,
  startFailed,
  reserveStart,
  startPrompt,
  startWorkerSession,
} from "./task-claim-steps.js";

/**
 * #483 — retries a `failed` task by resuming on its preserved
 * `mullion/task-<id>-<slug>` branch (git-worktree.ts's `resumeTaskWorktree`)
 * rather than starting over from `baseRef`. Every task that ever reaches
 * "failed" got there from "in_progress" (session-reconciler.ts's
 * session-died hook, or task-reconciler.ts's budget force-fail) — both
 * paths only run once a worktree/branch already exist, and neither nulls
 * `worktreePath`/`branchName` on the failing write, so `task.branchName` is
 * reliably present here. `removeWorktreeIfClean` (the `→ failed` cleanup
 * itself) removes only the worktree directory, never the branch — see that
 * function's own doc comment — which is exactly what makes resuming
 * possible. A dirty worktree is the exception: `removeWorktreeIfClean` leaves
 * it on disk with the branch checked out, so `resumeTaskWorktree` adopts that
 * checkout as it stands (`reused`) instead of colliding with it.
 *
 * Always human-initiated (there's no autonomous retry sweep), so unlike
 * `claimTask`'s `auto`/manual split, this never refuses on an unseedable
 * agent — a person clicked Retry and can paste the prompt in themselves,
 * same posture as a manual claim.
 *
 * #484 — resuming a remote-hosted task's preserved branch now proxies
 * through `SessionBackend.resumeTaskWorktree` the same way every other
 * worktree-lifecycle op on that interface already does; `remote-not-
 * supported` in `DispatchTaskOutcome`'s union survives only as the
 * version-skew case (an agent build predating this proxy route).
 *
 * #2292 — a task copy that a project merge SUPERSEDED is refused outright
 * ("superseded"). Another task owns the issue now, so resuming this copy's
 * preserved branch would start a second worker for work already in flight.
 * The marker is `tasks.supersededAt` (see task-supersede.ts and db/schema.ts's
 * own doc comment); unlike `archivedAt`, it survives Unarchive, so unhiding
 * the row does not re-arm the duplicate. This is the retry-side twin of
 * #2291's claim-side refusal (an archived task is never claimed).
 */
export async function dispatchQueuedRetry(
  app: FastifyInstance,
  taskId: number,
  hooks: DispatchHooks = {},
): Promise<DispatchTaskOutcome> {
  // #2220 — the sweep is removing this task's old worktree.
  if (isSweepRemovingTaskWorktree(taskId)) return { ok: false, reason: "not-queued" };
  return withHostSteps(() => retryOnHost(app, taskId, hooks));
}

/** The retry is not waiting for its original host (any more): drops the "Start fresh" offer. */
const NOT_WAITING = { retryHostId: null, retryStrandedOnHost: false };

async function retryOnHost(
  app: FastifyInstance,
  taskId: number,
  hooks: DispatchHooks,
): Promise<DispatchTaskOutcome> {
  const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (!task) return { ok: false, reason: "not-found" };
  // Only a queued retry (enqueueRetry in task-retry.ts) is resumed here; a
  // fresh claim goes through dispatchClaimedTask.
  if (!task.resumeQueued || task.sessionId !== null) {
    return { ok: false, reason: "not-queued" };
  }

  const [project] = app.db.select().from(projects).where(eq(projects.id, task.projectId)).all();
  if (!project) return { ok: false, reason: "not-found" };
  if (!isInStartQueue(app, task, project)) return { ok: false, reason: "not-queued" };

  const gate = hooks.fileOverlap ?? createOverlapGate(app);
  // #4567 — before any host, checkout or slot work, like a fresh claim's check.
  const check = await startCheck(app, task, project, { overlap: gate, blockers: hooks.blockers });
  if (!check.ok) {
    const { wait } = check;
    if (wait.record === "edited") return sendBackEditedProposal(app, task);
    return wait.outcome;
  }
  const { command, switched } = check;
  // Another provider than the one that ran it: no seed of its round is replayed.
  const moved =
    getStoredSettings(app.db).taskMaster.providerFallback &&
    task.agentCommand !== null &&
    command !== task.agentCommand;
  const { requiredAgent, requirement, requirementJson } = launchNeeds(app, task, project, command);

  // Issue #1724 — the host the task's worker ran on, which is where its
  // preserved branch lives.
  const originalHostId = resolveTaskWorkerHost(app, task, { hostId: project.hostId });

  // Issue #4351 — the preserved branch is on a host being updated: wait for
  // it rather than move elsewhere.
  if (isHostHeld(originalHostId)) return holdForUpdate(originalHostId);

  function holdForUpdate(hostId: string): DispatchTaskOutcome {
    const detail = hostUpdatingReason(hostLabel(app, hostId));
    holdForWorkerSlot(app, task, detail);
    return { ok: false, reason: "host-updating", detail };
  }

  // Issue #2596 — read any unread host protocol (bounded) before placement,
  // exactly as the fresh-claim path does.
  await ensureRemoteHostProtocols(app, { target: requirement });

  // Issue #3194 — WHERE this retry runs: the original host when it can take
  // it, otherwise another eligible host (only when the branch is confirmed to
  // be on origin), otherwise the task waits for its original host.
  const decision = await decideRetryHost(app, {
    task,
    project,
    requirement,
    requiredAgent,
    originalHostId,
    // Issue #4016 — a replacement host with a free worker slot is preferred;
    // when every one is full, decideRetryHost falls back to a full one and the
    // reservation below holds the retry there as a capacity wait.
    launchNeeds: TASK_LAUNCH_NEEDS,
  });

  if (decision.kind === "wait") {
    // The preserved branch lives on the original host, and it is not on
    // origin, so the retry cannot start anywhere else — and failing the task
    // would free nothing (the branch is still there, with its commits). The
    // task stays `ready` with the reason on it, and the next sweep looks
    // again. The 6h give-up does NOT apply here (task-dispatch.ts's
    // giveUpIfOverdue skips a waiting retry) — see the issue's scope.
    //
    // TWO facts, TWO columns (issue #3194, review round 2):
    //
    //   - `retryHostId` names the host the retry WAITS FOR. It is set for
    //     EVERY original-host wait, whatever the origin state — that is what
    //     offers "Start fresh", the operator's only escape from a wait that
    //     never ends. A wait whose origin state could not be confirmed (a
    //     local-only repository, a project with no GitHub token) is exactly
    //     the one that needs it: without it the task waited forever with no
    //     way out.
    //   - `retryStrandedOnHost` says the branch is CONFIRMED to be only on
    //     that host (GitHub's 404). THAT is what exempts the wait from the
    //     6-hour give-up — failing the task would free nothing, because the
    //     commits stay there. A wait whose branch is safely on origin (or
    //     whose origin state could not be confirmed) is an ordinary
    //     placement wait and keeps the give-up.
    holdRetry(app, task, project, {
      detail: decision.detail,
      waitHostId: decision.hostId,
      strandedOnHost: decision.strandedOnHost,
      requirementJson,
    });
    return { ok: false, reason: "retry-waiting", detail: decision.detail };
  }

  // The host the retry runs on: the original one, or the replacement host it
  // was re-placed onto (the branch is on origin there, so it is checked out
  // from origin).
  const workerHostId = decision.hostId;
  // Issue #4348 — an overloaded host: the retry waits for it, and is not moved.
  // A full one is the reservation's to say.
  const busy = hostWait(app, workerHostId, countSlots(app.db));
  if (busy?.reason === "host-updating") return holdForUpdate(workerHostId);
  if (busy !== null && busy.limit === undefined) {
    holdForWorkerSlot(app, task, busy.detail!, {
      placementRequirement: requirementJson,
      ...NOT_WAITING,
    });
    return busy;
  }
  const start = { task, project, command, hostId: workerHostId };
  const ready = readyHost(app, {
    ...start,
    // Only a replacement host can be one with no checkout of the project yet.
    needsCheckout: decision.kind === "replace" && decision.placement.needsCheckout === true,
    step: `retrying task #${task.issueNumber ?? task.id}`,
  });
  if (ready.kind === "updating") return holdForUpdate(workerHostId);
  // Issue #3194 — the checkout being prepared on a replacement host.
  if (ready.kind === "checkout-failed") {
    const { detail } = ready;
    const recorded = recordCheckoutFailure(app, task, detail, {
      // Issue #3194 — the failure clock SURVIVES the attempt, like a first
      // start's: a fresh `new Date()` here would restart the 6-hour bound on
      // every sweep.
      dispatchFailingSince: task.dispatchFailingSince ?? new Date(),
      // The retry is being RE-PLACED, not waiting for its original host: the
      // branch is on origin, so nothing is stranded there. A stale marker would
      // keep offering "Start fresh" and keep the give-up exemption this wait
      // must not have.
      ...NOT_WAITING,
    });
    app.log.warn({ taskId, hostId: workerHostId }, `task retry: ${detail}`);
    if (recorded === 0) {
      // The row left the queue while the clone was failing (cancelled,
      // deleted, or dispatched by someone else): there is nothing left to
      // wait for, and the sweep must not keep a backoff for it.
      return { ok: false, reason: "not-queued" };
    }
    // The row stays `ready` and the next sweep tries the clone again, so
    // this is a WAIT, not a failure — the sweep gives up on it after 6h
    // (task-dispatch.ts), like every other placement wait.
    return { ok: false, reason: "checkout-failed", detail };
  }
  if (ready.kind === "preparing") {
    startMaterialize(app, project.id, workerHostId);
    // This wait is NOT about the original host — the branch is on origin, so
    // nothing is stranded there and failing the task would free something.
    // No wait host is recorded, which keeps "Start fresh" off a task that is
    // not waiting for its original host, and keeps the 6-hour give-up in
    // force for this wait (the issue's scope: the exemption covers the
    // original-host wait only).
    holdRetry(app, task, project, {
      detail: ready.detail,
      waitHostId: null,
      strandedOnHost: false,
      requirementJson,
    });
    return { ok: false, reason: "retry-waiting", detail: ready.detail };
  }
  if (ready.kind === "codex-trust") return ready.outcome;
  // The project root ON THE WORKER'S HOST. Null when the project is not
  // mapped there — and then there is no directory to resume the worktree in,
  // which is a failure rather than something to paper over with the
  // project's own path (that path does not exist on this host).
  const workerCwd = ready.cwd;
  if (workerCwd === null) {
    app.log.warn(
      { taskId: task.id, hostId: workerHostId },
      "task retry: the worker's host has no path for this project — the worktree cannot be resumed there",
    );
  }

  const noBranch = "Task has no recorded branch to resume — nothing to retry";
  const reservation = await reserveStart(app, {
    task,
    project,
    hostId: workerHostId,
    command,
    hooks,
    fileOverlap: gate,
    dispatchReservation: "retry",
    // Issue #3194 — a re-placed retry records the move, so the activity feed
    // says which host owns the task now (and which one it came from).
    context: {
      hostId: workerHostId,
      ...(decision.kind === "replace" ? { movedFrom: originalHostId, movedTo: workerHostId } : {}),
    },
    eligible: (current) => {
      if (!current.resumeQueued) return { ok: false, reason: "not-queued" };
      // Defensive: enqueueRetry resets a branchless task to ready instead of
      // queuing it, so a queued branchless row was written by something else.
      return current.branchName ? null : { ok: false, reason: "no-worktree", detail: noBranch };
    },
    fields: {
      resumeQueued: false,
      // Issue #3194 — the retry owns a host from here on; the waiting markers
      // are dropped with the reservation, and so is any wait text or hold.
      ...NOT_WAITING,
      failureReason: null,
      dispatchHeld: false,
      dispatchFailingSince: null,
    },
  });
  if (!reservation.reserved) {
    const { outcome } = reservation;
    if (outcome.reason === "project-cap") {
      holdForWorkerSlot(app, task, outcome.detail!, {
        placementRequirement: requirementJson,
        ...NOT_WAITING,
      });
    } else if (outcome.reason === "host-cap") {
      holdForWorkerSlot(app, task, outcome.detail!, { placementRequirement: requirementJson });
    } else if (outcome.reason === "no-worktree") {
      failQueuedTask(app, taskId, { detail: noBranch, via: "dispatch-give-up", hostId: null });
    }
    return outcome;
  }
  const branchName = reservation.task.branchName!;
  // #3809 — a park resume replays its interrupted round; see parkResumeSeed.
  const { resumeSeed, roundResume } = parkResumeSeed(app, command, decision, {
    ...reservation.task,
    ...(moved ? { resumeSeedPrompt: null } : {}),
  });
  // Only a replayed seed is still that round; a plain retry takes no round model.
  const roundReason = resumeSeed === null ? null : reservation.task.resumeRoundReason;
  // A change of provider keeps the round's tier.
  const tierRound =
    moved && reservation.task.resumeSeedPrompt ? reservation.task.resumeRoundReason : roundReason;

  // Mirrors claimTask's own release() — puts the reservation back rather
  // than leaving an "in_progress" row with nothing spawned behind it. Releases
  // to "failed", not "ready": a retry that couldn't even resume the
  // worktree is still the same failed task, safely retryable again.
  //
  // Deliberately does NOT null seedDelivered, unlike claimTask's release()
  // — the commit in startWorkerSession is the only place that would
  // ever overwrite it, so a rolled-back attempt leaves the field exactly as
  // it was: the LAST REAL spawn's actual delivery status (from the original
  // claim, or an earlier successful retry), which is still accurate — this
  // attempt never got far enough to produce a new one.
  //
  // #483/Hermes review: also removes a just-resumed worktree, when one
  // exists — unlike claimTask (which only ever creates a NEW worktree that
  // clearOrphanedTaskWorktree can find and clear on a later attempt),
  // retry's resumeTaskWorktree checks out the task's PRESERVED branch. A
  // release that left that checkout in place would permanently occupy the
  // deterministic path: the next retry's resumeTaskWorktree/`git worktree
  // add <path> <branch>` fails because the path already exists and the
  // branch is already checked out there, worktree-failed forever until a
  // human intervenes — recreating exactly the dead end this feature
  // removes. Best-effort and clean-check-gated (removeWorktreeIfClean,
  // never `--force`): the checkout is fresh with no agent having run yet,
  // so it's expected to be clean; if it somehow isn't, this leaves it in
  // place rather than destroying anything, same posture as every other
  // caller of removeWorktreeIfClean.
  // Issue #1722 / roadmap 8.8 — as in the worker path above: the
  // worktree cleanup below is PROJECT-scoped (the task's worktree), and
  // the spawn host is the placement decision #1724 owns.
  async function release(reason: string, worktreeToClean?: { path: string }): Promise<void> {
    if (worktreeToClean && workerCwd !== null) {
      await removeCheckoutIfClean(app, {
        projectId: task.projectId,
        hostId: workerHostId,
        worktreePath: worktreeToClean.path,
        parentCwd: workerCwd,
      }).catch((err: unknown) => {
        app.log.warn(
          { err, taskId, worktreePath: worktreeToClean.path },
          "task retry: failed to clean up the resumed worktree after a later failure",
        );
      });
    }
    // Issue #3194 — the retry is not waiting for a host any more.
    releaseStart(app, task, reason, "failed", NOT_WAITING);
  }
  /** Gives the slot back after a failure ahead of the spawn. */
  async function worktreeFailed(reason: string, detail = reason): Promise<DispatchTaskOutcome> {
    await release(reason);
    return { ok: false, reason: "worktree-failed", detail };
  }

  // Issue #1724 — the task's worktree was cut on the host its WORKER was
  // placed on, which is not necessarily the project's own host. So the
  // retry resumes it THERE, from the project root as it is there — the
  // repo-level git operations stay on the project's host (that is where the
  // repository lives), but the checkout this session works in has to be on
  // the machine the session runs on.
  //
  // Issue #3194 — `workerHostId`/`workerCwd` are decided ABOVE (the retry's
  // host decision), not re-derived here: a re-placed retry resumes on the
  // host it was moved to, and the branch is checked out FROM ORIGIN there
  // (it was confirmed to be on origin — that is the only reason a retry may
  // leave its original host).

  let committed = false;
  // Hoisted out of the try block (rather than a `const` declared inside
  // it) so the catch block below can also clean it up if anything between a
  // successful resume and the DB commit throws.
  let worktree: Awaited<ReturnType<SessionBackend["resumeTaskWorktree"]>> = null;
  try {
    // #484 — an old agent build (predating this proxy route) surfaces as a
    // 404 HostRequestError, distinguished here from every other resume
    // failure (branch missing/checked out elsewhere, or the host being
    // unreachable) so a version-skew gap reads as "not supported yet, ok
    // to retry once upgraded," not a generic worktree-failed. Independent
    // review, PR #590 — HostRequestError covers ANY 4xx (a genuine
    // resolveWithinRoots 400, not just a missing route), so this checks
    // `statusCode === 404` specifically rather than the class alone; any
    // other HostRequestError falls through to the generic catch below.
    if (workerCwd === null) {
      // The worker's host has no path for this project, so there is no
      // directory to resume the worktree in. Retrying against a path that
      // does not exist there would fail as a missing branch, which says
      // nothing about the real cause; say the real cause instead.
      return await worktreeFailed("the worker's host has no path for this project");
    }
    const backend = resolveBackend(app, workerHostId);
    // #4523 — a kept worktree on a detached HEAD is not adopted below, and one
    // that cannot go back on the branch holds the retry for a human. A retry
    // moved to another host has no kept worktree there.
    if (decision.kind !== "replace") {
      const { note } = await reattachBeforeRound(app, { ...reservation.task, branchName });
      if (note !== null) {
        const refused = await worktreeFailed(note);
        parkOffBranch(app, task, note);
        return refused;
      }
    }
    // #4379 — nothing is adopted unchecked. A broken folder is repaired here,
    // one repair per task at a time, and a host that cannot say starts nothing.
    const retryPath = deriveWorktreePath(workerCwd, branchName);
    const ensured = await ensureTaskWorktree(app, reservation.task, project, "task retry", {
      worktreePath: retryPath,
      hostId: workerHostId,
      fromOrigin: decision.kind === "replace",
    });
    if (ensured.outcome !== "ready") {
      const detail =
        ensured.outcome === "failed"
          ? ensured.note
          : `The task's worktree ${retryPath} could not be checked (${ensured.detail}), retry again`;
      return await worktreeFailed(detail);
    }
    if (ensured.repaired) worktree = { path: retryPath, branch: branchName };
    try {
      // Issue #3194 — a re-placed retry checks the branch out FROM ORIGIN:
      // the branch lives on the ORIGINAL host, so this host has never seen it.
      // The original host's own resume never fetches (its branch is local),
      // so that path keeps the plain two-argument call.
      // A from-origin resume may rebase this host's commits (#4378: unsigned).
      worktree ??=
        decision.kind === "replace"
          ? await backend.resumeTaskWorktree(workerCwd, branchName, {
              fromOrigin: true,
              unsigned: !getStoredSettings(app.db).taskMaster.signCommits,
            })
          : await backend.resumeTaskWorktree(workerCwd, branchName);
    } catch (err) {
      if (err instanceof HostRequestError && err.statusCode === 404) {
        await release("this host's agent build doesn't support retrying a remote-hosted task yet");
        return {
          ok: false,
          reason: "remote-not-supported",
          detail:
            "This host's agent build doesn't support retrying a remote-hosted task yet — update it and retry",
        };
      }
      throw err;
    }
    if (!worktree) {
      // Issue #3194 — a re-placed retry resumes from ORIGIN, and the host
      // refuses when it cannot. There are THREE ways it refuses, and the
      // operator needs all three: the branch is no longer on origin, this
      // host's own ref has commits origin does not (git refuses the
      // non-fast-forward), or this host already has a checkout of the branch
      // (git refuses to move a checked-out branch). The last one is the
      // only thing here a human can clear, but the first two are what a
      // host that ran this task earlier looks like — so all three are named.
      const fromOrigin = decision.kind === "replace";
      return await worktreeFailed(
        fromOrigin
          ? "could not resume the branch from origin — it may no longer be there, this host may hold commits origin does not, or it already has a checkout of it"
          : "could not resume the preserved branch — it may no longer exist or is checked out elsewhere",
        fromOrigin
          ? `Could not check out ${branchName} from origin — it may no longer be there, this host may hold commits origin does not, or it already has a checkout of it`
          : `Could not check out ${branchName} into a fresh worktree — it may no longer exist, or is already checked out elsewhere`,
      );
    }

    // #3807 — the head this spell starts from. enqueueRetry leaves
    // lastAutoReturnReason and the previous spell's roundStartHeadSha in place
    // (a failed fix-up is still a seeded round). A rate-limited turn with no new
    // commit would then compare the worktree to that older commit, look ahead,
    // and be handed to review. Reject snapshots the baseline in its own status
    // write; a retry cannot, because the reservation is a sync transaction and
    // the checkout this spell runs in does not exist until resume lands. A
    // clean failure removes the previous checkout, so a read before resume
    // falls back to lastReviewedHeadSha — stale when the failed spell committed
    // past the reviewed head. The snapshot is taken once resume has landed and
    // before the session is spawned: the worker can commit the moment the
    // session is live, and a read after that folds that commit into the
    // baseline. It is read on workerHostId (the host the checkout was just
    // resumed on): the new session does not exist yet, and a re-placed retry's
    // previous worker session names the host the branch was abandoned on.
    // Supplied null: an unreadable worktree records "unknown", not
    // lastReviewedHeadSha. That column is the head the last review covered; the
    // failed spell may have committed past it, and writing it would make an
    // empty retry look ahead. Null fails open (a seeded round with no recorded
    // head is not compared to baseSha).
    const roundStartHeadSha = await resolveRoundStartHeadSha(
      app,
      { ...task, sessionId: null, worktreePath: worktree.path },
      null,
      workerHostId,
    );
    // A park resume carries its round on, unless that round has committed
    // since it started. A human Retry is a spell of its own.
    // The two starts can differ in length (a full sha or the status's short
    // one), so they are compared as commits.
    const roundOwesCommit =
      resumeSeed !== null &&
      task.roundOwesCommit &&
      roundStartHeadSha !== null &&
      task.roundStartHeadSha !== null &&
      isSameCommit(roundStartHeadSha, task.roundStartHeadSha);

    // No `worktree:` intent (unlike a first start) — the worktree above already
    // exists on disk, so `cwd` is used directly. The preamble is a fresh
    // claim's plus a retry note: the branch already carries the earlier
    // attempt's commits, and without saying so a retry looks like a fresh start
    // on a mysteriously non-empty tree.
    // #3809 — a park resume replays the interrupted round's own seed; the
    // retry prompt (and its issue context) is built only without one.
    const prompt =
      resumeSeed ??
      (await startPrompt(app, {
        ...start,
        branchName,
        worktreePath: worktree.path,
        mode: "retry",
        reusedWorktree: worktree.reused === true,
      }));
    const resumed = worktree;
    return await startWorkerSession(app, {
      ...start,
      // Issue #1724 — the retry reuses the task's EXISTING worktree, which
      // lives on the host the worker was placed on. So the retry JOINS that
      // host rather than being placed again: a session cannot run in a
      // directory that is not on its machine.
      where: { cwd: resumed.path },
      prompt,
      roundReason: roundReason ?? "retry",
      modelRound: tierRound,
      switched,
      placementReason:
        decision.kind === "replace"
          ? `task #${task.id} retry re-placed onto ${workerHostId} (its original host ${originalHostId} is offline; the branch is on origin)`
          : `task #${task.id} retry joins its worker's host ${workerHostId} (the worktree lives there)`,
      unknownPrefix: "",
      fields: {
        status: "in_progress",
        startedAt: new Date(),
        completedAt: null,
        failureDiagnostics: null,
        // Issue #1038 — a give-up on a capped, announced "reviewing" task
        // lands on "failed" without clearing this (give-up's own write only
        // touches status/failureReason/completedAt), so a retry from there is
        // the one path that can otherwise carry a stale announcement into a
        // fresh in_progress run.
        autoReturnCapAnnouncedAt: null,
        ...CLEARED_NEEDS_HUMAN,
        pendingReviewReturn: null,
        // #3809 — a park resume keeps the interrupted round's carried approval
        // (and its marker, for a second park); a retry clears both.
        ...roundResume,
        // #3807 — snapshotted above, once the checkout existed and before the
        // spawn; an adopted spawn is still this spell's start.
        roundStartHeadSha,
        roundOwesCommit,
        workerLastMessage: null,
      },
      release: (reason) => release(reason, resumed),
      onCommitted: () => (committed = true),
      log: "task retry",
    });
  } catch (err) {
    if (committed) throw err;
    const failed = startFailed(app, taskId, err, "task retry");
    await release(failed.detail, worktree ?? undefined);
    return failed;
  }
}
