import type { RelayTargetKind } from "./hermes-target-lines.js";

/**
 * Refusals the review relay raises (issue #3891). This module imports no
 * sibling: the run index and the dispatch path import these classes, never
 * the other way round.
 */

export class ReviewCooldownError extends Error {
  constructor(
    readonly retryAfterSeconds: number,
    /** The commit whose review is being throttled (issue #1703). */
    readonly headSha?: string,
    /** The target's kind — a triage request is throttled separately (issue #1629). */
    readonly kind: RelayTargetKind = "pull_request",
  ) {
    super(
      headSha
        ? `A review of this commit (${headSha.slice(0, 7)}) was requested recently — wait ${retryAfterSeconds}s before requesting another, or request a review of the new head commit right away`
        : kind === "issue"
          ? `A triage of this issue was requested recently — wait ${retryAfterSeconds}s before requesting another`
          : `A review of this PR was requested recently — wait ${retryAfterSeconds}s before requesting another`,
    );
    this.name = "ReviewCooldownError";
  }
}

/**
 * The content has already been reviewed (issue #1749).
 *
 * The review's range is empty: the commit the reviewer last demonstrably
 * reviewed has the head's content (it is the head, or has its tree), so there is
 * nothing new to review. Dispatching a run for an empty range is how the same
 * diff got reviewed twice — the key would be `<head>..<head>`, a key the
 * previous round never used, so it looked like a fresh request.
 */
export class ReviewAlreadyLandedError extends Error {
  /** `reviewedSha` is the reviewed commit — the head itself, or one with its tree. */
  constructor(readonly reviewedSha: string) {
    super(
      `A review of this content already landed (at ${reviewedSha.slice(0, 7)}) — there is nothing new to review. ` +
        `Push a change to ask for another round, or dismiss that review first`,
    );
    this.name = "ReviewAlreadyLandedError";
  }
}

/**
 * The review bot already approved this pull request, so a request for another
 * round is refused (`reviewRelay.reReviewAfterApproval`).
 *
 * Small suggestions that come with an approval are targeted fixes that do not
 * change the verdict; reviewing each fix produces the next round of nits, and
 * the cycle never ends. The agent applies the suggestions and pushes. `force`
 * is for the cases that do need another look: the change grew beyond the
 * suggestions, or a human asked for it.
 */
export class ReviewApprovedError extends Error {
  constructor() {
    // No commit is named: a review's commit_id is re-pointed at the head by an
    // "Update branch" or a force-push, so it is not reliable evidence of what
    // was approved.
    super(
      `The review bot already approved this pull request. ` +
        `Apply its suggestions and push without another review round. ` +
        `Pass force only if the change grew beyond them, or a human asked for another review`,
    );
    this.name = "ReviewApprovedError";
  }
}

/** The run id is unknown to this Mullion (never dispatched here, or the server restarted). */
export class ReviewRunNotFoundError extends Error {
  constructor() {
    super("No such review run — it was not dispatched by this Mullion, or the server restarted");
    this.name = "ReviewRunNotFoundError";
  }
}

/**
 * A review of this target is already in flight (issue #1749).
 *
 * The refusal is the point: an agent that asked again because the first
 * request "took too long" used to get a SECOND review queued behind the
 * first, so the delay grew with every retry. Now the answer is the run id of
 * the review that is already working — wait for it, or stop it deliberately.
 */
export class ReviewInFlightError extends Error {
  constructor(
    readonly runId: string,
    /** The commit the running review covers, when known. */
    readonly headSha?: string,
    /** The target's kind — a triage is not a review (issue #1629). */
    readonly kind: RelayTargetKind = "pull_request",
  ) {
    super(
      kind === "issue"
        ? `A triage of this issue is already in flight (run ${runId}) — wait for it, or stop it with stop_review, instead of requesting another one`
        : `A review of this pull request is already in flight (run ${runId}) — wait for it, or stop it with stop_review, instead of requesting another one`,
    );
    this.name = "ReviewInFlightError";
  }
}

/** A session tried to stop a run another session dispatched. */
export class ReviewRunForbiddenError extends Error {
  constructor() {
    super("That review run was dispatched by a different session");
    this.name = "ReviewRunForbiddenError";
  }
}
