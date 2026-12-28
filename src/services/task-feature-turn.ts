// #4620 — what an ended turn of a feature build's orchestrator means. A plain
// Task Master worker's ended turn is "finished"; an orchestrator also ends its
// turn to wait for its child sessions and for a person, so it has to say which.
// Pure: the facts are read in task-feature-worker.ts.

import type { SessionStatus } from "../shared/types.js";
import type { SessionInfo } from "./pty-manager.js";
import { isShellTailHandoff, SHELL_TAIL_BUSY_MAX_MS } from "./task-turn-signals.js";

export type FeatureTurnDecision =
  "handoff" | "wait-person" | "wait-children" | "nudge" | "stop-for-person";

export function decideFeatureTurn(facts: {
  /** `mullion task done` was called in this worker round. */
  done: boolean;
  /** `mullion task stop` is unanswered. */
  stopped: boolean;
  /** A child session is working, or its news has not reached the parent. */
  childrenBusy: boolean;
  nudgesSent: number;
  maxNudges: number;
}): FeatureTurnDecision {
  if (facts.done) return "handoff";
  if (facts.stopped) return "wait-person";
  if (facts.childrenBusy) return "wait-children";
  return facts.nudgesSent < facts.maxNudges ? "nudge" : "stop-for-person";
}

const IN_TURN: ReadonlySet<SessionStatus> = new Set([
  "awaiting_review_gate",
  "awaiting_promote",
  "awaiting_permission",
  "awaiting_plan",
  "awaiting_elicitation",
  "awaiting_question",
  "compacting",
  "subagent",
  "background",
  "working",
]);

/** How long a child with no turn end on record may be silent and still count. */
const CHILD_SILENT_MS = 10 * 60_000;

/**
 * Whether a live child session is still in a turn, so it will finish later and
 * wake its parent. A child that ended its turn (or hit an API error: the parent
 * is told and prompts it) is not, even though its session stays open. Not
 * knowing (`undefined`/`null`: its host said nothing) reads as working.
 * `waitForJobs` (#4826) also counts one that waits for its own background job.
 */
export function isChildWorking(
  info: SessionInfo | null | undefined,
  derivedStatus: SessionStatus,
  now: number,
  { waitForJobs = false } = {},
): boolean {
  // A dead process whose row is still active: the exit has not been settled,
  // so the parent has not been told yet.
  if (info === null || info === undefined || info.alive === false) return true;
  // Quiet behind a background job is waiting for it, not asking anyone.
  const quiet =
    derivedStatus === "background" ||
    (derivedStatus === "needs_input" &&
      (info.attentionKind === "silence" || info.attentionKind === "titleIdle"));
  if (
    waitForJobs &&
    quiet &&
    info.outstandingBackgroundTasks.length > 0 &&
    info.lastTurnEndedAt !== null &&
    now - info.lastTurnEndedAt < SHELL_TAIL_BUSY_MAX_MS
  ) {
    return true;
  }
  // A shell job left running (a dev server) does not keep a finished child busy.
  if (isShellTailHandoff(derivedStatus, info, { claimedAt: new Date(0) }, now)) return false;
  if (derivedStatus === "api_error" || derivedStatus === "rate_limited") return false;
  if (info.agentTurnInFlight === true || IN_TURN.has(derivedStatus)) return true;
  if (derivedStatus === "finished" || info.lastTurnEndedAt !== null) return false;
  // No turn end on record: just spawned, or a keypress or interrupt cleared it,
  // or its agent reports none. Only one that still prints is taken to work.
  const printedAt = info.lastActivityAt;
  return printedAt === null || printedAt === undefined || now - printedAt < CHILD_SILENT_MS;
}

/** `mullion task done` counts only for the worker round it was called in. */
export function hasDeclaredDone(task: {
  featureDoneAt: Date | null;
  claimedAt: Date | null;
}): boolean {
  return (
    task.featureDoneAt !== null &&
    task.claimedAt !== null &&
    task.featureDoneAt.getTime() >= task.claimedAt.getTime()
  );
}

/** Whether the orchestrator waits for a person or for a rate limit: time that
 * does not count against its budget. */
export function isFeaturePaused(task: {
  featureMode: boolean;
  featureStopAt: Date | null;
  featureLimitUntil: Date | null;
}): boolean {
  return task.featureMode && (task.featureStopAt !== null || task.featureLimitUntil !== null);
}

/** The time budget in minutes for this task; `0` means no limit. */
export function taskBudgetMinutes(
  task: { featureMode: boolean },
  config: { budgetMinutes: number; featureBudgetHours: number },
): number {
  return task.featureMode ? config.featureBudgetHours * 60 : config.budgetMinutes;
}
