// The facts `decideNextStep` reads (#4511), built from the task row and the CI
// lookup the auto-approve sweep already made. No GitHub call, no DB write.

import type { projects, tasks } from "../db/schema.js";
import { isPassingCheckConclusion, isRedCheckConclusion, latestCheckRunsByName } from "./github.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import { openPoints, type NextStepFacts } from "./task-next-step.js";
import { isApprovingVerdict } from "./task-prompt.js";
import type { fetchCurrentCiStatus } from "./task-review-gate.js";
import { hasIngestedCurrentReview, hasReviewHandle } from "./task-review-handle.js";

type CurrentCiStatus = NonNullable<Awaited<ReturnType<typeof fetchCurrentCiStatus>>>;

const OPERATOR_HOLDS: ReadonlySet<string> = new Set([
  "workflow-approval-required",
  "push-forbidden",
  "host-unsupported",
]);

/** Per task: when a blocking point was first seen on the head it now has. */
const firstBlocking = new Map<number, { headSha: string; at: number }>();

export function dropFirstBlocking(taskId: number): void {
  firstBlocking.delete(taskId);
}

export function firstBlockingTaskIds(): number[] {
  return [...firstBlocking.keys()];
}

function classifyCi(current: CurrentCiStatus): NextStepFacts["ci"] {
  const checks = current.checkRuns?.ok ? latestCheckRunsByName(current.checkRuns.runs) : [];
  const conclusions = [...current.runs, ...checks].map((r) => r.conclusion);
  if (conclusions.some((c) => c !== "cancelled" && isRedCheckConclusion(c))) return "failed";
  if (!current.runsAnswered) return "unknown";
  if (conclusions.includes(null)) return "pending";
  if (current.checkRuns?.ok === false) return "unknown";
  // A cancelled check blocks the merge; a cancelled workflow run beside a
  // passing one does not count.
  if (checks.some((c) => !isPassingCheckConclusion(c.conclusion))) return "unknown";
  return conclusions.some((c) => c === "success" || c === "neutral") ? "passed" : "unknown";
}

function reviewState(task: typeof tasks.$inferSelect): NextStepFacts["review"] {
  if (hasIngestedCurrentReview(task) && task.lastReviewUnfinished !== true) {
    const verdict = task.lastReviewVerdict;
    if (verdict === "changes-requested" || verdict === "approved-with-suggestions") return verdict;
    // "inconclusive" or none: the head still needs a review.
    return isApprovingVerdict(verdict) ? "approved" : "none";
  }
  return hasReviewHandle(task) ? "running" : "none";
}

export function nextStepFacts(
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: CurrentCiStatus,
  now: number,
  /** The install-wide `taskMaster.maxAutoReturnRounds`. */
  installRoundsCap: number,
): NextStepFacts {
  const hold = task.autoApproveHold;
  const points = {
    conflict:
      current.mergeable === false || current.mergeableState === "dirty"
        ? true
        : current.mergeable === null
          ? null
          : false,
    ci: classifyCi(current),
    review: reviewState(task),
    // Knowing the unanswered ones needs a GitHub read this step does not make.
    prComments: 0,
  };

  let seen = firstBlocking.get(task.id);
  if (seen && seen.headSha !== current.headSha) {
    firstBlocking.delete(task.id);
    seen = undefined;
  }
  if (!seen && openPoints(points).some((p) => p.blocking)) {
    seen = { headSha: current.headSha, at: now };
    firstBlocking.set(task.id, seen);
  }

  return {
    ...points,
    now,
    operatorHold: task.needsHumanReason ?? (hold && OPERATOR_HOLDS.has(hold) ? hold : null),
    lastPrCommentAt: null,
    firstBlockingAt: seen?.at ?? null,
    roundsUsed: task.autoReturnRounds,
    roundsLimit: resolveMaxAutoReturnRounds(project, installRoundsCap),
    suggestionsRoundDone: task.lastAutoReturnReason === "suggestions",
  };
}
