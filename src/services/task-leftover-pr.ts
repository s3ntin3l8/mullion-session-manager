// A superseded task's own leftover pull request (#4516): closed when merging it
// would change no file, else left open and counted for the card.
import type { FastifyInstance } from "fastify";
import { and, eq, gt, isNotNull, isNull } from "drizzle-orm";
import { tasks, type projects } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import {
  closePullRequest,
  createComment,
  getBranchHeadSha,
  getPullRequestByNumber,
  listIssueComments,
} from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { broadcastTaskEvent } from "./task-events.js";
import { countFilesMergeWouldChange } from "./task-pr-compare.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRef = Pick<typeof projects.$inferSelect, "cwd" | "hostId">;

/** Tasks being settled right now: a webhook and a sweep must not both comment. */
const settling = new Set<number>();

/** `supersededLeftoverFiles` while Mullion's own close still owes its comment. */
export const COMMENT_OWED = -1;

function recordLeftover(app: FastifyInstance, task: TaskRow, files: number): void {
  const { changes } = app.db
    .update(tasks)
    .set({ supersededLeftoverFiles: files })
    .where(and(eq(tasks.id, task.id), isNotNull(tasks.endedSupersededAt), isNull(tasks.mergedAt)))
    .run();
  if (changes > 0) {
    broadcastTaskEvent({
      taskId: task.id,
      projectId: task.projectId,
      kind: "ingested",
      ts: Date.now(),
    });
  }
}

/** A `closed`, unmerged `pull_request` webhook: a leftover PR left open is done with. */
export function noteLeftoverPrClosed(
  app: FastifyInstance,
  projectId: number,
  prNumber: number,
): void {
  const open = app.db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, projectId),
        eq(tasks.prNumber, prNumber),
        gt(tasks.supersededLeftoverFiles, 0),
      ),
    )
    .get();
  if (open) recordLeftover(app, open, 0);
}

const closingComment = (supersededBy: number | null): string =>
  `Closing without merging: ${
    supersededBy === null
      ? "this work is already on the base branch"
      : `the work landed through #${supersededBy}`
  }, and merging this pull request would change no file. The branch is kept.`;

/**
 * Compares a superseded task's PR with its current base and settles it.
 * `onMerged` records a PR that turns out to be merged (the sweep passes it; the
 * `pull_request` webhook records one otherwise). A failed or
 * inconclusive comparison leaves the task for a later sweep. Never throws.
 */
export async function settleLeftoverPr(
  app: FastifyInstance,
  taskId: number,
  project: ProjectRef,
  onMerged?: (task: TaskRow, mergedAt: string | null) => void,
): Promise<void> {
  if (settling.has(taskId)) return;
  settling.add(taskId);
  try {
    // Read inside the guard: the caller's row may be a settle old.
    const task = app.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task || task.status !== "done" || task.endedSupersededAt === null) return;
    if (task.prNumber === null || task.mergedAt !== null) return;
    if (task.supersededLeftoverFiles === 0) return;
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef) : null;
    if (!repoRef || !token) return;
    const { owner, repo } = repoRef;
    const pr = await getPullRequestByNumber(token, owner, repo, task.prNumber);
    if (pr.merged) return onMerged?.(task, pr.mergedAt);
    const comment = closingComment(task.supersededByPrNumber);
    if (pr.state === "closed") {
      if (task.supersededLeftoverFiles === COMMENT_OWED) {
        // The POST may have gone through although its answer never arrived.
        const posted = await listIssueComments(token, owner, repo, task.prNumber);
        if (!posted.some((c) => c.body === comment)) {
          await createComment(token, owner, repo, task.prNumber, comment);
        }
      }
      return recordLeftover(app, task, 0);
    }
    const evidence = await countFilesMergeWouldChange(token, owner, repo, pr);
    if (evidence === null) return;
    if (evidence.files > 0) return recordLeftover(app, task, evidence.files);
    // GitHub's close takes no expected head or base, so look again right before
    // it: after a push to either, this evidence is about other commits.
    const current = await getPullRequestByNumber(token, owner, repo, task.prNumber);
    if (current.state !== "open" || current.headSha !== pr.headSha) return;
    if (current.baseRef !== pr.baseRef) return;
    if ((await getBranchHeadSha(token, owner, repo, pr.baseRef)) !== evidence.baseSha) return;
    // Recorded first: a close or a comment that fails is picked up by the sweep.
    recordLeftover(app, task, COMMENT_OWED);
    await closePullRequest(token, owner, repo, task.prNumber);
    await createComment(token, owner, repo, task.prNumber, comment);
    recordLeftover(app, task, 0);
  } catch (err) {
    app.log.warn({ err, taskId }, "[task-leftover-pr] settling a superseded task's PR failed");
  } finally {
    settling.delete(taskId);
  }
}

/**
 * Closes the PR of a task that was just ended as superseded because rebasing its
 * branch left nothing (#4660); the caller ended it with `COMMENT_OWED`. A close
 * or comment that fails is picked up by the sweep. Never throws.
 */
export async function closeEmptiedPr(
  app: FastifyInstance,
  taskId: number,
  repo: { token: string; owner: string; repo: string },
): Promise<void> {
  if (settling.has(taskId)) return;
  settling.add(taskId);
  try {
    const task = app.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task || task.prNumber === null) return;
    const { token, owner, repo: name } = repo;
    await closePullRequest(token, owner, name, task.prNumber);
    const comment = closingComment(task.supersededByPrNumber);
    await createComment(token, owner, name, task.prNumber, comment);
    recordLeftover(app, task, 0);
  } catch (err) {
    app.log.warn({ err, taskId }, "[task-leftover-pr] closing an emptied PR failed");
  } finally {
    settling.delete(taskId);
  }
}
