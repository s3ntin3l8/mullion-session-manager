// The GitHub side of a task that ends as superseded (#4338): its branch holds
// nothing beyond the base, so no merge will ever close the issue. An empty
// branch alone proves nothing (a bad reset or rebase empties it too), so the
// issue is closed only with proof that the reviewed head landed.
import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import {
  addLabels,
  closeIssue,
  createComment,
  getIssueState,
  listPullRequestsForCommit,
  removeLabel,
} from "./github-write.js";
import { getDefaultBranch } from "./github.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { resolveHostCommitContainment, resolveRepoRef } from "./host-git.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import {
  LABEL_DONE,
  LABEL_REVIEWING,
  clearGithubSyncError,
  recordGithubSyncError,
} from "./task-github-sync.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRef = { cwd: string; hostId: string };

interface Evidence {
  /** How the work is known to be on the default branch; null when it is not. */
  proof: string | null;
  /** A lookup that failed, as opposed to one that answered "no". */
  error: string | null;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A conflict-free rebase that dropped every commit of `fromSha`. */
export interface EmptiedBranch {
  fromSha: string;
  baseRef: string;
}

/** Whether `sha` is the reviewed head, or what Mullion's own rebases made of it. */
export function carriesReviewedHead(task: TaskRow, sha: string): boolean {
  const reviewed = task.lastReviewedHeadSha;
  if (reviewed === null) return false;
  return (
    sha === reviewed || (sha === task.rebasedHeadSha && task.rebasedFromReviewedSha === reviewed)
  );
}

async function findLandingProof(
  app: FastifyInstance,
  token: string,
  repoRef: GitHubRepoRef,
  task: TaskRow,
  project: ProjectRef,
  emptied: EmptiedBranch | undefined,
): Promise<Evidence> {
  const sha = task.lastReviewedHeadSha;
  if (!sha) return { proof: null, error: null };
  const { owner, repo } = repoRef;
  let error: string | null = null;

  // Both proofs are about GitHub's default branch, so neither counts without it.
  let defaultBranch: string;
  try {
    defaultBranch = await getDefaultBranch(token, owner, repo);
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "[task-superseded] default-branch lookup failed");
    return { proof: null, error: errorMessage(err) };
  }

  if (emptied && emptied.baseRef === defaultBranch && carriesReviewedHead(task, emptied.fromSha)) {
    const via = task.supersededByPrNumber;
    return {
      proof: via === null ? `its changes are already on ${defaultBranch}` : `landed via #${via}`,
      error: null,
    };
  }

  try {
    const pulls = await listPullRequestsForCommit(token, owner, repo, sha);
    const landed = pulls.find(
      (pr) => pr.number !== task.prNumber && pr.mergedAt !== null && pr.baseRef === defaultBranch,
    );
    if (landed) return { proof: `landed via #${landed.number}`, error: null };
  } catch (err) {
    error = errorMessage(err);
    app.log.warn({ err, taskId: task.id }, "[task-superseded] merged-PR lookup failed");
  }

  if (task.worktreePath) {
    const hostId = resolveTaskWorkerHost(app, task, project);
    const result = await resolveHostCommitContainment(app, hostId, task.worktreePath, sha);
    if (!result.ok) {
      error = result.detail;
      app.log.warn(
        { taskId: task.id, detail: result.detail },
        "[task-superseded] containment check failed",
      );
    } else if (result.value.contained === true && result.value.branch === defaultBranch) {
      // The branch test: a clone with a missing or outdated `origin/HEAD` can
      // compare against a branch that is no longer the default.
      return {
        proof: `commit ${sha.slice(0, 12)} is already contained in ${defaultBranch}`,
        error: null,
      };
    }
  }
  return { proof: null, error };
}

function supersededComment(task: TaskRow, proof: string | null, openSubIssues: number): string {
  const ownPr = task.prNumber === null ? "" : ` This task's pull request #${task.prNumber}`;
  const epic =
    openSubIssues > 0
      ? `This issue is a tracking epic with ${openSubIssues} open ` +
        `sub-issue${openSubIssues === 1 ? "" : "s"}, so it stays open.`
      : "";
  if (proof === null) {
    return (
      "This task ended with nothing left to merge, but Mullion could not confirm the work is " +
      `on the default branch, so this issue stays open.${ownPr && `${ownPr} was not merged.`}` +
      (epic && ` ${epic}`)
    );
  }
  const head = `Nothing is left to merge: ${proof}.${ownPr && `${ownPr} was not merged.`}`;
  if (epic) return `${head} ${epic}`;
  return `${head} Closing this issue as completed; please reopen it if that is wrong.`;
}

/**
 * Settles the issue of a task that just ended `done` as superseded: the `done`
 * labels, then either a close with the proof or a comment saying why it stays
 * open. An already-closed issue gets the labels only. Never throws: a GitHub
 * failure is logged and recorded on the task.
 */
export async function syncSupersededIssue(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRef,
  emptied?: EmptiedBranch,
): Promise<void> {
  const issueNumber = task.issueNumber;
  if (issueNumber === null) return;
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef) : null;
    if (!repoRef || !token) {
      const why = repoRef
        ? "no GitHub token is connected"
        : "the project's repo could not be resolved";
      app.log.warn(
        { taskId: task.id, issueNumber },
        `[task-superseded] could not update the issue: ${why}`,
      );
      recordGithubSyncError(app, task.id, `Could not update issue #${issueNumber}: ${why}`);
      return;
    }
    const { owner, repo } = repoRef;
    await removeLabel(token, owner, repo, issueNumber, LABEL_REVIEWING);
    await addLabels(token, owner, repo, issueNumber, [LABEL_DONE]);
    const { state } = await getIssueState(token, owner, repo, issueNumber);
    if (state === "closed") {
      clearGithubSyncError(app, task.id);
      return;
    }
    const { proof, error } = await findLandingProof(app, token, repoRef, task, project, emptied);
    const openSubIssues = (task.subIssueTotal ?? 0) - (task.subIssueCompleted ?? 0);
    // Close before commenting, so a failed close leaves no comment claiming it.
    if (proof !== null && openSubIssues <= 0) {
      await closeIssue(token, owner, repo, issueNumber, "completed");
    }
    await createComment(
      token,
      owner,
      repo,
      issueNumber,
      supersededComment(task, proof, openSubIssues),
    );
    if (error === null) clearGithubSyncError(app, task.id);
    else recordGithubSyncError(app, task.id, error);
  } catch (err) {
    app.log.warn(
      { taskId: task.id, issueNumber, err },
      "[task-superseded] updating the issue failed",
    );
    recordGithubSyncError(app, task.id, errorMessage(err));
  }
}
