import { claimHostStep, hostUpdatingReason, withHostSteps } from "./host-holds.js";
import { CLEARED_BUDGET, freshBudget } from "./task-budget.js";
import { GitHubRateLimitError } from "./github-fetch.js";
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
import {
  resolveSessionHostId,
  taskWorkerSessionName,
  withLiveStatus,
} from "./session-live-info.js";
import {
  describeTarget,
  parseHostCwds,
  projectCwdOnHost,
  resolvePlacement,
  resolveTargetHost,
  type PlacementDecision,
} from "./placement.js";
import {
  describeRequirementSource,
  effectivePlacementRequirement,
  serializePlacementRequirement,
} from "./task-placement-resolve.js";
import { failQueuedTask, sendBackEditedProposal } from "./task-queue-fail.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { isSweepRemovingTaskWorktree } from "./task-worktree-busy.js";
import { holdQueuedForFeatureBuild } from "./task-feature-hold.js";

// Re-exported: task-dispatch.ts (the give-up) and task-retry.ts (the
// no-branch refusal) call it through task-claim.ts's own surface.
import {
  resolveBackend,
  resolveSessionsDirWithFallback,
  unknownOutcomeMessage,
} from "./session-backend.js";
import { clearOrphanedCheckout } from "./checkout-removal.js";
import { ensureRemoteHostProtocols } from "./host-agents.js";
import { getHostRow } from "./host-registry.js";
import { resolveHostBaseRef, resolveRepoRefResult } from "./host-git.js";
import {
  getConfiguredAppId,
  getToken,
  hasTransientMintFailure,
  resolveGitHubToken,
} from "./github-integration.js";
import { dependencyGate, parseBlockedBy, refreshTaskBlockers } from "./task-dependencies.js";
import { getStoredSettings } from "./settings.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { deriveTaskBranchName, deriveWorktreePath } from "./git-worktree.js";
import { abandonedBranchNames, abandonedBranchesOf } from "../shared/abandoned-branches.js";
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
import { codexTrustHold, CODEX_TRUST_HOLD_DETAIL } from "./task-codex-trust-hold.js";
import { isQuotaHoldDetail, runwayQuotaHold } from "./task-runway-hold.js";
import {
  BLOCKED_HOLD_PREFIX,
  isBlockedHoldDetail,
  UNKNOWN_BLOCKERS_DETAIL,
} from "./task-blocked-hold.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { broadcastTaskEvent } from "./task-events.js";
import { buildWorkerPrompt, taskCommitTitlePath } from "./task-prompt.js";
import { buildFeatureWorkerPrompt } from "./task-feature-context.js";
import { resolveWorkerDelegation } from "./task-delegation.js";
import { resolveTaskIssueContextSafe } from "./task-issue-context.js";

import {
  capDetail,
  TASK_LAUNCH_NEEDS,
  type DispatchHooks,
  type DispatchTaskOutcome,
} from "./task-claim-types.js";
import {
  holdForWorkerSlot,
  hostSlotRefusal,
  workerSlotWaitDetail,
  overloadWaitDetail,
} from "./task-worker-slots.js";
import { reviewCapDetail, reviewCapReached } from "./task-review-cap.js";
import { NO_LOST_CONNECTION } from "./task-connection-lost.js";
import { createStartedOverlapGate, recordQueuedOverlapHold } from "./task-file-overlap.js";

// A blocked hold re-reads GitHub at most this often; the webhook refresh and
// the watcher's display pass keep the stored blockers current in between.
const BLOCKED_HOLD_RECHECK_MS = 5 * 60 * 1000;

// #4218 — a task whose blockers could not be read waits too, and is re-checked
// at most this often. Keyed per app, so a test's app never sees another's.
const UNKNOWN_BLOCKERS_RETRY_MS = 60 * 1000;
const unknownCheckedAt = new WeakMap<FastifyInstance, Map<number, number>>();

function blockedHoldDetail(blockedBy: string | null): string {
  const blockers = parseBlockedBy(blockedBy) ?? [];
  const names = blockers.map((b) => (b.number > 0 ? `#${b.number}` : b.title));
  return `${BLOCKED_HOLD_PREFIX}${names.join(", ")} to close`;
}

/** Writes a blocker hold's text on a claimed task; no give-up clock, no slot. */
function holdForBlockers(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  projectId: number,
  detail: string,
): DispatchTaskOutcome {
  if (task.failureReason !== detail) {
    const written = app.db
      .update(tasks)
      .set({ failureReason: detail })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
      .run();
    if (written.changes > 0) {
      app.log.info({ taskId: task.id }, `task dispatch: ${detail} — holding the task`);
      broadcastTaskEvent({ taskId: task.id, projectId, kind: "dispatch", ts: Date.now() });
    }
  }
  return { ok: false, reason: "blocked-held", detail };
}

/**
 * Reads a task's blockers from GitHub. "impossible" means the project has no
 * repository or no token, so no later attempt can succeed either; "failed"
 * covers everything that may work next time.
 */
async function readBlockers(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect & { issueNumber: number },
  project: typeof projects.$inferSelect,
): Promise<"done" | "failed" | "impossible"> {
  try {
    // With no GitHub connection at all, nothing needs to be asked of the host.
    if (getConfiguredAppId(app) === null && getToken(app) === null) return "impossible";
    const repo = await resolveRepoRefResult(app, project);
    if (!repo.ok) return "failed";
    if (!repo.value) return "impossible";
    const token = await resolveGitHubToken(app, repo.value);
    if (!token) return hasTransientMintFailure(repo.value) ? "failed" : "impossible";
    await refreshTaskBlockers(app, {
      taskId: task.id,
      projectId: project.id,
      owner: repo.value.owner,
      repo: repo.value.repo,
      issueNumber: task.issueNumber,
      dependencyCount: task.dependencyCount,
      token,
    });
    return "done";
  } catch (err) {
    // The pause was logged once where it started (#4238).
    if (err instanceof GitHubRateLimitError) return "failed";
    app.log.warn({ err, taskId: task.id }, "task dispatch: blocker refresh failed");
    return "failed";
  }
}

/**
 * Issue #2364 — the dependency gate for a task that is already `claimed`.
 * Returns a "blocked-held" outcome while the issue has an open blocker, else
 * null (dispatch proceeds). Blockers that were never observed are read first;
 * while that fails the task is held too (#4218), retried once a minute, unless
 * it can never succeed (no repository or token), which dispatches with a warning.
 */
async function blockedHold(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<DispatchTaskOutcome | null> {
  let current = task;
  let gate = dependencyGate(current);
  const stale =
    current.blockedByCheckedAt === null ||
    Date.now() - current.blockedByCheckedAt.getTime() >= BLOCKED_HOLD_RECHECK_MS;
  if (gate !== "clear" && (gate === "unresolved" || stale) && current.issueNumber !== null) {
    let attempts = unknownCheckedAt.get(app);
    if (!attempts) unknownCheckedAt.set(app, (attempts = new Map()));
    const lastFailed = attempts.get(task.id);
    if (
      gate === "unresolved" &&
      lastFailed !== undefined &&
      Date.now() - lastFailed < UNKNOWN_BLOCKERS_RETRY_MS
    ) {
      return holdForBlockers(app, task, project.id, UNKNOWN_BLOCKERS_DETAIL);
    }
    const read = await readBlockers(app, { ...current, issueNumber: current.issueNumber }, project);
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    if (row) current = row;
    gate = dependencyGate(current);
    if (gate === "unresolved") {
      if (read !== "impossible") {
        attempts.set(task.id, Date.now());
        return holdForBlockers(app, task, project.id, UNKNOWN_BLOCKERS_DETAIL);
      }
      app.log.warn(
        { taskId: task.id },
        "task dispatch: blockers cannot be checked (no repository or token) — dispatching anyway",
      );
    } else {
      attempts.delete(task.id);
    }
  }
  if (gate === "blocked") {
    return holdForBlockers(app, task, project.id, blockedHoldDetail(current.blockedBy));
  }
  // Gate is clear (or can never be checked): drop a hold text left by an earlier
  // sweep. (Capacity and quota waits also start "Waiting for ", but they are not
  // this gate's to drop — task-worker-slots.ts, task-project-slots.ts,
  // task-review-cap.ts and task-runway-hold.ts own them.)
  if (task.failureReason && isBlockedHoldDetail(task.failureReason)) {
    app.db
      .update(tasks)
      .set({ failureReason: null })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "claimed")))
      .run();
    broadcastTaskEvent({
      taskId: task.id,
      projectId: project.id,
      kind: "dispatch",
      ts: Date.now(),
    });
  }
  return null;
}

/** A host's display name for a card, its id when none is known. */
function hostLabel(app: FastifyInstance, hostId: string): string {
  return getHostRow(app, hostId)?.name || hostId;
}

/**
 * Task-claim queueing (rate-limit-storm fix) — the half of the old
 * `claimTask` that actually spawns a worker: reservation (now JUST the
 * concurrency-cap check + the "claimed" -> "in_progress" flip, since
 * `enqueueTask` above already did everything else) followed by the same
 * orphan-clear/base-ref/createSessionRecord sequence that function always
 * had.
 *
 * Reservation is atomic with the concurrency-cap check (Hermes/independent
 * review posture carried into 6.2, unchanged by the split): one
 * `app.db.transaction(...)` (synchronous, better-sqlite3) counts tasks
 * `in_progress` against `MULLION_TASK_MAX_CONCURRENT`, then conditionally
 * flips this task's status — both checks succeed or fail together, so two
 * concurrent dispatch attempts (the opportunistic hook AND the periodic
 * sweep can both fire for the same free slot) can't both win it.
 *
 * The reservation commits "in_progress" BEFORE the worktree and spawn work, so
 * the row has no `sessionId` for as long as that takes. A server that stops in
 * between is recovered at the next startup (task-stranded-dispatch.ts), told
 * apart from a retry by `dispatchReservation`. `claimedAt`/`startedAt` are
 * BOTH stamped here (not `enqueueTask`'s `queuedAt`) — this is genuinely
 * "when did the CURRENT spell start," the same meaning
 * task-reconciler.ts's budget deadline and `turnFinishedSinceClaim` already
 * give `claimedAt` today; a task that queued for hours must not have that
 * time counted against its budget.
 *
 * On failure, `release()` returns the task to "claimed" (its queue
 * position), NOT "ready" — an enqueue was a real, unconditional commitment;
 * a transient dispatch failure (a dirty leftover worktree, a briefly
 * unreachable host) shouldn't cost the task its place in line. The caller
 * (task-dispatch.ts) is responsible for backing off a task that keeps
 * failing dispatch, so this doesn't retry the identical failure in a tight
 * loop — see that module's own doc comment.
 */
export async function dispatchClaimedTask(
  app: FastifyInstance,
  taskId: number,
  hooks: DispatchHooks = {},
): Promise<DispatchTaskOutcome> {
  // #2220 — the sweep is removing a leftover where the worktree goes.
  if (isSweepRemovingTaskWorktree(taskId)) return { ok: false, reason: "not-queued" };
  // Issue #4351 — the launch is one step on the host it is placed on.
  return withHostSteps(() => dispatchToHost(app, taskId, hooks));
}

async function dispatchToHost(
  app: FastifyInstance,
  taskId: number,
  hooks: DispatchHooks,
): Promise<DispatchTaskOutcome> {
  const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  // A queued retry (resumeQueued) belongs to dispatchQueuedRetry.
  if (!task || task.status !== "claimed" || task.sessionId !== null || task.resumeQueued) {
    return { ok: false, reason: "not-queued" };
  }

  const [project] = app.db.select().from(projects).where(eq(projects.id, task.projectId)).all();
  if (!project) return { ok: false, reason: "not-queued" };

  // Checked on this read: it is the one the prompt is built from.
  if (proposalBlocksRun(task)) return sendBackEditedProposal(app, task);

  // #4619 — a sub-issue added to a feature build after it was queued.
  const featureHeld = holdQueuedForFeatureBuild(app, task);
  if (featureHeld !== null) return { ok: false, reason: "feature-held", detail: featureHeld };

  // Re-resolved here, not carried from enqueue time: task.agent/reviewAgent
  // were already persisted onto the row by enqueueTask (or predate it, for
  // an unedited task), so re-reading them now picks up any edit made while
  // the task sat queued, the same way a fresh claimTask call always did.
  const command = resolveAgentCommand(app, {
    taskAgent: task.agent,
    issueBody: task.body,
    projectDefaultAgent: project.defaultAgent,
  });

  // Issue #4020 — before blocker refresh, placement and slot reservation: a
  // task whose agent's Runway quota ran out after it was queued waits without
  // taking a concurrency slot or spending the 6 h give-up clock.
  const quotaHeld = runwayQuotaHold(app, task, project, command);
  if (quotaHeld) return quotaHeld;

  // Issue #2364 — before any worktree, placement or session work.
  const held = await blockedHold(app, task, project);
  if (held) return held;

  // #4354 — after the blocker gate, so an open blocker is the reason shown.
  const fileOverlap = hooks.fileOverlap ?? createStartedOverlapGate(app);
  const holdForOverlap = (detail: string): DispatchTaskOutcome => {
    recordQueuedOverlapHold(app, task, detail);
    return { ok: false, reason: "file-overlap-held", detail };
  };
  const overlapped = await fileOverlap.check(task);
  if (overlapped !== null) return holdForOverlap(overlapped);
  recordQueuedOverlapHold(app, task, null);

  const seedCapable = commandSupportsSeed(command);

  const branchName =
    task.branchName ??
    deriveTaskBranchName(task, { avoid: abandonedBranchNames(abandonedBranchesOf(task)) });
  // The start of the current run of failed attempts (issue #1997). A local, so
  // a stale hold can be dropped below without `release()` reusing its clock.
  let failingSince = task.dispatchFailingSince;

  // The placement is decided HERE, once, because the worktree is cut on
  // the chosen host (#1724) — so the orphan check below has to ask THAT
  // host whether a previous attempt left something behind, and the
  // predicted path has to be the one under THAT host's project root.
  // Deciding it here and passing the host down also means the decision is
  // made once, not twice (the fleet's readings could change between two
  // calls, and the worktree and the session must agree on the host).
  //
  // Issue #1954 — a task can REQUIRE a platform or host (`Platform:` / `Host:`
  // in the issue body). That is the one case where "placement never blocks a
  // spawn" does not hold: a task that needs Xcode, started on the Linux
  // fallback, would just fail later. So a requirement goes through
  // `resolveTargetHost` (online, not parked, has capacity, has this project's
  // path in `hostCwds` — the same eligibility as automatic placement, then the
  // usual load scoring among the matches), works for a `pinned` project too,
  // and is REFUSED, with a recorded reason, when nothing matches. A task with
  // no requirement is decided exactly as before.
  const requirement = effectivePlacementRequirement(task);
  const requirementJson = serializePlacementRequirement(requirement);
  const placementProject = {
    hostId: project.hostId,
    placement: project.placement,
    cwd: project.cwd,
    hostCwds: project.hostCwds,
    placementConstraints: project.placementConstraints,
  };

  // Refuses the claim: fails the still-`claimed` task with the reason on the
  // row (see `failQueuedTask`). Refusing without RECORDING anything would
  // leave the task exactly where it was, so the sweep would pick it up again
  // on the next tick and the only trace would be a log line.
  function refuseClaim(
    detail: string,
    hostId: string | null,
    extra: Partial<typeof tasks.$inferInsert> = {},
  ): DispatchTaskOutcome {
    app.log.warn({ taskId, hostId, requirement }, `task dispatch: ${detail} — refusing to claim`);
    failQueuedTask(app, taskId, {
      detail,
      via: "placement-refusal",
      hostId,
      context: { requirement },
      // The requirement of THIS attempt goes on the row whichever way it
      // fails, so a stale one from an earlier attempt cannot outlive it.
      extra: { placementRequirement: requirementJson, ...extra },
    });
    // Its own reason, not "worktree-failed": the task is already `failed`, so
    // the dispatch sweep must not back it off as if a retry were pending — an
    // author who fixes `hostCwds` and moves it back to `ready` would otherwise
    // wait out a window that protects against nothing.
    return { ok: false, reason: "placement-refused", detail };
  }

  // Issue #2006 — the requirement cannot be met RIGHT NOW, but a host that
  // could meet it exists (it is offline, parked, or has no capacity reading
  // yet): keep the task `claimed` with the reason on it instead of failing it.
  // The dispatch sweep looks again every tick, so it starts once the host is
  // back; task-dispatch.ts bounds the wait. The text is stable (no times in
  // it) so an unchanged hold writes and broadcasts nothing on later ticks.
  function holdClaim(detail: string): DispatchTaskOutcome {
    if (task.failureReason !== detail || failingSince === null || !task.dispatchHeld) {
      const written = app.db
        .update(tasks)
        .set({
          failureReason: detail,
          placementRequirement: requirementJson,
          dispatchFailingSince: failingSince ?? new Date(),
          dispatchHeld: true,
        })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "claimed")))
        .run();
      // Nothing matched when something else moved the row first (the write is
      // conditional on `claimed`): then there is nothing to tell the board.
      if (written.changes > 0) {
        app.log.info({ taskId, requirement }, `task dispatch: ${detail} — holding the task`);
        broadcastTaskEvent({
          taskId,
          projectId: project.id,
          kind: "dispatch",
          ts: Date.now(),
        });
      }
    }
    return { ok: false, reason: "placement-held", detail };
  }

  // Issue #4016 — waiting for a worker slot on a full host. Unlike holdClaim it
  // starts no give-up clock (it clears `dispatchFailingSince`): this is a
  // capacity wait, like the global cap, not an unreachable host.
  function holdSlotWait(detail: string): DispatchTaskOutcome {
    holdForWorkerSlot(app, task, detail, { placementRequirement: requirementJson });
    return { ok: false, reason: "placement-held", detail };
  }

  // Issue #2240 — the worker's CLI AND the reviewer's must both be on the host
  // the task lands on (the reviewer reads the worker's worktree).
  const reviewCommand = resolveReviewAgentCommand(app, {
    taskReviewAgent: task.reviewAgent,
    issueBody: task.body,
    projectDefaultReviewAgent: project.defaultReviewAgent,
  });
  const requiredAgent = [command, reviewCommand]
    .map((c) => (c === null ? null : commandAgentBin(c)))
    .filter((bin, i, all): bin is string => bin !== null && all.indexOf(bin) === i);

  // Issue #2596 — read any unread host protocol (bounded) before placement.
  await ensureRemoteHostProtocols(app, { target: requirement });
  let placement: PlacementDecision;
  if (requirement !== null) {
    const targeted = resolveTargetHost(app, {
      project: placementProject,
      target: requirement,
      unattended: true,
      // Same words as the Details panel's preview, so the recorded placement
      // reason names the source the operator was shown.
      requestedBy: task.hostOverride !== null ? "the task's host choice" : "the task's requirement",
      requiredAgent,
      ...TASK_LAUNCH_NEEDS,
    });
    // Issue #4016 — every host the task may use is at its worker limit: a
    // capacity wait (no 6h give-up), also for a task pinned to the host.
    if (!targeted.ok && targeted.slotsFull !== undefined) {
      return holdSlotWait(workerSlotWaitDetail(targeted.slotsFull, targeted.overloaded));
    }
    // Issue #4351 — a capacity wait too: no 6h give-up.
    if (!targeted.ok && targeted.updating !== undefined) {
      return holdSlotWait(hostUpdatingReason(targeted.updating.join(", ")));
    }
    if (!targeted.ok && targeted.transient) {
      const requires = `this task requires ${describeTarget(requirement)} (from ${describeRequirementSource(requirement, task.hostOverride)})`;
      return holdClaim(
        targeted.unreadable
          ? `${requires}, but the hosts could not be checked just now. It will be tried again shortly.`
          : `${requires}, and a matching host is registered but not eligible right now (offline, parked, ` +
              "or no capacity reading yet). It will start once one is.",
      );
    }
    if (!targeted.ok) {
      return refuseClaim(
        `this task requires ${describeTarget(requirement)} (from ${describeRequirementSource(requirement, task.hostOverride)}), ` +
          "but no eligible host matches: a host " +
          "has to be online, not parked, report its capacity, have a path for this project " +
          "(Edit project → Also lives on) or a projects root it can clone a Git project into, " +
          `and have the agent CLIs the task needs. Placement said: ${targeted.detail}. ` +
          "Fix that, then move the task back to ready.",
        null,
        // The failure came before any worktree was cut, so the branch and
        // path stamped at claim time name nothing that exists; clearing them
        // makes Retry refuse cleanly rather than try to resume them.
        { placementRequirement: requirementJson, worktreePath: null, branchName: null },
      );
    }
    placement = targeted.decision;
  } else {
    const auto = resolvePlacement(app, {
      project: placementProject,
      unattended: true,
      requiredAgent,
      ...TASK_LAUNCH_NEEDS,
    });
    if (auto.updating !== undefined) {
      return holdSlotWait(hostUpdatingReason(auto.updating.join(", ")));
    }
    if (auto.slotsFull !== undefined) {
      return holdSlotWait(workerSlotWaitDetail(auto.slotsFull, auto.overloaded));
    }
    // Issue #2241 — the project's platform flag leaves no host. Same rule as a
    // directive: hold while a host that satisfies it could come online, fail
    // otherwise. (A task WITH a directive never gets here: it overrides the flags.)
    if (auto.refusal !== undefined) {
      if (auto.refusal.transient) {
        return holdClaim(
          auto.refusal.unreadable
            ? `this project's placement flags restrict where tasks may run, but the hosts could not be checked just now. It will be tried again shortly.`
            : `this project's placement flags restrict where tasks may run, and a host that satisfies them is registered but not eligible right now (offline, parked, or no capacity reading yet). It will start once one is.`,
        );
      }
      return refuseClaim(
        `${auto.refusal.detail}. Change the flags (Edit project → Placement), or add a matching host with a path for this project (or, for a Git project, a projects root to clone it into), then move the task back to ready.`,
        null,
        { placementRequirement: requirementJson, worktreePath: null, branchName: null },
      );
    }
    placement = auto;
  }
  // Issue #4348 — judged on the host actually dispatched to.
  const overloadWait = overloadWaitDetail(app, placement.hostId);
  if (overloadWait !== null) return holdSlotWait(overloadWait);
  // Lazy checkout materialization: the chosen host has no checkout of the
  // project yet. The clone is a background job (never held inside this tick):
  // hold the claim while it runs; the next sweep tick re-places and continues
  // once the path exists. A failed job is reported once, as a failed attempt.
  // Issue #4351 — a pinned project reaches its host without a placement
  // decision, so the hold is checked here, before anything is sent.
  if (!claimHostStep(placement.hostId, `starting task #${task.issueNumber ?? task.id}`)) {
    return holdSlotWait(hostUpdatingReason(hostLabel(app, placement.hostId)));
  }
  if (placement.needsCheckout) {
    const failedJob = takeFailedMaterialize(project.id, placement.hostId);
    if (failedJob !== null) {
      const detail = `could not prepare a checkout on ${placement.hostId}: ${failedJob.detail ?? "the clone failed"}`;
      app.db
        .update(tasks)
        .set({
          failureReason: detail,
          dispatchFailingSince: failingSince ?? new Date(),
          dispatchHeld: false,
        })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "claimed")))
        .run();
      app.log.warn({ taskId, hostId: placement.hostId }, `task dispatch: ${detail}`);
      return { ok: false, reason: "worktree-failed", detail };
    }
    startMaterialize(app, project.id, placement.hostId);
    return holdClaim(describePreparing(placement.hostId));
  }
  const trustHeld = codexTrustHold(app, task, project, command, placement.hostId);
  if (trustHeld) return trustHeld;
  // Placement succeeded, so a hold recorded earlier (the host was not eligible)
  // no longer describes the task — it may now wait for a worker slot instead,
  // and the card must not keep saying the host is unavailable, nor count that
  // wait toward the 6h give-up. Only a HOLD is dropped: the reason of a failed
  // attempt (an unreachable base ref, a worktree git cannot cut) is still the
  // last known truth until a dispatch succeeds.
  if (task.failureReason === CODEX_TRUST_HOLD_DETAIL || isQuotaHoldDetail(task.failureReason)) {
    // codexTrustHold / runwayQuotaHold already cleared the hold columns and broadcast the event.
    failingSince = null;
  } else if (task.dispatchHeld && !isSlotWaitDetail(task.failureReason)) {
    // (A capacity wait is left for the reservation below: it either
    // resolves it or re-holds it with the same text, writing nothing.)
    const cleared = app.db
      .update(tasks)
      .set({ failureReason: null, dispatchFailingSince: null, dispatchHeld: false })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, "claimed")))
      .run();
    failingSince = null;
    if (cleared.changes > 0) {
      broadcastTaskEvent({ taskId, projectId: project.id, kind: "dispatch", ts: Date.now() });
    }
  }
  // The project root ON THE PLACEMENT HOST. Null would mean the placement
  // chose a host this project is not on — unreachable in practice (the
  // policy only ever chooses a host the project is mapped on), but the
  // session would have no directory to run in, so refuse rather than
  // guess: the project's own root is a path that host does not have.
  const placementCwd = projectCwdOnHost(project, placement.hostId, parseHostCwds(project.hostCwds));
  if (placementCwd === null) {
    return refuseClaim(
      `the placement host ${placement.hostId} has no path for this project`,
      placement.hostId,
    );
  }
  // The predicted path is derived from the PLACEMENT root — the path the
  // worktree is about to be created at. NOT the task row's stamped
  // `worktreePath`: that one was stamped at CLAIM time from the project's
  // root, on the project's host, and for an "auto" project that is a
  // different directory on a different machine — so asking the placement
  // host about it would look at a path it does not have, and every placed
  // task's first dispatch would be released as "a previous attempt left an
  // unclean worktree". (The row's own worktreePath is corrected to the
  // real path further down, once the worktree exists.)
  const predictedWorktreePath = deriveWorktreePath(placementCwd, branchName);

  const taskMasterConfig = resolveTaskMasterConfig(app);
  const maxConcurrent = taskMasterConfig.maxConcurrent;
  const reserve = () =>
    app.db.transaction((tx) => {
      const [current] = tx.select().from(tasks).where(eq(tasks.id, taskId)).all();
      if (!current || current.status !== "claimed" || current.sessionId !== null) {
        return { reserved: false as const };
      }
      // Placement and blocker reads were awaited since the check above.
      if (proposalBlocksRun(current)) return { reserved: false as const, edited: true as const };
      if (countSlots(tx).total >= maxConcurrent) {
        return { reserved: false as const, capped: true as const };
      }
      // #4354 — asked again with the slot: another task may have started while
      // this dispatch was placing itself.
      const overlap = fileOverlap.peek(current);
      if (overlap !== null) return { reserved: false as const, overlap: { reason: overlap } };
      // Issue #4215 — the project limit, then the review limit, between the global
      // and the host one. Project first: a full project's task then keeps the
      // project wait, which never counts as an occupied global slot.
      const projectFull = projectSlotRefusal(tx, current.projectId);
      if (projectFull !== null) return { reserved: false as const, projectFull };
      // Issue #4239 — fresh starts only: dispatchQueuedRetry does not ask.
      const reviewFull = reviewCapReached(app);
      if (reviewFull !== null) return { reserved: false as const, reviewFull };
      // Issue #4016 — the per-host gate, AFTER the global one so a full fleet
      // still answers "cap". Counted here, in the transaction that records the
      // slot (`workerHostId`), so two dispatches cannot both see the host free.
      const hostFull = hostSlotRefusal(tx, placement.hostId);
      if (hostFull !== null) return { reserved: false as const, hostFull };
      // Issue #4332 — one worktree create per host at a time. After the limits,
      // so a full host still records its capacity wait.
      if (hooks.isHostBusy?.(placement.hostId)) {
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
          workerHostId: placement.hostId,
          dispatchReservation: "claim",
          // A capacity wait ends with the reservation that resolves it.
          ...(isSlotWaitDetail(current.failureReason)
            ? { failureReason: null, dispatchHeld: false, dispatchFailingSince: null }
            : {}),
        })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "claimed")))
        .run();
      return { reserved: true as const };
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
      holdSlotWait(PROJECT_SLOT_WAIT_DETAIL);
      return { ok: false, reason: "project-cap", limit, detail: PROJECT_SLOT_WAIT_DETAIL };
    }
    if ("reviewFull" in reservation && reservation.reviewFull) {
      const { inReview, limit } = reservation.reviewFull;
      const detail = reviewCapDetail(inReview, limit);
      holdSlotWait(detail);
      return { ok: false, reason: "review-cap", limit, detail };
    }
    if ("hostFull" in reservation && reservation.hostFull) {
      const { hostId, limit } = reservation.hostFull;
      const detail = workerSlotWaitDetail([hostLabel(app, hostId)]);
      holdSlotWait(detail);
      return { ok: false, reason: "host-cap", hostId, limit, detail };
    }
    if ("hostBusy" in reservation) return { ok: false, reason: "host-busy" };
    // Lost a race with another dispatch attempt for this same task (or it
    // was deleted/edited out from under us) — not an error, just nothing
    // to do; the caller (task-dispatch.ts) moves on to the next candidate.
    return { ok: false, reason: "not-queued" };
  }

  hooks.onReserved?.(placement.hostId);
  recordTaskTransition(app, {
    taskId,
    projectId: project.id,
    from: "claimed",
    to: "in_progress",
    via: "dispatch",
  });

  // Mirrors enqueueTask's release() — puts the reservation back rather than
  // leaving an "in_progress" row with no session behind it. Releases to
  // "claimed" (see this function's own doc comment), not "ready" —
  // worktreePath/branchName are deliberately LEFT AS-IS (they're the
  // queue's still-correct predicted path, needed for the next dispatch
  // attempt's own orphan-clearing). baseSha/seedDelivered ARE nulled, same
  // belt-and-suspenders reasoning as enqueueTask's release() below: no path
  // in this codebase today lands a genuinely-committed prior spell's values
  // back on a "claimed" row, but a "claimed" row must never carry them
  // forward regardless — only this function's own commit block ever WRITES
  // them.
  async function release(reason: string): Promise<void> {
    const updated = app.db
      .update(tasks)
      .set({
        status: "claimed",
        dispatchReservation: null,
        claimedAt: null,
        ...CLEARED_BUDGET,
        startedAt: null,
        failureReason: reason,
        failureDiagnostics: null,
        // Issue #1997 — keeps the START of this run of failures (the give-up
        // clock); `task` is the row read at the top, and nothing else writes
        // the column between that read and here.
        dispatchFailingSince: failingSince ?? new Date(),
        // A failed attempt is not a hold (see schema.ts's dispatchHeld).
        dispatchHeld: false,
        placementRequirement: requirementJson,
        baseSha: null,
        seedDelivered: null,
      })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, "in_progress"), isNull(tasks.sessionId)))
      .run();
    if (updated.changes > 0) {
      recordTaskTransition(app, {
        taskId,
        projectId: project.id,
        from: "in_progress",
        to: "claimed",
        via: "dispatch-release",
        context: { reason },
      });
    }
  }

  // Same throw/rollback posture as the old claimTask — see its own doc
  // comment (still on enqueueTask above) for why this try/catch exists and
  // what `committed` guards.
  let committed = false;
  // Issue #1722 / roadmap 8.8 — the host below is the PROJECT's, and that
  // is deliberate at every one of its uses in this function:
  //
  //   - the SPAWN host is the placement DECISION for this task's session.
  //     Today that decision is "the task's project's host"; #1724 replaces
  //     it with the placement policy's choice, and the session's row
  //     records whatever it becomes (src/services/session-lifecycle.ts's
  //     insertRow).
  //   - the worktree and git operations are PROJECT-scoped (the task's
  //     worktree lives on the project's host, whatever the session's own
  //     host ends up being).
  //
  // The one place that is NOT project-scoped is the live-status read after
  // the spawn — the row exists by then, so it uses the SESSION's host.
  try {
    // The PLACEMENT host — the worktree is cut there, so that is where a
    // previous attempt would have left one.
    const backend = resolveBackend(app, placement.hostId);
    // Orphan-clearing (6.8/#283) — unchanged from the old claimTask.
    let clearResult: Awaited<ReturnType<typeof clearOrphanedCheckout>>;
    try {
      clearResult = await clearOrphanedCheckout(
        app,
        {
          projectId: project.id,
          hostId: placement.hostId,
          cwd: placementCwd,
          worktreePath: predictedWorktreePath,
        },
        branchName,
        // Issue #3229 — the branches this task's "Start fresh" abandoned.
        // The clear never deletes one of them: they hold the only copy of
        // that worker's commits, on the host they were left on.
        { abandonedBranchNames: abandonedBranchNames(abandonedBranchesOf(task)) },
      );
    } catch (err) {
      const unknown = unknownOutcomeMessage(err);
      if (!unknown) throw err;
      // The clear may have landed (or half-landed): not a plain failure, and
      // the next dispatch must look at the host before cutting a new worktree.
      await release(`clearing the previous attempt's worktree: ${unknown}`);
      return {
        ok: false,
        reason: "worktree-failed",
        detail: `Clearing a previous attempt's worktree at ${predictedWorktreePath}: ${unknown}`,
      };
    }
    if (!clearResult.cleared) {
      await release(
        `a previous attempt's worktree at ${predictedWorktreePath} was not cleared (${clearResult.reason})`,
      );
      return {
        ok: false,
        reason: "worktree-failed",
        detail: `A previous attempt's worktree at this task's branch path was not cleared (${clearResult.reason}) — resolve it manually before retrying`,
      };
    }

    // #484/#491 — unchanged from the old claimTask; see git blame on this
    // function's prior revision (before the queue split) for the full
    // base-ref-pinning rationale.
    //
    // Issue #1959 — resolved on the PLACEMENT host, the one that cuts the
    // worktree, not the project's. The project host's clone may know a SHA
    // the placement host never fetched, and `git worktree add` from it
    // fails (or, with a bare ref, cuts from a stale one). Resolving there
    // also fetches THAT clone first (`resolveDefaultBaseRef`), so the SHA
    // is one the cutting clone has.
    //
    // A host that cannot ANSWER (unreachable, or an agent too old to have the
    // route) no longer falls back to a bare `HEAD` on a clone nobody asked:
    // the task is released with the reason recorded and the dispatch backoff
    // retries it, so it recovers by itself once the host is back or upgraded.
    // (A clone that answers but has no resolvable origin default still
    // resolves to its own `HEAD` — `resolveDefaultBaseRef`'s documented
    // worst case, the same for a local project.)
    const baseRefResult = await resolveHostBaseRef(app, placement.hostId, placementCwd);
    if (!baseRefResult.ok) {
      const detail =
        baseRefResult.reason === "unsupported"
          ? `host ${placement.hostId} is too old to resolve a base ref — upgrade it`
          : `could not resolve the base ref on host ${placement.hostId}: ${baseRefResult.detail}`;
      await release(detail);
      return { ok: false, reason: "worktree-failed", detail };
    }
    // `fetched` is absent from an agent too old to report it: unknown, so keep
    // the old behaviour. An explicit `false` means the fetch of origin failed
    // and the SHA below may be arbitrarily stale — release and let the
    // dispatch backoff retry rather than cut the worktree from it.
    if (baseRefResult.value.fetched === false) {
      const { fetchError } = baseRefResult.value;
      const detail = `could not fetch origin on host ${hostLabel(app, placement.hostId)}: the base ref may be stale${fetchError ? ` (${fetchError})` : ""}`;
      await release(detail);
      return { ok: false, reason: "worktree-failed", detail };
    }
    const { baseRef, baseSha } = {
      baseRef: baseRefResult.value.baseRef,
      baseSha: baseRefResult.value.sha,
    };
    // #939/#1016 — resolved once per spawn, fail-open (a GitHub hiccup here
    // degrades to today's plain title+body prompt, never blocks the claim).
    const issueContext = await resolveTaskIssueContextSafe(app, task, project);
    const promptOptions = {
      task: {
        ...task,
        comments: issueContext?.comments,
        parent: issueContext?.parent,
        siblings: issueContext?.siblings,
      },
      branchName,
      worktreePath: predictedWorktreePath,
      budgetMinutes: taskMasterConfig.budgetMinutes,
      mode: "claim" as const,
      hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
      agentCommand: command,
      delegation: resolveWorkerDelegation(app, command, task),
      issueLabel: app.config.MULLION_TASK_LABEL,
      // #778 — resolved against the OWNING host's own sessionsDir; see
      // task-reconciler.ts's spawnReviewAgentNow for the full rationale.
      commitTitlePath: project.conventionalCommitTitles
        ? taskCommitTitlePath(
            await resolveSessionsDirWithFallback(app, backend, {
              taskId: task.id,
              // Issue #1724 — the session's OWN sessions dir, on the host
              // the session RUNS (the placement host), not the project's.
              hostId: placement.hostId,
            }),
            task.id,
          )
        : undefined,
    };
    const prompt = task.featureMode
      ? await buildFeatureWorkerPrompt(app, project, {
          ...promptOptions,
          budgetHours: taskMasterConfig.featureBudgetHours,
        })
      : buildWorkerPrompt(promptOptions);
    const { model, smallModel } = resolveWorkerSpawnModels(app, command, task);
    const result = await createSessionRecord(app, {
      projectId: project.id,
      command,
      worktree: { baseRef: baseSha ?? baseRef, branchName },
      initialPrompt: seedCapable ? prompt : undefined,
      skipPermissions: taskMasterConfig.skipPermissions,
      // #9 — named and locked so this session reads as "task #N's worker"
      // anywhere it's shown, instead of the bare launch command (currently
      // indistinguishable from a manually-launched session of the same
      // agent). `nameLocked: true` is a deliberate deviation from this
      // column's own documented default intent (schema.ts) — a launch-time
      // name pattern deliberately leaves it false so a live OSC title
      // update can still override it, but a task session's whole point is
      // a name that reliably identifies which task it belongs to, which an
      // OSC update would defeat.
      name: taskWorkerSessionName(task.id),
      nameLocked: true,
      model,
      smallModel,
      // Issue #1724 — the host and the reason decided above, so the
      // worktree, the session and the row all agree on one host and one
      // explanation.
      hostId: placement.hostId,
      placementReason: placement.reason,
      // Mark this session as an unattended Task Master worker so the
      // opencode and codex adapters deny superpowers skills that gate on
      // a human in the loop (brainstorming / writing-plans /
      // finishing-a-development-branch — verified failing in branchdam-
      // mobile tasks #66 / #67).
      taskId: task.id,
      roundReason: "claim",
      // Issue #1724 / roadmap 8.10 — the placement policy scores an
      // unattended session differently: no local bonus, because the goal
      // is to drain the primary onto the least-loaded eligible host. This
      // is the spawn that CREATES the worktree, so the placement also
      // decides where the worktree is cut from.
      unattended: true,
    });
    if (!result.ok) {
      if (result.reason === "worktree-failed") {
        // Issue #1959 — keep git's own reason (the base ref the placement
        // host lacks, a branch that already exists, ...) instead of an
        // opaque "worktree creation failed".
        const reason = result.detail
          ? `worktree creation failed on host ${placement.hostId}: ${result.detail}`
          : "worktree creation failed";
        await release(reason);
        return { ok: false, reason: "worktree-failed", detail: reason };
      }
      if (
        result.reason === "host-unsupported" ||
        result.reason === "host-awaiting-approval" ||
        result.reason === "host-updating"
      ) {
        // Issue #2569 / #3441 — nothing was created; report why the host refused.
        await release(result.detail);
        return { ok: false, reason: "spawn-failed", detail: result.detail };
      }
      if (result.reason === "outcome-unknown") {
        const reason = result.detail
          ? `session spawn outcome unknown on host ${placement.hostId}: ${result.detail}`
          : "session spawn outcome unknown";
        // #2621 — the spawn may have landed, so releasing would let the next
        // dispatch's orphan-clear delete the kept worktree and force-delete
        // the branch under a live agent, then spawn a second worker. Adopt
        // the kept session row instead: if the agent started it is the
        // worker; if not, the ordinary dead-session handling takes over.
        const kept =
          result.sessionId === undefined
            ? undefined
            : app.db.select().from(sessions).where(eq(sessions.id, result.sessionId)).get();
        if (kept !== undefined) {
          const adopted = app.db
            .update(tasks)
            .set({
              sessionId: kept.id,
              dispatchReservation: null,
              worktreePath: kept.cwd,
              branchName,
              agentCommand: command,
              model,
              smallModel,
              placementRequirement: requirementJson,
              baseSha,
              seedDelivered: false,
              failureReason: reason,
              dispatchHeld: false,
              dispatchFailingSince: null,
            })
            .where(and(eq(tasks.id, taskId), eq(tasks.status, "in_progress")))
            .run();
          if (adopted.changes === 0) {
            // The task left "in_progress" while the spawn was in flight:
            // nothing points at the kept row, so reap it rather than leave an
            // untracked, possibly live unattended agent.
            app.log.warn(
              { taskId, sessionId: kept.id },
              "task dispatch: task changed while its worker was spawning — killing the orphaned session",
            );
            await killSession(app, kept.id);
          } else {
            app.log.warn(
              { taskId, sessionId: kept.id, hostId: placement.hostId },
              "task dispatch: spawn outcome unknown, adopted the kept session",
            );
          }
          return { ok: false, reason: "spawn-failed", detail: reason };
        }
        await release(reason);
        return { ok: false, reason: "spawn-failed", detail: reason };
      }
      await release("session spawn failed");
      return { ok: false, reason: "spawn-failed" };
    }

    // Issue #1724 — the host that RAN the spawn is the placement host, so
    // that is the host whose version skew matters here.
    const seedDelivered = resolveSeedDelivered(
      seedCapable,
      placement.hostId,
      result.initialPromptApplied,
    );
    if (seedCapable && !seedDelivered) {
      app.log.warn(
        { taskId, hostId: placement.hostId, command },
        "task dispatch: sent an initial prompt to a remote host but it wasn't confirmed applied — possible version skew (the remote agent build may not support initialPrompt yet)",
      );
    }

    app.db
      .update(tasks)
      .set({
        sessionId: result.row.id,
        dispatchReservation: null,
        worktreePath: result.row.cwd,
        branchName,
        agentCommand: command,
        model,
        smallModel,
        placementRequirement: requirementJson,
        baseSha,
        seedDelivered,
        // Issue #1997 — it dispatched: whatever the queue said was wrong no
        // longer is, so the card stops showing it.
        failureReason: null,
        dispatchFailingSince: null,
        dispatchHeld: false,
      })
      .where(eq(tasks.id, taskId))
      .run();
    committed = true;

    // Fire-and-forget, matching the reconciler's own now-removed
    // "claimed -> in_progress" branch (task-reconciler.ts), which synced
    // this exact event before dispatch existed.
    void syncTaskTransition(
      app,
      {
        ...task,
        status: "in_progress",
        sessionId: result.row.id,
        worktreePath: result.row.cwd,
        branchName,
        agentCommand: command,
        baseSha,
        startedAt: new Date(),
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
    await release(err instanceof Error ? err.message : "unexpected error during dispatch");
    app.log.error({ err, taskId }, "task dispatch: unexpected error, reservation released");
    return {
      ok: false,
      reason: "spawn-failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
