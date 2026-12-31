import { parseProviderSwitch, providerChangeText } from "../../src/shared/provider-switch.js";
import { featureStopText, featureWaitingText, heldReason, isFeatureHeld } from "./featureBuild.js";
import { FILE_OVERLAP_HOLD_PREFIX, RATE_LIMIT_PARK_REASON } from "../../src/shared/constants.js";
import { supersededText } from "./unified-board/awaitingMerge.js";
import type { Task, TaskBlocker } from "./api/types.js";
import { isUnchangedRoundPark, reviewPhaseText } from "./needsHuman.js";
import { formatDeadlineTime, formatRelativeUntil } from "./relativeTime.js";

// The status-first view of a task (the Tasks sidebar's detail, epic #2847):
// the badge, the step tracker and the one "Next:" sentence. Pure functions of
// a Task so the block that renders them holds no data fetching.

/** The tracker's steps. */
export const TASK_STEPS = ["Backlog", "Ready", "In progress", "Reviewing", "Done"] as const;

/** Which tracker step a task is at; null for a failed task (the tracker is hidden). */
export function taskStepIndex(task: Pick<Task, "status">): number | null {
  switch (task.status) {
    case "backlog":
      return 0;
    case "ready":
      return 1;
    case "in_progress":
      return 2;
    case "reviewing":
      return 3;
    case "done":
      return 4;
    default:
      return null;
  }
}

/** True for a ready task that waits because another task is changing
 * a file its issue names (the reason is on `failureReason`). */
export function isFileOverlapHeld(task: Pick<Task, "status" | "failureReason">): boolean {
  return task.status === "ready" && !!task.failureReason?.startsWith(FILE_OVERLAP_HOLD_PREFIX);
}

/** Which half of a rate-limit park the card is showing. */
export type RateLimitParkPhase = "waiting" | "reset-passed";

type RateLimitParkTask = Pick<Task, "status" | "rateLimitUntil" | "failureReason">;

/**
 * #2940 / #3810 — a worker that hit the provider's usage limit is parked:
 * `ready`, with the park reason and `rateLimitUntil`. "waiting" while the
 * reset is still ahead; "reset-passed" once it has passed and the task has
 * not been claimed again. The park reason is the guard: a past
 * `rateLimitUntil` on a task that was claimed and failed again (a different
 * reason, or no longer `ready`) is not a park. Does not read `resumeQueued`
 * — that column is not on `GET /api/tasks`.
 */
export function rateLimitParkPhase(
  task: RateLimitParkTask,
  now: number = Date.now(),
): RateLimitParkPhase | null {
  if (task.status !== "ready" || task.failureReason !== RATE_LIMIT_PARK_REASON) return null;
  if (!task.rateLimitUntil) return null;
  const until = Date.parse(task.rateLimitUntil);
  if (!Number.isFinite(until)) return null;
  return until > now ? "waiting" : "reset-passed";
}

/** True for either half of a park (badge and strip). */
export function isRateLimitParked(task: RateLimitParkTask, now: number = Date.now()): boolean {
  return rateLimitParkPhase(task, now) !== null;
}

/**
 * Card strip for a park; null when the task is not one. The waiting line is
 * today's countdown; after the reset the line stays, without pretending the
 * countdown is still running.
 */
export function rateLimitParkStripText(
  task: RateLimitParkTask,
  now: number = Date.now(),
  projectAutoClaimOff = false,
): string | null {
  const phase = rateLimitParkPhase(task, now);
  if (!phase || !task.rateLimitUntil) return null;
  if (projectAutoClaimOff) return "Rate limited · auto-claim is off for this project";
  if (phase === "waiting") {
    return `Rate limited · resumes ${rateLimitResumeText(task.rateLimitUntil)}`;
  }
  return "Rate limited · reset passed, waiting to resume";
}

/** "Codex, because Claude is out until 18:00" while a run is on another
 * provider than its own; null otherwise. */
export function providerChangeNote(task: Pick<Task, "status" | "providerSwitch">): string | null {
  if (task.status !== "in_progress" && task.status !== "reviewing") return null;
  const { change } = parseProviderSwitch(task.providerSwitch);
  return change && providerChangeText(change, (iso) => formatDeadlineTime(Date.parse(iso)));
}

/** "in 2h" until a parked task's provider reset; "any moment" once it is reached. */
export function rateLimitResumeText(rateLimitUntil: string): string {
  return formatRelativeUntil(Date.parse(rateLimitUntil));
}

/**
 * #3234 — a rate-limited worker whose quota resets beyond the park limit is
 * failed, not parked: `needsHumanReason: "rate-limited"` with the reset in
 * `rateLimitUntil`. A Retry clears both.
 */
export function isQuotaExhausted(
  task: Pick<Task, "status" | "needsHumanReason" | "rateLimitUntil">,
): boolean {
  return (
    task.status === "failed" && task.needsHumanReason === "rate-limited" && !!task.rateLimitUntil
  );
}

/** "Quota exhausted · resets in 4d". The provider's own text is left to the tooltip / detail view. */
export function quotaExhaustedText(
  task: Pick<Task, "rateLimitUntil" | "rateLimitMessage">,
): string {
  const resets = task.rateLimitUntil ? `resets ${rateLimitResumeText(task.rateLimitUntil)}` : "";
  return `Quota exhausted${resets ? ` · ${resets}` : ""}`;
}

export type StatusBadgeTone = "neutral" | "info" | "success" | "warn" | "danger";

/** The big status badge: what the task is doing right now, in one word or two. */
export function taskStatusBadge(
  task: Pick<
    Task,
    | "status"
    | "blockedState"
    | "failureReason"
    | "mergedAt"
    | "prNumber"
    | "rateLimitUntil"
    | "endedSupersededAt"
    | "queuedAt"
    | "resumeQueued"
    | "waitKind"
  >,
): { label: string; tone: StatusBadgeTone } {
  if (isRateLimitParked(task)) return { label: "RATE LIMITED", tone: "warn" };
  switch (task.status) {
    case "failed":
      return { label: "FAILED", tone: "danger" };
    case "cancelled":
      return { label: "CANCELLED", tone: "neutral" };
    case "backlog":
      return { label: "BACKLOG", tone: "neutral" };
    case "ready":
      if (task.blockedState === "blocked") return { label: "BLOCKED", tone: "warn" };
      if (isFileOverlapHeld(task)) return { label: "READY", tone: "neutral" };
      if (task.failureReason) return { label: "WAITING", tone: "warn" };
      return task.queuedAt || task.resumeQueued || task.waitKind === "slot"
        ? { label: "QUEUED", tone: "warn" }
        : { label: "READY", tone: "neutral" };
    case "in_progress":
      return { label: "IN PROGRESS", tone: "info" };
    case "reviewing":
      return { label: "REVIEWING", tone: "info" };
    case "done":
      if (task.mergedAt !== null) return { label: "MERGED", tone: "success" };
      return task.endedSupersededAt
        ? { label: "SUPERSEDED", tone: "neutral" }
        : { label: "DONE", tone: "success" };
    default:
      return { label: String(task.status).toUpperCase(), tone: "neutral" };
  }
}

/** The ISO timestamp the task entered its current status, when the row recorded one. */
export function statusSince(task: Task): string | null {
  switch (task.status) {
    case "ready":
      return task.queuedAt;
    case "in_progress":
      return task.startedAt;
    case "reviewing":
      return task.reviewingAt;
    case "done":
    case "failed":
    case "cancelled":
      return task.completedAt;
    default:
      return null;
  }
}

/** One sentence on what happens next, in parts so a blocker can render as a link. */
export interface NextStep {
  lead: string;
  blocker?: TaskBlocker;
  tail?: string;
}

/** Settings the next-step sentence has to respect. Kept off the Task so the
 * model stays a pure function; the block that renders it reads the store. */
export interface TaskNextStepOptions {
  /** Settings → Task Master "Pause auto-claim". A ready task will not be
   * claimed until it is off; the copy must not promise that start. Already
   * queued tasks still start, and rate-limit parks still resume after
   * their reset, so their copy is unchanged. */
  autoClaimPaused?: boolean;
  /** The task's project has auto-claim off: nothing starts its ready tasks,
   * a rate-limit park included. */
  projectAutoClaimOff?: boolean;
  /** The task's project merges on approval. */
  projectMergesOnApprove?: boolean;
}

const PROJECT_AUTO_CLAIM_OFF = "Auto-claim is off for this project. Start it yourself.";

function rateLimitParkNextLead(until: string, phase: RateLimitParkPhase): string {
  return phase === "waiting"
    ? `Hit the provider's usage limit. Resumes automatically ${rateLimitResumeText(until)}.`
    : "Hit the provider's usage limit. The reset has passed; waiting for a free slot to resume.";
}

export function taskNextStep(task: Task, opts: TaskNextStepOptions = {}): NextStep {
  const paused = opts.autoClaimPaused === true;
  const parkPhase = rateLimitParkPhase(task);
  const projectOff = opts.projectAutoClaimOff === true;
  if (parkPhase && task.rateLimitUntil) {
    if (projectOff) return { lead: `Hit the provider's usage limit. ${PROJECT_AUTO_CLAIM_OFF}` };
    return { lead: rateLimitParkNextLead(task.rateLimitUntil, parkPhase) };
  }
  // #4623 — a held sub-issue is not started by itself, whatever else is true.
  const unstarted = task.status === "backlog" || task.status === "ready";
  if (unstarted && isFeatureHeld(task)) {
    return { lead: `${heldReason(task)}. It is not claimed by itself.` };
  }
  if (featureStopText(task)) return { lead: "The feature build waits for you. Reply below." };
  if (featureWaitingText(task)) {
    return { lead: "The feature build waits for its parts to be built." };
  }
  switch (task.status) {
    case "backlog":
      return { lead: "Parked. Move it to Ready to queue it, or start it now." };
    case "ready": {
      if (task.blockedState === "blocked" && task.blockers.length > 0) {
        const more = task.blockers.length > 1 ? ` (+${task.blockers.length - 1} more)` : "";
        if (paused) {
          return {
            lead: "Blocked until",
            blocker: task.blockers[0],
            tail: `is done${more}. Auto-claim is paused, so it will not start by itself.`,
          };
        }
        if (projectOff) {
          return {
            lead: "Blocked until",
            blocker: task.blockers[0],
            tail: `is done${more}. ${PROJECT_AUTO_CLAIM_OFF}`,
          };
        }
        return {
          lead: "Starts automatically when",
          blocker: task.blockers[0],
          tail: more ? `is done${more}.` : "is done.",
        };
      }
      if (isFileOverlapHeld(task)) return { lead: `${task.failureReason}.` };
      if (task.blockedState === "unresolved") {
        return { lead: "Checking what this task depends on before it can start." };
      }
      if (task.failureReason) return { lead: `Waiting: ${task.failureReason}` };
      if (task.queuedAt || task.resumeQueued || task.waitKind === "slot")
        return { lead: "Queued. Waiting for a free slot." };
      if (!paused && !projectOff && task.claimPacingReason) {
        return { lead: `Claiming slowed: ${task.claimPacingReason}.` };
      }
      return {
        lead: paused
          ? "Queued. Auto-claim is paused, so it will not start by itself."
          : projectOff
            ? PROJECT_AUTO_CLAIM_OFF
            : "Queued. A worker starts it as soon as a slot is free.",
      };
    }
    case "in_progress":
      return { lead: "A worker is working on it. The review starts when it finishes." };
    case "reviewing": {
      // Held before the push: nothing to review or approve yet.
      if (task.aheadHoldNote) return { lead: `${task.aheadHoldNote}.` };
      const phase = reviewPhaseText(
        task.reviewPhase,
        task.reReviewAt,
        task.reviewFindings !== null,
      );
      if (phase) return { lead: `${phase}.` };
      if (task.needsHumanReason === "off-branch") {
        return {
          // #4379 — the same hold covers a worktree that could not be repaired.
          lead: task.ciHoldNote?.startsWith("The task's worktree ")
            ? "A human decides: fix what stops the worktree, then Send back."
            : "A human decides: put the worktree back on the task's branch, then Send back.",
        };
      }
      if (task.needsHumanReason === "review-return-failed") {
        return {
          lead: "A human decides: Send back tries the worker again, or re-review or approve.",
        };
      }
      if (task.pendingReviewReturn) {
        return {
          lead: task.pendingReviewReturn.reason
            ? "The worker gets the feedback once it can be restarted."
            : "The worker gets the review's findings once it can be restarted.",
        };
      }
      if (isUnchangedRoundPark(task)) {
        return { lead: "A human decides: Send back, re-review, or approve." };
      }
      if (task.approvalState === "awaiting-human") {
        return { lead: "Reviewed. Approve to merge, or reject to send it back to the worker." };
      }
      if (task.autoReturnCapped) {
        return { lead: "The review loop hit its limit. A human decides: approve or reject." };
      }
      return { lead: "The review is running. Approval is automatic when it passes." };
    }
    case "done":
      if (task.endedSupersededAt) return { lead: `${supersededText(task)}.` };
      if (task.mergeError && task.mergeWaiting) {
        const merges = opts.projectMergesOnApprove === true || task.mergeRequestedAt !== null;
        // Cosmetic only: a rebase does not "pass"; every other waiting hold is on checks.
        const until = task.mergeError.endsWith("auto-rebase attempt is in progress")
          ? "once the rebase is done"
          : "when they pass";
        const then = merges ? ` It merges by itself ${until}.` : "";
        return { lead: `Approved. ${task.mergeError}.${then}` };
      }
      if (task.mergeError && task.needsHumanReason === "merge-check-cancelled") {
        return { lead: `Approved. ${task.mergeError}.` };
      }
      if (task.mergeError) {
        return {
          lead: `Approved, but the merge failed: ${task.mergeError}. Fix it on GitHub or merge by hand.`,
        };
      }
      if (task.releaseError) {
        return { lead: `Merged, but the release failed: ${task.releaseError}.` };
      }
      if (task.mergedAt !== null) return { lead: "Merged. Nothing left to do." };
      return task.prNumber !== null
        ? { lead: "Approved. The pull request is waiting for a merge." }
        : { lead: "Approved. Nothing left to do." };
    case "failed":
      return { lead: task.failureReason ?? "This task failed. Retry it or give it up." };
    case "cancelled":
      return {
        lead:
          task.failureReason ?? "This task was cancelled. Retry it to put it back in the queue.",
      };
    default:
      return { lead: "" };
  }
}

/** What a task is called in a row or header (#2559): its issue number, else "Task #id". */
export function taskRowLabel(task: Pick<Task, "issueNumber" | "id">): string {
  return task.issueNumber != null ? `#${task.issueNumber}` : `Task #${task.id}`;
}

/** `owner/repo` of a task's own issue, parsed from its issue URL (a task has no repo field). */
export function taskRepoSlug(task: Pick<Task, "htmlUrl">): string | null {
  return task.htmlUrl?.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+$/)?.[1] ?? null;
}

/** Is `blocker` (a GitHub issue reference) this task's own issue? */
export function blockerIsTask(blocker: TaskBlocker, task: Task): boolean {
  return (
    task.issueNumber === blocker.number && taskRepoSlug(task) === `${blocker.owner}/${blocker.repo}`
  );
}

/** The Task Master task that tracks a GitHub issue, when one is known. */
export function findTaskForIssue(
  tasks: readonly Task[],
  ref: { owner: string; repo: string; number: number },
): Task | undefined {
  return tasks.find(
    (t) => t.issueNumber === ref.number && taskRepoSlug(t) === `${ref.owner}/${ref.repo}`,
  );
}

export interface TaskRelations {
  /** The task that tracks this task's parent epic, when known. */
  parent: Task | null;
  /** Tasks this one is blocked by that are themselves tasks, and the rest as bare refs. */
  blockedBy: Array<{ blocker: TaskBlocker; task: Task | undefined }>;
  /** Tasks whose blockers include this task's issue. */
  blocks: Task[];
  /** Other tasks blocked by the same blocker(s) as this one. */
  siblings: Task[];
  /** Child tasks (this task is their parent issue). */
  children: Task[];
}

/** Everything the Hierarchy section links to, derived from the loaded tasks only. */
export function taskRelations(task: Task, all: readonly Task[]): TaskRelations {
  const slug = taskRepoSlug(task);
  const parent =
    task.parentIssueNumber !== null && task.parentIssueRepo !== null
      ? (all.find(
          (t) =>
            t.issueNumber === task.parentIssueNumber && taskRepoSlug(t) === task.parentIssueRepo,
        ) ?? null)
      : null;
  const blockedBy =
    task.blockedState === "blocked"
      ? task.blockers.map((blocker) => ({ blocker, task: findTaskForIssue(all, blocker) }))
      : [];
  const blocks = all.filter(
    (t) =>
      t.id !== task.id &&
      t.blockedState === "blocked" &&
      t.blockers.some((b) => blockerIsTask(b, task)),
  );
  const blockerKeys = new Set(task.blockers.map((b) => `${b.owner}/${b.repo}#${b.number}`));
  const siblings =
    task.blockedState === "blocked"
      ? all.filter(
          (t) =>
            t.id !== task.id &&
            t.blockedState === "blocked" &&
            t.blockers.some((b) => blockerKeys.has(`${b.owner}/${b.repo}#${b.number}`)),
        )
      : [];
  const children =
    task.issueNumber !== null && slug !== null
      ? all.filter(
          (t) =>
            t.projectId === task.projectId &&
            t.parentIssueNumber === task.issueNumber &&
            t.parentIssueRepo === slug,
        )
      : [];
  return { parent, blockedBy, blocks, siblings, children };
}

/** The statuses the GitHub sidebar's task strip shows actions for: the ones that
 * wait on a human review or a merge (a ready or backlog task's Claim stays with
 * the issue's own header actions). */
export function hasStripActions(task: Task): boolean {
  return (
    task.status === "reviewing" ||
    task.status === "failed" ||
    task.status === "cancelled" ||
    (task.status === "done" && task.prNumber !== null)
  );
}

/** State of a task's external (Hermes) review run; null when it has none. An
 *  unsent run (dispatch gave up) never ran; a run is finished once its
 *  verdict was ingested (reviewRunIngestedId === reviewRunId). A run whose
 *  task ended without that is stopped: its verdict is never taken in. */
export type ReviewRunState = "running" | "finished" | "unsent" | "stopped";

export function reviewRunState(
  task: Pick<Task, "status" | "reviewRunId" | "reviewRunIngestedId" | "reviewRunUnsent">,
): ReviewRunState | null {
  if (task.reviewRunId === null) return null;
  if (task.reviewRunUnsent) return "unsent";
  if (task.reviewRunIngestedId === task.reviewRunId) return "finished";
  const ended = task.status === "done" || task.status === "failed" || task.status === "cancelled";
  return ended ? "stopped" : "running";
}
