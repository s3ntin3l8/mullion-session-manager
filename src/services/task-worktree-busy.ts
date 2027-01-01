// Keeps the task-worktree sweep (task-worktree-sweep.ts) and a reopen that takes
// a `done` task's worktree back out of each other's way. The task row alone does
// not say enough: a reopen recreates the worktree before the row leaves `done`,
// and a removal already sent to a host is not taken back by a later status
// change. In memory: both sides run on the primary.

const removing = new Map<number, number>();
const reopened = new Map<number, number>();

/** Longer than a reopen takes to move its task out of `done`. */
const REOPEN_HOLD_MS = 30 * 60_000;

/** A `done` task's worktree is being taken back for a worker, and its row does
 * not say so until the reopen lands. Expires by itself: a reopen that fails
 * only costs the sweep a later pass. */
export function holdReopenedTaskWorktree(taskId: number): void {
  reopened.set(taskId, Date.now() + REOPEN_HOLD_MS);
}

export const isSweepRemovingTaskWorktree = (taskId: number): boolean => removing.has(taskId);
/** The task was just reopened, or is about to be. */
export const isTaskWorktreeTaken = (taskId: number): boolean =>
  (reopened.get(taskId) ?? 0) > Date.now();

export async function whileSweepRemoves<T>(taskId: number, work: () => Promise<T>): Promise<T> {
  removing.set(taskId, (removing.get(taskId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = removing.get(taskId)! - 1;
    if (left === 0) removing.delete(taskId);
    else removing.set(taskId, left);
  }
}
