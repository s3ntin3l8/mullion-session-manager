// What the judgement of a worker's conflict round needs (task-conflict-return.ts):
// the pull request head it left behind, and how often a round may be given back.
import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber } from "./github-write.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

/** Conflict rounds given back because main outran a clean rebase, per task. */
export const MAX_REBASE_OUTRUNS = 5;

/** Tolerance between this process's clock and a remote host's, which stamps
 * `workFinishedAt`. */
export const CLOCK_SKEW_TOLERANCE_MS = 5_000;

/** The PR head SHA. Null when it cannot be read: callers treat that as
 * "unknown", never as "unchanged". */
export async function readPrHeadSha(
  app: FastifyInstance,
  task: Pick<TaskRow, "id" | "prNumber">,
  project: ProjectRow,
): Promise<string | null> {
  if (task.prNumber === null) return null;
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef, "read") : null;
    if (!repoRef || !token) return null;
    const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
    return pr.headSha;
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "task reconcile: could not read the PR head");
    return null;
  }
}
