// Budget-deadline salvage for an in_progress worker (issue #3284). Pulled out
// of task-reconciler.ts's worker sweep. The sweep still calls this BEFORE it
// decides to fail the task: a worker that already finished (or is waiting on
// a background shell) and has commits past base is not failed for the budget.

import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { resolveCommitsPastBase } from "./commits-past-base.js";
import type { SessionInfo } from "./pty-manager.js";
import {
  defaultDeriveStatusInfo,
  deriveSessionStatus,
  type DeriveSessionStatusInput,
} from "./session-status.js";
import { isShellTailHandoff, turnFinishedSinceClaim } from "./task-turn-signals.js";

/**
 * #2459 — how many consecutive reconcile ticks a past-deadline task may stay
 * alive while its worktree cannot be read. A worker host that is briefly
 * unreachable (a redeploy, a dropped VPN, a reboot) usually answers again
 * within a tick or two; one that never does still fails after this many.
 */
export const UNKNOWN_VERDICT_DEFER_TICKS = 3;
// Entry cap, the same posture as task-reconciler-hermes.ts's
// hermesDispatchFailures: a burst of unreachable tasks cannot grow it without
// bound.
const UNKNOWN_VERDICT_MAP_CAP = 500;
// An entry not bumped for this long belongs to a task that left in_progress
// mid-spell (cancelled, abandoned): reconcile ticks are seconds apart.
const UNKNOWN_VERDICT_STALE_MS = 30 * 60_000;

/**
 * Consecutive "unknown" verdicts per task, scoped to the claim they were seen
 * in: a re-claim (Retry, or any other re-entry into in_progress) restamps
 * `claimedAt`, which retires an older spell's count without a reset write.
 */
const unknownVerdicts = new Map<
  number,
  { claimedAtMs: number; count: number; lastSeenMs: number }
>();

/**
 * Counts this tick's unknown verdict and returns the spell's length so far.
 * The cap can never extend a deferral: a live spell is never evicted to make
 * room (that would restart its count), only a stale one is; when the map is
 * still full, a new spell is not deferred at all.
 */
export function bumpUnknownVerdict(task: typeof tasks.$inferSelect, nowMs: number): number {
  const claimedAtMs = task.claimedAt?.getTime() ?? 0;
  const prior = unknownVerdicts.get(task.id);
  if (!prior && unknownVerdicts.size >= UNKNOWN_VERDICT_MAP_CAP) {
    for (const [id, entry] of unknownVerdicts) {
      if (nowMs - entry.lastSeenMs > UNKNOWN_VERDICT_STALE_MS) unknownVerdicts.delete(id);
    }
    if (unknownVerdicts.size >= UNKNOWN_VERDICT_MAP_CAP) return UNKNOWN_VERDICT_DEFER_TICKS;
  }
  const count = prior && prior.claimedAtMs === claimedAtMs ? prior.count + 1 : 1;
  unknownVerdicts.set(task.id, { claimedAtMs, count, lastSeenMs: nowMs });
  return count;
}

/** Test-only: forget every task's consecutive-unknown count. */
export function resetBudgetSalvageDeferralsForTests(): void {
  unknownVerdicts.clear();
}

export interface BudgetSalvageDecision {
  salvage: boolean;
  /**
   * #2459 — the worktree could not be read and the bound is not reached yet:
   * skip the budget failure this tick, leaving the task in_progress.
   */
  defer: boolean;
  /**
   * Appended to the plain `budget exceeded after N minutes` reason: why the
   * worker was held with no commits (#3111), or that its commits could not
   * be verified once the deferral ran out (#2459).
   */
  failureSuffix: string;
}

const HELD_NO_COMMITS_SUFFIX =
  "; the worker had no commits and was waiting on a background shell job";
const UNVERIFIED_SUFFIX =
  " — the worktree's commits could not be verified, so a Retry may recover work";

export async function evaluateBudgetSalvage(args: {
  app: FastifyInstance;
  task: typeof tasks.$inferSelect;
  hostId: string;
  liveInfo: SessionInfo;
  dbStatus: DeriveSessionStatusInput["dbStatus"];
  taskMasterEnabled: boolean;
  nowMs: number;
}): Promise<BudgetSalvageDecision> {
  const { app, task, hostId, liveInfo, taskMasterEnabled, nowMs } = args;
  const liveDerived = deriveSessionStatus({
    dbStatus: args.dbStatus,
    info: defaultDeriveStatusInfo(liveInfo),
  });
  // The handoff below only fires with Task Master enabled — salvaging
  // without it would skip the budget failure and then never hand off,
  // looping the task past its budget.
  //
  // #2416 — the verdict is three-state. "unknown" (the worktree could not
  // be read) is NOT "ahead", so a task whose commits cannot be verified is
  // not salvaged. #2459 — nor is it failed straight away: failing it would
  // throw away work that may well be committed, so it is deferred for up to
  // UNKNOWN_VERDICT_DEFER_TICKS consecutive ticks before it fails.
  const tail = isShellTailHandoff(liveDerived.status, liveInfo, task, nowMs);
  if (!(
    tail ||
    (taskMasterEnabled &&
      liveDerived.status === "finished" &&
      turnFinishedSinceClaim(liveInfo, task))
  )) {
    return { salvage: false, defer: false, failureSuffix: "" };
  }
  const verdict = (await resolveCommitsPastBase(app, task, hostId)).state;
  // Without Task Master an "ahead" verdict is not salvaged either, so an
  // unknown one has nothing to wait for: it keeps today's plain failure.
  if (verdict === "unknown" && taskMasterEnabled) {
    const count = bumpUnknownVerdict(task, nowMs);
    if (count < UNKNOWN_VERDICT_DEFER_TICKS) {
      app.log.warn(
        { taskId: task.id, hostId, consecutiveUnknown: count },
        "task reconcile: budget exceeded but the worktree's commits could not be verified; deferring the failure",
      );
      return { salvage: false, defer: true, failureSuffix: "" };
    }
    unknownVerdicts.delete(task.id);
    return { salvage: false, defer: false, failureSuffix: UNVERIFIED_SUFFIX };
  }
  // A resolved verdict ends any unknown spell.
  unknownVerdicts.delete(task.id);
  // #3111 — say so when the budget ends a worker #3105 kept waiting.
  const heldNoCommits = tail && verdict === "none";
  return {
    salvage: taskMasterEnabled && verdict === "ahead",
    defer: false,
    failureSuffix: heldNoCommits ? HELD_NO_COMMITS_SUFFIX : "",
  };
}
