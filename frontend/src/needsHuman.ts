import { formatClockTime, formatRelativeUntil } from "./relativeTime.js";
import type { AutoApproveHoldReason, ApprovalState, ReviewPhase } from "../../src/shared/types.js";
export type { ApprovalState } from "../../src/shared/types.js";

// Why Task Master's automatic review loop stopped and is waiting on a human —
// the board card and the task drawer share this wording so they can't drift.
// `null`/"cap" is the original (and still most common) reason: the round cap.
export type NeedsHumanReason =
  | "cap"
  | "no-progress"
  | "finding-persisted"
  | "rebase-exhausted"
  | "blocked-threads"
  | "review-post-failed"
  | "pr-closed"
  | "ci-status-stalled"
  | "review-comments-incomplete"
  | "workflow-merge"
  | "merge-check-cancelled"
  | "ci-unfixable"
  | "ci-still-red"
  | "ci-cancelled"
  | "code-scanning-alerts"
  | "review-inconclusive"
  | "rate-limited"
  | "worker-not-started"
  | "dirty-worktree"
  | "off-branch"
  | "head-diverged"
  | "review-return-failed"
  | "feature-stop";

/** The review-loop reasons that name a parked CI check — red, or (#3604
 * `ci-cancelled`) cancelled and not re-run, or a code-scanning check with alerts
 * (`ciHoldNote` carries the check names and, for `ci-unfixable`, the worker's
 * reason; for `code-scanning-alerts`, the checks' titles). Unlike the round-cap
 * reasons they are shown even while the task still holds an approval, which is
 * exactly when they happen (a CI fix keeps the approval). */
export function isCiHoldReason(
  reason: NeedsHumanReason | null | undefined,
): reason is "ci-unfixable" | "ci-still-red" | "ci-cancelled" | "code-scanning-alerts" {
  return (
    reason === "ci-unfixable" ||
    reason === "ci-still-red" ||
    reason === "ci-cancelled" ||
    reason === "code-scanning-alerts"
  );
}

/** The card-sized stand-in for a `ciHoldNote`: the failing check's name when
 * there is one, else a count. The note is `names` or `names — workerReason`
 * (services/task-ci-return-hold.ts), and the reason can run to a paragraph, so
 * the board card shows this and keeps the full note for its tooltip and the
 * task drawer. Assumes no check name contains ", " (none here does; a
 * multi-parameter matrix name like `build (ubuntu, 20)` would be miscounted). */
export function ciHoldNoteSummary(note: string | null | undefined): string | null {
  if (!note) return null;
  const names = note.split(" — ")[0].split(", ").filter(Boolean);
  if (names.length === 0) return null;
  return names.length === 1 ? names[0] : `${names.length} checks`;
}

/** What a human can do about a parked red check. */
export const CI_HOLD_HINT =
  'Approve the task, then use "Merge anyway" if the failing check is not required. If it is required, fix the cause on the base branch and update this branch, which re-arms the task.';

/** What a human can do about a parked cancelled check (#3604): nothing is
 * broken, the check just has to run again. */
export const CI_CANCELLED_HINT =
  "Re-run the cancelled check on GitHub; the task approves itself once it passes. Pushing a new commit also re-arms the task.";

/** What a human can do about code-scanning alerts: Mullion's worker cannot
 * dismiss them. */
export const CODE_SCANNING_HINT =
  "Triage them on GitHub (fix, or dismiss as false positive), then re-run the check.";

/** The PR's open code-scanning alerts, derived from its URL; null without one. */
export function codeScanningAlertsUrl(prUrl: string | null | undefined): string | null {
  const m = safeGithubUrl(prUrl)?.match(/^(.+)\/pull\/(\d+)\/?$/);
  return m ? `${m[1]}/security/code-scanning?query=pr%3A${m[2]}+is%3Aopen` : null;
}

/** The hint for a parked CI check, by reason. */
export function ciHoldHint(reason: NeedsHumanReason | null | undefined): string {
  if (reason === "code-scanning-alerts") return CODE_SCANNING_HINT;
  return reason === "ci-cancelled" ? CI_CANCELLED_HINT : CI_HOLD_HINT;
}

/** The reasons tied to a merge that cannot proceed. Unlike the review-loop
 * reasons they do not depend on the round cap or its announce stamp. */
export function isMergeNeedsHumanReason(
  reason: NeedsHumanReason | null | undefined,
): reason is
  | "rebase-exhausted"
  | "blocked-threads"
  | "pr-closed"
  | "ci-status-stalled"
  | "review-comments-incomplete"
  | "workflow-merge"
  | "merge-check-cancelled" {
  return (
    reason === "rebase-exhausted" ||
    reason === "blocked-threads" ||
    reason === "pr-closed" ||
    reason === "ci-status-stalled" ||
    reason === "review-comments-incomplete" ||
    reason === "workflow-merge" ||
    reason === "merge-check-cancelled"
  );
}

/** A `reviewing` task parked because its worker's round left nothing to
 * review. The announce stamp is what separates it from a `dirty-worktree` hold
 * a review is still running beside. */
export function isUnchangedRoundPark(task: {
  status: string;
  needsHumanReason: NeedsHumanReason | null;
  autoReturnCapAnnouncedAt: string | null;
}): boolean {
  return (
    task.status === "reviewing" &&
    !!task.autoReturnCapAnnouncedAt &&
    (task.needsHumanReason === "no-progress" || task.needsHumanReason === "dirty-worktree")
  );
}

export function needsHumanText(
  reason: NeedsHumanReason | null | undefined,
  note?: string | null,
  /** "short": a CI-hold note becomes `(name)` / `(N checks)` — the board card. */
  form: "full" | "short" = "full",
  /** The log-derived cause of a parked red check ("CI timed out in x, likely a flake"); replaces the generic text. */
  cause?: string | null,
  /** The issue a `ci-unfixable` park waits on (`tasks.ciBlockerIssue`): the card says so instead of the check. */
  blockerIssue?: number | null,
  /** `tasks.ciRerunCount`: the re-runs a `ci-still-red` park really had. */
  ciRerunCount = 0,
): string {
  // #4523 — the note says where the worktree is and what to do; the card is short.
  if (reason === "off-branch") {
    if (form === "full" && note) return note;
    // #4379 — the same hold for a worktree that could not be repaired.
    return note?.startsWith("The task's worktree ")
      ? "the worktree cannot be used"
      : "the worktree is not on the task's branch";
  }
  if (form === "short" && reason === "ci-unfixable" && blockerIssue) {
    const summary = ciHoldNoteSummary(note);
    return `Waiting for #${blockerIssue}${summary ? ` (${summary})` : ""}`;
  }
  if (cause && isCiHoldReason(reason) && reason !== "code-scanning-alerts") {
    // The short form keeps the card to the cause; the full form (task detail) also
    // carries the whole note, so a worker's `ci-unfixable` reason and every failing
    // check name stay readable.
    if (form === "short") {
      const summary = ciHoldNoteSummary(note);
      return `${cause}${summary ? ` (${summary})` : ""}`;
    }
    return note ? `${cause} — ${note}` : cause;
  }
  if (form === "short" && isCiHoldReason(reason)) {
    const summary = ciHoldNoteSummary(note);
    const text = needsHumanText(reason, null, "full", null, null, ciRerunCount);
    return `${text}${summary ? ` (${summary})` : ""}`;
  }
  switch (reason) {
    case "worker-not-started":
      return "worker has not started a turn — check its terminal for a startup prompt";
    case "ci-unfixable":
      return note
        ? `a CI check can't be fixed from this PR: ${note}`
        : "a CI check can't be fixed from this PR";
    case "ci-still-red": {
      const reruns =
        ciRerunCount === 0
          ? ", with no rerun"
          : ciRerunCount === 1
            ? " and one rerun"
            : " and two reruns";
      const text = `CI still red after the worker${reruns}`;
      return note ? `${text}: ${note}` : text;
    }
    case "ci-cancelled":
      return note
        ? `a CI check was cancelled and has not passed since: ${note}`
        : "a CI check was cancelled and has not passed since";
    case "code-scanning-alerts":
      return note
        ? `code scanning reported new alerts on this PR: ${note}`
        : "code scanning reported new alerts on this PR";
    case "review-inconclusive":
      return "the review ended without a verdict twice — retry the review or review by hand";
    case "no-progress":
      return "the worker came back without a commit";
    case "finding-persisted":
      return "same finding still open after two rounds";
    case "rebase-exhausted":
      return "auto-rebase gave up, the PR still conflicts with main";
    case "blocked-threads":
      return "merge blocked on unresolved review conversations";
    case "workflow-merge":
      return "GitHub will not let Mullion merge this workflow change — merge it on GitHub";
    case "merge-check-cancelled":
      return "a check was cancelled on GitHub and Mullion could not get it to pass";
    case "pr-closed":
      return "the PR was closed without merging, so nothing landed";
    case "review-post-failed":
      return "approving review could not be posted to GitHub";
    // #2904 — a non-Actions status (codecov's `codecov/patch`) stayed pending
    // on a head whose Actions checks are all green, and re-running the
    // coverage upload twice did not settle it. Nothing in the diff can fix
    // it: the provider itself is the one that stopped reporting.
    case "ci-status-stalled":
      return "a CI status stayed pending after green CI — a Codecov-side stall; re-run the coverage upload";
    case "review-comments-incomplete":
      return "too many review comments to read them all, so not approved, merged or returned to the worker automatically — check them on the PR and merge it there";
    // #3234 — the provider quota resets beyond the park limit, so the worker
    // was stopped rather than held for days; the card adds the reset time.
    case "rate-limited":
      return "provider quota exhausted";
    case "review-return-failed":
      return "could not restart the worker";
    case "feature-stop":
      return "the feature build waits for you";
    case "head-diverged":
      return "the worktree and pull request heads have diverged";
    case "dirty-worktree":
      return "the worker's changes are not committed — commit or discard them";
    default:
      return "round cap reached";
  }
}

const BY_HAND = "you can approve by hand";

const AUTO_APPROVE_HOLD_TEXT: Record<AutoApproveHoldReason, string> = {
  "github-rate-limited": "auto-approve is waiting out a GitHub rate limit",
  "github-unavailable": "auto-approve can't reach GitHub, retrying",
  "ci-pending": "auto-approving once CI is green",
  "ci-failing": "held by a failing CI check",
  "ci-cancelled": "held by a cancelled CI check",
  "ci-missing": "held: no CI results on the latest commit",
  "ci-runs-unreadable": "can't read the CI runs, retrying",
  "check-runs-unreadable": `can't read the PR's checks; ${BY_HAND}`,
  "mergeability-pending": "waiting for GitHub to check mergeability",
  "merge-conflict": "held by a merge conflict",
  "pr-closed": "held: the pull request is closed",
  "pr-comments": "held by new PR review comments",
  "unpushed-commits": "held: the worker's newer commits are not pushed yet",
  "review-post-pending": "waiting for the review to post to GitHub",
  "review-unfinished": "held: the review did not finish",
  "review-comments-unreadable": `can't read the PR's review comments; ${BY_HAND}`,
  "review-comments-incomplete": `too many review comments to read; ${BY_HAND}`,
  "dirty-tree": "held by uncommitted changes in the worktree",
  "workflow-approval-required": "held until the workflow change is approved",
  "rebase-needed": "held until the branch is rebased",
  "push-forbidden": "held: GitHub refused the push (403)",
  "push-failed": "pushing the branch failed, retrying",
  "host-unsupported": "auto-approve isn't supported on this task's host",
  "no-worktree": "held: the task has no worktree",
};

/** A hold that waiting will not clear: the task belongs on the needs-you list. */
export function holdNeedsPerson(hold: AutoApproveHoldReason | null | undefined): boolean {
  return (
    hold === "check-runs-unreadable" ||
    hold === "review-comments-unreadable" ||
    hold === "review-comments-incomplete"
  );
}

/** The round-badge / strip text. `rounds` is `task.autoReturnRounds` (rounds
 * spent). The approving review is written as `## Round ${rounds + 1}` (an
 * approval spends no round), so that is the number shown — it matches the
 * drawer's "Latest: round N" line. With no round spent there is no prefix. */
export function approvalStateText(
  state: ApprovalState,
  rounds: number,
  hold?: AutoApproveHoldReason | null,
): string {
  const what =
    state === "awaiting-human"
      ? "approved, needs your approval"
      : `approved, ${hold ? AUTO_APPROVE_HOLD_TEXT[hold] : "waiting for auto-approve"}`;
  if (rounds > 0) return `Round ${rounds + 1} · ${what}`;
  return what.charAt(0).toUpperCase() + what.slice(1);
}

// A `reviewing` task with no live review session is waiting, not stuck — the
// server derives why (`reviewPhase`, services/task-approval-state.ts). Shared
// by the board card and the drawer. `hadReview` = a previous round's findings
// exist, i.e. the review was cleared by an auto-rebase rather than never run.
// Null when the task is not in either waiting phase.
export function reviewPhaseText(
  phase: ReviewPhase | null | undefined,
  reReviewAt: number | null | undefined,
  hadReview: boolean,
): string | null {
  if (phase === "rebasing") {
    // The hold-back ends as soon as the rebase worker's work is finished, so
    // the window's end is the latest the re-review can start, not the time.
    const when = reReviewAt ? ` ${formatRelativeUntil(reReviewAt)} at the latest` : "";
    return `${hadReview ? "Reviewed, then conflicted with main — " : "Conflicted with main — "}auto-rebasing; re-review starts${when}`;
  }
  if (phase === "head-diverged") return `Needs a human: ${needsHumanText(phase)}`;
  if (phase === "rebase-rate-limited") {
    // The review waits on the rebase, and the rebase on the quota's reset.
    const when = reReviewAt ? ` ${formatRelativeUntil(reReviewAt)}` : " after the reset";
    return `${hadReview ? "Reviewed, then conflicted with main — " : "Conflicted with main — "}the auto-rebase worker hit its usage limit; retrying${when}`;
  }
  if (phase === "push-failed") {
    return "There is no pull request yet, so no review will start until the GitHub error is fixed (see the task's GitHub sync error)";
  }
  if (phase === "awaiting-review") return "Waiting for the review to start";
  if (phase === "no-reviewer") {
    return "No review agent is configured for this task — nothing will start a review, so a human reviews it";
  }
  return null;
}

/** #4327, #4488 — the card and task-detail line for a worker that has not been
 * restarted for the feedback waiting on it; null when the task has none. */
export function reviewReturnText(
  task: {
    status: string;
    needsHumanReason: NeedsHumanReason | null;
    lastReviewVerdict?: string | null;
    pendingReviewReturn?: { hostId: string; hostUnreachable: boolean; reason?: string } | null;
    returnFailedHostId?: string | null;
    returnFailedReason?: string | null;
  },
  hostName: (hostId: string) => string,
): string | null {
  if (task.status !== "reviewing" || task.needsHumanReason === "off-branch") return null;
  if (task.needsHumanReason === "review-return-failed") {
    const what = needsHumanText(task.needsHumanReason);
    const lead =
      !task.returnFailedReason && task.lastReviewVerdict === "changes-requested"
        ? `Changes requested, ${what}`
        : what[0]!.toUpperCase() + what.slice(1);
    const where = task.returnFailedHostId ? ` on ${hostName(task.returnFailedHostId)}` : "";
    return `${lead}, needs a human${where}. Send back tries again.`;
  }
  const pending = task.pendingReviewReturn;
  if (!pending) return null;
  if (pending.reason) {
    return pending.hostUnreachable
      ? `Waiting for ${hostName(pending.hostId)} to restart the worker`
      : "Retrying the worker";
  }
  return pending.hostUnreachable
    ? `Changes requested, waiting for ${hostName(pending.hostId)} to send them to the worker`
    : "Changes requested, retrying the worker";
}

// The foreign review threads blocking a `blocked-threads` merge, as recorded
// by the reconciler (`MergeBlockedThreads`, services/task-merge-human.ts).
export interface BlockedThreadInfo {
  author: string;
  location: string | null;
  excerpt: string;
  url: string | null;
  alert: { number: number | null; url: string | null } | null;
}
export interface MergeBlockedThreadsInfo {
  total: number;
  threads: BlockedThreadInfo[];
}

/** Parse `task.mergeBlockedThreads`; null (generic message) when absent or malformed. */
export function parseMergeBlockedThreads(
  raw: string | null | undefined,
): MergeBlockedThreadsInfo | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as MergeBlockedThreadsInfo;
    if (!v || !Array.isArray(v.threads) || v.threads.length === 0) return null;
    return { total: Math.max(v.total || 0, v.threads.length), threads: v.threads };
  } catch {
    return null;
  }
}

/** One thread as a sentence: "github-advanced-security at src/x.ts:52: Path injection (code-scanning alert #520)". */
export function blockedThreadText(t: BlockedThreadInfo): string {
  const where = t.location ? ` at ${t.location}` : "";
  const what = t.excerpt ? `: ${t.excerpt}` : "";
  const alert = t.alert
    ? ` (code-scanning alert${t.alert.number != null ? ` #${t.alert.number}` : ""})`
    : "";
  return `${t.author}${where}${what}${alert}`;
}

/** Only GitHub https links are rendered as anchors. */
export function safeGithubUrl(url: string | null | undefined): string | null {
  return url && /^https:\/\/github\.com\//.test(url) ? url : null;
}

/** Informational text while an inconclusive review waits for its automatic
 * re-arm; null when no retry is scheduled. A past timestamp reads as "shortly"
 * so the UI never promises a time that has already passed. */
export function inconclusiveRetryText(
  retryAt: string | null | undefined,
  options: { detail?: boolean; now?: number } = {},
): string | null {
  if (!retryAt) return null;
  const epochMs = Date.parse(retryAt);
  if (!Number.isFinite(epochMs)) return null;
  const now = options.now ?? Date.now();
  const base =
    epochMs <= now
      ? "No verdict — retrying automatically shortly"
      : `No verdict — retrying automatically at ${formatClockTime(epochMs)}`;
  return options.detail ? `${base} or press Re-review to retry now` : base;
}
