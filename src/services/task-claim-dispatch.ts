import { hostUpdatingReason, withHostSteps } from "./host-holds.js";
import { GitHubRateLimitError } from "./github-fetch.js";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { startMaterialize } from "./checkout-materialize.js";
import {
  describeTarget,
  resolvePlacement,
  resolveTargetHost,
  type PlacementDecision,
} from "./placement.js";
import { describeRequirementSource } from "./task-placement-resolve.js";
import { failQueuedTask } from "./task-queue-fail.js";
import { isSweepRemovingTaskWorktree } from "./task-worktree-busy.js";

// Re-exported: task-dispatch.ts (the give-up) and task-retry.ts (the
// no-branch refusal) call it through task-claim.ts's own surface.
import { unknownOutcomeMessage } from "./session-backend.js";
import { clearOrphanedCheckout } from "./checkout-removal.js";
import { ensureRemoteHostProtocols } from "./host-agents.js";
import { resolveHostBaseRef, resolveRepoRefResult } from "./host-git.js";
import {
  getConfiguredAppId,
  getToken,
  hasTransientMintFailure,
  resolveGitHubToken,
} from "./github-integration.js";
import { dependencyGate, parseBlockedBy, refreshTaskBlockers } from "./task-dependencies.js";
import { deriveTaskBranchName, deriveWorktreePath } from "./git-worktree.js";
import { abandonedBranchNames, abandonedBranchesOf } from "../shared/abandoned-branches.js";
import { isSlotWaitDetail } from "../shared/constants.js";
import { CODEX_TRUST_HOLD_DETAIL } from "./task-codex-trust-hold.js";
import { isQuotaHoldDetail } from "./task-runway-hold.js";
import {
  BLOCKED_HOLD_PREFIX,
  isBlockedHoldDetail,
  UNKNOWN_BLOCKERS_DETAIL,
} from "./task-blocked-hold.js";
import { broadcastTaskEvent } from "./task-events.js";

import {
  TASK_LAUNCH_NEEDS,
  type DispatchHooks,
  type DispatchTaskOutcome,
} from "./task-claim-types.js";
import { holdForWorkerSlot, workerSlotWaitDetail } from "./task-worker-slots.js";
import { reviewCapDetail, reviewCapReached } from "./task-review-cap.js";
import { CLEARED_BUDGET } from "./task-budget.js";
import {
  checkOverlap,
  hostLabel,
  launchNeeds,
  queuedTaskHold,
  readyHost,
  recordCheckoutFailure,
  releaseStart,
  startFailed,
  reserveStart,
  startPrompt,
  startWorkerSession,
} from "./task-claim-steps.js";
import { recordTaskTransition } from "./task-state.js";
import { syncTaskTransition } from "./task-github-sync.js";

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

/**
 * Task-claim queueing (rate-limit-storm fix) — the half of the old
 * `claimTask` that actually spawns a worker: reservation (now JUST the
 * concurrency-cap check + the "claimed" -> "in_progress" flip, since
 * `enqueueTask` above already did everything else) followed by the same
 * orphan-clear/base-ref/createSessionRecord sequence that function always
 * had.
 *
 * The reservation itself is `reserveStart` (task-claim-steps.ts).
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

  const { command, held: taskHeld } = queuedTaskHold(app, task, project);
  if (taskHeld) return taskHeld;

  // Issue #2364 — before any worktree, placement or session work.
  const held = await blockedHold(app, task, project);
  if (held) return held;

  // #4354 — after the blocker gate, so an open blocker is the reason shown.
  const overlap = await checkOverlap(app, task, hooks);
  if (overlap.held) return overlap.held;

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
  const { requiredAgent, requirement, requirementJson } = launchNeeds(app, task, project, command);
  // A placement refusal comes before any worktree is cut, so the branch and path
  // stamped at claim time name nothing that exists; clearing them makes Retry
  // refuse cleanly rather than try to resume them.
  const NEVER_CUT = { worktreePath: null, branchName: null };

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

  // Issue #2596 — read any unread host protocol (bounded) before placement.
  await ensureRemoteHostProtocols(app, { target: requirement });
  let placement: PlacementDecision;
  if (requirement !== null) {
    const targeted = resolveTargetHost(app, {
      project,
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
      const requires = `this task requires ${describeTarget(app, requirement)} (from ${describeRequirementSource(requirement, task.hostOverride)})`;
      return holdClaim(
        targeted.unreadable
          ? `${requires}, but the hosts could not be checked just now. It will be tried again shortly.`
          : `${requires}, and a matching host is registered but not eligible right now (offline, parked, ` +
              "or no capacity reading yet). It will start once one is.",
      );
    }
    if (!targeted.ok) {
      return refuseClaim(
        `this task requires ${describeTarget(app, requirement)} (from ${describeRequirementSource(requirement, task.hostOverride)}), ` +
          "but no eligible host matches: a host " +
          "has to be online, not parked, report its capacity, have a path for this project " +
          "(Edit project → Also lives on) or a projects root it can clone a Git project into, " +
          `and have the agent CLIs the task needs. Placement said: ${targeted.detail}. ` +
          "Fix that, then move the task back to ready.",
        null,
        NEVER_CUT,
      );
    }
    placement = targeted.decision;
  } else {
    const auto = resolvePlacement(app, {
      project,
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
        NEVER_CUT,
      );
    }
    placement = auto;
  }
  const start = { task, project, command, hostId: placement.hostId };
  const ready = readyHost(app, {
    ...start,
    needsCheckout: placement.needsCheckout === true,
    step: `starting task #${task.issueNumber ?? task.id}`,
  });
  if (ready.kind === "overloaded" || ready.kind === "updating") return holdSlotWait(ready.detail);
  if (ready.kind === "checkout-failed") {
    const { detail } = ready;
    recordCheckoutFailure(app, task, detail, {
      dispatchFailingSince: failingSince ?? new Date(),
    });
    app.log.warn({ taskId, hostId: placement.hostId }, `task dispatch: ${detail}`);
    return { ok: false, reason: "worktree-failed", detail };
  }
  if (ready.kind === "preparing") {
    startMaterialize(app, project.id, placement.hostId);
    return holdClaim(ready.detail);
  }
  if (ready.kind === "codex-trust") return ready.outcome;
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
  const placementCwd = ready.cwd;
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

  const reservation = await reserveStart(app, {
    task,
    hostId: placement.hostId,
    hooks,
    fileOverlap: overlap.gate,
    dispatchReservation: "claim",
    // Issue #4239 — fresh starts only: a queued retry is not held back.
    limit: () => {
      const full = reviewCapReached(app);
      if (full === null) return null;
      const detail = reviewCapDetail(full.inReview, full.limit);
      return { ok: false, reason: "review-cap", limit: full.limit, detail };
    },
  });
  if (!reservation.reserved) {
    const { outcome } = reservation;
    if (["project-cap", "review-cap", "host-cap"].includes(outcome.reason)) {
      holdSlotWait(outcome.detail!);
    }
    return outcome;
  }

  // Mirrors enqueueTask's release() — puts the reservation back rather than
  // leaving an "in_progress" row with no session behind it. Releases to
  // "claimed" (see this function's own doc comment), not "ready" —
  // worktreePath/branchName are deliberately LEFT AS-IS (they're the
  // queue's still-correct predicted path, needed for the next dispatch
  // attempt's own orphan-clearing). baseSha/seedDelivered ARE nulled, same
  // belt-and-suspenders reasoning as enqueueTask's release() below: no path
  // in this codebase today lands a genuinely-committed prior spell's values
  // back on a "claimed" row, but a "claimed" row must never carry them
  // forward regardless — only the commit in startWorkerSession ever WRITES
  // them.
  function release(reason: string): void {
    releaseStart(app, task, reason, "claimed", {
      claimedAt: null,
      ...CLEARED_BUDGET,
      startedAt: null,
      // Issue #1997 — keeps the START of this run of failures (the give-up
      // clock); `task` is the row read at the top, and nothing else writes
      // the column between that read and here.
      dispatchFailingSince: failingSince ?? new Date(),
      // A failed attempt is not a hold (see schema.ts's dispatchHeld).
      dispatchHeld: false,
      placementRequirement: requirementJson,
      baseSha: null,
      seedDelivered: null,
    });
  }
  // #4436 — "claimed" would dispatch a killed launch again. No branch is left,
  // so a human's Retry starts it fresh.
  function failKilled(reason: string): void {
    const failed = {
      status: "failed" as const,
      dispatchReservation: null,
      worktreePath: null,
      branchName: null,
      failureReason: reason,
      completedAt: new Date(),
    };
    const updated = app.db
      .update(tasks)
      .set(failed)
      .where(and(eq(tasks.id, taskId), eq(tasks.status, "in_progress"), isNull(tasks.sessionId)))
      .run();
    if (updated.changes === 0) return;
    recordTaskTransition(app, {
      taskId,
      projectId: project.id,
      from: "in_progress",
      to: "failed",
      via: "dispatch-release",
      context: { reason },
    });
    void syncTaskTransition(app, { ...task, ...failed }, project, "failed");
  }
  /** Gives the slot back after a failure ahead of the spawn. */
  function worktreeFailed(reason: string, detail = reason): DispatchTaskOutcome {
    release(reason);
    return { ok: false, reason: "worktree-failed", detail };
  }

  // Same throw/rollback posture as the old claimTask — see its own doc
  // comment (still on enqueueTask above) for why this try/catch exists and
  // what `committed` guards.
  let committed = false;
  try {
    // The PLACEMENT host — the worktree is cut there, so that is where a
    // previous attempt would have left one. Orphan-clearing (6.8/#283) — unchanged from the old claimTask.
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
      return worktreeFailed(
        `clearing the previous attempt's worktree: ${unknown}`,
        `Clearing a previous attempt's worktree at ${predictedWorktreePath}: ${unknown}`,
      );
    }
    if (!clearResult.cleared) {
      return worktreeFailed(
        `a previous attempt's worktree at ${predictedWorktreePath} was not cleared (${clearResult.reason})`,
        `A previous attempt's worktree at this task's branch path was not cleared (${clearResult.reason}) — resolve it manually before retrying`,
      );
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
      return worktreeFailed(detail);
    }
    // `fetched` is absent from an agent too old to report it: unknown, so keep
    // the old behaviour. An explicit `false` means the fetch of origin failed
    // and the SHA below may be arbitrarily stale — release and let the
    // dispatch backoff retry rather than cut the worktree from it.
    if (baseRefResult.value.fetched === false) {
      const { fetchError } = baseRefResult.value;
      const detail = `could not fetch origin on host ${hostLabel(app, placement.hostId)}: the base ref may be stale${fetchError ? ` (${fetchError})` : ""}`;
      return worktreeFailed(detail);
    }
    const { baseRef, baseSha } = {
      baseRef: baseRefResult.value.baseRef,
      baseSha: baseRefResult.value.sha,
    };
    const prompt = await startPrompt(app, {
      ...start,
      branchName,
      worktreePath: predictedWorktreePath,
      mode: "claim",
    });
    return await startWorkerSession(app, {
      ...start,
      where: { worktree: { baseRef: baseSha ?? baseRef, branchName } },
      prompt,
      roundReason: "claim",
      placementReason: placement.reason,
      unknownPrefix: `session spawn outcome unknown on host ${placement.hostId}: `,
      fields: { branchName, placementRequirement: requirementJson, baseSha },
      release,
      onKilled: failKilled,
      onCommitted: () => (committed = true),
      log: "task dispatch",
    });
  } catch (err) {
    if (committed) throw err;
    const failed = startFailed(app, taskId, err, "task dispatch");
    release(failed.detail);
    return failed;
  }
}
