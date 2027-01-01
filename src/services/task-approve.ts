// Extracted from routes/tasks.ts's approve handler (pure refactor, no
// behavior change) — the reconciler's auto-approve sweep needs the exact
// same promote -> CAS write -> recordTaskTransition -> syncTaskTransition ->
// cleanupTaskWorktree sequence a human's approve click runs, and having two
// implementations of that sequence drift apart over time is exactly the
// kind of bug this extraction exists to prevent. The route is now a thin
// HTTP-status mapper over this function's own discriminated-union outcome;
// see routes/tasks.ts's approve handler for that mapping.
import type { FastifyInstance } from "fastify";
import { parkOffBranch, reattachBeforeRound } from "./task-off-branch.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { and, eq, sql } from "drizzle-orm";
import { tasks, type projects } from "../db/schema.js";
import {
  CI_PARK_SQL,
  clearedHoldDetails,
  clearMergeNeedsHumanReason,
  clearReviewPostFailedMarker,
} from "./task-merge-human.js";
import { promoteTaskToPR } from "./task-promote.js";
import { recordTaskTransition } from "./task-state.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { withReviewReturnHeld } from "./task-review-return-record.js";
// The worktree/session cleanup lives in its own module: task-github-sync.ts
// needs it too, and importing it from here closed an import cycle with
// task-approve.ts (issue #2414). Re-exported so every existing importer
// keeps its path.
import {
  cleanupMergedTaskBranch,
  cleanupTaskSessions,
  cleanupTaskWorktree,
} from "./task-cleanup.js";
export { cleanupMergedTaskBranch, cleanupTaskSessions, cleanupTaskWorktree };

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

export type ApproveOutcome =
  | { ok: true; task: TaskRow }
  | {
      ok: false;
      reason:
        | "no-worktree"
        | "off-branch"
        | "dirty-tree"
        | "no-token"
        | "no-repo"
        | "push-failed"
        | "pr-create-failed"
        | "remote-not-supported"
        | "workflow-approval-required"
        | "rebase-needed"
        | "push-forbidden";
      detail?: string;
    }
  // The task moved on: it left "reviewing", or (auto-approve only) its review
  // changed. With `prUrl` the promotion had already succeeded — the PR is real
  // and left open; there is nothing to roll back.
  | { ok: false; reason: "cas-lost"; prUrl?: string; prNumber?: number };

export interface ApproveOptions {
  /** A human chose to have Mullion's open review threads resolved (#4647). */
  resolveOpenThreads?: boolean;
}

/**
 * Promotes a "reviewing" task's PR to non-draft/ready-for-review and flips
 * the task to "done" — the exact sequence a human's approve click runs,
 * factored out so the auto-approve sweep (task-reconciler.ts) can call the
 * identical implementation with `via: "auto-approve"` instead of via HTTP.
 *
 * The CAS write below (`WHERE status = "reviewing"`) is the race guard.
 * Auto-approve also requires the review it decided on to be unchanged (a
 * re-review leaves the status alone), and checks that before promoting too.
 * A person's approve overrides a pending review.
 */
export async function approveTask(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  via: "approve" | "auto-approve",
  opts: ApproveOptions = {},
): Promise<ApproveOutcome> {
  return withReviewReturnHeld(app, task.id, () =>
    promoteAndComplete(app, task, project, via, opts),
  );
}

async function promoteAndComplete(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  via: "approve" | "auto-approve",
  opts: ApproveOptions,
): Promise<ApproveOutcome> {
  // #4523 — a commit off the branch would be left out of the merge and then
  // lost with the worktree.
  const { note } = await reattachBeforeRound(app, task);
  if (note !== null) {
    parkOffBranch(app, task, note);
    return { ok: false, reason: "off-branch", detail: note };
  }
  const stillDue = and(
    eq(tasks.id, task.id),
    eq(tasks.status, "reviewing"),
    ...(via === "auto-approve"
      ? (
          [
            "lastReviewVerdict",
            "lastReviewVerdictAt",
            "reviewSessionId",
            "reviewRunId",
            "reviewingAt",
          ] as const
        ).map((key) => sql`${tasks[key]} IS ${sql.param(task[key], tasks[key])}`)
      : []),
  );
  if (via === "auto-approve" && !app.db.select().from(tasks).where(stillDue).get()) {
    return { ok: false, reason: "cas-lost" };
  }
  const promotion = await promoteTaskToPR(app, task, project, resolveTaskWorkerHost(app, task));
  if (!promotion.ok) return promotion;

  const [updated] = app.db
    .update(tasks)
    .set({
      status: "done",
      completedAt: new Date(),
      prUrl: promotion.prUrl,
      prNumber: promotion.prNumber,
      // Merge-on-approve — read from `promotion.prNumber`, not `task.prNumber`:
      // the latter can still be null here (the draft PR opened at "->
      // reviewing" is best-effort and can have failed), but `promotion`
      // above is awaited and guaranteed non-null on `ok: true`. The
      // reconciler's processMergeRequests sweep (task-reconciler.ts) picks
      // this up and lands the merge asynchronously once GitHub allows it —
      // never inline here, since main's branch protection requires an
      // up-to-date branch and green checks that a just-pushed commit almost
      // never has yet.
      // Otherwise left as it is: a request is there only when a person asked
      // for the merge before the task was reopened (task-reopen-done.ts).
      ...(project.mergeOnApprove ? { mergeRequestedAt: new Date() } : {}),
      mergeError: null,
      mergeWaiting: false,
      mergeOverrideHeadSha: null,
      // #4647 — only a human's explicit choice, never auto-approve.
      openThreadsAccepted: via === "approve" && opts.resolveOpenThreads ? new Date() : null,
      // A human approving past a failed approving-review post acts on the hold
      // (holdsForReviewPost); leave it set and processMergeRequests would skip
      // the merge on every tick.
      // Read from the column, not `task`: a return can fail during the promote.
      needsHumanReason: sql<
        string | null
      >`CASE WHEN needs_human_reason IN ('review-return-failed', 'off-branch', ${CI_PARK_SQL}) THEN NULL ELSE ${
        task.needsHumanReason === "review-post-failed" ? sql`NULL` : clearMergeNeedsHumanReason
      } END`,
      pendingReviewReturn: null,
      // The branch check above passed, so an `off-branch` hold ends, as does a
      // CI hold; what they recorded goes with them.
      ...clearedHoldDetails(sql`'off-branch', ${CI_PARK_SQL}`),
      reviewPostPending: clearReviewPostFailedMarker,
    })
    .where(stillDue)
    .returning()
    .all();
  if (!updated) {
    return { ok: false, reason: "cas-lost", prUrl: promotion.prUrl, prNumber: promotion.prNumber };
  }

  recordTaskTransition(app, {
    taskId: task.id,
    projectId: project.id,
    from: "reviewing",
    to: "done",
    via,
    context: { prUrl: promotion.prUrl },
  });
  // Deliberately NOT awaited (Hermes review, PR #474) — syncTaskTransition
  // never throws (every failure is caught and logged inside it), so
  // awaiting its GitHub round-trips here would only add latency for no
  // benefit. Fire-and-forget.
  void syncTaskTransition(app, updated, project, "done", { prUrl: updated.prUrl ?? undefined });
  cleanupTaskWorktree(app, updated, project);
  cleanupTaskSessions(app, updated);

  return { ok: true, task: updated };
}
