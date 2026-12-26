// An auto-rebase attempt that a host outage or GitHub's rate limit interrupted
// did not have a fair try (#4285). The code that serves a running attempt
// records the outage on the task (`rebaseInterruptedBy`), and the attempt judge
// (task-auto-rebase.ts) gives the attempt back when the pull request head never
// moved.
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import { GitHubRateLimitError } from "./github-fetch.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { getRemoteHostClient } from "./remote-host-client-cache.js";
import { HostUnreachableError } from "./remote-host-errors.js";
import {
  MAX_RAPID_REBASE_ABORTS,
  MAX_REBASE_ATTEMPTS,
  readPrHeadSha,
  REBASE_ATTEMPT_STALE_MS,
} from "./worker-rapid-exit.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
export type RebaseOutage = NonNullable<TaskRow["rebaseInterruptedBy"]>;

export function describeRebaseOutage(outage: RebaseOutage, past = false): string {
  return outage === "host-unreachable"
    ? `the worker's host ${past ? "was" : "is"} unreachable`
    : `GitHub's rate limit ${past ? "was" : "is"} in effect`;
}

/**
 * Records `outage` against the current attempt, if its window is still open. The
 * write is tied to the attempt's own start stamp, so a slow caller holding an
 * older row cannot mark a newer attempt. Mutates `task` in memory too.
 */
export function noteRebaseOutage(app: FastifyInstance, task: TaskRow, outage: RebaseOutage): void {
  const startedAt = task.rebaseStartedAt;
  if (startedAt === null || task.rebaseSpawnHeadSha === null) return;
  if (Date.now() - startedAt.getTime() >= REBASE_ATTEMPT_STALE_MS) return;
  if (task.rebaseInterruptedBy === outage) return;
  const written = app.db
    .update(tasks)
    .set({ rebaseInterruptedBy: outage })
    .where(and(eq(tasks.id, task.id), eq(tasks.rebaseStartedAt, startedAt)))
    .run();
  if (written.changes === 0) return;
  task.rebaseInterruptedBy = outage;
  app.log.info(
    { taskId: task.id, reason: outage },
    "task auto-rebase: the running attempt was interrupted by an outage",
  );
}

/** `noteRebaseOutage` for a caught error; any other error is not an outage. */
export function noteRebaseOutageError(app: FastifyInstance, task: TaskRow, err: unknown): void {
  if (err instanceof HostUnreachableError) noteRebaseOutage(app, task, "host-unreachable");
  else if (err instanceof GitHubRateLimitError) noteRebaseOutage(app, task, "github-rate-limit");
}

/** Whether the worker's host cannot be reached now. A busy host is not. */
export async function isWorkerHostUnreachable(
  app: FastifyInstance,
  hostId: string,
): Promise<boolean> {
  if (hostId === LOCAL_HOST_ID) return false;
  try {
    return (await getRemoteHostClient(app, hostId).probe()) === "down";
  } catch (err) {
    return err instanceof HostUnreachableError;
  }
}

/** The outage that would stop an attempt started now, or null. */
export async function currentRebaseOutage(
  app: FastifyInstance,
  project: ProjectRow,
  hostId: string,
): Promise<RebaseOutage | null> {
  if (await isWorkerHostUnreachable(app, hostId)) return "host-unreachable";
  if (await isProjectGitHubPaused(app, project)) return "github-rate-limit";
  return null;
}

/**
 * True while an interrupted attempt still waits for its verdict: it may yet be
 * given back, so a spent attempt count is not final.
 */
export function isInterruptedRebaseUnjudged(task: TaskRow): boolean {
  return task.rebaseInterruptedBy !== null && task.rebaseStartedAt !== null;
}

/**
 * Judges a finished or expired attempt that an outage interrupted. With the pull
 * request head where the attempt started, it is given back: at most once, since
 * this ends the attempt (`rebaseStartedAt`), and at most
 * MAX_RAPID_REBASE_ABORTS times a task, counted with the rapid exits and
 * provider rate limits. "none": not this rule's case, the others decide.
 * "undetermined": the head cannot be read, so a later tick decides.
 */
export async function giveBackInterruptedRebase(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<"none" | "undetermined" | "judged"> {
  const outage = task.rebaseInterruptedBy;
  if (outage === null || task.rebaseStartedAt === null || task.rebaseSpawnHeadSha === null) {
    return "none";
  }
  const head = await readPrHeadSha(app, task, project);
  if (head === null) return "undetermined";
  if (head !== task.rebaseSpawnHeadSha) {
    app.db.update(tasks).set({ rebaseInterruptedBy: null }).where(eq(tasks.id, task.id)).run();
    task.rebaseInterruptedBy = null;
    return "none";
  }
  const aborted = task.rebaseAbortedAttempts + 1;
  const exhausted = aborted >= MAX_RAPID_REBASE_ABORTS;
  // `rebaseSpawnHeadSha` is kept: a finished rebase may still be waiting to be
  // pushed (#4260). A spent budget keeps the outage, for the park message.
  const patch: Partial<TaskRow> = {
    rebaseStartedAt: null,
    rebasePushContainedBaseTip: null,
    rebaseInterruptedBy: exhausted ? outage : null,
    rebaseAbortedAttempts: aborted,
    rebaseAttempts: exhausted ? MAX_REBASE_ATTEMPTS : Math.max(0, task.rebaseAttempts - 1),
    // Already due, so it holds nothing back. It tells the rebase blocker that
    // this worker's session is a rebase attempt, not a live suggestions round.
    rapidExitRetryAfter: exhausted ? null : new Date(),
    rateLimitMessage: null,
  };
  app.db.update(tasks).set(patch).where(eq(tasks.id, task.id)).run();
  Object.assign(task, patch);
  app.log.info(
    { taskId: task.id, reason: outage },
    exhausted
      ? "task auto-rebase: the attempt was interrupted by an outage but the abort budget is spent — giving up"
      : "task auto-rebase: the attempt was interrupted by an outage — giving it back",
  );
  return "judged";
}
