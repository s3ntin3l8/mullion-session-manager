// One decision for a `reviewing` task's next step (#4511): from the facts about
// its pull request, one step and one reason. Pure: no I/O, and `now` is a fact.
// `attemptAutoApprove` (task-reconciler-auto-approve.ts) acts on it.

export type TaskNextStep = "wait" | "repair" | "review" | "merge" | "human";

export type NextStepSourceName = "conflict" | "ci" | "review" | "pr-comment";

export interface NextStepSource {
  source: NextStepSourceName;
  blocking: boolean;
}

export interface NextStepFacts {
  now: number;
  /** A reason only the operator can clear. */
  operatorHold: string | null;
  /** Null while GitHub is still computing mergeability. */
  conflict: boolean | null;
  ci: "pending" | "passed" | "failed" | "unknown";
  /** The review of the current head; `unfinished` approves without having
   * covered everything. */
  review:
    | "none"
    | "running"
    | "unfinished"
    | "changes-requested"
    | "approved"
    | "approved-with-suggestions";
  /** A check run or an Actions run has no conclusion yet, or could not be read. */
  ciRunning: boolean;
  /** A code-scanning alert is open, or the hold for one could not be re-checked. */
  alerts: boolean;
  /** Unanswered PR comments; null when they could not all be read. */
  prComments: number | null;
  lastPrCommentAt: number | null;
  /** When the first blocking point on this head was seen. */
  firstBlockingAt: number | null;
  roundsUsed: number;
  roundsLimit: number;
  /** Another round for a conflict alone would not help. */
  conflictSpent: boolean;
  maxCollectMs?: number;
  commentQuietMs?: number;
}

export interface NextStepDecision {
  step: TaskNextStep;
  reason: string;
  sources: NextStepSource[];
}

export const DEFAULT_MAX_COLLECT_MS = 15 * 60_000;
export const DEFAULT_COMMENT_QUIET_MS = 5 * 60_000;

/** The open points of a pull request. */
export function openPoints(
  facts: Pick<NextStepFacts, "conflict" | "ci" | "review" | "prComments">,
): NextStepSource[] {
  const points: NextStepSource[] = [];
  if (facts.conflict === true) points.push({ source: "conflict", blocking: true });
  if (facts.ci === "failed") points.push({ source: "ci", blocking: true });
  if (facts.review === "changes-requested") points.push({ source: "review", blocking: true });
  if ((facts.prComments ?? 0) > 0) points.push({ source: "pr-comment", blocking: true });
  return points;
}

/** The first matching rule wins. */
export function decideNextStep(facts: NextStepFacts): NextStepDecision {
  const sources = openPoints(facts);
  const decide = (step: TaskNextStep, reason: string): NextStepDecision => ({
    step,
    reason,
    sources,
  });

  if (facts.operatorHold !== null) return decide("human", "operator");

  const blocking = sources.filter((s) => s.blocking);
  if (blocking.length > 0) {
    // A round for a conflict alone spends none, so it has a bound of its own.
    if (blocking.every((s) => s.source === "conflict")) {
      if (facts.conflictSpent) return decide("human", "conflict-unresolved");
    } else if (facts.roundsUsed >= facts.roundsLimit) {
      return decide("human", "round-limit");
    }
    const quietMs = facts.commentQuietMs ?? DEFAULT_COMMENT_QUIET_MS;
    if (
      blocking.every((s) => s.source === "pr-comment") &&
      facts.lastPrCommentAt !== null &&
      facts.now - facts.lastPrCommentAt < quietMs
    ) {
      return decide("wait", "comments-settling");
    }
    if (facts.conflict === true && facts.review === "none") {
      return decide("repair", "conflict-before-review");
    }
    // A conflicting PR gets no `pull_request` workflow: there is no CI to wait for.
    const pending =
      facts.review === "running" ||
      (facts.conflict !== true &&
        (facts.ci === "pending" ||
          facts.ciRunning ||
          facts.conflict === null ||
          facts.prComments === null));
    const collectingFor = facts.now - (facts.firstBlockingAt ?? facts.now);
    if (pending && collectingFor < (facts.maxCollectMs ?? DEFAULT_MAX_COLLECT_MS)) {
      return decide("wait", "collecting");
    }
    return decide("repair", "open-points");
  }

  if (facts.alerts) return decide("human", "code-scanning");
  if (facts.conflict === null) return decide("wait", "mergeability-pending");
  if (facts.review === "none") return decide("review", "needs-review");
  if (facts.review === "running") return decide("wait", "review-running");
  if (facts.ci === "pending" || facts.ci === "unknown") return decide("wait", "ci-pending");
  if (facts.review === "unfinished") return decide("human", "review-unfinished");
  if (facts.prComments === null) return decide("wait", "pr-comments-unknown");
  return decide("merge", "ready");
}
