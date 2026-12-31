// Phase 6 Task Master (6.4/#217) — transition -> GitHub side-effect map.
// Fires on every local task-status transition that has a linked issue;
// silently a no-op for a local-only task (issueNumber === null) or when no
// GitHub token is connected — the local row is always the hub and this
// sync must never block or roll back the transition that already
// committed locally.
//
// Best-effort by design: every write is wrapped so a GitHub failure is
// logged, never thrown back at the caller and never re-applied to local
// state. Accepted, stated gap (not silently dropped): there is still no
// persistent retry queue here — a sync that fails during a transient
// GitHub outage is not automatically retried on the next watcher sweep. A
// real retry needs either an in-memory "retry once on next sweep" (which
// would replay every write for every non-terminal linked task on every
// process restart — including posting a duplicate "Task claimed" comment
// on an issue claimed days ago) or genuinely tracking per-write retry
// state, more machinery than this module takes on. What #485 DID add: the
// failure is no longer visible only in a server log — tasks.githubSyncError
// (see recordGithubSyncError/clearGithubSyncError below) durably records
// the most recent failure on the task row itself, cleared the next time a
// GitHub WRITE for that task succeeds (not a read — see
// syncClosedIssueToLocal's own comment on why a successful read proves
// nothing about write scope, Hermes review PR #495). Visibility, not
// automatic recovery.
import { trimDiagnosticsForComment } from "./task-failure-diagnostics.js";
import type { FastifyInstance } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { CI_PARK_SQL, mergeRecordedSet } from "./task-merge-human.js";
import {
  getIntegration,
  hasTransientMintFailure,
  resolveGitHubToken,
  resolveReviewerToken,
} from "./github-integration.js";
import { resolveRepoRef, resolveRepoRefResult } from "./host-git.js";
import {
  addLabels,
  removeLabel,
  createComment,
  setAssignees,
  closeIssue,
  getIssueState,
  getMergedClosingPullRequest,
  getPullRequestByNumber,
  createPullRequestReview,
  listPullRequestReviews,
} from "./github-write.js";
import { GitHubApiError } from "./github.js";
import { GitHubRateLimitError } from "./github-fetch.js";
import { GitHubWriteScopeError } from "./github-request.js";
import { isApprovingVerdict, type ReviewFinding, type ReviewVerdict } from "./task-prompt.js";
import { severityPrefix } from "./task-review-kind.js";
import { noteFeatureBuildStopped } from "./task-feature-sub-issues.js";
import { canTransition, recordTaskTransition, type TaskStatus } from "./task-state.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { getDiffStats, type GitDiffStats } from "./git-diff.js";
import { LOCAL_HOST_ID, withoutHostNames } from "./host-registry.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { getRemoteHostClient } from "./remote-host-client.js";
import { cleanupTaskSessions, cleanupTaskWorktree } from "./task-cleanup.js";

export const LABEL_CLAIMED = "mullion-claimed";
export const LABEL_REVIEWING = "mullion-reviewing";
export const LABEL_DONE = "mullion-done";
const ACTIVE_LABELS = [LABEL_CLAIMED, LABEL_REVIEWING];

// Exported so task-watcher.ts's upsertIssueTask can recognize (and only
// resurrect) a task that failed for THIS specific reason — a task that
// failed because its issue was closed (the other trigger routed through
// syncUnlabeledIssueToLocal below, see its own doc comment) must not spring
// back to ready/backlog just because the label happens to be present again.
export const FAILURE_REASON_LABEL_LOST = "GitHub issue lost its tracking label";
export const FAILURE_REASON_ISSUE_CLOSED = "GitHub issue was closed";

export type TaskSyncEvent =
  | "claimed"
  | "in_progress"
  | "reviewing"
  | "done"
  | "failed"
  // backlog/ready -> cancelled: the issue was closed or lost its label.
  | "cancelled"
  | "rejected"
  | "rate_limited"
  // A queued task left the queue (task-unclaim.ts): no longer claimed.
  | "unclaimed"
  // done -> reviewing (task-post-approve-ci-fix.ts): unlike "reviewing", it
  // must take back the `mullion-done` label approve just added.
  | "reopened";

type TaskRow = typeof tasks.$inferSelect;
// Narrowed to exactly what resolveRepoRef needs, not the full projects row
// — lets task-watcher.ts's read-back sweep (which only has a project's
// id/cwd from its own lightweight pollableProjectRows() query, not a full
// row) call into this module without an extra full-row fetch.
type ProjectRef = { cwd: string; hostId: string };

// Per-task last-progress-comment timestamp, in-memory only — a process
// restart resets the throttle (one extra comment at worst), same
// "approximate is fine" posture as this file's other in-memory state.
const lastProgressCommentAt = new Map<number, number>();

/** Drops a task's throttle entry, for a terminal transition that does not go
 * through this module's own sync. */
export function forgetProgressThrottle(taskId: number): void {
  lastProgressCommentAt.delete(taskId);
}

/** Test-only reset — the throttle Map is module-level and would otherwise
 * leak state between test files/cases. */
export function resetProgressThrottleForTests(): void {
  lastProgressCommentAt.clear();
}

// #485 — tasks.githubSyncError is the durable, UI-visible record of the
// most recent GitHub write/scope failure for a task (a 403 from an
// under-scoped token, most commonly) — write/scope, not "write/read"
// (Hermes review, PR #495, third pass): a read-back failure is deliberately
// never recorded here (see syncClosedIssueToLocal's own catch block).
// Previously every failure on this module's paths was logged and dropped
// with nothing surfaced anywhere durable — even task-promote.ts's
// promotion failures, despite docs claiming those were the one visible
// exception; they were only ever shown via transient component state, gone
// on remount. These two helpers are shared by this file's own catch blocks
// and by task-promote.ts, so the column's write-only recording shape lives
// in exactly one place.
// Both helpers below swallow their own DB errors (Hermes review, PR #495,
// third pass) rather than letting every caller wrap them individually — an
// unguarded `.run()` throwing (e.g. a locked DB) would otherwise escape
// callers like syncTaskTransition that are documented to "never throw," or
// mask the ORIGINAL GitHub error a catch block was already in the middle of
// handling when it called recordGithubSyncError. This is purely visibility
// bookkeeping; a failure to record/clear it is never worth failing louder
// than the thing it's recording.
export function recordGithubSyncError(app: FastifyInstance, taskId: number, message: string): void {
  try {
    app.db.update(tasks).set({ githubSyncError: message }).where(eq(tasks.id, taskId)).run();
  } catch (err) {
    app.log.warn({ err, taskId }, "[task-github-sync] failed to record githubSyncError");
  }
}

/** Clears a previously-recorded sync error once a GitHub WRITE for this
 * task succeeds — the column reflects current write-scope state, not
 * history. Deliberately not called on a bare successful read (see
 * syncClosedIssueToLocal's own comment): a read proves connectivity, not
 * write scope, and #485's own failure mode is a token that reads fine but
 * 403s on writes. A harmless no-op when nothing was recorded. */
export function clearGithubSyncError(app: FastifyInstance, taskId: number): void {
  try {
    app.db.update(tasks).set({ githubSyncError: null }).where(eq(tasks.id, taskId)).run();
  } catch (err) {
    app.log.warn({ err, taskId }, "[task-github-sync] failed to clear githubSyncError");
  }
}

/**
 * Returns whether an actual GitHub write happened — `false` only for the
 * `in_progress` throttle's early-return no-op. `syncTaskTransition` uses
 * this to decide whether it's safe to clear a previously recorded
 * `githubSyncError` (Hermes review, PR #495): a throttled tick makes no
 * GitHub call at all, so treating it as a successful sync would silently
 * clear a real, still-unresolved write failure recorded by an earlier
 * transition.
 */
async function runSync(
  token: string,
  owner: string,
  repo: string,
  app: FastifyInstance,
  task: TaskRow,
  event: TaskSyncEvent,
  extra: {
    feedback?: string;
    prUrl?: string;
    diffStat?: GitDiffStats;
    resumeAt?: Date;
    message?: string;
  },
): Promise<boolean> {
  // Non-null: syncTaskTransition already returned early when
  // task.issueNumber is null.
  const issueNumber = task.issueNumber!;

  switch (event) {
    case "claimed": {
      await addLabels(token, owner, repo, issueNumber, [LABEL_CLAIMED]);
      await createComment(token, owner, repo, issueNumber, "Task claimed — agent starting…");
      const login = getIntegration(app).login;
      if (login) await setAssignees(token, owner, repo, issueNumber, [login]);
      break;
    }
    case "in_progress": {
      // Settings-backed override of MULLION_TASK_PROGRESS_COMMENT_MINUTES
      // (Task Master Settings UI follow-up) — see task-config.ts's doc comment.
      const throttleMs = resolveTaskMasterConfig(app).progressCommentMinutes * 60_000;
      const last = lastProgressCommentAt.get(task.id);
      if (throttleMs > 0 && last !== undefined && Date.now() - last < throttleMs) return false;
      await createComment(token, owner, repo, issueNumber, "Agent is working on this task.");
      lastProgressCommentAt.set(task.id, Date.now());
      break;
    }
    case "reviewing": {
      await removeLabel(token, owner, repo, issueNumber, LABEL_CLAIMED);
      await addLabels(token, owner, repo, issueNumber, [LABEL_REVIEWING]);
      // #491 — the diff-stat, when available, is computed by the caller
      // (task-reconciler.ts) against tasks.baseSha, a commit SHA pinned at
      // claim time (task-claim.ts), and passed in via extra.diffStat. This
      // function stays filesystem-free by design (see its own doc comment
      // above) — it only ever formats what it's handed. `diffStat` is
      // absent (not just zero) for a remote-hosted task, or when the git
      // call itself failed — either way, omitting the number here is
      // strictly better than guessing one.
      const diffStatSuffix = extra.diffStat
        ? ` (+${extra.diffStat.insertions}/-${extra.diffStat.deletions} across ${extra.diffStat.filesChanged} file${extra.diffStat.filesChanged === 1 ? "" : "s"})`
        : "";
      await createComment(
        token,
        owner,
        repo,
        issueNumber,
        `Task ready for review.${diffStatSuffix}`,
      );
      break;
    }
    case "reopened": {
      await removeLabel(token, owner, repo, issueNumber, LABEL_DONE);
      await addLabels(token, owner, repo, issueNumber, [LABEL_REVIEWING]);
      await createComment(
        token,
        owner,
        repo,
        issueNumber,
        extra.message ?? "Back in review: a check that first ran after approve is red.",
      );
      break;
    }
    case "done": {
      await removeLabel(token, owner, repo, issueNumber, LABEL_REVIEWING);
      await addLabels(token, owner, repo, issueNumber, [LABEL_DONE]);
      // `done` means APPROVED, not merged: the PR is usually still open (and
      // `mergeOnApprove` lands it later, asynchronously). Closing the issue
      // here would release every `blocked_by` dependent before the blocker's
      // code is on the default branch, and would read as "completed" next to
      // a PR that can still conflict. So while a PR is waiting to merge the
      // issue stays open; the PR body's `Closes #N` closes it on merge, and
      // closeIssueOnMerge backs that up. A task with no PR to wait for (or
      // one already merged) closes now, as before.
      const awaitingMerge = (task.prNumber !== null || extra.prUrl !== undefined) && !task.mergedAt;
      const approved = extra.prUrl ? `Approved — see ${extra.prUrl}` : "Approved.";
      await createComment(
        token,
        owner,
        repo,
        issueNumber,
        awaitingMerge && task.featureMode
          ? `${approved} This issue closes after the pull request merges, unless a part of the feature was left out.`
          : awaitingMerge
            ? `${approved} This issue closes when the pull request merges (if the PR is closed without merging it stays open, see #2865).`
            : approved,
      );
      if (!awaitingMerge) await closeIssue(token, owner, repo, issueNumber);
      // Terminal — this task will never post another progress comment, so
      // its throttle entry (if any) is dead weight for the rest of the
      // process's life. Pruned on both terminal events (here and "failed"
      // below) rather than left to accumulate.
      lastProgressCommentAt.delete(task.id);
      break;
    }
    case "failed": {
      for (const label of ACTIVE_LABELS) {
        await removeLabel(token, owner, repo, issueNumber, label);
      }
      await createComment(
        token,
        owner,
        repo,
        issueNumber,
        withoutHostNames(
          app,
          `Task failed: ${task.failureReason ?? "unknown reason"}${
            task.failureDiagnostics ? trimDiagnosticsForComment(task.failureDiagnostics) : ""
          }`,
        ),
      );
      lastProgressCommentAt.delete(task.id);
      break;
    }
    case "cancelled": {
      // The issue was closed or lost its label before any work started, so
      // there is nothing to report as a failure: drop the active labels
      // (a no-op for a never-claimed task) and say why it was withdrawn.
      for (const label of ACTIVE_LABELS) {
        await removeLabel(token, owner, repo, issueNumber, label);
      }
      await createComment(
        token,
        owner,
        repo,
        issueNumber,
        withoutHostNames(app, `Task cancelled: ${task.failureReason ?? "withdrawn"}`),
      );
      lastProgressCommentAt.delete(task.id);
      break;
    }
    case "rate_limited": {
      // #2940 — a parked worker resumes by itself, so this is a pause notice
      // (not the terminal failure above); the claim on resume re-adds the label.
      await removeLabel(token, owner, repo, issueNumber, LABEL_CLAIMED);
      // #4215 — nothing resumes a park while the project's auto-claim is off.
      const [parkProject] = app.db
        .select({ autoClaim: projects.autoClaim })
        .from(projects)
        .where(eq(projects.id, task.projectId))
        .all();
      if (parkProject?.autoClaim === false) {
        await createComment(
          token,
          owner,
          repo,
          issueNumber,
          "Paused: the agent hit its provider usage limit. Auto-claim is off for this project, so it will not resume by itself.",
        );
        lastProgressCommentAt.delete(task.id);
        break;
      }
      await createComment(
        token,
        owner,
        repo,
        issueNumber,
        extra.resumeAt
          ? `Paused: the agent hit its provider usage limit${extra.message ? ` (${extra.message})` : ""}. It resumes automatically after ${extra.resumeAt.toISOString().replace(/\.\d{3}Z$/, "Z")}.`
          : "Paused: the agent hit its provider usage limit. It resumes automatically after the reset.",
      );
      lastProgressCommentAt.delete(task.id);
      break;
    }
    case "unclaimed": {
      await removeLabel(token, owner, repo, issueNumber, LABEL_CLAIMED);
      await createComment(token, owner, repo, issueNumber, "Task returned to Ready.");
      lastProgressCommentAt.delete(task.id);
      break;
    }
    case "rejected": {
      await createComment(
        token,
        owner,
        repo,
        issueNumber,
        extra.feedback ? `Changes requested: ${extra.feedback}` : "Changes requested.",
      );
      break;
    }
  }
  return true;
}

/**
 * Syncs one local task-status transition to its linked GitHub issue (the
 * sync map above). No-op for a local-only task or when no GitHub token is
 * connected — both are normal, expected states, not errors. Never throws:
 * every write failure is caught and logged (`[task-github-sync]`), since a
 * GitHub-side problem must never block or unwind a transition that has
 * already committed to the local task row (the hub of record).
 */
/**
 * #491 — best-effort diff-stat for a task's own worktree against its
 * pinned `baseSha`, for the `reviewing` transition's issue comment. Kept
 * separate from `syncTaskTransition`/`runSync` (which stay filesystem-free
 * by design — see this file's header comment) — callers that already have
 * a worktree/SHA/project to hand (task-reconciler.ts's `reviewing`
 * transitions) compute this and pass it through `extra.diffStat`. Returns
 * `undefined` (not stored, not shown) when the task has no worktree path or
 * no pinned SHA — a task claimed before the `baseSha` column existed, or a
 * remote-hosted task whose host was unreachable at claim time (#484 —
 * `resolveHostBaseRef`'s own unreachable/unsupported fallback) — or when
 * the diff itself can't be produced; never throws.
 *
 * #484 — dispatches to `getDiffStats` locally or
 * `/internal/git-diff` (already existing, `git.diffStats`) remotely,
 * since `task.worktreePath` only exists on whichever host actually owns
 * it. `git.diffStats` returns `{ isRepo, stats }`; both `isRepo:
 * false` and `stats: null` collapse to `undefined` here, the same value
 * the local branch already produces for a failed/absent diff — the value
 * `syncTaskTransition`'s callers already treat as "post the comment with
 * no number rather than a guessed one."
 */
export async function computeTaskDiffStat(
  app: FastifyInstance,
  task: TaskRow,
  // Issue #1724 — the diff is measured in the task's worktree, whose host
  // comes from the worker session; the project's host is the fallback (and
  // the authority for it, so the project row passed in is used rather than
  // re-read).
  project: ProjectRef,
): Promise<GitDiffStats | undefined> {
  if (!task.worktreePath || !task.baseSha) return undefined;
  // Issue #1724 — the diff is measured in the task's WORKTREE, which
  // lives on the host its worker session was placed on — not necessarily
  // the project's own host.
  const worktreeHostId = resolveTaskWorkerHost(app, task, project);
  if (worktreeHostId === LOCAL_HOST_ID) {
    const stats = await getDiffStats(task.worktreePath, task.baseSha, { fresh: true });
    return stats ?? undefined;
  }
  try {
    const { stats } = await getRemoteHostClient(app, worktreeHostId).git.diffStats(
      task.worktreePath,
      task.baseSha,
      { fresh: true },
    );
    return stats ?? undefined;
  } catch {
    // Host unreachable, or an old agent build with no /internal/git-diff —
    // same "nothing to show" posture as every other failure mode above.
    return undefined;
  }
}

export async function syncTaskTransition(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRef,
  event: TaskSyncEvent,
  extra: {
    feedback?: string;
    prUrl?: string;
    diffStat?: GitDiffStats;
    resumeAt?: Date;
    message?: string;
  } = {},
): Promise<void> {
  if (task.issueNumber === null) return;
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return;

  // #489 — repo-scoped (App installation token when configured, falling
  // back to the shared PAT/OAuth token) rather than the plain getToken
  // this used before.
  try {
    // Inside the try: a mint refused during the rate-limit pause throws (#4238),
    // and callers do not await this function.
    const token = await resolveGitHubToken(app, repoRef);
    if (!token) return;
    const wrote = await runSync(token, repoRef.owner, repoRef.repo, app, task, event, extra);
    if (wrote) clearGithubSyncError(app, task.id);
  } catch (err) {
    app.log.warn(
      { taskId: task.id, issueNumber: task.issueNumber, event, err },
      "[task-github-sync] write failed — local task state is unaffected, see the accepted-gap note in this file for retry behavior",
    );
    recordGithubSyncError(app, task.id, err instanceof Error ? err.message : String(err));
  }
}

/**
 * Closes a task's issue once its PR has merged. The PR body's `Closes #N`
 * normally does this on GitHub's side; this is the backstop for when it did
 * not (a PR retargeted at a non-default branch, a hand-edited body), and it
 * is idempotent — an already-closed issue is left alone. The `→ done`
 * transition deliberately does not close the issue while a PR is still open
 * (see runSync), so this is the only place Mullion itself closes it.
 * Never throws: a GitHub failure is logged and recorded like any other sync
 * write, and the merge it follows has already committed locally.
 */
export async function closeIssueOnMerge(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRef,
): Promise<void> {
  // A feature build's epic stays open while a part is missing from it
  // (task-feature-finish.ts).
  if (task.issueNumber === null || task.featureMode) return;
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef) : null;
    if (!repoRef || !token) {
      // Not a silent drop (#485): a merge with no repo ref or token to close
      // the issue with would otherwise strand it open, and its dependents
      // blocked, with no trace.
      const why = repoRef
        ? "no GitHub token is connected"
        : "the project's repo could not be resolved";
      app.log.warn(
        { taskId: task.id, issueNumber: task.issueNumber },
        `[task-github-sync] could not close the issue after the merge: ${why}`,
      );
      recordGithubSyncError(
        app,
        task.id,
        `Could not close issue #${task.issueNumber} after the merge: ${why}`,
      );
      return;
    }
    const { state } = await getIssueState(token, repoRef.owner, repoRef.repo, task.issueNumber);
    if (state === "closed") return;
    await closeIssue(token, repoRef.owner, repoRef.repo, task.issueNumber);
    clearGithubSyncError(app, task.id);
  } catch (err) {
    app.log.warn(
      { taskId: task.id, issueNumber: task.issueNumber, err },
      "[task-github-sync] closing the issue after the merge failed — the PR's Closes #N is the primary path",
    );
    recordGithubSyncError(app, task.id, err instanceof Error ? err.message : String(err));
  }
}

// #1020 — advisory-only tracking-epic guard. Companion to #1016 (which
// auto-parks ingested epics in `backlog` so they aren't auto-claimed): an
// Approve that would close a tracking epic with open sub-issues used to
// close the parent issue silently, leaving the children still open. This
// posts a heads-up comment on the issue so the human-in-the-loop step
// (the UI's confirmation dialog) has a durable on-GitHub trail too.
//
// Deliberately advisory, not hard-blocking: a human who wants to close a
// deprioritized epic (a child won't happen, the work is shelved entirely)
// must still be able to — the route returns 409 with this comment already
// posted, the UI confirms, and the second call uses `?force=true` to
// bypass the warning. Hard-blocking would strand legitimate
// deprioritization use cases; advisory-with-confirmation preserves the
// human's call.
//
// Best-effort by design (matches this file's other comment-posting shape):
// a transient GitHub failure here is logged, never thrown, so the route's
// 409 still lands even when the comment itself couldn't be posted. A
// failed comment is a degraded but still-correct UX (the UI confirms
// anyway), not a reason to suppress the warning.
export async function postTrackingEpicWarning(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRef,
): Promise<void> {
  if (task.issueNumber === null) return;
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return;
  const total = task.subIssueTotal ?? 0;
  const completed = task.subIssueCompleted ?? 0;
  const open = total - completed;
  const subIssueStatus = `${total} sub-issues, ${completed} completed, ${open} open`;
  const body =
    `Heads up: this task's underlying issue is a tracking epic with ${subIssueStatus}. ` +
    `Closing it will leave ${open} sub-issue${open === 1 ? "" : "s"} still open.`;
  try {
    const token = await resolveGitHubToken(app, repoRef);
    if (!token) return;
    await createComment(token, repoRef.owner, repoRef.repo, task.issueNumber, body);
  } catch (err) {
    app.log.warn(
      { taskId: task.id, issueNumber: task.issueNumber, err },
      "[task-github-sync] failed to post tracking-epic warning comment — UI confirmation still proceeds",
    );
  }
}

/**
 * Read-back half (6.4/#217, building on PR1's watcher insert-or-update):
 * a task's issue closing on GitHub is reflected into the local row as
 * "done" — but ONLY when the task is legally allowed there (canTransition
 * gates this, not just "the issue looks closed"). An "in_progress"
 * task whose issue someone closed out-of-band still has a real agent
 * running in a live worktree; forcing it straight to "done" would silently
 * abandon that work mid-flight. Left alone (logged) in that case — a human
 * closing the issue early is expected to also deal with the in-flight
 * session, not have Mullion paper over it.
 *
 * "Label removed but issue still open" is handled separately, by
 * `syncUnlabeledIssueToLocal` below — kept as its own function rather than
 * folded in here because the two cases have different legal targets
 * (canTransition(status, "done") vs. only backlog/ready) and different
 * risk profiles (an already-claimed task has real work behind it and is
 * never touched by either path).
 */
export async function syncClosedIssueToLocal(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRef,
): Promise<void> {
  if (task.issueNumber === null) return;
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return;
  // #489 — see syncTaskTransition's own comment above.
  if (!canTransition(task.status as TaskStatus, "done")) {
    app.log.debug(
      { taskId: task.id, status: task.status },
      "[task-github-sync] issue closed on GitHub but task can't legally reach done from its current status, leaving it alone",
    );
    return;
  }

  try {
    const token = await resolveGitHubToken(app, repoRef);
    if (!token) return;
    const { state } = await getIssueState(token, repoRef.owner, repoRef.repo, task.issueNumber);
    // Deliberately does NOT clearGithubSyncError here (Hermes review, PR
    // #495): a successful READ proves only read connectivity, not write
    // scope — exactly the #485 failure mode (an under-scoped token 403s
    // writes but reads fine). Clearing on a read success would let this
    // sweep silently clear a real, still-unresolved write-403 on its next
    // tick, making the banner flicker on and off instead of staying
    // accurate. Only a successful write (syncTaskTransition above) clears
    // the column.
    if (state !== "closed") return;

    const now = new Date();
    // Status-guarded (Hermes review, PR #474) — canTransition above ran
    // against a stale snapshot of `task`. Without this guard, a concurrent
    // reject (reviewing -> in_progress) landing between that check and this
    // write would get silently clobbered back to "done" — every other
    // transition write in this codebase (task-claim.ts, task-reconciler.ts,
    // routes/tasks.ts) already guards its UPDATE on the expected prior
    // status; this one now matches.
    const updated = app.db
      .update(tasks)
      .set({
        status: "done",
        completedAt: now,
        // A CI hold ends with the review; nothing lifts it on a `done` task.
        needsHumanReason: sql<
          string | null
        >`CASE WHEN needs_human_reason IN (${CI_PARK_SQL}) THEN NULL ELSE needs_human_reason END`,
        ciHoldNote: sql<
          string | null
        >`CASE WHEN needs_human_reason IN (${CI_PARK_SQL}) THEN NULL ELSE ci_hold_note END`,
      })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, task.status)))
      .run();
    if (updated.changes > 0) {
      recordTaskTransition(app, {
        taskId: task.id,
        projectId: task.projectId,
        from: task.status as TaskStatus,
        to: "done",
        via: "github-sync-closed",
        context: { issueNumber: task.issueNumber },
      });
      // #775 — closing the linked issue directly on GitHub is a fourth way
      // (alongside approve, give-up, and the auto-return force-reseed) for a
      // task to leave "reviewing" for good, and it was the one path #772
      // missed: this transition used to leave the worker/review sessions
      // running forever (never flipped to "killed", invisible in the
      // sidebar/ad-hoc lane once superseded but still consuming a real
      // process) and the worktree in place. Gated on `updated.changes > 0`,
      // not just reachability of this branch — both the webhook handler and
      // the poll sweep can call this function for the same issue close, and
      // only the pass that actually won the CAS may run cleanup once.
      cleanupTaskWorktree(app, task, project);
      cleanupTaskSessions(app, task);
    }
  } catch (err) {
    // Deliberately does NOT recordGithubSyncError here either (Hermes
    // review, PR #495, second pass): the column only has ONE clearing path
    // (a successful write, see syncTaskTransition above) — recording a
    // transient read-back failure (a rate limit, a 5xx) here would leave it
    // stuck on the banner until some unrelated write happens to fire,
    // wildly outliving the transient problem that caused it. githubSyncError
    // stays scoped to write/scope failures, which is also what its own doc
    // comment and the UI's banner copy ("GitHub sync: …") already promise —
    // a read-back hiccup is logged, not durably surfaced.
    app.log.warn(
      { taskId: task.id, issueNumber: task.issueNumber, err },
      "[task-github-sync] read-back check failed",
    );
  }
}

/** Merged PR that closed the task's issue, or null (none, or lookup failed). */
async function findMergedClosingPr(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRef,
): Promise<{ number: number; mergedAt: string | null } | null> {
  try {
    const repoRef = await resolveRepoRef(app, project);
    if (!repoRef) return null;
    const token = await resolveGitHubToken(app, repoRef);
    if (!token) return null;
    return await getMergedClosingPullRequest(token, repoRef.owner, repoRef.repo, task.issueNumber!);
  } catch (err) {
    app.log.warn(
      { taskId: task.id, issueNumber: task.issueNumber, err },
      "[task-github-sync] closing-PR lookup failed, treating the close as abandoned",
    );
    return null;
  }
}

/**
 * #490a — the "issue is no longer trackable" counterpart to
 * `syncClosedIssueToLocal` above, for a `backlog`/`ready` task (which
 * `syncClosedIssueToLocal`'s own `canTransition(status,"done")` gate never
 * admits). Two distinct triggers land here, both meaning the same thing for
 * a task with no work behind it yet: the tracking label was removed (the
 * webhook `unlabeled` handler in `routes/webhooks.ts` calls this directly,
 * since the payload already proves the label is gone), or the issue is
 * confirmed `closed` without ever losing the label (the poll loop's
 * read-back — `task-watcher.ts` — confirms via `getIssueState` before
 * calling this; see that call site's own comment on why BOTH cases must
 * settle here, not just the unlabel one — Hermes review, PR #510: a
 * `ready` task whose issue closed without an unlabel event would otherwise
 * never leave `ready`, re-probed every sweep forever and still eligible
 * for the start sweep to spawn a real agent on a closed issue).
 * Both webhook and poll callers share this one function so they can't
 * drift, the same reason `upsertIssueTask` is shared for ingest.
 *
 * Only acts on `backlog`/`ready` tasks — never claimed, so there is no
 * worktree (a rate-limit-parked `ready` row does keep its branch), and no
 * in-flight agent to interrupt. Cancelling
 * one is reversible: `cancelled` legally transitions back to `backlog`/`ready`
 * via the existing Retry path (`task-claim.ts`), so a mistaken unlabel (or
 * a since-reopened issue) costs one click to undo, not data loss. A task
 * that already has real work behind it (`in_progress`/
 * `reviewing`) is left strictly alone — silently cancelling it out from under
 * a label removal or closure would be destructive — matching this file's
 * existing "closed while running" precedent in `syncClosedIssueToLocal`
 * above. `failed`/`done`/`cancelled` tasks never reach here at all (excluded upstream
 * by both callers).
 *
 * `failureReason` defaults to the label-lost wording — the webhook
 * `unlabeled` caller always means that and never passes an override. The
 * poll loop's read-back (`task-watcher.ts`) is the one caller that can tell
 * the two triggers apart (it already has the `getIssueState` result), and
 * passes `FAILURE_REASON_ISSUE_CLOSED` explicitly when the issue is
 * confirmed closed rather than just unlabeled — previously both cases
 * shared one string, which made every "closed" failure read as a label
 * problem and, worse, was indistinguishable from upsertIssueTask's own
 * label-lost-resurrection check below.
 */
export async function syncUnlabeledIssueToLocal(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRef,
  // Narrowed to the two known reasons, not a bare `string` — a third ad-hoc
  // caller-supplied string would silently defeat upsertIssueTask's exact
  // match on FAILURE_REASON_LABEL_LOST (task-watcher.ts's relabel-
  // resurrection guard) without this catching it at compile time.
  failureReason:
    | typeof FAILURE_REASON_LABEL_LOST
    | typeof FAILURE_REASON_ISSUE_CLOSED = FAILURE_REASON_LABEL_LOST,
): Promise<void> {
  if (task.status !== "backlog" && task.status !== "ready") {
    app.log.debug(
      { taskId: task.id, status: task.status },
      "[task-github-sync] issue lost its tracking label but the task has real work behind it, leaving it alone",
    );
    return;
  }

  const now = new Date();

  // An issue closed by a merged PR means a human did the work by hand: the
  // task is done, not cancelled. Any lookup problem falls through to the
  // cancelled write below, so the closed issue is still settled (and never
  // lingers in the sweep's retry set).
  if (failureReason === FAILURE_REASON_ISSUE_CLOSED && task.issueNumber !== null) {
    const closingPr = await findMergedClosingPr(app, task, project);
    if (closingPr !== null) {
      // Deliberately bypasses canTransition: backlog/ready -> done is not a
      // legal TASK_TRANSITIONS edge and must stay unavailable to the PATCH
      // route, drag-to-column and Retry. Like the cancelled write below, this is
      // a sync write reflecting what GitHub already did. No GitHub write-back
      // either: the human closed the issue with their own PR.
      const doneUpdate = app.db
        .update(tasks)
        // mergedAt + archivedAt: the PR's merge webhook fired before prNumber
        // existed on this row, so nothing else will ever record the merge —
        // without it the board shows "PR open — needs merge" indefinitely.
        .set(
          mergeRecordedSet(closingPr.mergedAt ? new Date(closingPr.mergedAt) : now, {
            status: "done" as const,
            completedAt: now,
            prNumber: closingPr.number,
            archivedAt: now,
          }),
        )
        .where(and(eq(tasks.id, task.id), eq(tasks.status, task.status)))
        .run();
      if (doneUpdate.changes > 0) {
        recordTaskTransition(app, {
          taskId: task.id,
          projectId: task.projectId,
          from: task.status as TaskStatus,
          to: "done",
          via: "github-sync-closed-manually",
          context: { issueNumber: task.issueNumber, prNumber: closingPr.number },
        });
      }
      return;
    }
  }

  // Status-guarded, same reasoning as syncClosedIssueToLocal above — the
  // caller's snapshot of `task` may be stale by the time this write lands.
  const updated = app.db
    .update(tasks)
    .set({ status: "cancelled", failureReason, completedAt: now })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, task.status)))
    .run();
  if (updated.changes === 0) return;

  const fromStatus = task.status as TaskStatus;
  recordTaskTransition(app, {
    taskId: task.id,
    projectId: task.projectId,
    from: fromStatus,
    to: "cancelled",
    via: "github-sync-unlabeled",
    context: { issueNumber: task.issueNumber },
  });
  // The row as it was: a trigger clears `featureMode` on cancel.
  if (task.featureMode) noteFeatureBuildStopped(app, task);

  await syncTaskTransition(
    app,
    { ...task, status: "cancelled", failureReason, completedAt: now },
    project,
    "cancelled",
  );
}

/**
 * #729 — read-only counterpart to the trackability check above
 * (`syncUnlabeledIssueToLocal`) and the one `task-watcher.ts`'s read-back
 * inlines (`state === "closed" || (state === "open" && !labels.includes(label))`,
 * task-watcher.ts:439): answers "would the watcher re-create this task on
 * its next sweep?" without acting on the answer, so the DELETE route
 * (routes/tasks.ts) can gate removing an orphaned `failed` task on the same
 * definition of "no longer trackable" the watcher itself uses. The
 * predicate itself is deliberately kept in sync by eyeball (both read
 * `app.config.MULLION_TASK_LABEL`, both invert to the same boolean) rather
 * than factored out from the watcher's inline copy: the watcher resolves
 * `repoRef`/`token` ONCE per sweep and reuses them across every task, while
 * this resolves both PER CALL — sharing the one-line boolean wouldn't save
 * the per-task resolve cost the watcher's own loop is structured to avoid,
 * and this function's actual job (a single on-demand check for one route)
 * doesn't need that sweep-wide reuse.
 *
 * Returns `false` only when a fresh GitHub read confirms the issue is
 * closed, or open but missing the tracking label — the two cases
 * `syncUnlabeledIssueToLocal` itself treats as "no longer relevant".
 * Returns `undefined` (NOT `false`) whenever the check couldn't actually
 * run — no linked issue, no resolvable repo/token, or the GitHub call
 * itself failed — so a transient outage or misconfiguration can't be
 * mistaken for "confirmed untrackable" and let a caller delete a task the
 * watcher would otherwise still re-ingest.
 */
export async function isIssueStillTrackable(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRef,
): Promise<boolean | undefined> {
  if (task.issueNumber === null) return undefined;
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return undefined;
  try {
    const token = await resolveGitHubToken(app, repoRef);
    if (!token) return undefined;
    const { state, labels } = await getIssueState(
      token,
      repoRef.owner,
      repoRef.repo,
      task.issueNumber,
    );
    const label = app.config.MULLION_TASK_LABEL;
    return !(state === "closed" || (state === "open" && !labels.includes(label)));
  } catch (err) {
    app.log.warn(
      { taskId: task.id, issueNumber: task.issueNumber, err },
      "[task-github-sync] trackability read-back failed",
    );
    return undefined;
  }
}

/**
 * What became of a `postReviewFindingsComment` call, for the caller that owns
 * a durable retry marker (`tasks.reviewPostPending`):
 *  - `posted`: the round is on GitHub (or there was nothing to post it to).
 *  - `retry`: a transient failure (rate limit, 5xx, a network error) — the
 *    round is NOT on GitHub as a review; try again later.
 *  - `permanent`: a failure no retry fixes (a 4xx other than 429 — a missing
 *    or closed PR, a token without write access); already recorded in
 *    `githubSyncError`.
 *  - `stale`: only with `dropIfHeadMoved` — the PR head is no longer the one
 *    the round reviewed, so nothing was posted and the caller drops the marker.
 */
export type ReviewPostOutcome = "posted" | "retry" | "permanent" | "stale";

/** Transient GitHub failures worth another attempt: a rate limit, a 5xx, a
 * 408/429, or anything that never got an HTTP answer (a network error, a
 * timeout). Every other 4xx — and a token without write scope — is permanent. */
export function isRetryableGitHubError(err: unknown): boolean {
  if (err instanceof GitHubRateLimitError) return true;
  if (err instanceof GitHubWriteScopeError) return false;
  if (err instanceof GitHubApiError) {
    // Status 0 is "no HTTP answer at all" (githubApiFetch's timeout/network error).
    return (
      err.statusCode === 0 ||
      err.statusCode >= 500 ||
      err.statusCode === 429 ||
      err.statusCode === 408
    );
  }
  return true;
}

/** The payload a retry needs to re-post one round's review: stored as JSON in
 * `tasks.reviewPostPending`, since the findings file is gone once ingested. */
export interface PendingReviewPost {
  /** Names this round in the hidden marker prefixed to the review body, so a
   * retry can tell that a post whose response was lost did land. */
  key: string;
  body: string;
  reviewSummary?: string;
  findings?: ReviewFinding[];
  verdict: ReviewVerdict | "inconclusive";
  /** The PR head the round reviewed. A retry posts with this `commit_id`, never
   * with whatever head the PR has by then. Absent when the head was unknown at
   * ingest (the poller had not cached it): the retry then falls back to the
   * current head. */
  reviewedHeadSha?: string;
  /** The review has landed; only Mullion's own-thread resolution is owed
   * (approving verdicts only). */
  posted: boolean;
  /** Epoch ms the marker was set — bounds how long a transient failure is
   * retried. */
  createdAt: number;
}

export function parsePendingReviewPost(raw: string | null): PendingReviewPost | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as PendingReviewPost;
    return typeof v?.key === "string" && typeof v.body === "string" && Number.isFinite(v.createdAt)
      ? v
      : null;
  } catch {
    return null;
  }
}

function reviewPostMarker(key: string): string {
  return `<!-- mullion-review-post:${key} -->`;
}

/**
 * Posts the review agent's findings — as an actual PR review (`task.prNumber`,
 * the common case once a task has entered "reviewing") with each finding as
 * an inline anchored comment, falling back to an ordinary issue comment when
 * the task has no PR yet. Deliberately NOT folded into
 * `syncTaskTransition`/`runSync` above: those are issue-only and gated on
 * `task.issueNumber !== null`, so a local-only task (no linked issue, but
 * very much has a PR once `task-promote.ts` opens one) would silently lose
 * this comment if it rode that path instead. No-ops when the task has
 * neither a PR nor an issue — genuinely nothing to comment on (an unclaimed
 * remote-hosted task, or one whose draft-PR-open attempt hasn't succeeded
 * yet).
 *
 * `event` defaults to `"COMMENT"`. When `verdict` is given, maps onto a
 * gating event instead — `approved` / `approved-with-suggestions` → `APPROVE`, `changes-requested` →
 * `REQUEST_CHANGES` — and, ONLY for that call, resolves a token from the
 * reviewer identity (`resolveReviewerToken`, #737) rather than the primary
 * one: the primary identity authored the PR
 * (`task-promote.ts`'s `openDraftPRForTask`), and GitHub 422s both `APPROVE`
 * and `REQUEST_CHANGES` from a PR's own author — see
 * `createPullRequestReview`'s own doc comment. No reviewer App configured,
 * not installed on this owner, or a mint failure all quietly downgrade to
 * `COMMENT` posted from the primary identity instead — logged at `debug`,
 * never a `githubSyncError`, the same "expected steady state" posture
 * `resolveGitHubToken` already has for the primary App not covering a repo.
 * That posture is for the REVIEWER token only: a missing PRIMARY token
 * records "No GitHub token connected" and reports "permanent" (clearing the
 * pending marker), unless the last App mint failed transiently
 * (`hasTransientMintFailure`), which reports "retry".
 * `getPullRequestByNumber` and the issue-comment fallback always use the
 * primary token; only the review-posting call itself ever swaps identity.
 *
 * A PR review needs two GitHub calls (`getPullRequestByNumber` for the head
 * SHA, then `createPullRequestReview`) where a plain comment needed one, on
 * a path whose only second chance is the caller's retry marker
 * (`tasks.reviewPostPending`, #2749 — see `ReviewPostOutcome`; the round's
 * findings are already durably ingested by the time this runs). If EITHER call fails for a task that also
 * has a linked issue, this falls back to an ordinary issue comment as a
 * last resort — so a PR-side failure (rate limit, the PR being deleted or
 * transferred, a transient 5xx) doesn't also mean GitHub never hears about
 * this round at all.
 *
 * Same best-effort posture as every other write in this file: never throws,
 * logs and records `githubSyncError` on failure. Unlike the rest of this
 * file, does NOT clear `githubSyncError` on success (task 258971's
 * investigation): an earlier, unrelated failure recorded by a DIFFERENT
 * operation on this same task — most commonly `pushForPromotion`
 * (task-promote.ts) recording a rejected push — must survive a successful
 * comment/review post here, or the one durable signal a human has for "the
 * push failed on Mullion's side" (see the worker preamble's own escape
 * hatch) gets silently erased a couple of minutes later by the routine
 * review-round comment that follows. This function's own failures usually
 * self-correct: they're logged, and the next successful promote operation
 * (task-promote.ts has five `clearGithubSyncError` call sites of its own)
 * clears whatever this recorded. Pre-existing gap, NOT introduced by the
 * above: if this function's own post fails on the round that hits the
 * auto-return cap, nothing clears it — `reviewFindingsIngestedSessionId` is
 * already CAS'd before this call runs (task-reconciler.ts), so a capped
 * task never gets another `-> reviewing` round to retry the post, and never
 * transitions again on its own for any later promote operation to piggyback
 * a clear on. Low-impact in practice: a capped task already needs a human
 * (see routes/tasks.ts's `autoReturnCapped`), and a stale sync error on one
 * doesn't mislead anyone who's already looking at it for that reason.
 */
export async function postReviewFindingsComment(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRef,
  params: {
    /** Full rendered text — round header, summary, and any findings as
     * `path:line` bullets. Used verbatim for the issue-comment fallback,
     * and as the PR review's own body when there's nothing to anchor (no
     * `findings`) or GitHub rejects the anchored attempt (see below). */
    body: string;
    /** #737 — the review agent's verdict for this round, when there is one.
     * Absent (the red-CI notice, the PR-comment-ingest notice —
     * `task-reconciler.ts`) means this post isn't a verdict on the diff at
     * all, so it always stays `COMMENT`, same as an explicit
     * `"inconclusive"`. */
    verdict?: ReviewVerdict | "inconclusive";
    /** The caller tracks this post with a durable retry marker
     * (`tasks.reviewPostPending`) and reads the returned outcome. Prefixes a
     * hidden marker to the review body, and a transient failure is not
     * written to `githubSyncError` (the marker is the record). */
    dedupeKey?: string;
    /** A retry of an earlier attempt: first looks for a review already
     * carrying `dedupeKey` (a post whose response was lost), and does not
     * repeat the issue-comment fallback. */
    isRetry?: boolean;
    /** The head the round reviewed: the review is posted against this commit,
     * not the PR's current head. */
    commitId?: string;
    /** With `commitId`: post nothing and return `"stale"` when the PR head has
     * moved past it (the round is no longer the one in flight). */
    dropIfHeadMoved?: boolean;
  } & (
    | {
        /** Round header + summary only, no bullets — the PR review's body
         * when `findings` are posted as inline anchors instead, so the same
         * content doesn't appear twice (once as an anchor, once as a
         * bullet). Hermes review, PR #736: this and `findings` are typed as
         * a pair, not two independent optionals, so a caller can't supply
         * one without the other and accidentally reintroduce that
         * duplication — `body` is what's used when there's nothing to
         * anchor at all. */
        reviewSummary: string;
        findings: ReviewFinding[];
      }
    | { reviewSummary?: undefined; findings?: undefined }
  ),
): Promise<ReviewPostOutcome> {
  // Cheap short-circuit before any GitHub call: genuinely nothing to post
  // to (an unclaimed remote-hosted task, or one whose draft-PR-open attempt
  // hasn't succeeded yet and has no linked issue either).
  if (task.prNumber === null && task.issueNumber === null) return "posted";

  // `resolveRepoRefResult`, not the null-collapsing `resolveRepoRef`: a host
  // blip must read as "retry", not as "no GitHub remote" (which clears the marker).
  const repoResult = await resolveRepoRefResult(app, project);
  if (!repoResult.ok) {
    if (repoResult.reason === "unsupported") {
      recordGithubSyncError(app, task.id, repoResult.detail);
      return "permanent";
    }
    return "retry";
  }
  const repoRef = repoResult.value;
  if (!repoRef) return "posted";
  let token: string | null;
  try {
    token = await resolveGitHubToken(app, repoRef);
  } catch (err) {
    // Refused during the rate-limit pause (#4238): a later tick can post it.
    if (err instanceof GitHubRateLimitError) return "retry";
    throw err;
  }
  if (!token) {
    // A transient App mint failure (5xx, network) with no PAT to fall back to
    // also yields null: that one a later tick can fix, so keep the marker.
    if (hasTransientMintFailure(repoRef)) return "retry";
    // No retry can supply a missing token: record why and report the
    // permanent outcome (which clears the pending marker) rather than "posted".
    recordGithubSyncError(app, task.id, "No GitHub token connected");
    return "permanent";
  }

  // The failure that decided the outcome: a retryable one with a tracking
  // marker is not a githubSyncError (the marker shows it), anything else is.
  const failed = (err: unknown): ReviewPostOutcome => {
    const retryable = isRetryableGitHubError(err);
    if (!(retryable && params.dedupeKey !== undefined)) {
      recordGithubSyncError(app, task.id, err instanceof Error ? err.message : String(err));
    }
    return retryable ? "retry" : "permanent";
  };
  const marker = params.dedupeKey !== undefined ? `${reviewPostMarker(params.dedupeKey)}\n` : "";

  // #737 — verdict -> gating event. `undefined` (no verdict, or explicitly
  // "inconclusive") stays `COMMENT`, posted from the primary identity like
  // every review before this feature existed.
  const gatingEvent = isApprovingVerdict(params.verdict)
    ? "APPROVE"
    : params.verdict === "changes-requested"
      ? "REQUEST_CHANGES"
      : undefined;

  if (task.prNumber !== null) {
    try {
      if (params.isRetry && params.dedupeKey !== undefined) {
        const existing = await listPullRequestReviews(
          token,
          repoRef.owner,
          repoRef.repo,
          task.prNumber,
        );
        const mark = reviewPostMarker(params.dedupeKey);
        if (existing.some((r) => r.body?.includes(mark))) return "posted";
      }
      const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
      if (
        params.dropIfHeadMoved &&
        params.commitId !== undefined &&
        pr.headSha !== params.commitId
      ) {
        return "stale";
      }
      const commitId = params.commitId ?? pr.headSha;
      // Narrows `params.reviewSummary` to `string` on this branch — the
      // union above ties it to `findings` being present, so this check is
      // what makes the anchor/bullet duplication structurally impossible
      // rather than just documented.
      const anchored =
        params.findings !== undefined
          ? params.findings.map((f) => ({
              path: f.path,
              line: f.line,
              side: f.side,
              body: `${severityPrefix(f)}${f.body}`,
            }))
          : [];
      // #737 — only resolved when a gating event is actually wanted: a
      // plain COMMENT round has no reason to mint a reviewer-App token it
      // won't use. `null` (not configured / not installed on this owner /
      // mint failure) downgrades to COMMENT from the primary identity —
      // resolveReviewerToken's own doc comment covers why this can never
      // fall back to the PAT the way resolveGitHubToken does.
      const reviewerToken = gatingEvent ? await resolveReviewerToken(app, repoRef) : null;
      if (gatingEvent && !reviewerToken) {
        app.log.debug(
          { taskId: task.id, prNumber: task.prNumber, verdict: params.verdict },
          "[task-github-sync] no reviewer App available for this repo — posting a COMMENT-only review from the primary identity instead",
        );
      }
      const reviewToken = reviewerToken ?? token;
      const event = reviewerToken ? gatingEvent : undefined;
      try {
        await createPullRequestReview(reviewToken, repoRef.owner, repoRef.repo, task.prNumber, {
          body:
            marker +
            (params.findings !== undefined && anchored.length > 0
              ? params.reviewSummary
              : params.body),
          commitId,
          comments: anchored.length > 0 ? anchored : undefined,
          event,
        });
      } catch (err) {
        // GitHub rejects the WHOLE review if even one comment's line isn't
        // part of the diff it has for this commit, and its 422 doesn't
        // reliably name the offender — retrying per-comment would mean up
        // to N extra round-trips to find it. Deliberately coarse for v1:
        // drop every anchor and fall back to `params.body`, which already
        // has the findings folded in as plain bullets. A gating attempt
        // with anchors first retries as the reviewer App, same verdict, no
        // anchors (the verdict must keep its identity). #737: only if that
        // also 422s (or there were no anchors to blame) does it drop back
        // to a plain COMMENT from the primary identity — an unexpected 422
        // on a gating attempt (the reviewer App turning out not to be a
        // distinct-enough identity after all, a GitHub behavior change)
        // must still land the round's findings, same as it always has,
        // rather than losing them entirely.
        //
        // Independent review, PR #827: this retry must trigger on `event
        // !== undefined` too, not just `anchored.length > 0` — a `clean`
        // verdict normally has NO findings to anchor (`anchored` is empty),
        // so a gating `APPROVE` that 422s on its own (not because of an
        // anchor) used to skip this retry entirely and rethrow, which for a
        // local-only task (a PR but no linked issue — postReviewFindingsComment's
        // own reason for existing as a separate path) meant the round's
        // findings landed nowhere on GitHub at all, worse than this
        // mechanism's pre-#737 always-succeeds-as-COMMENT behavior.
        if (
          err instanceof GitHubApiError &&
          err.statusCode === 422 &&
          (anchored.length > 0 || event !== undefined)
        ) {
          // Step down one level at a time. A 422 on an anchored gating
          // attempt is most often a stale anchor (a finding on a file that
          // dropped out of the PR diff after a fix — PR #3354 round 3), not
          // an identity problem, so first retry WITHOUT anchors but with the
          // same reviewer token and gating event: dropping to the primary
          // identity there posts a COMMENT from the PR's author, which can
          // never supersede the reviewer App's earlier CHANGES_REQUESTED.
          let landed = false;
          if (event !== undefined && reviewerToken && anchored.length > 0) {
            app.log.warn(
              { taskId: task.id, prNumber: task.prNumber, err },
              "[task-github-sync] PR review rejected (422) — retrying as the reviewer App with the same verdict, anchors dropped and findings folded into the body",
            );
            try {
              await createPullRequestReview(
                reviewerToken,
                repoRef.owner,
                repoRef.repo,
                task.prNumber,
                { body: marker + params.body, commitId, event },
              );
              landed = true;
            } catch (retryErr) {
              if (!(retryErr instanceof GitHubApiError && retryErr.statusCode === 422)) {
                throw retryErr;
              }
            }
          }
          if (!landed) {
            app.log.warn(
              { taskId: task.id, prNumber: task.prNumber, err },
              "[task-github-sync] PR review rejected (422) — retrying as a plain COMMENT from the primary identity, with findings folded into the body",
            );
            await createPullRequestReview(token, repoRef.owner, repoRef.repo, task.prNumber, {
              body: marker + params.body,
              commitId,
            });
          }
        } else {
          throw err;
        }
      }
      // Deliberately does NOT clearGithubSyncError here — see this
      // function's own doc comment (task 258971's investigation).
      return "posted";
    } catch (err) {
      app.log.warn(
        { taskId: task.id, prNumber: task.prNumber, err },
        "[task-github-sync] failed to post review findings as a PR review",
      );
      // A PR review needs two calls (GET the head SHA, then POST the
      // review). A linked issue is a last-resort fallback so the failure
      // doesn't also mean GitHub never hears about this round at all. A
      // retry skips it: the first attempt already left that comment.
      if (task.issueNumber !== null && !params.isRetry) {
        try {
          await createComment(token, repoRef.owner, repoRef.repo, task.issueNumber, params.body);
          // Deliberately does NOT clearGithubSyncError here — see this
          // function's own doc comment (task 258971's investigation).
          // The comment is not the gating review, though: an owed approving
          // or changes-requesting review is still outstanding when the
          // failure was transient.
          return gatingEvent !== undefined && isRetryableGitHubError(err) ? "retry" : "posted";
        } catch (fallbackErr) {
          app.log.warn(
            { taskId: task.id, issueNumber: task.issueNumber, err: fallbackErr },
            "[task-github-sync] issue-comment fallback also failed after the PR review post failed",
          );
          return failed(isRetryableGitHubError(fallbackErr) ? fallbackErr : err);
        }
      }
      return failed(err);
    }
  }

  const commentTarget = task.issueNumber;
  if (commentTarget === null) return "posted";
  try {
    await createComment(token, repoRef.owner, repoRef.repo, commentTarget, params.body);
    // Deliberately does NOT clearGithubSyncError here — see this function's
    // own doc comment (task 258971's investigation).
    return "posted";
  } catch (err) {
    app.log.warn(
      { taskId: task.id, commentTarget, err },
      "[task-github-sync] failed to post review findings comment",
    );
    return failed(err);
  }
}
