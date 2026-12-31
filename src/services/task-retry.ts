import { featureBuildHold } from "./task-feature-hold.js";
import { carryProviderLimit } from "./task-provider.js";
import { and, eq } from "drizzle-orm";
import { CLEARED_BUDGET } from "./task-budget.js";
import { proposalBlocksRun } from "./task-proposal.js";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { killSession } from "./session-lifecycle.js";
import { recordTaskTransition } from "./task-state.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { SUPERSEDED_RETRY_DETAIL } from "./task-claim.js";
import { agentChangeModelClears } from "./task-model-patch.js";
import { nextBoardOrder } from "./task-store.js";

export type EnqueueRetryOutcome =
  | { ok: true }
  | {
      ok: false;
      reason: "not-found" | "not-failed" | "superseded";
      detail?: string;
    };

/**
 * Queues a retry of a `failed` or `cancelled` task (#483). The retry is never
 * refused for lack of a free slot: a row with a preserved branch goes to `ready` with `resumeQueued`
 * set, and the dispatch sweep (task-dispatch.ts) resumes the task's preserved
 * branch through `dispatchQueuedRetry` (task-claim.ts) once the concurrency
 * cap has room, the same way a fresh claim waits in the queue.
 *
 * Always human-initiated, so — like a manual claim — it never refuses on an
 * unseedable agent. #2292 still applies: a copy a project merge superseded is
 * refused, because resuming it would start a duplicate worker.
 *
 * A task with no recorded branch never got a worktree, so there is
 * nothing to resume: the retry resets it to `ready` instead (a plain claim
 * then starts it fresh).
 *
 * `worktreePath`/`branchName` are left as they are: they are the deterministic
 * values the dispatch resumes onto.
 */
export async function enqueueRetry(
  app: FastifyInstance,
  taskId: number,
  opts: { agent?: string | null; reviewAgent?: string | null } = {},
): Promise<EnqueueRetryOutcome> {
  const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (!task) return { ok: false, reason: "not-found" };
  const [project] = app.db.select().from(projects).where(eq(projects.id, task.projectId)).all();
  if (!project) return { ok: false, reason: "not-found" };

  // Issue #2491 — the same agent-change revalidation as claimTask; the
  // queued retry then runs with the surviving task-level choice.
  const agentChangeModelPatch = agentChangeModelClears(app, task, project, opts);

  // The old worker must be gone before the retry is dispatchable, or a sweep
  // could resume the branch under it. So: validate what we can, kill, then make
  // ONE atomic write that re-checks everything (the row is never startable
  // with a live session). A failed task's session is meant to be dead anyway,
  // so killing it ahead of a (racing) refusal costs nothing. Best-effort — a
  // kill failure must not block the retry.
  if (
    task.status === "failed" &&
    task.sessionId !== null &&
    task.supersededAt === null &&
    task.branchName
  ) {
    try {
      await killSession(app, task.sessionId, "detach");
    } catch (err) {
      app.log.warn(
        { err, taskId, sessionId: task.sessionId },
        "task retry: failed to kill the previous session, leaving it as-is",
      );
    }
  }

  const reservation = app.db.transaction((tx) => {
    const [current] = tx.select().from(tasks).where(eq(tasks.id, taskId)).all();
    if (!current || (current.status !== "failed" && current.status !== "cancelled")) {
      return { reserved: false as const, currentStatus: current?.status };
    }
    // Retrying must not start a task from Mullion's own bot that no human has
    // approved (a dismissed one, or one edited after approval).
    if (proposalBlocksRun(current)) {
      return { reserved: false as const, needsApproval: true as const };
    }
    // #2292 — checked before the branch gate: "superseded" is the true
    // diagnosis; a branchless copy would otherwise just reset to ready.
    if (current.supersededAt !== null) {
      return { reserved: false as const, superseded: true as const };
    }
    // #4619 — a part of a running feature build is not retried on its own.
    const featureHeld = featureBuildHold(tx, current);
    if (featureHeld !== null) return { reserved: false as const, featureHeld };
    // A cancelled task can hold a branch too (a rate-limit-parked ready task
    // whose issue was then closed or unlabelled), so the branch alone decides:
    // resetting it to ready would let the next claim delete the commits.
    const hasBranch = Boolean(current.branchName);
    const patch: Partial<typeof tasks.$inferInsert> = {
      // No branch means the run died before it ever got a worktree (e.g. no
      // agent host could take it), so there is nothing to resume: put the task
      // back to "ready" and let a normal claim start it fresh, rather than
      // refusing a retry the user can't otherwise perform.
      status: "ready",
      // A retry with a branch is a person starting it; one without starts fresh,
      // so auto-claim or a Claim takes it.
      queuedAt: hasBranch ? new Date() : null,
      boardOrder: nextBoardOrder(tx, "ready"),
      // A human retry resumes the same branch with a worker that may well
      // rebase this time: a spent auto-rebase budget must not outlive it
      // (same reasoning as the Reject route in routes/tasks.ts).
      rebaseAttempts: 0,
      // A fresh budget starts with no push-time ancestry fact.
      rebasePushContainedBaseTip: null,
      rebaseInterruptedBy: null,
      // Spelled out so the reset below never reads as a queued resume.
      resumeQueued: hasBranch,
      // Clear the prior attempt's leftovers so the retry carries no old
      // failure text, stale PR link or dead session id. prUrl and prNumber are
      // cleared together, never one alone (#972).
      failureReason: null,
      failureDiagnostics: null,
      // A leftover usage-limit park would keep the retry out of the queue
      // until the old reset.
      rateLimitUntil: null,
      rateLimitMessage: null,
      ...carryProviderLimit(app, current),
      // Issue #1997 — a retry starts a fresh queue spell.
      dispatchFailingSince: null,
      dispatchHeld: false,
      // Issue #3194 — and a fresh spell starts with no wait marker: a leftover
      // "waiting for a host" (and, worse, a leftover "the branch is stranded
      // there") would carry the previous attempt's exemption into this one,
      // and would offer "Start fresh" for a task that is not waiting.
      retryHostId: null,
      retryStrandedOnHost: false,
      completedAt: null,
      claimedAt: null,
      ...CLEARED_BUDGET,
      startedAt: null,
      sessionId: null,
      // Stale "needs a human" markers from the failed run (give-up from review).
      // #3807 — lastAutoReturnReason stays either way: only autoReturnTask
      // writes it, so a failed fix-up is still a seeded round. roundStartHeadSha
      // stays only when a branch will be resumed: dispatchQueuedRetry snapshots
      // the resumed worktree before the session is spawned (the failed spell
      // may have committed past the previous start, so inheriting that column
      // is the bug). A branchless reset never reaches that dispatch. The next
      // claim cuts a new worktree at baseSha, and a stale head there compares
      // against a commit the new tree can never match — an empty rate-limited
      // turn looks ahead and is handed to review.
      ...(hasBranch ? {} : { roundStartHeadSha: null }),
      workerLastMessage: null,
      autoReturnCapAnnouncedAt: null,
      ...CLEARED_NEEDS_HUMAN,
      approvalCarriedAt: null,
      // #3809 — a failed-task Retry is a spell of its own, resumed with the
      // retry prompt: the interrupted round's seed must not be replayed.
      resumeSeedPrompt: null,
      // #4353 — nor is it a conflict return to judge. A recorded success stays.
      // `resumeRoundReason` is kept, so this cannot be told from it later.
      conflictReturnProgress: current.conflictReturnProgress ?? false,
      prUrl: null,
      prNumber: null,
      // Review fix (#1015) — resuming a failed task must un-hide it, or it
      // vanishes from the board while it waits for a slot.
      archivedAt: null,
    };
    if (opts.agent !== undefined) patch.agent = opts.agent;
    if (opts.reviewAgent !== undefined) patch.reviewAgent = opts.reviewAgent;
    Object.assign(patch, agentChangeModelPatch);
    tx.update(tasks)
      .set(patch)
      .where(and(eq(tasks.id, taskId), eq(tasks.status, current.status)))
      .run();
    return { reserved: true as const, resetToReady: !hasBranch, from: current.status };
  });

  if (!reservation.reserved) {
    if ("needsApproval" in reservation && reservation.needsApproval) {
      return {
        ok: false,
        reason: "not-failed",
        detail: "Task was filed by Mullion and needs a human Approve before it can run",
      };
    }
    if ("featureHeld" in reservation && reservation.featureHeld !== undefined) {
      return { ok: false, reason: "not-failed", detail: reservation.featureHeld };
    }
    if ("superseded" in reservation && reservation.superseded) {
      app.log.info(
        { taskId },
        "task retry: refused — the task copy was superseded by a project merge",
      );
      return { ok: false, reason: "superseded", detail: SUPERSEDED_RETRY_DETAIL };
    }
    return {
      ok: false,
      reason: "not-failed",
      detail: `Task is not failed (status: ${reservation.currentStatus ?? "unknown"})`,
    };
  }

  if (reservation.resetToReady) {
    recordTaskTransition(app, {
      taskId,
      projectId: project.id,
      from: reservation.from as "failed" | "cancelled",
      to: "ready",
      via: "retry-reset",
    });
    return { ok: true };
  }

  // Recorded AFTER the write: the transition listener (task-dispatch.ts)
  // schedules a sweep on any move into "ready", so a free slot starts the retry
  // immediately.
  recordTaskTransition(app, {
    taskId,
    projectId: project.id,
    from: reservation.from as "failed" | "cancelled",
    to: "ready",
    via: "retry-queue",
  });
  return { ok: true };
}
