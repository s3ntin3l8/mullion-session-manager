import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions } from "../db/schema.js";

// Which sessions' worktrees get what `.worktreeinclude` lists
// (worktree-include.ts). A project lists its dev secrets there (a `.env`), so
// the answer is "a human's": a launcher or promote worktree, an `isolate`
// child of one, a Dock branch preview. Never a Task Master session's — the
// worker, its reviewer, a rebase worker — nor a child one of those spawned:
// an unattended agent must not be handed the dev secrets.

export interface WorktreeIncludeSubject {
  /** Set by every Task Master spawn site (task-claim.ts, task-reconciler.ts,
   * task-auto-rebase.ts, ...). */
  taskId?: number;
  /** Task Master's "nobody is watching" marker. */
  unattended?: boolean;
  /** The session that spawned this one (sessions.spawn_child). */
  parentSessionId?: number;
}

/** Whether a worktree cut for `subject` may get the `.worktreeinclude` copy. */
export function worktreeIncludeAllowed(
  app: FastifyInstance,
  subject: WorktreeIncludeSubject,
): boolean {
  if (subject.taskId !== undefined || subject.unattended === true) return false;
  if (subject.parentSessionId === undefined) return true;
  // A child inherits its parent's answer: a worker's child is still Task
  // Master's. An unknown parent is refused rather than assumed a human's.
  const [parent] = app.db
    .select({ taskId: sessions.taskId })
    .from(sessions)
    .where(eq(sessions.id, subject.parentSessionId))
    .all();
  return parent !== undefined && parent.taskId === null;
}
