import { withHostSteps } from "./host-holds.js";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { startMaterialize } from "./checkout-materialize.js";
import {
  effectivePlacementRequirement,
  serializePlacementRequirement,
} from "./task-placement-resolve.js";
import { failQueuedTask } from "./task-queue-fail.js";
import { isSweepRemovingTaskWorktree } from "./task-worktree-busy.js";

// Re-exported: task-dispatch.ts (the give-up) and task-retry.ts (the
// no-branch refusal) call it through task-claim.ts's own surface.
import { unknownOutcomeMessage } from "./session-backend.js";
import { clearOrphanedCheckout } from "./checkout-removal.js";
import { resolveHostBaseRef } from "./host-git.js";
import { deriveTaskBranchName, deriveWorktreePath } from "./git-worktree.js";
import { abandonedBranchNames, abandonedBranchesOf } from "../shared/abandoned-branches.js";
import { isSlotWaitDetail } from "../shared/constants.js";
import { CODEX_TRUST_HOLD_DETAIL } from "./task-codex-trust-hold.js";
import { isQuotaHoldDetail } from "./task-runway-hold.js";
import { broadcastTaskEvent } from "./task-events.js";

import { type DispatchHooks, type DispatchTaskOutcome } from "./task-claim-types.js";
import { holdForWorkerSlot } from "./task-worker-slots.js";
import { hostLabel, startCheck } from "./task-start-check.js";
import { createOverlapGate } from "./task-file-overlap.js";
import { sendBackEditedProposal } from "./task-queue-fail.js";
import { CLEARED_BUDGET } from "./task-budget.js";
import {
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

  const gate = hooks.fileOverlap ?? createOverlapGate(app);
  const check = await startCheck(app, task, project, { overlap: gate, atStart: true });
  if (!check.ok) {
    const { wait } = check;
    if (wait.record === "edited") return sendBackEditedProposal(app, task);
    if (wait.record === "host") return holdClaim(wait.outcome.detail!);
    if (wait.record === "slot") holdSlotWait(wait.outcome.detail!);
    return wait.outcome;
  }
  const { command } = check;
  // A placement refusal comes before any worktree is cut, so the branch and path
  // stamped at claim time name nothing that exists; clearing them makes Retry
  // refuse cleanly rather than try to resume them.
  if (check.refusal) {
    return refuseClaim(check.refusal, null, { worktreePath: null, branchName: null });
  }
  const placement = check.placement!;
  const start = { task, project, command, hostId: placement.hostId };
  const ready = readyHost(app, {
    ...start,
    needsCheckout: placement.needsCheckout === true,
    step: `starting task #${task.issueNumber ?? task.id}`,
  });
  if (ready.kind === "updating") return holdSlotWait(ready.detail);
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
    fileOverlap: gate,
    dispatchReservation: "claim",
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
