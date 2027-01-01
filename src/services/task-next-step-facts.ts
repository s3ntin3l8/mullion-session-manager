// The facts `decideNextStep` reads (#4511), built from the task row and the
// lookups the sweep already made. No GitHub call, no DB write.

import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { isPassingCheckConclusion, latestCheckRunsByName } from "./github.js";
import { shouldReadCheckRuns, workerCiFailures } from "./task-ci-failures.js";
import type { PrCommentRead } from "./task-pr-comments.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import {
  openPoints,
  type NextStepDecision,
  type NextStepFacts,
  type NextStepSource,
} from "./task-next-step.js";
import { isApprovingVerdict } from "./task-prompt.js";
import type { RebaseConflictInfo } from "./task-prompt-git.js";
import { alertCheckNote, isCodeScanningCheck } from "./task-ci-return-hold.js";
import type { fetchCurrentCiStatus } from "./task-review-gate.js";
import { hasIngestedCurrentReview, hasReviewHandle } from "./task-review-handle.js";
import { isTaskBusy } from "./task-slow-work.js";
import { isParkedWithoutCommit } from "./task-unchanged-round.js";
import { MAX_REBASE_OUTRUNS } from "./worker-rapid-exit.js";

type CurrentCiStatus = NonNullable<Awaited<ReturnType<typeof fetchCurrentCiStatus>>>;

type NeedsHumanReason = NonNullable<(typeof tasks.$inferSelect)["needsHumanReason"]>;

/** The `needsHumanReason` values the flow lifts or re-checks itself. Every
 * other one holds until a person acts. */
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

export const CI_PARKS: ReadonlySet<NeedsHumanReason> = new Set<NeedsHumanReason>([
  "ci-unfixable",
  "ci-still-red",
  "ci-cancelled",
  "code-scanning-alerts",
]);

/** Per task: when a blocking point was first seen on the head it now has. The
 * head is null while GitHub has not been read. */
const firstBlocking = new Map<number, { headSha: string | null; at: number }>();

/** Per task: the head Mullion's own rebase met a conflict on. GitHub can call
 * such a pull request mergeable, and the task would then be approved again with
 * no round. In memory: after a restart the merge sweep's rebase finds it again. */
const rebaseConflicts = new Map<number, { headSha: string; conflicts?: RebaseConflictInfo }>();

export function noteRebaseConflict(
  taskId: number,
  headSha: string,
  conflicts?: RebaseConflictInfo,
): void {
  rebaseConflicts.set(taskId, { headSha, conflicts });
}

/** The conflict noted for this head, if any. */
export function rebaseConflictOn(taskId: number, headSha: string) {
  const noted = rebaseConflicts.get(taskId);
  return noted?.headSha === headSha ? noted : undefined;
}

/** What the last `decision` line of a task said, to log a change only. */
const lastLogged = new Map<number, string>();

/** Drops what is remembered of tasks that left `reviewing`. A busy task is
 * kept: its visit is still running. */
export function pruneNextSteps(reviewingTaskIds: readonly number[]): void {
  const reviewing = new Set(reviewingTaskIds);
  for (const taskId of new Set([
    ...firstBlocking.keys(),
    ...lastLogged.keys(),
    ...rebaseConflicts.keys(),
  ])) {
    if (reviewing.has(taskId) || isTaskBusy(taskId)) continue;
    firstBlocking.delete(taskId);
    lastLogged.delete(taskId);
    rebaseConflicts.delete(taskId);
  }
}

export function logDecision(
  app: FastifyInstance,
  taskId: number,
  headSha: string | null,
  facts: NextStepFacts,
  decision: NextStepDecision,
): void {
  const said = JSON.stringify([headSha, decision]);
  if (lastLogged.get(taskId) === said) return;
  lastLogged.set(taskId, said);
  const sinceFirstBlockingMs =
    facts.firstBlockingAt === null ? null : facts.now - facts.firstBlockingAt;
  app.log.info({ taskId, headSha, ...decision, sinceFirstBlockingMs }, "task next-step: decision");
}

function latestChecks(current: CurrentCiStatus) {
  return current.checkRuns?.ok ? latestCheckRunsByName(current.checkRuns.runs) : [];
}

function isCiRunning(current: CurrentCiStatus): boolean {
  return [...current.runs, ...latestChecks(current)].some((r) => r.conclusion === null);
}

/** A lookup GitHub did not answer: the head's CI may still be anything. */
function isCiUnread(current: CurrentCiStatus): boolean {
  return !current.runsAnswered || (shouldReadCheckRuns(current) && !current.checkRuns?.ok);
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

/** Has every check on this head finished and passed, with the Actions runs
 * green too (or none at all)? */
function isHeadGreen(current: CurrentCiStatus): boolean {
  const checks = latestChecks(current);
  return (
    (current.status === "success" || (current.status === null && current.runsAnswered)) &&
    checks.length > 0 &&
    checks.every((c) => isPassingCheckConclusion(c.conclusion))
  );
}

/** What says a code-scanning alert is open: the red checks, else the
 * conversation the worker was already sent back for. */
export function codeScanningNote(
  current: CurrentCiStatus | null,
  comments: PrCommentRead,
): string | null {
  const red = current?.checkRuns?.ok
    ? workerCiFailures(current, current.checkRuns.runs).alerts
    : [];
  if (red.length > 0) return alertCheckNote(red);
  return comments.kind === "read" || comments.kind === "none"
    ? (comments.alertThread ?? null)
    : null;
}

/** A read that failed or is not finished never counts as "no alerts": the hold
 * then stands. */
function hasOpenAlerts(
  task: typeof tasks.$inferSelect,
  current: CurrentCiStatus | null,
  comments: PrCommentRead,
): boolean {
  if (codeScanningNote(current, comments) !== null) return true;
  if (task.needsHumanReason !== "code-scanning-alerts") return false;
  const checks = current ? latestChecks(current) : [];
  const read =
    checks.length > 0 &&
    checks.filter(isCodeScanningCheck).every((c) => isPassingCheckConclusion(c.conclusion)) &&
    (comments.kind === "read" || comments.kind === "none");
  return !read;
}

/** Is what a CI or code-scanning hold names over on the head it was taken on?
 * A hold that only yields to a point a round can take up is not: it stays, with
 * its re-run count and blocker issue, until that round starts. */
export function isCiParkOver(
  task: typeof tasks.$inferSelect,
  current: CurrentCiStatus | null,
  alerts: boolean,
): boolean {
  if (!current || !CI_PARKS.has(task.needsHumanReason!)) return false;
  if (task.lastReviewedHeadSha !== current.headSha) return false;
  return task.needsHumanReason === "code-scanning-alerts" ? !alerts : isHeadGreen(current);
}

/** The last round was for the conflict and did not get the branch onto a newer
 * base (task-conflict-return.ts), or the base has outrun it too often. */
export function isConflictSpent(task: typeof tasks.$inferSelect): boolean {
  return (
    (task.lastAutoReturnReason === "conflict" && task.conflictReturnProgress !== true) ||
    task.rebaseOutrunCount >= MAX_REBASE_OUTRUNS
  );
}

function operatorHold(
  task: typeof tasks.$inferSelect,
  current: CurrentCiStatus | null,
  points: NextStepSource[],
): string | null {
  const reason = task.needsHumanReason;
  if (reason === null) return null;
  if (isParkedWithoutCommit(task)) return reason;
  // With nothing left to send, the failed return is history.
  if (reason === "review-return-failed") return points.length > 0 ? reason : null;
  if (!SELF_CLEARING_HOLDS.has(reason)) return reason;
  // Code scanning is a fact of its own (`alerts`), not an operator hold.
  if (!CI_PARKS.has(reason) || reason === "code-scanning-alerts") return null;
  if (!current) return reason;
  // It yields to a point a round can take up beside it.
  if (points.some((p) => p.source === "review" || p.source === "pr-comment")) return null;
  return task.lastReviewedHeadSha !== current.headSha || isHeadGreen(current) ? null : reason;
}

function reviewState(task: typeof tasks.$inferSelect): NextStepFacts["review"] {
  if (hasIngestedCurrentReview(task)) {
    const verdict = task.lastReviewVerdict;
    if (task.lastReviewUnfinished && isApprovingVerdict(verdict)) return "unfinished";
    if (verdict === "changes-requested" || verdict === "approved-with-suggestions") return verdict;
    // "inconclusive" or none: the head still needs a review.
    return isApprovingVerdict(verdict) ? "approved" : "none";
  }
  return hasReviewHandle(task) ? "running" : "none";
}

/** What the visit could read of the pull request. Without one there is nothing
 * to wait for; one that could not be read counts as pending. */
function prFacts(
  task: typeof tasks.$inferSelect,
  current: CurrentCiStatus | null,
): Pick<NextStepFacts, "conflict" | "ci" | "ciRunning"> {
  if (task.prNumber === null) return { conflict: false, ci: "passed", ciRunning: false };
  if (!current) return { conflict: null, ci: "pending", ciRunning: true };
  const dirty =
    current.mergeable === false ||
    current.mergeableState === "dirty" ||
    rebaseConflictOn(task.id, current.headSha) !== undefined;
  return {
    conflict: dirty ? true : current.mergeable === null ? null : false,
    ci: classifyCi(current),
    ciRunning: isCiRunning(current) || isCiUnread(current),
  };
}

export function nextStepFacts(
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: CurrentCiStatus | null,
  now: number,
  /** The install-wide `taskMaster.maxAutoReturnRounds`. */
  installRoundsCap: number,
  comments: PrCommentRead,
): NextStepFacts {
  const batch = comments.kind === "read" ? comments : null;
  const facts = {
    ...prFacts(task, current),
    review: reviewState(task),
    prComments:
      comments.kind === "none" ? 0 : batch ? (batch.nits ? 0 : batch.newComments.length) : null,
  };
  const points = openPoints(facts);

  const headSha = current?.headSha ?? null;
  let seen = firstBlocking.get(task.id);
  if (seen && headSha !== null) {
    seen.headSha ??= headSha;
    if (seen.headSha !== headSha) {
      firstBlocking.delete(task.id);
      seen = undefined;
    }
  }
  // Everything was read and nothing is open: the next point starts its own wait.
  if (points.length === 0 && facts.ci === "passed" && facts.prComments !== null) {
    firstBlocking.delete(task.id);
    seen = undefined;
  }
  if (!seen && points.some((p) => p.blocking)) {
    seen = { headSha, at: now };
    firstBlocking.set(task.id, seen);
  }

  return {
    ...facts,
    now,
    alerts: hasOpenAlerts(task, current, comments),
    operatorHold: operatorHold(task, current, points),
    lastPrCommentAt: batch?.newestCommentAt.getTime() ?? null,
    firstBlockingAt: seen?.at ?? null,
    conflictSpent: isConflictSpent(task),
    roundsUsed: task.autoReturnRounds,
    roundsLimit: resolveMaxAutoReturnRounds(project, installRoundsCap),
  };
}
