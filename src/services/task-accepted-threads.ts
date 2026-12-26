// #4647 — approving a task over its review findings: what is still open when a
// human presses Approve, and the resolving of Mullion's own threads once that
// human chose it (`tasks.openThreadsAccepted`).
import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { resolveGitHubToken, resolveMullionReviewLogins } from "./github-integration.js";
import { createComment, fetchPullRequestReviewThreads, listIssueComments } from "./github-write.js";
import { resolveRepoRefResult } from "./host-git.js";
import {
  isMullionOwnThread,
  resolveMullionOwnThreadsWithOutcome,
  type BeforeResolveContext,
} from "./task-own-threads.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

export interface OpenThreadCounts {
  /** Unresolved threads Mullion would resolve. */
  own: number;
  /** Every other unresolved thread; Mullion leaves these alone. */
  others: number;
}

/** The PR's unresolved review threads, or null when they cannot be read. */
export async function countOpenThreads(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<OpenThreadCounts | null> {
  if (task.prNumber === null) return null;
  try {
    const repo = await resolveRepoRefResult(app, project);
    if (!repo.ok || !repo.value) return null;
    const token = await resolveGitHubToken(app, repo.value, "write");
    if (!token) return null;
    const result = await fetchPullRequestReviewThreads(
      token,
      repo.value.owner,
      repo.value.repo,
      task.prNumber,
    );
    if (result.truncated) return null;
    const open = result.threads.filter((t) => !t.isResolved);
    if (open.length === 0) return { own: 0, others: 0 };
    const logins = await resolveMullionReviewLogins(app, repo.value, result.viewerLogin);
    const own = open.filter((t) => isMullionOwnThread(t, logins)).length;
    return { own, others: open.length - own };
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task approve: could not read the PR's review threads, approving without asking",
    );
    return null;
  }
}

/** How far before the approval the comment lookup starts, for clock skew. */
const COMMENT_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * One PR comment per approval, before the first thread is resolved. The marker
 * in it is what stops a later sweep from posting another. False: it could not be
 * checked or posted, so nothing is resolved yet.
 */
async function announceAcceptedFindings(
  app: FastifyInstance,
  task: TaskRow,
  acceptedAt: Date,
  { repoRef, token, count }: BeforeResolveContext,
): Promise<boolean> {
  const prNumber = task.prNumber!;
  const marker = `<!-- mullion:accepted-findings task=${task.id} at=${acceptedAt.getTime()} -->`;
  try {
    const comments = await listIssueComments(token, repoRef.owner, repoRef.repo, prNumber, {
      since: new Date(acceptedAt.getTime() - COMMENT_LOOKBACK_MS).toISOString(),
    });
    if (comments.some((c) => c.body.includes(marker))) return true;
    const findings = `${count} review finding${count === 1 ? "" : "s"}`;
    await createComment(
      token,
      repoRef.owner,
      repoRef.repo,
      prNumber,
      `${marker}\nA person approved this task with ${findings} still open. ` +
        "Mullion resolves its own review conversations for them; the findings were not necessarily addressed.",
    );
    return true;
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, prNumber },
      "task: could not post the approved-with-open-findings comment, leaving the threads open",
    );
    return false;
  }
}

/**
 * Resolve Mullion's own threads for a task a human approved over its findings.
 * Null when the task has no such approval or the threads could not be read.
 * `resolved` says whether any thread was resolved just now. Never throws.
 */
export async function resolveAcceptedOpenThreads(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
) {
  const acceptedAt = task.openThreadsAccepted;
  if (acceptedAt === null || task.prNumber === null) return null;
  try {
    let resolving = false;
    const { result } = await resolveMullionOwnThreadsWithOutcome(app, task, project, {
      beforeResolve: async (context) => {
        resolving = await announceAcceptedFindings(app, task, acceptedAt, context);
        return resolving;
      },
    });
    return result && { threads: result, resolved: resolving };
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "task: could not resolve the accepted review threads");
    return null;
  }
}
