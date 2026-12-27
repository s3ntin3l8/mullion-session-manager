// One decision for a `reviewing` task's next step (#4511): from the facts about
// its pull request, one step and one reason. Pure: no I/O, and `now` is a fact.
// Nothing acts on it yet; task-next-step-shadow.ts only logs it.

export type TaskNextStep = "wait" | "repair" | "review" | "merge" | "human";

export type NextStepSourceName = "conflict" | "ci" | "review" | "pr-comment" | "suggestion";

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
  /** The review of the current head. */
  review: "none" | "running" | "changes-requested" | "approved" | "approved-with-suggestions";
  /** A check run or an Actions run has no conclusion yet. */
  ciRunning: boolean;
  /** Unanswered PR comments; null when they could not all be read. */
  prComments: number | null;
  lastPrCommentAt: number | null;
  /** When the first blocking point on this head was seen. */
  firstBlockingAt: number | null;
  roundsUsed: number;
  roundsLimit: number;
  /** An approval left suggestions no round has taken up yet. */
  suggestionsOpen: boolean;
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
  facts: Pick<NextStepFacts, "conflict" | "ci" | "review" | "prComments" | "suggestionsOpen">,
): NextStepSource[] {
  const points: NextStepSource[] = [];
  if (facts.conflict === true) points.push({ source: "conflict", blocking: true });
  if (facts.ci === "failed") points.push({ source: "ci", blocking: true });
  if (facts.review === "changes-requested") points.push({ source: "review", blocking: true });
  if ((facts.prComments ?? 0) > 0) points.push({ source: "pr-comment", blocking: true });
  if (facts.suggestionsOpen) {
    points.push({ source: "suggestion", blocking: false });
  }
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
    if (facts.roundsUsed >= facts.roundsLimit) return decide("human", "round-limit");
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
        (facts.ci === "pending" || facts.ciRunning || facts.conflict === null));
    const collectingFor = facts.now - (facts.firstBlockingAt ?? facts.now);
    if (pending && collectingFor < (facts.maxCollectMs ?? DEFAULT_MAX_COLLECT_MS)) {
      return decide("wait", "collecting");
    }
    return decide("repair", "open-points");
  }

  if (facts.conflict === null) return decide("wait", "mergeability-pending");
  if (facts.review === "none") return decide("review", "needs-review");
  if (facts.review === "running") return decide("wait", "review-running");
  if (facts.ci === "pending" || facts.ci === "unknown") return decide("wait", "ci-pending");
  if (sources.some((s) => s.source === "suggestion")) {
    return decide("repair", "suggestions");
  }
  if (facts.prComments === null) return decide("wait", "pr-comments-unknown");
  return decide("merge", "ready");
}
