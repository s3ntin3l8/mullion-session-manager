// Force-deletes a task's branch in the clone the caller names (`hostId` + `cwd`),
// for the two callers that clean up after a task (Abandon and clear-done). Those
// callers pass the worker host's project path (`resolveCleanupTarget`), which is
// the project's own clone when the worker ran locally — a placed task's branch
// lives in the worker's clone, not the primary's. Routed through that host's
// SessionBackend, not the local function directly.
import type { FastifyInstance } from "fastify";
import type { projects } from "../db/schema.js";
import { TASK_BRANCH_PREFIX } from "./git-push.js";
import { resolveGitHubToken } from "./github-integration.js";
import { deleteRemoteBranch, findPullRequestByHead } from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveBackend, unknownOutcomeMessage } from "./session-backend.js";

export interface TaskBranchDelete {
  deleted: boolean;
  reason?: string;
  /** Set with `reason: "outcome-unknown"`: the shared "may have been delivered" text. */
  detail?: string;
}

/**
 * Never throws. A connection lost after the delete was sent (#2703) is
 * `reason: "outcome-unknown"` with the shared wording in `detail`, NOT a plain
 * `delete-failed`: the branch may already be gone, so the caller must look
 * before trying again.
 */
export async function deleteTaskBranch(
  app: FastifyInstance,
  project: Pick<typeof projects.$inferSelect, "hostId" | "cwd">,
  branch: string,
): Promise<TaskBranchDelete> {
  try {
    const result = await resolveBackend(app, project.hostId).deleteBranch(project.cwd, branch, {
      force: true,
    });
    return {
      deleted: result.deleted,
      reason: result.deleted ? undefined : (result.reason ?? "delete-failed"),
    };
  } catch (err) {
    const unknown = unknownOutcomeMessage(err);
    app.log.warn(
      { err, branch },
      unknown ? "task branch delete: outcome unknown" : "task branch delete: deleteBranch threw",
    );
    return unknown
      ? { deleted: false, reason: "outcome-unknown", detail: unknown }
      : { deleted: false, reason: "delete-failed" };
  }
}

/** After discarding a task, remove its origin ref only if GitHub confirms
 * the head has no open PR, including PRs that Mullion never recorded. */
export async function deleteTaskBranchOnOrigin(
  app: FastifyInstance,
  project: Pick<typeof projects.$inferSelect, "hostId" | "cwd">,
  branch: string | null,
): Promise<void> {
  if (!branch?.startsWith(TASK_BRANCH_PREFIX)) return;
  try {
    const ref = await resolveRepoRef(app, project);
    if (!ref) return;
    const { owner, repo } = ref;
    const token = await resolveGitHubToken(app, ref, "write");
    if (!token) return;
    if (await findPullRequestByHead(token, owner, repo, `${owner}:${branch}`)) return;
    await deleteRemoteBranch(token, owner, repo, branch);
  } catch (err) {
    app.log.warn({ err, branch }, "task cleanup: could not delete the task branch on origin");
  }
}
