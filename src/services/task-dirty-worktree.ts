// A follow-up round that already has commits past base can still leave the
// worktree dirty (#3553). The reviewing gate only asks about commits, so
// those edits used to ride into `reviewing` and then stall auto-approve,
// which retries a dirty tree forever and never says why. Ask the worker to
// commit them; once that ask is spent, or the session can no longer take
// it, park the task for a human. Never auto-commit: the leftovers may be
// scratch files the worker did not mean to ship.
import type { FastifyInstance } from "fastify";
import { and, eq, isNull, or } from "drizzle-orm";
import { tasks } from "../db/schema.js";
import type { GitStatus } from "./git-status.js";
import type { SessionInfo } from "./pty-manager.js";
import { nudgeUncommittedWork } from "./task-nudge.js";
import type { ApproveOutcome } from "./task-approve.js";

type TaskRow = typeof tasks.$inferSelect;

/** How many consecutive dirty-tree auto-approve attempts park the task. */
const DIRTY_TREE_ATTEMPTS = 3;

// Process-local, beside the auto-approve backoff ledger: the backoff is a
// timer, this is a streak, and resetting the timer (an operator retry, a
// test) must not forget how many dirty outcomes already landed.
const dirtyTreeStreak = new Map<number, number>();

export type DirtyWorktreeDecision =
  { ok: true; needsHumanReason?: "dirty-worktree" } | { ok: false; held: true };

/**
 * Commits past base, and the tree may be dirty. A clean tree passes. A dirty
 * one stays `in_progress` while the worker is nudged, and reaches `reviewing`
 * with `dirty-worktree` when the nudge cannot be sent.
 */
export async function decideDirtyWorktree(
  app: FastifyInstance,
  task: TaskRow,
  info: SessionInfo | null,
  status: GitStatus,
  now: Date,
): Promise<DirtyWorktreeDecision> {
  if (status.isClean && !status.hasConflicts) return { ok: true };
  const decision = await nudgeUncommittedWork(
    app,
    task,
    info,
    now,
    status.files.map((f) => f.path),
  );
  if (decision === "give-up") return { ok: true, needsHumanReason: "dirty-worktree" };
  return { ok: false, held: true };
}

/** Drops the dirty-tree streak and, when that was the reason a human was
 * asked, the reason itself. A later clean attempt is what calls this. */
export function clearDirtyWorktreeHold(app: FastifyInstance, taskId: number): void {
  dirtyTreeStreak.delete(taskId);
  app.db
    .update(tasks)
    .set({ needsHumanReason: null })
    .where(and(eq(tasks.id, taskId), eq(tasks.needsHumanReason, "dirty-worktree")))
    .run();
}

/**
 * One auto-approve attempt's worktree outcome. Three consecutive `dirty-tree`
 * results park the task; any other outcome breaks the streak, and an outcome
 * that got past the dirty check (the tree was clean) also clears the reason.
 * `no-worktree`, `remote-not-supported` and `cas-lost` (which may come before
 * the tree is read) break the streak without claiming it is clean.
 */
export function noteAutoApproveWorktree(
  app: FastifyInstance,
  task: TaskRow,
  reason: Extract<ApproveOutcome, { ok: false }>["reason"],
): void {
  if (reason === "dirty-tree") {
    const streak = (dirtyTreeStreak.get(task.id) ?? 0) + 1;
    dirtyTreeStreak.set(task.id, streak);
    if (streak < DIRTY_TREE_ATTEMPTS) return;
    app.db
      .update(tasks)
      .set({ needsHumanReason: "dirty-worktree" })
      .where(
        and(
          eq(tasks.id, task.id),
          eq(tasks.status, "reviewing"),
          or(isNull(tasks.needsHumanReason), eq(tasks.needsHumanReason, "dirty-worktree")),
        ),
      )
      .run();
    return;
  }
  if (reason === "no-worktree" || reason === "remote-not-supported" || reason === "cas-lost") {
    dirtyTreeStreak.delete(task.id);
    return;
  }
  clearDirtyWorktreeHold(app, task.id);
}
