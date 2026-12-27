// Keeps the task-worktree sweep (task-worktree-sweep.ts) and the steps that cut
// or take over a task's worktree out of each other's way. The task row alone
// does not say enough: an auto-rebase recreates a `done` task's worktree before
// it records `rebaseStartedAt`, and a removal already sent to a host is not
// taken back by a later status change. In memory: both sides run on the primary.

const removing = new Map<number, number>();
const rebasing = new Map<number, number>();
const reopened = new Map<number, number>();

/** Longer than a reopen takes to move its task out of `done`. */
const REOPEN_HOLD_MS = 30 * 60_000;

/** A `done` task's worktree is being taken back for a worker, and its row does
 * not say so until the reopen lands. Expires by itself: a reopen that fails
 * only costs the sweep a later pass. */
export function holdReopenedTaskWorktree(taskId: number): void {
  reopened.set(taskId, Date.now() + REOPEN_HOLD_MS);
}

async function marked<T>(
  marks: Map<number, number>,
  taskId: number,
  work: () => Promise<T>,
): Promise<T> {
  marks.set(taskId, (marks.get(taskId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = marks.get(taskId)! - 1;
    if (left === 0) marks.delete(taskId);
    else marks.set(taskId, left);
  }
}

export const isSweepRemovingTaskWorktree = (taskId: number): boolean => removing.has(taskId);
/** A rebase is running for this task, or it was just reopened. */
export const isTaskWorktreeTaken = (taskId: number): boolean =>
  rebasing.has(taskId) || (reopened.get(taskId) ?? 0) > Date.now();

export function whileSweepRemoves<T>(taskId: number, work: () => Promise<T>): Promise<T> {
  return marked(removing, taskId, work);
}

export function whileTaskRebases<T>(taskId: number, work: () => Promise<T>): Promise<T> {
  return marked(rebasing, taskId, work);
}
