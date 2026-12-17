// Putting a `done` task's worktree back. Approve removes it (cleanupTaskWorktree
// on `-> done`), so every path that sends a `done` task back to a worker — the
// post-approve red-check reopen (task-post-approve-ci-fix.ts) and a human's
// "Send back" (POST /api/tasks/:id/reject) — recreates it first, on the host
// that holds it, the way auto-rebase does. One helper so they cannot drift.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { projects } from "../db/schema.js";
import { tasks } from "../db/schema.js";
import { forceRemoveCheckout } from "./checkout-removal.js";
import { deriveTaskBranchName, deriveWorktreePath } from "./git-worktree.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import { resolveBackend } from "./session-backend.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";

export type RecreatedWorktree = {
  path: string;
  branch: string;
  hostId: string;
  cwd: string;
};

/**
 * Recreate the worktree of a `done` task on its worker's host: force-remove a
 * stale checkout at the derived path, then `resumeTaskWorktree` the branch.
 * Returns null when the project has no checkout on that host or the worktree
 * cannot be recreated. Nothing on the task row is written.
 */
export async function recreateDoneTaskWorktree(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  logLabel: string,
): Promise<RecreatedWorktree | null> {
  const hostId = resolveTaskWorkerHost(app, task);
  const cwd = projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds));
  if (cwd === null) return null;
  const backend = resolveBackend(app, hostId);
  const branchName = task.branchName ?? deriveTaskBranchName(task);
  const stalePath = deriveWorktreePath(cwd, branchName);
  await forceRemoveCheckout(app, project.id, hostId, stalePath, cwd).catch((err) => {
    app.log.warn({ err, taskId: task.id, stalePath }, `${logLabel}: stale worktree kept`);
  });
  const worktree = await backend.resumeTaskWorktree(cwd, branchName);
  if (!worktree) {
    app.log.warn({ taskId: task.id, branchName }, `${logLabel}: could not recreate the worktree`);
    return null;
  }
  return { path: worktree.path, branch: worktree.branch, hostId, cwd };
}

/**
 * Take back a worktree `recreateDoneTaskWorktree` made when the CAS that was to
 * claim it lost (a merge or archive won). A concurrent reopen of the same task
 * wins with the same derived path and its worker is using it: leave that one.
 */
export async function discardRecreatedWorktree(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  recreated: RecreatedWorktree,
  logLabel: string,
): Promise<void> {
  const [now] = app.db
    .select({ status: tasks.status, rebaseStartedAt: tasks.rebaseStartedAt })
    .from(tasks)
    .where(eq(tasks.id, task.id))
    .all();
  // A merge/archive loser is still `done`; a concurrent reopen winner has left
  // `done` (reviewing, or in_progress once a send-back's reject spell began).
  if (now && now.status !== "done") return;
  // An auto-rebase that claimed the task meanwhile is also `done` and is using
  // this same derived path: leave it.
  if (
    now?.rebaseStartedAt &&
    Date.now() - now.rebaseStartedAt.getTime() < REBASE_ATTEMPT_STALE_MS
  ) {
    return;
  }
  await forceRemoveCheckout(app, project.id, recreated.hostId, recreated.path, recreated.cwd).catch(
    (err) => {
      app.log.warn(
        { err, taskId: task.id, path: recreated.path },
        `${logLabel}: lost the reopen race and could not remove the recreated worktree`,
      );
    },
  );
}
