// The merge sweep's refresh found that rebasing an approved task's branch leaves
// nothing to merge (#4660): the base already holds the change. Instead of pushing
// the empty branch, the task ends as superseded and its PR is closed.
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks, type projects } from "../db/schema.js";
import type { EmptyRebase } from "./git-rebase-empty.js";
import { listPullRequestsForCommit } from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { closeEmptiedPr, COMMENT_OWED } from "./task-leftover-pr.js";
import { endTaskAsSuperseded } from "./task-pr-closed.js";
import { carriesReviewedHead } from "./task-superseded-close.js";

type TaskRow = typeof tasks.$inferSelect;

/** Remembers that the pushed head is the reviewed work, rebased by Mullion. */
export function recordReviewedRebase(
  app: FastifyInstance,
  task: TaskRow,
  fromSha: string,
  headSha: string,
): void {
  if (!carriesReviewedHead(task, fromSha)) return;
  app.db
    .update(tasks)
    .set({ rebasedFromReviewedSha: task.lastReviewedHeadSha, rebasedHeadSha: headSha })
    .where(eq(tasks.id, task.id))
    .run();
}

/** The one merged PR behind `commits`; null for none, several, or no answer. */
async function findBringingPr(
  app: FastifyInstance,
  task: TaskRow,
  repo: { token: string; owner: string; repo: string },
  baseRef: string,
  commits: string[],
): Promise<number | null> {
  const found = new Set<number>();
  try {
    for (const sha of commits) {
      for (const pr of await listPullRequestsForCommit(repo.token, repo.owner, repo.repo, sha)) {
        if (pr.number !== task.prNumber && pr.mergedAt !== null && pr.baseRef === baseRef) {
          found.add(pr.number);
        }
      }
    }
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "[task-merge-emptied] merged-PR lookup failed");
    return null;
  }
  return found.size === 1 ? [...found][0]! : null;
}

/** False when the task was not ended: its repo did not resolve, or it had moved on. */
export async function endEmptiedTask(
  app: FastifyInstance,
  task: TaskRow,
  project: Pick<typeof projects.$inferSelect, "cwd" | "hostId">,
  token: string,
  rebase: { baseRef: string; fromSha: string; empty: EmptyRebase },
): Promise<boolean> {
  const repoRef = await resolveRepoRef(app, project);
  if (!repoRef) return false;
  const repo = { token, owner: repoRef.owner, repo: repoRef.repo };
  const { baseRef, fromSha, empty } = rebase;
  const supersededBy = await findBringingPr(app, task, repo, baseRef, empty.baseCommits ?? []);
  const ended = await endTaskAsSuperseded(app, task, project, {
    supersededBy,
    leftoverFiles: COMMENT_OWED,
    // Commits that net to nothing prove nothing about the reviewed work.
    ...(empty.droppedAll ? { emptied: { fromSha, baseRef } } : {}),
  });
  if (ended) await closeEmptiedPr(app, task.id, repo);
  return ended;
}
