import { parkOffBranch, reattachBeforeRound } from "./task-off-branch.js";
import { freshBudget } from "./task-budget.js";
import { claimHostStep, hostUpdatingReason, isHostHeld, withHostSteps } from "./host-holds.js";
import { isSweepRemovingTaskWorktree } from "./task-worktree-busy.js";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, sessions, tasks } from "../db/schema.js";
// createSessionRecord/withLiveStatus are pure business logic, filed under
// services/ (session-lifecycle.ts/session-live-info.ts) precisely so a
// service can reuse them directly rather than reaching into routes/ — see
// those files' own doc comments for the createSessionRecord/killSession and
// buildLiveInfo/withLiveInfo/withLiveStatus split.
import {
  describePreparing,
  startMaterialize,
  takeFailedMaterialize,
} from "./checkout-materialize.js";
import { createSessionRecord, killSession } from "./session-lifecycle.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import {
  resolveSessionHostId,
  resolveTaskWorkerHost,
  taskWorkerSessionName,
  withLiveStatus,
} from "./session-live-info.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import {
  effectivePlacementRequirement,
  serializePlacementRequirement,
} from "./task-placement-resolve.js";
import { decideRetryHost } from "./task-retry-host.js";
import { holdRetry } from "./task-retry-hold.js";
import { getHostRow } from "./host-registry.js";
import { failQueuedTask, sendBackEditedProposal } from "./task-queue-fail.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { holdQueuedForFeatureBuild } from "./task-feature-hold.js";
import { createStartedOverlapGate, recordQueuedOverlapHold } from "./task-file-overlap.js";

// Re-exported: task-dispatch.ts (the give-up) and task-retry.ts (the
// no-branch refusal) call it through task-claim.ts's own surface.
import {
  resolveBackend,
  resolveSessionsDirWithFallback,
  type SessionBackend,
} from "./session-backend.js";
import { HostRequestError } from "./remote-host-client.js";
import { removeCheckoutIfClean } from "./checkout-removal.js";
import { ensureRemoteHostProtocols } from "./host-agents.js";
import { getStoredSettings } from "./settings.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { recordTaskTransition } from "./task-state.js";
import { countSlots } from "./task-slot-usage.js";
import { projectSlotRefusal } from "./task-project-slots.js";
import { isSlotWaitDetail, PROJECT_SLOT_WAIT_DETAIL } from "../shared/constants.js";
import {
  resolveAgentCommand,
  resolveReviewAgentCommand,
  commandSupportsSeed,
  resolveSeedDelivered,
} from "./task-agent-resolve.js";
import { resolveWorkerSpawnModels } from "./task-model-resolve.js";
import { commandAgentBin } from "./hook-adapters/index.js";
import { codexTrustHold } from "./task-codex-trust-hold.js";
import { runwayQuotaHold } from "./task-runway-hold.js";
import { parkResumeSeed } from "./task-rate-limit-park.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { buildWorkerPrompt, taskCommitTitlePath } from "./task-prompt.js";
import { buildFeatureWorkerPrompt } from "./task-feature-context.js";
import { resolveWorkerDelegation } from "./task-delegation.js";
import { resolveTaskIssueContextSafe } from "./task-issue-context.js";
import { resolveRoundStartHeadSha } from "./task-reconciler-auto-return.js";
import { deriveWorktreePath } from "./git-worktree.js";
import { ensureTaskWorktree } from "./task-worktree-repair.js";

import { capDetail, TASK_LAUNCH_NEEDS, type DispatchHooks } from "./task-claim-types.js";
import { holdForWorkerSlot, hostSlotRefusal, workerSlotWaitDetail } from "./task-worker-slots.js";
import { overloadedHost } from "./host-overload.js";
import { NO_LOST_CONNECTION } from "./task-connection-lost.js";
import { isSameCommit } from "./task-unchanged-round.js";

export type RetryTaskOutcome =
  | { ok: true; session: Awaited<ReturnType<typeof withLiveStatus>>; seedDelivered: boolean }
  | {
      ok: false;
      reason:
        | "not-found"
        | "not-queued"
        | "cap"
        // Issue #4016 — the retry's host is at its per-host worker limit; the
        // retry stays `claimed` with a capacity wait and starts once a slot frees.
        | "host-cap"
        // Issue #4332 — another dispatch is still creating a worktree there.
        | "host-busy"
        // Issue #4351 — the retry's host is being updated: a capacity wait.
        | "host-updating"
        | "project-cap"
        | "no-worktree"
        | "remote-not-supported"
        | "worktree-failed"
        | "spawn-failed"
        // Issue #3194 — the retry is waiting for its original host (the
        // preserved branch lives there and is not on origin). The task stays
        // `claimed` and is looked at again on the next sweep; it is NOT
        // failed after 6h (the give-up does not apply to this wait).
        | "retry-waiting"
        // Issue #4567 — a task that started after this one was queued holds a
        // file it names; the retry stays `claimed` until that one is finished.
        | "file-overlap-held"
        // Issue #3194 — a RE-PLACED retry whose checkout could not be prepared
        // on the replacement host (the clone failed). This is the ONE
        // failure here that does NOT fail the row: the retry stays `claimed`
        // and the next sweep tries the clone again — so the 6-hour give-up is
        // what ends it (the branch is on origin, so failing the task frees
        // something). It is its own reason, not "worktree-failed", because
        // that one comes from the RESUME and always fails the row.
        | "checkout-failed"
        // Issue #3341 — local Codex `/hooks` trust is pending; the retry
        // stays `claimed` until the user approves Mullion's hooks in codex.
        | "codex-trust-held"
        // Issue #4020 — the agent's Runway quota ran out after the retry was
        // queued; the retry stays `claimed` until the quarantine lifts.
        | "quota-held"
        // #4619 — a part of a running feature build.
        | "feature-held";
      detail?: string;
      /** Only set for "cap", "host-cap" and "project-cap" — mirrors claimTask's own shape. */
      limit?: number;
      /** Only set for "host-cap" — the host that is full. */
      hostId?: string;
    };

/**
 * #483 — retries a `failed` task by resuming on its preserved
 * `mullion/task-<id>-<slug>` branch (git-worktree.ts's `resumeTaskWorktree`)
 * rather than starting over from `baseRef`. Every task that ever reaches
 * "failed" got there from "claimed"/"in_progress" (session-reconciler.ts's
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
 * Goes straight from "failed" to "claimed", not through "ready" —
 * task-state.ts's table only allows `failed → ready`/`backlog`, but this
 * function IS the resolution of "then immediately re-claim it," the same
 * way `claimTask` itself resolves `ready → claimed` as one action rather
 * than requiring two round trips. A local-only reservation helper, not a
 * new table edge, since nothing else needs `failed → claimed` directly.
 *
 * Always human-initiated (there's no autonomous retry sweep), so unlike
 * `claimTask`'s `auto`/manual split, this never refuses on an unseedable
 * agent — a person clicked Retry and can paste the prompt in themselves,
 * same posture as a manual claim.
 *
 * #484 — resuming a remote-hosted task's preserved branch now proxies
 * through `SessionBackend.resumeTaskWorktree` the same way every other
 * worktree-lifecycle op on that interface already does; `remote-not-
 * supported` in `RetryTaskOutcome`'s union survives only as the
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
): Promise<RetryTaskOutcome> {
  // #2220 — the sweep is removing this task's old worktree.
  if (isSweepRemovingTaskWorktree(taskId)) return { ok: false, reason: "not-queued" };
  return withHostSteps(() => retryOnHost(app, taskId, hooks));
}

async function retryOnHost(
  app: FastifyInstance,
  taskId: number,
  hooks: DispatchHooks,
): Promise<RetryTaskOutcome> {
  const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (!task) return { ok: false, reason: "not-found" };
  // Only a queued retry (enqueueRetry in task-retry.ts) is resumed here; a
  // fresh claim goes through dispatchClaimedTask.
  if (task.status !== "claimed" || !task.resumeQueued || task.sessionId !== null) {
    return { ok: false, reason: "not-queued" };
  }

  const [project] = app.db.select().from(projects).where(eq(projects.id, task.projectId)).all();
  if (!project) return { ok: false, reason: "not-found" };

  // Checked on this read: it is the one the prompt is built from.
  if (proposalBlocksRun(task)) return sendBackEditedProposal(app, task);

  // #4619 — a sub-issue added to a feature build after it was queued.
  const featureHeld = holdQueuedForFeatureBuild(app, task);
  if (featureHeld !== null) return { ok: false, reason: "feature-held", detail: featureHeld };

  // enqueueRetry already revalidated the agent/model choice and persisted it
  // on the row, so the queued retry runs with whatever survived.
  const modelOverride = task.modelOverride ?? null;
  const smallModelOverride = task.smallModelOverride ?? null;

  const command = resolveAgentCommand(app, {
    taskAgent: task.agent,
    issueBody: task.body,
    projectDefaultAgent: project.defaultAgent,
  });

  // Issue #4020 — before host decision, checkout materialization and slot
  // reservation: a queued retry whose agent's Runway quota ran out after it
  // was queued waits without taking a concurrency slot or failing.
  const quotaHeld = runwayQuotaHold(app, task, project, command);
  if (quotaHeld) return quotaHeld;

  // #4567 — before any host, checkout or slot work, like a fresh claim's check.
  const fileOverlap = hooks.fileOverlap ?? createStartedOverlapGate(app);
  const holdForOverlap = (detail: string): RetryTaskOutcome => {
    recordQueuedOverlapHold(app, task, detail);
    return { ok: false, reason: "file-overlap-held", detail };
  };
  const overlapped = await fileOverlap.check(task);
  if (overlapped !== null) return holdForOverlap(overlapped);
  recordQueuedOverlapHold(app, task, null);

  const seedCapable = commandSupportsSeed(command);

  // Issue #2240 — the worker's CLI AND the reviewer's must both be on the host
  // the task lands on (the reviewer reads the worker's worktree) — the same
  // requirement a fresh claim places with.
  const reviewCommand = resolveReviewAgentCommand(app, {
    taskReviewAgent: task.reviewAgent,
    issueBody: task.body,
    projectDefaultReviewAgent: project.defaultReviewAgent,
  });
  const requiredAgent = [command, reviewCommand]
    .map((c) => (c === null ? null : commandAgentBin(c)))
    .filter((bin, i, all): bin is string => bin !== null && all.indexOf(bin) === i);

  // Issue #1954 — the task's `Platform:` / `Host:` / `Capability:`
  // requirement. A requirement is a HARD one on every path (the issue's
  // review focus): a retry never lands on a host that does not satisfy it.
  const requirement = effectivePlacementRequirement(task);
  const requirementJson = serializePlacementRequirement(requirement);

  // Issue #1724 — the host the task's worker ran on, which is where its
  // preserved branch lives.
  const originalHostId = resolveTaskWorkerHost(app, task, { hostId: project.hostId });

  // Issue #4351 — the preserved branch is on a host being updated: wait for
  // it rather than move elsewhere.
  if (isHostHeld(originalHostId)) return holdForUpdate(originalHostId);

  function holdForUpdate(hostId: string): RetryTaskOutcome {
    const detail = hostUpdatingReason(getHostRow(app, hostId)?.name || hostId);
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
    // task stays `claimed` with the reason on it, and the next sweep looks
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
  if (!claimHostStep(workerHostId, `retrying task #${task.issueNumber ?? task.id}`)) {
    return holdForUpdate(workerHostId);
  }
  // Issue #4348 — like a full host: the retry waits for it, and is not moved.
  const overload = overloadedHost(app, workerHostId);
  if (overload) {
    const detail = workerSlotWaitDetail([overload.name], [overload.detail]);
    holdForWorkerSlot(app, task, detail, {
      placementRequirement: requirementJson,
      retryHostId: null,
      retryStrandedOnHost: false,
    });
    return { ok: false, reason: "host-cap", hostId: workerHostId, detail };
  }
  // The project root ON THE WORKER'S HOST. Null when the project is not
  // mapped there — and then there is no directory to resume the worktree in,
  // which is a failure rather than something to paper over with the
  // project's own path (that path does not exist on this host).
  const workerCwd = projectCwdOnHost(project, workerHostId, parseHostCwds(project.hostCwds));
  if (workerCwd === null) {
    app.log.warn(
      { taskId: task.id, hostId: workerHostId },
      "task retry: the worker's host has no path for this project — the worktree cannot be resumed there",
    );
  }

  // Lazy checkout materialization (issue #3194): a replacement host that has
  // no checkout of the project yet gets one cloned in the background; the
  // claim is held while that runs and the next sweep continues. Same shape
  // as the fresh-claim path above.
  if (decision.kind === "replace" && decision.placement.needsCheckout === true) {
    const failedJob = takeFailedMaterialize(project.id, workerHostId);
    if (failedJob !== null) {
      const detail = `could not prepare a checkout on ${workerHostId}: ${failedJob.detail ?? "the clone failed"}`;
      const written = app.db
        .update(tasks)
        .set({
          failureReason: detail,
          // Issue #3194 — the failure clock SURVIVES the attempt, exactly like
          // the fresh-claim path's own `failingSince ?? new Date()` above: a
          // fresh `new Date()` here would restart the 6-hour bound on every
          // sweep, and a host that cannot clone would be asked to clone again
          // for six hours without the retry ever being given up on.
          dispatchFailingSince: task.dispatchFailingSince ?? new Date(),
          dispatchHeld: false,
          // The retry is being RE-PLACED, not waiting for its original host:
          // the branch is on origin (that is the only reason it may leave the
          // original host at all), so nothing is stranded there. The markers
          // of an original-host wait are cleared with it — a stale one would
          // keep offering "Start fresh" on a task that is not waiting for a
          // host, and would keep the give-up exemption this wait must not
          // have (failing it frees something: the branch is on origin).
          retryHostId: null,
          retryStrandedOnHost: false,
        })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "claimed")))
        .run();
      app.log.warn({ taskId, hostId: workerHostId }, `task retry: ${detail}`);
      if (written.changes === 0) {
        // The row left the queue while the clone was failing (cancelled,
        // deleted, or dispatched by someone else): there is nothing left to
        // wait for, and the sweep must not keep a backoff for it.
        return { ok: false, reason: "not-queued" };
      }
      // The row stays `claimed` and the next sweep tries the clone again, so
      // this is a WAIT, not a failure — the sweep gives up on it after 6h
      // (task-dispatch.ts), like every other placement wait.
      return { ok: false, reason: "checkout-failed", detail };
    }
    startMaterialize(app, project.id, workerHostId);
    // This wait is NOT about the original host — the branch is on origin, so
    // nothing is stranded there and failing the task would free something.
    // No wait host is recorded, which keeps "Start fresh" off a task that is
    // not waiting for its original host, and keeps the 6-hour give-up in
    // force for this wait (the issue's scope: the exemption covers the
    // original-host wait only).
    holdRetry(app, task, project, {
      detail: describePreparing(workerHostId),
      waitHostId: null,
      strandedOnHost: false,
      requirementJson,
    });
    return { ok: false, reason: "retry-waiting", detail: describePreparing(workerHostId) };
  }

  const trustHeld = codexTrustHold(app, task, project, command, workerHostId);
  if (trustHeld) return trustHeld;

  // Same atomic reservation shape as dispatchClaimedTask: the cap check and
  // the claimed -> in_progress flip succeed or fail together. The budget clock
  // (claimedAt) starts HERE, at dispatch, so time spent queued behind a full
  // cap is not charged against the retry's budget.
  const taskMasterConfig = resolveTaskMasterConfig(app);
  const maxConcurrent = taskMasterConfig.maxConcurrent;
  const reserve = () =>
    app.db.transaction((tx) => {
      const [current] = tx.select().from(tasks).where(eq(tasks.id, taskId)).all();
      if (!current || current.status !== "claimed" || !current.resumeQueued) {
        return { reserved: false as const };
      }
      // Defensive: enqueueRetry resets a branchless task to ready instead of
      // queuing it, so a queued branchless row was written by something else.
      if (!current.branchName) return { reserved: false as const, noBranch: true as const };
      // Host reads were awaited since the check above.
      if (proposalBlocksRun(current)) return { reserved: false as const, edited: true as const };
      if (countSlots(tx).total >= maxConcurrent) {
        return { reserved: false as const, capped: true as const };
      }
      // Asked again with the slot: another task may have started meanwhile.
      const overlap = fileOverlap.peek(current);
      if (overlap !== null) return { reserved: false as const, overlap: { reason: overlap } };
      // Issue #4016 — the per-host gate, after the global one; see
      // dispatchClaimedTask's reservation.
      const projectFull = projectSlotRefusal(tx, current.projectId);
      if (projectFull !== null) return { reserved: false as const, projectFull };
      const hostFull = hostSlotRefusal(tx, workerHostId);
      if (hostFull !== null) return { reserved: false as const, hostFull };
      if (hooks.isHostBusy?.(workerHostId)) {
        return { reserved: false as const, hostBusy: true as const };
      }
      tx.update(tasks)
        .set({
          status: "in_progress",
          claimedAt: new Date(),
          featureWorkerIdle: false,
          ...freshBudget(),
          ...NO_LOST_CONNECTION,
          startedAt: new Date(),
          workerHostId,
          ...(isSlotWaitDetail(current.failureReason)
            ? { failureReason: null, dispatchHeld: false, dispatchFailingSince: null }
            : {}),
          resumeQueued: false,
          dispatchReservation: "retry",
          // Issue #3194 — the retry owns a host from here on; the waiting
          // markers are dropped with the reservation.
          retryHostId: null,
          retryStrandedOnHost: false,
        })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "claimed")))
        .run();
      return { reserved: true as const, branchName: current.branchName, task: current };
    });
  let reservation = reserve();
  // A task started whose files are not read yet: read them and ask again.
  while ("overlap" in reservation && reservation.overlap?.reason === undefined) {
    // The row as it is now: an edited issue may name other files.
    const [current] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    await fileOverlap.check(current ?? task);
    reservation = reserve();
  }

  if (!reservation.reserved) {
    if ("edited" in reservation) return sendBackEditedProposal(app, task);
    if ("overlap" in reservation && reservation.overlap?.reason !== undefined) {
      return holdForOverlap(reservation.overlap.reason);
    }
    if ("capped" in reservation && reservation.capped) {
      return { ok: false, reason: "cap", limit: maxConcurrent, detail: capDetail(maxConcurrent) };
    }
    if ("projectFull" in reservation && reservation.projectFull) {
      const { limit } = reservation.projectFull;
      holdForWorkerSlot(app, task, PROJECT_SLOT_WAIT_DETAIL, {
        placementRequirement: requirementJson,
        // No longer waiting on the original host, so drop its Start fresh offer.
        retryHostId: null,
        retryStrandedOnHost: false,
      });
      return { ok: false, reason: "project-cap", limit, detail: PROJECT_SLOT_WAIT_DETAIL };
    }
    if ("hostFull" in reservation && reservation.hostFull) {
      const { hostId, limit } = reservation.hostFull;
      const detail = workerSlotWaitDetail([getHostRow(app, hostId)?.name || hostId]);
      holdForWorkerSlot(app, task, detail, { placementRequirement: requirementJson });
      return { ok: false, reason: "host-cap", hostId, limit, detail };
    }
    if ("noBranch" in reservation && reservation.noBranch) {
      failQueuedTask(app, taskId, {
        detail: "Task has no recorded branch to resume — nothing to retry",
        via: "dispatch-give-up",
        hostId: null,
      });
      return {
        ok: false,
        reason: "no-worktree",
        detail: "Task has no recorded branch to resume — nothing to retry",
      };
    }
    if ("hostBusy" in reservation) return { ok: false, reason: "host-busy" };
    // Lost a race with another dispatch of this same task.
    return { ok: false, reason: "not-queued" };
  }
  hooks.onReserved?.(workerHostId);
  const branchName = reservation.branchName;
  // #3809 — a park resume replays its interrupted round; see parkResumeSeed.
  const { resumeSeed, roundResume } = parkResumeSeed(app, command, decision, reservation.task);
  // Only a replayed seed is still that round; a plain retry takes no round model.
  const roundReason = resumeSeed === null ? null : reservation.task.resumeRoundReason;
  recordTaskTransition(app, {
    taskId,
    projectId: project.id,
    from: "claimed",
    to: "in_progress",
    via: "retry-dispatch",
    // Issue #3194 — a re-placed retry records the move, so the activity feed
    // says which host owns the task now (and which one it came from).
    context: {
      hostId: workerHostId,
      ...(decision.kind === "replace" ? { movedFrom: originalHostId, movedTo: workerHostId } : {}),
    },
  });

  // Mirrors claimTask's own release() — puts the reservation back rather
  // than leaving a "claimed" row with nothing spawned behind it. Releases
  // to "failed", not "ready": a retry that couldn't even resume the
  // worktree is still the same failed task, safely retryable again.
  //
  // Deliberately does NOT null seedDelivered, unlike claimTask's release()
  // — this retry attempt's own commit block is the only place that would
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
    const updated = app.db
      .update(tasks)
      .set({
        status: "failed",
        dispatchReservation: null,
        failureReason: reason,
        failureDiagnostics: null,
        // Issue #3194 — the retry is not waiting for a host any more.
        retryHostId: null,
        retryStrandedOnHost: false,
      })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, "in_progress"), isNull(tasks.sessionId)))
      .run();
    // #488 — previously unlogged: retry's own rollback back to "failed" had
    // no signal of any kind before.
    if (updated.changes > 0) {
      recordTaskTransition(app, {
        taskId,
        projectId: project.id,
        from: "in_progress",
        to: "failed",
        via: "retry-release",
        context: { reason },
      });
    }
  }

  // #3807 — the head this spell starts from. enqueueRetry leaves
  // lastAutoReturnReason and the previous spell's roundStartHeadSha in
  // place (a failed fix-up is still a seeded round). A rate-limited turn
  // with no new commit would then compare the worktree to that older
  // commit, look ahead, and be handed to review. Reject snapshots the
  // baseline in its own status write; a retry cannot, because the
  // reservation is a sync transaction and the checkout this spell runs in
  // does not exist until resume lands. A clean failure removes the
  // previous checkout, so a read before resume falls back to
  // lastReviewedHeadSha — stale when the failed spell committed past the
  // reviewed head. The snapshot is taken once resume has landed and before
  // the session is spawned: the worker can commit the moment the session
  // is live, and a read after that folds that commit into the baseline.
  // It is read on workerHostId (the host the checkout was just resumed on).
  // The new session does not exist yet, and a re-placed retry's previous
  // worker session names the host the branch was abandoned on.
  async function spellStartHead(worktreePath: string): Promise<string | null> {
    // supplied null: an unreadable worktree records "unknown", not
    // lastReviewedHeadSha. That column is the head the last review covered;
    // the failed spell may have committed past it, and writing it would
    // make an empty retry look ahead. Null fails open (a seeded round with
    // no recorded head is not compared to baseSha).
    return resolveRoundStartHeadSha(
      app,
      { ...task, sessionId: null, worktreePath },
      null,
      workerHostId,
    );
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
      await release("the worker's host has no path for this project");
      return { ok: false, reason: "worktree-failed" };
    }
    const backend = resolveBackend(app, workerHostId);
    // #4523 — a kept worktree on a detached HEAD is not adopted below, and one
    // that cannot go back on the branch holds the retry for a human. A retry
    // moved to another host has no kept worktree there.
    if (decision.kind !== "replace") {
      const { note } = await reattachBeforeRound(app, { ...reservation.task, branchName });
      if (note !== null) {
        await release(note);
        parkOffBranch(app, task, note);
        return { ok: false, reason: "worktree-failed", detail: note };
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
      await release(detail);
      return { ok: false, reason: "worktree-failed", detail };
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
      await release(
        fromOrigin
          ? "could not resume the branch from origin — it may no longer be there, this host may hold commits origin does not, or it already has a checkout of it"
          : "could not resume the preserved branch — it may no longer exist or is checked out elsewhere",
      );
      return {
        ok: false,
        reason: "worktree-failed",
        detail: fromOrigin
          ? `Could not check out ${branchName} from origin — it may no longer be there, this host may hold commits origin does not, or it already has a checkout of it`
          : `Could not check out ${branchName} into a fresh worktree — it may no longer exist, or is already checked out elsewhere`,
      };
    }

    // #3807 — the checkout exists from this moment; the worker does not.
    // Snapshot before createSessionRecord so a commit the worker makes
    // before a post-spawn git-status RPC returns is not folded into the
    // baseline. Both patches below write this same value.
    const roundStartHeadSha = await spellStartHead(worktree.path);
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

    // No `worktree:` intent here (unlike claimTask's createSessionRecord
    // call) — the worktree above already exists on disk; `cwd` is used
    // directly rather than asking createSessionRecord to create a new one.
    // `initialPrompt`, not stashSeed — same reasoning as claimTask's own
    // doc comment: additionalContext never submits a turn, and a retry
    // spawning an unattended agent is exactly the unattended case that bit.
    // Same preamble as a fresh claim, plus a retry note — the branch
    // already carries the earlier attempt's commits, and without saying so
    // a retry looks like a fresh start on a mysteriously non-empty tree.
    // #939/#1016 — same resolve-once, fail-open context as claimTask's own
    // spawn above.
    // #3809 — a park resume replays the interrupted round's own seed; the
    // retry prompt (and its issue context) is built only without one.
    const issueContext =
      resumeSeed === null ? await resolveTaskIssueContextSafe(app, task, project) : undefined;
    const { path: promptPath, reused } = worktree;
    const buildPrompt = async () => {
      const promptOptions = {
        task: {
          ...task,
          comments: issueContext?.comments,
          parent: issueContext?.parent,
          siblings: issueContext?.siblings,
        },
        branchName,
        worktreePath: promptPath,
        budgetMinutes: taskMasterConfig.budgetMinutes,
        mode: "retry" as const,
        hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
        reusedWorktree: reused === true,
        agentCommand: command,
        delegation: resolveWorkerDelegation(app, command, task),
        issueLabel: app.config.MULLION_TASK_LABEL,
        // #778 — resolved against the OWNING host's own sessionsDir; see
        // task-reconciler.ts's spawnReviewAgentNow for the full rationale.
        commitTitlePath: project.conventionalCommitTitles
          ? taskCommitTitlePath(
              await resolveSessionsDirWithFallback(app, backend, {
                taskId: task.id,
                // Issue #1724 — the retry runs on the host that holds the
                // task's worktree, so that is the host whose sessions dir
                // the commit title path belongs to.
                hostId: workerHostId,
              }),
              task.id,
            )
          : undefined,
      };
      return task.featureMode
        ? buildFeatureWorkerPrompt(app, project, {
            ...promptOptions,
            budgetHours: taskMasterConfig.featureBudgetHours,
          })
        : buildWorkerPrompt(promptOptions);
    };
    const prompt = resumeSeed ?? (await buildPrompt());
    // Issue #2491 — the same resolution as the claim spawn, so a model picked
    // after the failure reaches the retried worker (and `tasks.model` records
    // what this attempt ran with).
    const { model, smallModel } = resolveWorkerSpawnModels(
      app,
      command,
      { modelOverride, smallModelOverride, body: task.body, featureMode: task.featureMode },
      roundReason,
    );
    const result = await createSessionRecord(app, {
      projectId: project.id,
      command,
      cwd: worktree.path,
      model,
      smallModel,
      initialPrompt: seedCapable ? prompt : undefined,
      skipPermissions: taskMasterConfig.skipPermissions,
      // #9 — see the claim spawn's own comment (above, in this same file).
      name: taskWorkerSessionName(task.id),
      nameLocked: true,
      // Same "this is an unattended Task Master worker" marker as
      // dispatchClaimedTask's claim spawn above — see that block's own
      // comment for why a retry worker needs the brainstorming / writing-
      // plans / finishing-a-development-branch denials too (an opencode
      // worker respawned mid-task can hit the same failure mode).
      taskId: task.id,
      roundReason: roundReason ?? "retry",
      // Issue #1724 — the retry reuses the task's EXISTING worktree
      // (`cwd: worktree.path`), which lives on the host the worker was
      // placed on. So the retry JOINS that host rather than being placed
      // again: a session cannot run in a directory that is not on its
      // machine.
      unattended: true,
      hostId: workerHostId,
      placementReason:
        decision.kind === "replace"
          ? `task #${task.id} retry re-placed onto ${workerHostId} (its original host ${originalHostId} is offline; the branch is on origin)`
          : `task #${task.id} retry joins its worker's host ${workerHostId} (the worktree lives there)`,
    });
    if (!result.ok) {
      const reason =
        result.reason === "outcome-unknown"
          ? (result.detail ?? "session spawn outcome unknown")
          : "session spawn failed";
      // #2621 — same adoption as dispatchClaimedTask: the retry's spawn may
      // have landed in the task's worktree, so point the task at the kept
      // row instead of releasing it into a second respawn.
      const kept =
        result.reason === "outcome-unknown" && result.sessionId !== undefined
          ? app.db.select().from(sessions).where(eq(sessions.id, result.sessionId)).get()
          : undefined;
      if (kept !== undefined) {
        const keptPatch: Partial<typeof tasks.$inferInsert> = {
          status: "in_progress",
          startedAt: new Date(),
          sessionId: kept.id,
          dispatchReservation: null,
          worktreePath: kept.cwd,
          agentCommand: command,
          model: model ?? null,
          smallModel: smallModel ?? null,
          seedDelivered: false,
          failureReason: reason,
          dispatchFailingSince: null,
          completedAt: null,
          // Issue #1038 — same stale-announcement clears as the success patch.
          autoReturnCapAnnouncedAt: null,
          ...CLEARED_NEEDS_HUMAN,
          pendingReviewReturn: null,
          // #3809 — a park resume keeps the round's approval and marker.
          ...roundResume,
          // #3807 — same baseline as the success patch below. An adopted
          // spawn is still this spell's start.
          roundStartHeadSha,
          roundOwesCommit,
          workerLastMessage: null,
        };
        const adopted = app.db
          .update(tasks)
          .set(keptPatch)
          .where(
            and(eq(tasks.id, taskId), eq(tasks.status, "in_progress"), isNull(tasks.sessionId)),
          )
          .run();
        committed = true;
        if (adopted.changes === 0) {
          // The task moved on while the retry's spawn was in flight: nothing
          // points at the kept row, so reap it.
          app.log.warn(
            { taskId, sessionId: kept.id },
            "task retry: task changed while its worker was spawning — killing the orphaned session",
          );
          await killSession(app, kept.id);
          return { ok: false, reason: "spawn-failed", detail: reason };
        }
        return { ok: false, reason: "spawn-failed", detail: reason };
      }
      await release(reason, worktree);
      return { ok: false, reason: "spawn-failed", detail: reason };
    }

    // Issue #1724 — the retry runs on the worker host (it resumes the
    // task's worktree, which lives there), so that is the host whose
    // version skew matters here.
    const seedDelivered = resolveSeedDelivered(
      seedCapable,
      workerHostId,
      result.initialPromptApplied,
    );

    // The row is already `in_progress` (reserved above, which is what holds the
    // concurrency slot); this commits the session it now has. roundStartHeadSha
    // was snapshotted above, once the checkout existed and before this spawn —
    // not in the reservation, where the checkout did not exist yet.
    const patch: Partial<typeof tasks.$inferInsert> = {
      status: "in_progress",
      startedAt: new Date(),
      sessionId: result.row.id,
      dispatchReservation: null,
      worktreePath: result.row.cwd,
      agentCommand: command,
      model: model ?? null,
      smallModel: smallModel ?? null,
      seedDelivered,
      roundStartHeadSha,
      roundOwesCommit,
      workerLastMessage: null,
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
    };
    app.db.update(tasks).set(patch).where(eq(tasks.id, taskId)).run();
    committed = true;

    // Fire-and-forget, same reasoning as claimTask's own sync call.
    void syncTaskTransition(
      app,
      {
        ...task,
        status: "in_progress",
        sessionId: result.row.id,
        worktreePath: result.row.cwd,
        agentCommand: command,
        failureReason: null,
        failureDiagnostics: null,
        completedAt: null,
      },
      project,
      "in_progress",
    );

    const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
    // Issue #1722 / roadmap 8.8 — the SESSION's host: the row exists now,
    // and the live status has to come from the host this session actually
    // runs on (a placement policy may have put it somewhere other than the
    // task's project).
    const session = await withLiveStatus(
      app,
      result.row,
      idleThresholdMs,
      resolveSessionHostId(app, result.row),
    );
    return { ok: true, session, seedDelivered };
  } catch (err) {
    if (committed) throw err;
    await release(
      err instanceof Error ? err.message : "unexpected error during retry",
      worktree ?? undefined,
    );
    app.log.error({ err, taskId }, "task retry: unexpected error, reservation released");
    return {
      ok: false,
      reason: "spawn-failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
