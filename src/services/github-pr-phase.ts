// Pure PR "phase" derivation — the single answer to "what does this PR need
// from me next?", shared by every badge (sidebar list, session row, rail
// badge) so they can never disagree. No I/O, no imports beyond a type: kept
// out of github.ts so the frontend-facing shape can be unit-tested alone.

import type { GitHubCiStatus } from "../shared/types.js";
import type { RelayReviewState, PrMergeable, PrPhase, PrReviewDecision } from "../shared/types.js";
export type { PrMergeable, PrPhase, PrReviewDecision } from "../shared/types.js";

export interface PrPhaseInput {
  /** False when the review fields are still their defaults (not fetched). */
  reviewStateKnown: boolean;
  isDraft: boolean;
  mergeable: PrMergeable;
  mergeStateStatus: string | null;
  reviewDecision: PrReviewDecision;
  requestedReviewers: readonly string[];
  /** Latest OPINIONATED review per reviewer (`reviewDecision` is null on a
   *  repo with no required-review rule even when someone asked for changes). */
  reviewers: readonly { state: string; recovered?: boolean }[];
  /** A COMMENTED review landed (from `ReviewSummary.commented`). Only picks
   *  `reviewed` over `review_pending`; it never affects merge gating. */
  hasCommentedReview?: boolean;
  /** Open review conversations; null/omitted = not fetched. */
  unresolvedThreads?: number | null;
  ciStatus: GitHubCiStatus;
  /**
   * True when the PR's head runs were actually fetched. A null `ciStatus`
   * is ambiguous (no runs / all skipped / lookup failed), so "ready" needs
   * either this or GitHub's own CLEAN merge state. Omitted = assume known
   * (callers that never track it keep their behaviour).
   */
  ciFetched?: boolean;
  /**
   * How far the head is behind its base (REST compare); null/omitted = unknown.
   * GitHub's `BEHIND` is a collapsed state and can disagree with ancestry
   * (lazygit#5975: BEHIND with behind_by 0); an answer of exactly 0 overrules it.
   */
  behindBy?: number | null;
}

/**
 * GitHub says the PR cannot merge as it stands because it conflicts with its
 * base. The one definition of "conflict": the phase badge, the merge action bar
 * and the "Fix in session" prompt all read it, so they cannot disagree. `UNKNOWN`
 * / null (GitHub still computing after a push) is not a conflict, and neither is
 * `BEHIND` (the head merely lags its base).
 */
export function hasMergeConflict(pr: { mergeable: PrMergeable }): boolean {
  return pr.mergeable === "CONFLICTING";
}

export function derivePrPhase(pr: PrPhaseInput): PrPhase {
  // Only a COMMENTED review and no approval: a landed review that did not clear the PR.
  const waiting = (): PrPhase =>
    pr.hasCommentedReview === true && !pr.reviewers.some((r) => r.state === "APPROVED")
      ? "reviewed"
      : "review_pending";
  if (pr.isDraft) return "draft";
  if (!pr.reviewStateKnown) {
    if (pr.ciStatus === "failure") return "ci_failing";
    if (pr.ciStatus === "in_progress") return "ci_pending";
    return "unknown";
  }
  if (hasMergeConflict(pr)) return "conflicts";
  if (pr.ciStatus === "failure") return "ci_failing";
  if (
    pr.reviewDecision === "CHANGES_REQUESTED" ||
    (pr.reviewDecision === null && pr.reviewers.some((r) => r.state === "CHANGES_REQUESTED")) ||
    // GitHub's decision does not account for a review it left out of the
    // opinionated list (a bot's), so it cannot vouch against one.
    pr.reviewers.some((r) => r.recovered === true && r.state === "CHANGES_REQUESTED")
  ) {
    return "changes_requested";
  }
  if (pr.reviewDecision === "REVIEW_REQUIRED") return waiting();
  // No review requirement configured (decision is null) but someone was
  // asked, or branch protection still reports the PR as blocked.
  if (pr.reviewDecision === null && pr.requestedReviewers.length > 0) return waiting();
  // Updating a head the compare says is not behind would be refused, so read it
  // as no longer BEHIND. An unanswered thread lookup (null) is not "nothing
  // blocks": it reads as BLOCKED, which the branch below turns into `unknown`.
  const mergeState =
    pr.mergeStateStatus === "BEHIND" && pr.behindBy === 0
      ? pr.unresolvedThreads === null || (pr.unresolvedThreads ?? 0) > 0
        ? "BLOCKED"
        : "CLEAN"
      : pr.mergeStateStatus;
  if (mergeState === "BEHIND" && pr.ciStatus !== "in_progress") return "behind";
  if (mergeState === "BLOCKED" && pr.ciStatus !== "in_progress") {
    // null = the thread lookup did not answer: nothing says what blocks it.
    if (pr.unresolvedThreads === null) return "unknown";
    if ((pr.unresolvedThreads ?? 0) === 0) {
      // An approved PR waits for no review, whatever else GitHub holds it for.
      const approved =
        pr.reviewDecision === "APPROVED" ||
        (pr.reviewDecision === null && pr.reviewers.some((r) => r.state === "APPROVED"));
      if (!approved) return waiting();
      // With CI never read, a check may be what blocks it.
      return pr.ciFetched === false ? "unknown" : "blocked";
    }
    // Open conversations are the likely blocker — unless CI was never read, when
    // a required check that did not report may be, which `unknown` below says.
    if (pr.ciFetched !== false) return "threads_unresolved";
  }
  if (pr.ciStatus === "in_progress") return "ci_pending";
  if (pr.ciFetched === false && mergeState !== "CLEAN") return "unknown";
  return "ready_to_merge";
}

/** The slice of a PR the change-detection compares (and later notifies on). */
export interface PrSnapshot {
  number: number;
  headSha: string;
  isDraft: boolean;
  ciStatus: GitHubCiStatus;
  reviewDecision: PrReviewDecision;
  mergeable: PrMergeable;
  unresolvedThreads: number | null;
  commentCount: number | null;
  prPhase: PrPhase;
  /** The review relay's state for the PR (issue #1744): null when it has no run. */
  relayState: RelayReviewState["state"] | null;
  /** The landed review's verdict, so "Review posted" reaches the panel by push. */
  relayVerdict: string | null;
  /** The relay run the state describes, so a second round landing reads as new. */
  relayRunId: string | null;
}

export interface PrChange {
  number: number;
  kind: "opened" | "closed" | "updated";
  before: PrSnapshot | null;
  after: PrSnapshot | null;
}

export function snapshotPr(
  pr: Omit<PrSnapshot, "relayState" | "relayVerdict" | "relayRunId"> & {
    relayReview?: RelayReviewState;
  },
): PrSnapshot {
  return {
    number: pr.number,
    headSha: pr.headSha,
    isDraft: pr.isDraft,
    ciStatus: pr.ciStatus,
    reviewDecision: pr.reviewDecision,
    // UNKNOWN is GitHub still computing mergeability (right after a push);
    // it flips to MERGEABLE/CONFLICTING moments later, so it isn't a change.
    mergeable: pr.mergeable === "UNKNOWN" ? null : pr.mergeable,
    unresolvedThreads: pr.unresolvedThreads,
    commentCount: pr.commentCount,
    prPhase: pr.prPhase,
    relayState: pr.relayReview?.state ?? null,
    relayVerdict: pr.relayReview?.verdict ?? null,
    relayRunId: pr.relayReview?.runId ?? null,
  };
}

/**
 * What changed between two polls of one repo's open PRs. A PR missing from
 * `next` is reported as `closed` (merged or closed — the poller can't tell
 * which). Order: opened, updated, closed, each by PR number.
 */
export function diffPrSnapshots(
  prev: ReadonlyMap<number, PrSnapshot>,
  next: readonly PrSnapshot[],
): PrChange[] {
  const changes: PrChange[] = [];
  const seen = new Set<number>();
  for (const after of [...next].sort((a, b) => a.number - b.number)) {
    seen.add(after.number);
    const before = prev.get(after.number) ?? null;
    if (!before) {
      changes.push({ number: after.number, kind: "opened", before: null, after });
    } else if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push({ number: after.number, kind: "updated", before, after });
    }
  }
  for (const [number, before] of [...prev.entries()].sort((a, b) => a[0] - b[0])) {
    if (!seen.has(number)) changes.push({ number, kind: "closed", before, after: null });
  }
  return changes;
}
