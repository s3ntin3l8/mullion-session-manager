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
import { holdReopenedTaskWorktree, isSweepRemovingTaskWorktree } from "./task-worktree-busy.js";
import { ensureTaskWorktree } from "./task-worktree-repair.js";

export type RecreatedWorktree = {
  path: string;
  branch: string;
  hostId: string;
  cwd: string;
  /** The worktree was still usable and was left as it was. */
  kept?: boolean;
};

export type RecreateResult =
  | { ok: true; worktree: RecreatedWorktree }
  /** `broken`: the folder could not be repaired, so a human has to act. */
  | { ok: false; reason: string; broken?: boolean };

/**
 * Put the worktree of a `done` task back on its worker's host. A usable one (an
 * unclean tree approve would not remove) is left as it is. Anything else goes
 * through `ensureTaskWorktree` (#4379): the task's sessions in the folder are
 * ended, leftovers are renamed aside, and the branch is checked out again.
 * Nothing on the task row is written, apart from ending those sessions.
 */
export async function recreateDoneTaskWorktree(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  logLabel: string,
): Promise<RecreateResult> {
  const hostId = resolveTaskWorkerHost(app, task);
  const cwd = projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds));
  if (cwd === null) {
    return { ok: false, reason: "The worker's host has no path for this project" };
  }
  // #2220 — a removal already sent to the host would take the worker's folder.
  if (isSweepRemovingTaskWorktree(task.id)) {
    return { ok: false, reason: "The task's old worktree is being removed, try again shortly" };
  }
  holdReopenedTaskWorktree(task.id);
  const branchName = task.branchName ?? deriveTaskBranchName(task);
  const stalePath = deriveWorktreePath(cwd, branchName);
  const ensured = await ensureTaskWorktree(app, task, project, logLabel, {
    worktreePath: stalePath,
    hostId,
  });
  if (ensured.outcome === "failed") return { ok: false, reason: ensured.note, broken: true };
  if (ensured.outcome === "unknown") {
    return {
      ok: false,
      reason: `The task's worktree ${stalePath} could not be checked: ${ensured.detail}`,
    };
  }
  if (!ensured.unchecked) {
    return {
      ok: true,
      worktree: {
        path: stalePath,
        branch: branchName,
        hostId,
        cwd,
        kept: !ensured.repaired,
      },
    };
  }
  // An agent too old to check: remove and cut again, as before.
  await forceRemoveCheckout(app, project.id, hostId, stalePath, cwd).catch((err) => {
    app.log.warn({ err, taskId: task.id, stalePath }, `${logLabel}: stale worktree kept`);
  });
  const worktree = await resolveBackend(app, hostId).resumeTaskWorktree(cwd, branchName);
  if (!worktree) {
    app.log.warn({ taskId: task.id, branchName }, `${logLabel}: could not recreate the worktree`);
    return { ok: false, reason: `The task's worktree ${stalePath} could not be recreated` };
  }
  return { ok: true, worktree: { path: worktree.path, branch: worktree.branch, hostId, cwd } };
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
  // A kept worktree was there before: it may hold uncommitted work.
  if (recreated.kept) return;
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
