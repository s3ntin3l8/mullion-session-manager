// The facts `decideNextStep` reads (#4511), built from the task row and the
// lookups the auto-approve sweep already made. No GitHub call, no DB write.

import type { projects, tasks } from "../db/schema.js";
import { isPassingCheckConclusion, latestCheckRunsByName } from "./github.js";
import { workerCiFailures } from "./task-ci-failures.js";
import type { PrCommentRead } from "./task-pr-comments.js";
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

type NeedsHumanReason = NonNullable<(typeof tasks.$inferSelect)["needsHumanReason"]>;

/** The `needsHumanReason` values the flow lifts or re-checks itself. Every
 * other one holds until a person acts. A CI park is read from the head's
 * current checks (`ciParkStands`). */
export const SELF_CLEARING_HOLDS: ReadonlySet<NeedsHumanReason> = new Set<NeedsHumanReason>([
  "cap",
  "ci-unfixable",
  "ci-still-red",
  "ci-cancelled",
  "code-scanning-alerts",
  "dirty-worktree",
  "head-diverged",
  "off-branch",
  "rate-limited",
  "rebase-exhausted",
  "review-comments-incomplete",
  "worker-not-started",
]);

const CI_PARKS: ReadonlySet<NeedsHumanReason> = new Set<NeedsHumanReason>([
  "ci-unfixable",
  "ci-still-red",
  "ci-cancelled",
  "code-scanning-alerts",
]);

/** Per task: when a blocking point was first seen on the head it now has. */
const firstBlocking = new Map<number, { headSha: string; at: number }>();

export function dropFirstBlocking(taskId: number): void {
  firstBlocking.delete(taskId);
}

export function firstBlockingTaskIds(): number[] {
  return [...firstBlocking.keys()];
}

function latestChecks(current: CurrentCiStatus) {
  return current.checkRuns?.ok ? latestCheckRunsByName(current.checkRuns.runs) : [];
}

function isCiRunning(current: CurrentCiStatus): boolean {
  return [...current.runs, ...latestChecks(current)].some((r) => r.conclusion === null);
}

function classifyCi(current: CurrentCiStatus): NextStepFacts["ci"] {
  // Unanswered checks: the red-CI return stands down, so nothing is called red.
  if (current.checkRuns?.ok === false) return "unknown";
  const { redChecks, split } = workerCiFailures(current, current.checkRuns?.runs ?? []);
  if (redChecks.length > 0 || split.others.length > 0) return "failed";
  if (!current.runsAnswered) return "unknown";
  if (isCiRunning(current)) return "pending";
  if (!current.checkRuns) return "unknown";
  const checks = latestChecks(current);
  // A cancelled or code-scanning check blocks the merge, as does a run waiting
  // for approval; a cancelled workflow run beside a passing one does not count.
  if (checks.some((c) => !isPassingCheckConclusion(c.conclusion))) return "unknown";
  if (current.runs.some((r) => r.conclusion === "action_required")) return "unknown";
  return [...current.runs, ...checks].some(
    (r) => r.conclusion === "success" || r.conclusion === "neutral",
  )
    ? "passed"
    : "unknown";
}

/** Does a CI park still hold this head? The same test `releaseGreenRedCiPark`
 * lifts it by. A code-scanning park yields to a failure that is the worker's. */
function ciParkStands(
  task: typeof tasks.$inferSelect,
  current: CurrentCiStatus,
  ci: NextStepFacts["ci"],
): boolean {
  if (task.lastReviewedHeadSha !== current.headSha) return false;
  if (task.needsHumanReason === "code-scanning-alerts" && ci === "failed") return false;
  const checks = latestChecks(current);
  const green =
    (current.status === "success" || (current.status === null && current.runsAnswered)) &&
    checks.length > 0 &&
    checks.every((c) => isPassingCheckConclusion(c.conclusion));
  return !green;
}

function operatorHold(
  task: typeof tasks.$inferSelect,
  current: CurrentCiStatus,
  ci: NextStepFacts["ci"],
): string | null {
  const reason = task.needsHumanReason;
  if (reason !== null) {
    if (!SELF_CLEARING_HOLDS.has(reason)) return reason;
    if (CI_PARKS.has(reason) && ciParkStands(task, current, ci)) return reason;
  }
  const hold = task.autoApproveHold;
  return hold && OPERATOR_HOLDS.has(hold) ? hold : null;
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
  comments: PrCommentRead | undefined,
): NextStepFacts {
  const review = reviewState(task);
  const batch = comments?.kind === "read" ? comments : null;
  const points = {
    conflict:
      current.mergeable === false || current.mergeableState === "dirty"
        ? true
        : current.mergeable === null
          ? null
          : false,
    ci: classifyCi(current),
    review,
    prComments:
      comments?.kind === "none"
        ? 0
        : batch
          ? batch.approvedBatch
            ? 0
            : batch.newComments.length
          : null,
    suggestionsOpen:
      (batch?.approvedBatch === true && batch.nits === null) ||
      (review === "approved-with-suggestions" && task.openReviewPoints !== null),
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
    ciRunning: isCiRunning(current),
    operatorHold: operatorHold(task, current, points.ci),
    lastPrCommentAt: batch?.newestCommentAt.getTime() ?? null,
    firstBlockingAt: seen?.at ?? null,
    roundsUsed: task.autoReturnRounds,
    roundsLimit: resolveMaxAutoReturnRounds(project, installRoundsCap),
  };
}
