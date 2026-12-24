// Issue #4329 — a worktree add or resume on a loaded host can take minutes. The
// sweeps that walk tasks one by one wait for a task's work only so long, then
// leave it running and go on, so one slow host does not hold up the others.
// While it runs, every sweep skips that task (isTaskBusy): nothing else may act
// on a task whose worktree is being rebuilt.
import type { FastifyInstance } from "fastify";
import { WORKTREE_GIT_TIMEOUT_MS } from "./git-worktree-timeouts.js";

export const SWEEP_WAIT_MS = WORKTREE_GIT_TIMEOUT_MS;

const busy = new Set<number>();

export function isTaskBusy(taskId: number): boolean {
  return busy.has(taskId);
}

/** Runs `work` for one task, waiting at most SWEEP_WAIT_MS for it. Does nothing
 * while that task's earlier work is still running. A failure within the wait is
 * thrown to the caller; a later one is only logged. */
export async function runTaskWork(
  app: FastifyInstance,
  taskId: number,
  work: () => Promise<void>,
): Promise<void> {
  if (busy.has(taskId)) return;
  busy.add(taskId);
  const running = work().finally(() => busy.delete(taskId));
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), SWEEP_WAIT_MS);
  });
  try {
    if (!(await Promise.race([running.then(() => false), slow]))) return;
  } finally {
    clearTimeout(timer);
  }
  void running.catch((err: unknown) => {
    app.log.warn({ err, taskId }, "task sweep: work that outlasted the sweep failed");
  });
}

export function resetTaskWorkForTests(): void {
  busy.clear();
}
