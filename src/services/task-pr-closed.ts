import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import {
  createComment,
  getIssueState,
  getMergedClosingPullRequest,
  removeLabel,
} from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { broadcastTaskEvent } from "./task-events.js";
import { LABEL_DONE, recordGithubSyncError } from "./task-github-sync.js";
import { clearMergeNeedsHumanReason } from "./task-merge-human.js";
import { countFilesMergeWouldChange, type PrToCompare } from "./task-pr-compare.js";
import { syncSupersededIssue, type EmptiedBranch } from "./task-superseded-close.js";

/** `tasks.needsHumanReason` for an approved task whose PR was closed without merging. */
export const PR_CLOSED_REASON = "pr-closed";

// What a human can do with a `done` task: reject and give-up need `reviewing`,
// so the two that work are "Merge now" (after reopening the PR) and Archive.
const REMEDY =
  "Reopen the PR and use Merge now, or, if the work is abandoned, close the issue and archive the task.";

const closedMessage = (prNumber: number): string =>
  `PR #${prNumber} was closed without merging, so nothing from this approved task landed. ${REMEDY}`;

/**
 * Ends a task whose own closed PR holds no change beyond its base as
 * superseded, on the same footing as the reviewing path. `false` when it holds
 * changes, or when that could not be established.
 */
async function endAsSupersededIfEmpty(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: Pick<typeof projects.$inferSelect, "cwd" | "hostId">,
  pr: PrToCompare,
): Promise<boolean> {
  if (task.prNumber === null || task.status !== "done") return false;
  if (task.mergedAt !== null || task.endedSupersededAt !== null) return false;
  let supersededBy: number | null = null;
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef) : null;
    if (!repoRef || !token) return false;
    const { owner, repo } = repoRef;
    if ((await countFilesMergeWouldChange(token, owner, repo, pr))?.files !== 0) return false;
    if (task.issueNumber !== null) {
      // Only for the card's "Done through #N": a failure leaves it unnamed.
      try {
        const hit = await getMergedClosingPullRequest(token, owner, repo, task.issueNumber);
        if (hit && hit.number !== task.prNumber) supersededBy = hit.number;
      } catch (err) {
        app.log.warn({ err, taskId: task.id }, "[task-pr-closed] closing-PR lookup failed");
      }
    }
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "[task-pr-closed] comparing the closed PR with its base failed",
    );
    return false;
  }
  return endTaskAsSuperseded(app, task, project, { supersededBy, leftoverFiles: 0 });
}

/**
 * Writes the superseded end of a `done`, unmerged task and settles its issue.
 * `false` when the task had already moved on.
 */
export async function endTaskAsSuperseded(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: Pick<typeof projects.$inferSelect, "cwd" | "hostId">,
  end: { supersededBy: number | null; leftoverFiles: number; emptied?: EmptiedBranch },
): Promise<boolean> {
  const [updated] = app.db
    .update(tasks)
    .set({
      endedSupersededAt: new Date(),
      supersededByPrNumber: end.supersededBy,
      supersededLeftoverFiles: end.leftoverFiles,
      mergeRequestedAt: null,
      mergeError: null,
      mergeWaiting: false,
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
    .returning()
    .all();
  if (!updated) return false;
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "ingested",
    ts: Date.now(),
  });
  await syncSupersededIssue(app, updated, project, end.emptied);
  return true;
}

/**
 * An approved (`done`) task whose PR was CLOSED WITHOUT MERGING has nothing on
 * the default branch, but `done` says "shipped" and the `→ done` sync left its
 * issue open and labelled `mullion-done` (task-github-sync.ts). Nothing else
 * ever looks at it again, so flag it for a human: `needsHumanReason` =
 * `pr-closed` plus a `mergeError` that says why, drop the `mullion-done`
 * label, and comment on the issue. The issue itself stays open on purpose: the
 * work did not land. A closed PR with nothing left beyond its base is not
 * flagged: the task ends as superseded instead (#4516).
 *
 * Idempotent: the write is a compare-and-set on "not already flagged", so the
 * sweeps that reach this on every tick (the merge sweep's `already-done` arm,
 * the re-poll) flag and comment exactly once. Returns whether THIS call
 * flagged the task. The GitHub writes are best-effort and never throw: a
 * failure is recorded in `githubSyncError` like any other sync write, and the
 * local flag has already committed.
 */
export async function flagClosedUnmergedDoneTask(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: Pick<typeof projects.$inferSelect, "cwd" | "hostId">,
  // The closed, unmerged PR as the caller just read it.
  pr: PrToCompare,
): Promise<boolean> {
  if (task.prNumber === null) return false;
  if (await endAsSupersededIfEmpty(app, task, project, pr)) return false;
  const message = closedMessage(task.prNumber);
  const { changes } = app.db
    .update(tasks)
    .set({ needsHumanReason: PR_CLOSED_REASON, mergeError: message, mergeWaiting: false })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "done"),
        isNull(tasks.mergedAt),
        // A superseded task's PR is closed on purpose: nothing was lost.
        isNull(tasks.endedSupersededAt),
        sql`${tasks.needsHumanReason} IS NOT ${PR_CLOSED_REASON}`,
      ),
    )
    .run();
  if (changes === 0) {
    // Already flagged: nothing to announce. But "Merge now" on a PR that is
    // still closed clears `mergeError` (and clearMergeState does again), leaving
    // the reason with no message, so put it back.
    app.db
      .update(tasks)
      .set({ mergeError: message, mergeWaiting: false })
      .where(
        and(
          eq(tasks.id, task.id),
          eq(tasks.needsHumanReason, PR_CLOSED_REASON),
          isNull(tasks.mergedAt),
          isNull(tasks.mergeError),
        ),
      )
      .run();
    return false;
  }
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "ingested",
    ts: Date.now(),
  });

  if (task.issueNumber === null) return true;
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef) : null;
    if (!repoRef || !token) {
      recordGithubSyncError(
        app,
        task.id,
        `Could not update issue #${task.issueNumber} after its PR was closed unmerged: ${
          repoRef ? "no GitHub token is connected" : "the project's repo could not be resolved"
        }`,
      );
      return true;
    }
    // An issue a human already closed (the task went `done` through the
    // closed-issue sync) has nothing to keep open or relabel: the local flag is
    // enough.
    const { state } = await getIssueState(token, repoRef.owner, repoRef.repo, task.issueNumber);
    if (state === "closed") return true;
    await removeLabel(token, repoRef.owner, repoRef.repo, task.issueNumber, LABEL_DONE);
    await createComment(
      token,
      repoRef.owner,
      repoRef.repo,
      task.issueNumber,
      `PR #${task.prNumber} was closed without merging, so this issue stays open and the task is flagged for a human. ${REMEDY}`,
    );
  } catch (err) {
    app.log.warn(
      { taskId: task.id, issueNumber: task.issueNumber, err },
      "[task-pr-closed] updating the issue after its PR was closed unmerged failed — the local flag is set",
    );
    recordGithubSyncError(app, task.id, err instanceof Error ? err.message : String(err));
  }
  return true;
}
