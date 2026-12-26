// Holds auto-approve and auto-merge on a task whose pull request's review
// comments were not all read: a comment that was never read cannot count as
// "nothing to address".

import { and, eq, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import { fetchPullRequestReviewThreads } from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { clearMergeNeedsHumanReason, recordMergeError } from "./task-merge-human.js";

const INCOMPLETE = "review-comments-incomplete";
const READ_FAILED = "Couldn't read the PR's review comments — retrying";

type Task = typeof tasks.$inferSelect;

/** `recordMergeError`, keeping an armed "Merge anyway": it disarms one, and
 * the unreadable comments say nothing about the checks the human waved past.
 * Without this the next sweep would put the check hold back over this reason. */
function hold(app: FastifyInstance, task: Task, message: string, reason?: typeof INCOMPLETE) {
  recordMergeError(app, task.id, message, reason);
  if (task.mergeOverrideHeadSha === null) return;
  app.db
    .update(tasks)
    .set({ mergeOverrideHeadSha: task.mergeOverrideHeadSha })
    .where(eq(tasks.id, task.id))
    .run();
}

/** Puts the reason on the task card. */
export function holdForUnreadComments(app: FastifyInstance, task: Task): void {
  hold(
    app,
    task,
    "Too many review comments to read them all — not approving, merging or returning them to the worker automatically",
    INCOMPLETE,
  );
}

/**
 * "read" when every review thread and comment on the task's PR could be read.
 * Otherwise records why on the task and says which way it failed. A task with
 * no PR has nothing to read.
 */
export async function readAllReviewComments(
  app: FastifyInstance,
  task: Task,
  project: typeof projects.$inferSelect,
): Promise<"read" | "unavailable" | "incomplete" | "unreadable"> {
  if (task.prNumber === null) return "read";
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef && (await resolveGitHubToken(app, repoRef, "write"));
    // Without a repo or token neither an approve nor a merge can go through.
    if (!repoRef || !token) return "unavailable";
    const { truncated } = await fetchPullRequestReviewThreads(
      token,
      repoRef.owner,
      repoRef.repo,
      task.prNumber,
    );
    if (truncated) {
      holdForUnreadComments(app, task);
      return "incomplete";
    }
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "task reconcile: could not read PR review comments");
    // A known "too many to read" stays the better explanation.
    if (task.needsHumanReason === INCOMPLETE) return "incomplete";
    hold(app, task, READ_FAILED);
    return "unreadable";
  }
  app.db
    .update(tasks)
    .set({ mergeError: null, mergeWaiting: false, needsHumanReason: clearMergeNeedsHumanReason })
    .where(
      and(
        eq(tasks.id, task.id),
        or(eq(tasks.needsHumanReason, INCOMPLETE), eq(tasks.mergeError, READ_FAILED)),
      ),
    )
    .run();
  return "read";
}

/** `readAllReviewComments`, for a caller that only needs the yes/no. */
export async function allReviewCommentsRead(
  app: FastifyInstance,
  task: Task,
  project: typeof projects.$inferSelect,
): Promise<boolean> {
  return (await readAllReviewComments(app, task, project)) === "read";
}
