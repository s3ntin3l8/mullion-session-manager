// Ending a `reviewing` task from what GitHub says about its PR (#2103).
//
// Before this, the only exits from `reviewing` were a human approve/reject/
// give-up or the linked issue closing. A PR that was merged out of band, closed
// without merging, or emptied by an auto-rebase (the same fix landed on the
// base branch another way) left the task polling GitHub forever. This module is
// the one place that decides which terminal state such a task gets, shared by
// the reconciler's sweeps and the `pull_request` webhook.
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, sql } from "drizzle-orm";
import { tasks, type projects } from "../db/schema.js";
import { CI_PARK_SQL, clearMergeNeedsHumanReason, mergeRecordedSet } from "./task-merge-human.js";
import { getDiffStats, getDefaultBaseRef } from "./git-diff.js";
import { resolveCommitSha } from "./git-refs.js";
import { resolveHostWorktreeTipState } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import {
  cleanupMergedTaskBranch,
  cleanupTaskSessions,
  cleanupTaskWorktree,
} from "./task-approve.js";
import { forgetProgressThrottle, syncTaskTransition } from "./task-github-sync.js";
import { syncSupersededIssue } from "./task-superseded-close.js";
import { recordTaskTransition } from "./task-state.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

/** Why a reviewing task is being ended. */
export type ReviewEnd =
  /** The PR was merged (here or on GitHub directly). */
  | "merged"
  /** The PR was closed without merging. */
  | "closed"
  /** Nothing is left to merge: the base branch already has the change. */
  | "superseded";

const CLOSED_WITHOUT_MERGE_REASON = "PR closed without merging";

// #2140 — a PR closed without merging ends its task only once it has stayed
// closed for this long: a PR closed by mistake, or closed to be reopened after
// a rebase, must not end the task (ending it cleans up the worktree, so there
// is no coming back). In memory only: a restart restarts the window, which is
// the safe direction.
export const CLOSED_PR_GRACE_MS = 10 * 60_000;
// Bounds the map below. At the cap the oldest entry is evicted, which only
// restarts that task's window — never ends a task early.
export const MAX_CLOSED_PR_ENTRIES = 500;
/** taskId → when its PR was first seen closed without merging (epoch ms). */
const closedPrFirstSeenAt = new Map<number, number>();

/**
 * Drops the grace entries of tasks that are no longer `reviewing` (approved,
 * rejected, given up, auto-returned, deleted), so a task that later returns to
 * `reviewing` starts a fresh window instead of inheriting a stale one. Run on
 * every reconciler tick (`processReviewingPrState`) and on each closed
 * sighting; one indexed query, and nothing at all while the map is empty.
 */
export function pruneClosedPrGrace(app: FastifyInstance): void {
  if (closedPrFirstSeenAt.size === 0) return;
  const ids = [...closedPrFirstSeenAt.keys()];
  const live = new Set(
    app.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(inArray(tasks.id, ids), eq(tasks.status, "reviewing")))
      .all()
      .map((r) => r.id),
  );
  for (const id of ids) if (!live.has(id)) closedPrFirstSeenAt.delete(id);
}

/** Tasks currently waiting out a closed-PR grace window. */
export function closedPrGraceTaskIds(): number[] {
  return [...closedPrFirstSeenAt.keys()];
}

/**
 * Starts (or restarts) a task's grace window at `now`. At the entry cap the
 * oldest window is evicted, which only restarts that task's window.
 */
function openClosedPrWindow(taskId: number, now: number): void {
  closedPrFirstSeenAt.delete(taskId);
  if (closedPrFirstSeenAt.size >= MAX_CLOSED_PR_ENTRIES) {
    const oldest = closedPrFirstSeenAt.keys().next().value;
    if (oldest !== undefined) closedPrFirstSeenAt.delete(oldest);
  }
  closedPrFirstSeenAt.set(taskId, now);
}

/**
 * Whether this closed observation (re)starts the task's window. A poll never
 * resets an existing first-seen time, so a webhook and a reconciler tick can
 * both observe it. A `closed` webhook (`closeEvent`) does restart it: it
 * proves the PR was open just before, so an older entry describes a closure
 * that a reopen (unseen by any poll) already undid — unless the entry is not
 * older than the event's `closed_at`, which makes the delivery a GitHub retry
 * of the close the window already covers.
 */
function opensClosedPrWindow(
  first: number | undefined,
  closeEvent: boolean,
  closedAt: string | null | undefined,
): boolean {
  if (first === undefined) return true;
  if (!closeEvent) return false;
  const at = closedAt ? Date.parse(closedAt) : Number.NaN;
  return Number.isNaN(at) || first < at;
}

/** Test hook: forget every closed-PR grace window. */
export function clearClosedPrGraceForTests(): void {
  closedPrFirstSeenAt.clear();
}

/** Test hook: when a task's PR was first seen closed, if it is in a window. */
export function closedPrFirstSeenAtForTests(taskId: number): number | undefined {
  return closedPrFirstSeenAt.get(taskId);
}

/**
 * True only when the task's branch is verifiably identical to the repo's
 * default base (zero changed files). "Superseded" ends a task as `done`, so it
 * needs positive evidence; anything unreadable is `false`:
 *  - no worktree/branch, no base ref, or a host the diff cannot be read on;
 *  - a worktree whose HEAD is not the task branch's tip. A rebase stopped on a
 *    conflict leaves HEAD detached at the new base, where the diff is empty
 *    although the worker's commits only survive on the branch ref.
 * A remote-hosted worktree is read through /internal/git-worktree/tip-state
 * (issue #2135) under the same rule, plus no rebase or merge stopped mid-way;
 * an unreachable host, an agent that predates the route, or any partial
 * answer reads as "not superseded": a closed PR there ends `failed`, the safe
 * direction.
 */
export async function branchHasNothingToMerge(
  app: FastifyInstance,
  task: TaskRow,
): Promise<boolean> {
  if (!task.worktreePath || !task.branchName) return false;
  const hostId = resolveTaskWorkerHost(app, task);
  if (hostId !== LOCAL_HOST_ID) {
    return remoteBranchHasNothingToMerge(app, hostId, task.worktreePath, task.branchName);
  }
  try {
    const base = await getDefaultBaseRef(task.worktreePath);
    if (base === null) return false;
    const [head, tip] = await Promise.all([
      resolveCommitSha(task.worktreePath, "HEAD"),
      resolveCommitSha(task.worktreePath, `refs/heads/${task.branchName}`),
    ]);
    if (head === null || head !== tip) return false;
    const stats = await getDiffStats(task.worktreePath, base, { fresh: true });
    return stats !== null && stats.filesChanged === 0;
  } catch {
    return false;
  }
}

/** `branchHasNothingToMerge` for a worktree on a remote host (issue #2135).
 * Every comparison is strict, so a missing or null field is never evidence. */
async function remoteBranchHasNothingToMerge(
  app: FastifyInstance,
  hostId: string,
  worktreePath: string,
  branchName: string,
): Promise<boolean> {
  const result = await resolveHostWorktreeTipState(app, hostId, worktreePath, branchName);
  if (!result.ok || typeof result.value !== "object" || result.value === null) return false;
  const { headSha, branchSha, operationInProgress, baseRef, filesChanged } = result.value;
  return (
    typeof headSha === "string" &&
    headSha.length > 0 &&
    headSha === branchSha &&
    operationInProgress === false &&
    typeof baseRef === "string" &&
    baseRef.length > 0 &&
    filesChanged === 0
  );
}

/**
 * An auto-rebase window that ended with the branch identical to its base: the
 * same change landed another way, so nothing is left to review or merge.
 */
export async function endIfRebaseEmptied(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  now: number,
  staleMs: number,
): Promise<boolean> {
  if (task.rebaseStartedAt === null || now - task.rebaseStartedAt.getTime() < staleMs) {
    return false;
  }
  if (!(await branchHasNothingToMerge(app, task))) return false;
  return endReviewingTask(app, task, project, "superseded");
}

/**
 * Moves a `reviewing` task to its terminal state. CAS on `reviewing`, so a
 * concurrent approve/reject/give-up wins and this reports `false`. Clears the
 * rebase bookkeeping so nothing keeps polling for the ended task.
 */
export async function endReviewingTask(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  end: ReviewEnd,
  // When GitHub says the PR merged, so the archive timestamp is the merge's,
  // not the (possibly minutes later) moment a sweep noticed it.
  mergedAt?: Date | null,
  // Superseded with the PR already closed: there is no leftover PR to settle.
  prClosed = false,
): Promise<boolean> {
  // Whatever happens below, the task is no longer waiting out a grace window:
  // it either ends here or already left `reviewing` (a lost CAS).
  closedPrFirstSeenAt.delete(task.id);
  const now = new Date();
  const terminal = end === "closed" ? ("failed" as const) : ("done" as const);
  const common = {
    rebaseStartedAt: null,
    mergeError: null,
    mergeWaiting: false,
    needsHumanReason: sql<
      string | null
    >`CASE WHEN needs_human_reason IN ('review-return-failed', 'off-branch', ${CI_PARK_SQL}) THEN NULL ELSE ${clearMergeNeedsHumanReason} END`,
    // The note of an `off-branch` (#4523) or CI hold goes with its reason.
    ciHoldNote: sql<
      string | null
    >`CASE WHEN needs_human_reason IN ('off-branch', ${CI_PARK_SQL}) THEN NULL ELSE ci_hold_note END`,
    pendingReviewReturn: null,
    completedAt: now,
  };
  const patch =
    end === "closed"
      ? { ...common, status: "failed" as const, failureReason: CLOSED_WITHOUT_MERGE_REASON }
      : end === "merged"
        ? {
            ...common,
            status: "done" as const,
            ...mergeRecordedSet(mergedAt ?? now, { archivedAt: mergedAt ?? now }),
            // Ending the review drops any merge error, not only a waiting one.
            mergeError: null,
          }
        : {
            ...common,
            status: "done" as const,
            endedSupersededAt: now,
            supersededLeftoverFiles: prClosed ? 0 : null,
          };

  const [updated] = app.db
    .update(tasks)
    .set(patch)
    .where(and(eq(tasks.id, task.id), eq(tasks.status, "reviewing")))
    .returning()
    .all();
  if (!updated) return false;

  recordTaskTransition(app, {
    taskId: task.id,
    projectId: task.projectId,
    from: "reviewing",
    to: terminal,
    via: `pr-${end}`,
    context: { prNumber: task.prNumber },
  });
  // Superseded has no merge coming to close the issue, so it settles it here.
  if (end === "superseded") {
    // This route skips syncTaskTransition, which drops the entry otherwise.
    forgetProgressThrottle(task.id);
    await syncSupersededIssue(app, updated, project);
  } else {
    await syncTaskTransition(app, updated, project, terminal, {
      prUrl: updated.prUrl ?? undefined,
    });
  }
  if (end === "merged") cleanupMergedTaskBranch(app, updated, project);
  else cleanupTaskWorktree(app, updated, project);
  cleanupTaskSessions(app, updated);
  app.log.info(
    { taskId: task.id, prNumber: task.prNumber, end },
    "task reconcile: ended a reviewing task from its PR state",
  );
  return true;
}

/**
 * Applies GitHub's view of a reviewing task's PR. An open PR is none of this
 * module's business (returns `false`); a merged one ends `done`; one closed
 * without merging ends `done` ("superseded") when its branch holds nothing
 * beyond the base, else `failed` — but only once it has stayed closed for
 * `CLOSED_PR_GRACE_MS` (#2140): the first observation starts the window and
 * returns `false`, a later one past it ends the task, and a PR seen open (or
 * merged) again clears the window. `closeEvent` marks a `closed` webhook,
 * which (re)starts the window — unless it is a redelivery of the close the
 * window already covers (`closedAt`) — and so never ends the task by itself.
 * `now` is injectable for tests.
 */
export async function endReviewingOnPrState(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  pr: {
    state: "open" | "closed";
    merged: boolean;
    mergedAt?: string | null;
    closedAt?: string | null;
  },
  opts: { now?: number; closeEvent?: boolean } = {},
): Promise<boolean> {
  const now = opts.now ?? Date.now();
  if (pr.merged) {
    const at = pr.mergedAt ? new Date(pr.mergedAt) : null;
    return endReviewingTask(
      app,
      task,
      project,
      "merged",
      at && !Number.isNaN(at.getTime()) ? at : null,
    );
  }
  if (pr.state !== "closed") {
    closedPrFirstSeenAt.delete(task.id);
    return false;
  }
  pruneClosedPrGrace(app);
  const first = closedPrFirstSeenAt.get(task.id);
  const opening = opensClosedPrWindow(first, opts.closeEvent === true, pr.closedAt);
  // A webhook replays the close as it happened, not the PR's state now (a
  // redelivery may arrive after a reopen), so it never ends the task.
  const expired =
    !opening && !opts.closeEvent && first !== undefined && now - first >= CLOSED_PR_GRACE_MS;
  // The diff is read only when a window opens (so superseded stays immediate)
  // and when it expires, not on every tick in between: nothing new is learned
  // mid-window, and each read costs several git subprocesses. A branch that
  // empties during the window therefore ends `done` at expiry.
  if ((opening || expired) && (await branchHasNothingToMerge(app, task))) {
    return endReviewingTask(app, task, project, "superseded", null, true);
  }
  if (!expired) {
    if (opening) {
      openClosedPrWindow(task.id, now);
      app.log.info(
        { taskId: task.id, prNumber: task.prNumber },
        "task reconcile: PR closed without merging — waiting out the grace window before ending the task",
      );
    }
    return false;
  }
  return endReviewingTask(app, task, project, "closed");
}
