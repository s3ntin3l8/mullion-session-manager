// An issue closed by a different pull request than its task's own (#4516): one
// stacked on it, or one whose review pulled the follow-up in. The task is done,
// and its own PR has to be settled.
import type { FastifyInstance } from "fastify";
import { and, eq, isNull, sql } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import {
  getIssueState,
  getMergedClosingPullRequest,
  getPullRequestByNumber,
} from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { broadcastTaskEvent } from "./task-events.js";
import { cleanupTaskSessions, cleanupTaskWorktree } from "./task-cleanup.js";
import { syncClosedIssueToLocal } from "./task-github-sync.js";
import { settleLeftoverPr } from "./task-leftover-pr.js";
import { PR_CLOSED_REASON } from "./task-pr-closed.js";
import { clearMergeNeedsHumanReason } from "./task-merge-human.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

const needsSettling = (task: TaskRow) =>
  task.status === "done" &&
  task.prNumber !== null &&
  task.issueNumber !== null &&
  task.mergedAt === null &&
  task.endedSupersededAt === null;

/**
 * Marks a `done` task superseded when its issue is closed by a merged PR other
 * than its own, then settles its own PR. A failed lookup changes nothing. A
 * task whose own PR is merged is left to the paths that record a merge (the
 * `pull_request` webhook, the merge sweep and the re-poll).
 */
export async function settleIfLandedElsewhere(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<void> {
  if (!needsSettling(task) || task.prNumber === null || task.issueNumber === null) return;
  let landed: number;
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef) : null;
    if (!repoRef || !token) return;
    const { owner, repo } = repoRef;
    const { state } = await getIssueState(token, owner, repo, task.issueNumber);
    if (state !== "closed") return;
    const hit = await getMergedClosingPullRequest(token, owner, repo, task.issueNumber);
    if (!hit) return;
    const own = await getPullRequestByNumber(token, owner, repo, task.prNumber);
    // A closed PR of its own is judged by what it still holds (task-pr-closed.ts).
    if (own.merged || hit.number === task.prNumber || own.state !== "open") return;
    // A PR merged before this task was claimed did not do this task's work (a
    // reopened issue keeps its old "closed by" link).
    if (task.claimedAt && hit.mergedAt && Date.parse(hit.mergedAt) < task.claimedAt.getTime()) {
      return;
    }
    landed = hit.number;
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id, issueNumber: task.issueNumber },
      "[task-landed-elsewhere] closing-PR lookup failed",
    );
    return;
  }

  const { changes } = app.db
    .update(tasks)
    .set({
      endedSupersededAt: new Date(),
      supersededByPrNumber: landed,
      supersededLeftoverFiles: null,
      // Nothing of this task's is waiting to be merged by the sweep any more.
      mergeRequestedAt: null,
      mergeError: null,
      mergeWaiting: false,
      mergeBlockedThreads: null,
      mergeOverrideHeadSha: null,
      rebaseStartedAt: null,
      needsHumanReason: sql<
        string | null
      >`CASE WHEN needs_human_reason = ${PR_CLOSED_REASON} THEN NULL ELSE ${clearMergeNeedsHumanReason} END`,
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "done"),
        isNull(tasks.mergedAt),
        isNull(tasks.endedSupersededAt),
      ),
    )
    .run();
  if (changes === 0) return;
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "ingested",
    ts: Date.now(),
  });
  cleanupTaskWorktree(app, task, project);
  cleanupTaskSessions(app, task);
  await settleLeftoverPr(app, task.id, project);
}

/**
 * `syncClosedIssueToLocal` plus the settling of the task's own PR: what the
 * webhook and the watcher call for a closed issue.
 */
export async function syncClosedIssue(
  app: FastifyInstance,
  task: TaskRow,
  repoAt: { cwd: string; hostId: string },
): Promise<void> {
  await syncClosedIssueToLocal(app, task, repoAt);
  const current = app.db.select().from(tasks).where(eq(tasks.id, task.id)).get();
  const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get();
  if (!current || !project) return;
  await settleIfLandedElsewhere(app, current, project);
}
