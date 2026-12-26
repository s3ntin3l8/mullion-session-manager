import { isApprovingVerdict } from "./task-prompt.js";
import { hasIngestedCurrentReview } from "./task-review-handle.js";
import type { ApprovalState, ReviewPhase } from "../shared/types.js";
import { isParkedWithoutCommit } from "./task-unchanged-round.js";
export type { ApprovalState } from "../shared/types.js";

export interface ApprovalStateRow {
  status: string;
  /** With `needsHumanReason`, says the last round added no commit. */
  roundOwesCommit?: boolean | null;
  prNumber: number | null;
  reviewSessionId: number | null;
  reviewFindingsIngestedSessionId: number | null;
  reviewRunId: string | null;
  reviewRunIngestedId: string | null;
  lastReviewVerdict: string | null;
  projectAutoApprove: boolean | null;
  /** #4619 — a feature build is approved by a person. */
  featureMode?: boolean | null;
  /** Optional so a row that omits it reads as none. */
  needsHumanReason?: string | null;
  /** The terminal failed-post hold, which sits beside any other reason (withAutoReturnCapped). */
  reviewPostFailed?: boolean;
  /** The ingested review ended unfinished (#3348). Optional so a row that omits it reads as finished. */
  lastReviewUnfinished?: boolean | null;
  /** The push is held for an approved task to merge (task-ahead-hold.ts). */
  aheadHoldNote?: string | null;
}

// #2234 — an approving review whose findings are in leaves the task waiting
// on an approval. `awaiting-human` = a human has to Approve. `auto-pending` =
// the approve sweep (task-reconciler-auto-approve.ts's processAutoApprovals)
// will take it, so it applies that sweep's own gates: the project auto-approves, the task
// has a PR number, and Task Master is enabled. If the project auto-approves
// but a gate fails (no PR yet, Task Master off) the sweep will never act, so
// the honest state is `awaiting-human`, not a promise the machine won't keep.
// Shared by the board (routes/tasks.ts) and the approval push
// (notifyApprovalsAwaitingHuman, #2252) so the two can never disagree.
export function deriveApprovalState(
  row: ApprovalStateRow,
  taskMasterEnabled: boolean,
): ApprovalState | null {
  const approved =
    row.status === "reviewing" &&
    hasIngestedCurrentReview(row) &&
    isApprovingVerdict(row.lastReviewVerdict);
  if (!approved) return null;
  // #4523 — the approval does not cover what the worktree holds; the card says so.
  if (row.needsHumanReason === "off-branch") return null;
  if (isParkedWithoutCommit(row)) return "awaiting-human";
  // A held round is not on GitHub yet: it asks nothing of a human.
  if (row.aheadHoldNote) return null;
  // A turn-capped Hermes review can still read as approving; the sweep will
  // not merge it (#3348). A row that omits the flag (or a session review,
  // which never sets it) reads as finished.
  if (row.lastReviewUnfinished === true) return "awaiting-human";
  // The approving review never reached GitHub: the approve sweep stands down
  // (holdsForReviewPost) until a human acts.
  if (row.needsHumanReason === "review-post-failed" || row.reviewPostFailed === true) {
    return "awaiting-human";
  }
  const sweepWillApprove =
    !!row.projectAutoApprove && !row.featureMode && row.prNumber !== null && taskMasterEnabled;
  return sweepWillApprove ? "auto-pending" : "awaiting-human";
}

export interface ReviewPhaseRow {
  /** #4610 — set with no review: waiting on the reviewer's usage limit. */
  reviewProviderLimitedSessionId?: number | null;
  /** The same, on a serialized row: the API's derived field replaces the id. */
  reviewProviderLimit?: object | null;
  status: string;
  /** With `needsHumanReason`, says the last round added no commit. */
  roundOwesCommit?: boolean | null;
  reviewSessionId: number | null;
  /** An external reviewer's run (#2369); optional so a row that omits it reads as none. */
  reviewRunId?: string | null;
  needsHumanReason?: string | null;
  rebaseStartedAt: Date | null;
  worktreePath: string | null;
  /** The rebase retry's hold (holdRateLimitedRebase); optional so a row that omits it reads as none. */
  rapidExitRetryAfter?: Date | null;
  /** The provider's rate-limit text the hold was stamped with. */
  rateLimitMessage?: string | null;
  /** No pull request exists yet; with `githubSyncError` it means the branch has no PR because the push or the PR creation failed. */
  prNumber?: number | null;
  /** The last GitHub sync/push failure; optional so a row that omits it reads as none. */
  githubSyncError?: string | null;
  /** The push is held (task-ahead-hold.ts); the card says why itself. */
  aheadHoldNote?: string | null;
}

/** What the spawn pass needs to be willing to start a reviewer at all. */
export interface ReviewPhaseContext {
  taskMasterEnabled: boolean;
  /** A review agent resolves for this task (task / issue body / project / install). */
  reviewerConfigured: boolean;
}

/**
 * The spawn pass's own eligibility for a task, as ONE predicate:
 * `processPendingReviewSpawns` (task-reconciler-review-spawn.ts) asks it
 * before starting a reviewer, and `deriveReviewPhase` asks it before
 * announcing one is coming, so the two cannot drift. Task Master on, a worktree to review in, and a review
 * agent that resolves. (The rebase hold-back and the CI wait are timing, not
 * eligibility, and stay with their own callers.)
 */
export function canSpawnReviewer(
  row: { worktreePath: string | null },
  ctx: ReviewPhaseContext,
): boolean {
  return ctx.taskMasterEnabled && ctx.reviewerConfigured && row.worktreePath !== null;
}

export interface ReviewPhaseResult {
  reviewPhase: ReviewPhase | null;
  /** Epoch ms when the held-back reviewer becomes eligible to spawn (`rebasing`), or when the
   * rate-limited rebase is retried (`rebase-rate-limited`); null otherwise. */
  reReviewAt: number | null;
}

// A `reviewing` task with no live review session is waiting, not stuck, but
// nothing in the payload said so. After an auto-rebase (attemptAutoRebase
// clears reviewSessionId) the fresh reviewer is held back until
// `rebaseStartedAt` is older than the stale window — the same gate
// processPendingReviewSpawns applies, so `staleMs` is passed in rather than
// duplicated (task-reconciler.ts imports this module, so it can't import the
// constant back). `rebasing` = inside that window; `awaiting-review` = no
// reviewer yet and no rebase holding it (CI wait / pending spawn).
// `rebase-rate-limited` = the rebase worker's provider rate-limited it, so the
// retry (and the review behind it) waits for the quota's reset
// (`rapidExitRetryAfter`, which the reviewer passes honour too).
// `push-failed` = no PR and a `githubSyncError`: GitHub has no PR for the
// branch (push refused, or PR creation failed), so nothing can review it until
// a human fixes the recorded error.
//
// Like deriveApprovalState, only a promise the machine will keep: when the
// spawn pass would never start a reviewer (`canSpawnReviewer`) there is no
// "re-review" or "waiting" phase to announce. Task Master off, or no worktree,
// says nothing. A task with Task Master on and a worktree but NO review agent
// is `no-reviewer`: the one state where the drawer should say why nothing will
// start (a human reviews it), instead of going silent.
export function deriveReviewPhase(
  row: ReviewPhaseRow,
  staleMs: number,
  ctx: ReviewPhaseContext,
  now: number = Date.now(),
): ReviewPhaseResult {
  const none = { reviewPhase: null, reReviewAt: null };
  if (row.status !== "reviewing" || row.reviewSessionId !== null) return none;
  // #4610 — waiting on the reviewer's usage limit, which the card says itself.
  if (typeof row.reviewProviderLimitedSessionId === "number" || row.reviewProviderLimit)
    return none;
  if (row.needsHumanReason === "off-branch") return none; // #4523 — nothing will start
  if (isParkedWithoutCommit(row)) return none;
  if (row.aheadHoldNote) return none; // no review until the push
  // A dispatched run is a live review, like a session: nothing is "coming".
  if (typeof row.reviewRunId === "string") return none;
  if (!canSpawnReviewer(row, ctx)) {
    return ctx.taskMasterEnabled && row.worktreePath !== null
      ? { reviewPhase: "no-reviewer", reReviewAt: null }
      : none;
  }
  const retryAt = row.rapidExitRetryAfter?.getTime() ?? null;
  if (retryAt !== null && now < retryAt && row.rateLimitMessage) {
    return { reviewPhase: "rebase-rate-limited", reReviewAt: retryAt };
  }
  if (row.rebaseStartedAt !== null) {
    const reReviewAt = row.rebaseStartedAt.getTime() + staleMs;
    if (now < reReviewAt) return { reviewPhase: "rebasing", reReviewAt };
  }
  if (row.needsHumanReason === "head-diverged") {
    return { reviewPhase: "head-diverged", reReviewAt: null };
  }
  // No PR and a recorded sync error: GitHub has no PR for the branch (push or PR
  // creation failed), so no review can start. A stale error on a task that has a PR is not this.
  if (row.prNumber === null && typeof row.githubSyncError === "string" && row.githubSyncError) {
    return { reviewPhase: "push-failed", reReviewAt: null };
  }
  return { reviewPhase: "awaiting-review", reReviewAt: null };
}
