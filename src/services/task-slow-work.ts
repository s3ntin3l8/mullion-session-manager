// One slow host must not hold up the reconcile work of the others. The sweeps
// walk tasks one by one and await each task's work, so they wait for it only so
// long, then leave it running and go on. Until it settles, every sweep skips
// that task (isTaskBusy): nothing else may act on it. Two things can be slow:
// - #4329 — a worktree add or resume on a loaded host (`runTaskWork`).
// - #4335 — a session `terminate`, which may take over a minute on a remote
//   host (`yieldWhileKilling`, inside `runTaskStep` or `runTaskWork`).
import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyInstance } from "fastify";
import { WORKTREE_GIT_TIMEOUT_MS } from "./git-worktree-timeouts.js";

export const SWEEP_WAIT_MS = WORKTREE_GIT_TIMEOUT_MS;
/** How long a kill may take before its sweep stops waiting for it. */
export const SLOW_KILL_YIELD_MS = 1_000;

interface Running {
  taskId: number;
  parent: Running | undefined;
  /** Whether this run holds a busy claim on its task. */
  holds: boolean;
  settled: boolean;
  /** Lets this run's caller go on, leaving the work running. */
  release: () => void;
}

/** Claims per task: a run and one nested in it can each hold one, and either may
 * settle first, so the task stays busy until the last of them has. */
const busy = new Map<number, number>();
const context = new AsyncLocalStorage<Running>();

export function isTaskBusy(taskId: number): boolean {
  return busy.has(taskId);
}

/** Whether the calling work already holds this task, so a nested run is its own. */
function heldByCaller(taskId: number): boolean {
  for (let run = context.getStore(); run; run = run.parent) {
    if (run.holds && run.taskId === taskId) return true;
  }
  return false;
}

async function run(
  app: FastifyInstance,
  taskId: number,
  work: () => Promise<void>,
  opts: { claim: boolean; waitMs?: number; sweep?: string },
): Promise<void> {
  if (busy.has(taskId)) return heldByCaller(taskId) ? work() : undefined;

  let detached = false;
  let unblock = () => {};
  const released = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const current: Running = {
    taskId,
    parent: context.getStore(),
    holds: false,
    settled: false,
    release: () => {
      if (current.settled || detached) return;
      detached = true;
      mark();
      unblock();
    },
  };
  const mark = () => {
    if (current.holds) return;
    busy.set(taskId, (busy.get(taskId) ?? 0) + 1);
    current.holds = true;
  };
  const unmark = () => {
    if (!current.holds) return;
    current.holds = false;
    const others = (busy.get(taskId) ?? 0) - 1;
    if (others > 0) busy.set(taskId, others);
    else busy.delete(taskId);
  };
  if (opts.claim) mark();

  const running = context.run(current, work).finally(() => {
    current.settled = true;
    unmark();
  });
  // A failure before the caller goes on reaches it through the race; after
  // that nothing is waiting for it, so it is logged here.
  running.catch((err: unknown) => {
    if (!detached) return;
    const { sweep } = opts;
    app.log.warn({ err, taskId, sweep }, "task sweep: work that outlasted the sweep failed");
  });
  const timer = opts.waitMs === undefined ? undefined : setTimeout(current.release, opts.waitMs);
  try {
    await Promise.race([running, released]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs one task's part of a reconcile sweep, unless that task is busy. The task
 * is marked busy only once a kill inside the step turns out to be slow. A
 * failure is logged and not thrown, so the sweep goes on to its next task. */
export async function runTaskStep(
  app: FastifyInstance,
  taskId: number,
  sweep: string,
  step: () => Promise<void>,
): Promise<void> {
  try {
    await run(app, taskId, step, { claim: false, sweep });
  } catch (err) {
    app.log.warn({ err, taskId, sweep }, "task sweep: a task's step failed");
  }
}

/** Runs `work` for one task, marked busy from the start and waited for at most
 * SWEEP_WAIT_MS. Does nothing while that task's earlier work is still running.
 * A failure within the wait is thrown to the caller; a later one is only
 * logged. */
export function runTaskWork(
  app: FastifyInstance,
  taskId: number,
  work: () => Promise<void>,
): Promise<void> {
  return run(app, taskId, work, { claim: true, waitMs: SWEEP_WAIT_MS });
}

/** Marks `kill` as a session kill: one still unanswered after SLOW_KILL_YIELD_MS
 * lets the caller of the task's outermost live run go on, with the task marked
 * busy. The work that asked for the kill still gets, and must await, its result.
 * Runs of other tasks further out are left alone: a dispatch started from inside
 * one task's step inherits that step's context. */
export function yieldWhileKilling(kill: Promise<void>): Promise<void> {
  const current = context.getStore();
  if (!current) return kill;
  let target = current;
  for (let run = current.parent; run; run = run.parent) {
    if (run.taskId === current.taskId && !run.settled) target = run;
  }
  const timer = setTimeout(target.release, SLOW_KILL_YIELD_MS);
  return kill.finally(() => clearTimeout(timer));
}

export function resetTaskWorkForTests(): void {
  busy.clear();
}
