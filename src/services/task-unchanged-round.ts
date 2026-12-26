// A round that answers a review verdict or a human's "Send back" has to add a
// commit: a review of the same commit can only repeat itself.
// `tasks.roundOwesCommit` marks such a round, and stays set while the task
// waits for a person because it added none.

import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { resolveHostGitStatus } from "./host-git.js";
import type { SessionInfo } from "./pty-manager.js";
import { roundEndedInRateLimit } from "./task-rate-limit-grace.js";

type TaskRow = typeof tasks.$inferSelect;

/** Characters (code points) of the worker's last message kept with the task. */
export const WORKER_MESSAGE_MAX_CHARS = 2000;

/** Is this `reviewing` task waiting for a person because its round added no
 * commit? Nothing starts a review or approves it then. Every write that asks
 * for a new review clears `needsHumanReason`, which ends the hold. */
export function isParkedWithoutCommit(row: {
  status: string;
  roundOwesCommit?: boolean | null;
  needsHumanReason?: string | null;
}): boolean {
  return (
    row.status === "reviewing" &&
    row.roundOwesCommit === true &&
    (row.needsHumanReason === "no-progress" || row.needsHumanReason === "dirty-worktree")
  );
}

/** Do two commit hashes, either of them possibly abbreviated, name one commit? */
export function isSameCommit(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * Why a finished round goes to a person instead of a review, or null to review
 * as today: the round owed no commit, it added one, it ended in a rate limit
 * (which has its own handling), or HEAD or the round's start cannot be read.
 */
export async function decideUnchangedRound(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
): Promise<"no-progress" | "dirty-worktree" | null> {
  if (!task.roundOwesCommit || !task.roundStartHeadSha || !task.worktreePath) return null;
  if (roundEndedInRateLimit(task)) return null;
  try {
    const result = await resolveHostGitStatus(app, hostId, task.worktreePath);
    if (!result.ok || !result.value.isRepo) return null;
    const status = result.value.status;
    if (!status?.hash || !isSameCommit(status.hash, task.roundStartHeadSha)) return null;
    return status.isClean && !status.hasConflicts ? "no-progress" : "dirty-worktree";
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: could not read the worktree head at the end of the round — reviewing it",
    );
    return null;
  }
}

/** The worker's final message as stored on the task; null when its CLI reports none. */
export function workerLastMessage(info: SessionInfo): string | null {
  const message = info.lastAssistantMessage;
  if (!message?.trim()) return null;
  return Array.from(message).slice(0, WORKER_MESSAGE_MAX_CHARS).join("");
}
