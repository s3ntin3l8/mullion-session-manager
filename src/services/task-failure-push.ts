import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { resolveGitIdentity } from "./git-identity.js";
import { resolveGitHubToken } from "./github-integration.js";
import {
  commitHostWipChanges,
  pushHostBranch,
  resolveHostGitStatus,
  resolveRepoRefResult,
} from "./host-git.js";
import { TASK_BRANCH_PREFIX } from "./git-push.js";
import { getStoredSettings } from "./settings.js";
import { recordTaskPush } from "./task-push-record.js";
import { evaluateWorkflowGate } from "./task-workflow-gate.js";

/** Save a retryable task branch without opening or updating a PR. Returns a
 * diagnostic so transition sync cannot clear the push failure from the row. */
export async function preserveTaskBranchOnFailure(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  hostId: string,
): Promise<string | null> {
  const { branchName, worktreePath } = task;
  if (!project.pushTaskBranchOnFailure || !branchName?.startsWith(TASK_BRANCH_PREFIX)) return null;

  try {
    if (!worktreePath) throw new Error("The task has no worktree");
    const status = await resolveHostGitStatus(app, hostId, worktreePath);
    if (!status.ok) throw new Error(status.detail);
    if (status.value.status?.branch !== branchName) {
      throw new Error(`The worktree is not on ${branchName}`);
    }

    const commit = await commitHostWipChanges(
      app,
      hostId,
      worktreePath,
      "wip: preserve unfinished task work",
      resolveGitIdentity(project.gitIdentity, getStoredSettings(app.db).sessions.gitIdentity),
      !getStoredSettings(app.db).taskMaster.signCommits,
    );
    if (!commit.ok) throw new Error(commit.detail);
    if (commit.value.error) throw new Error(commit.value.error);

    // Check the branch after the WIP commit, which may itself edit workflows.
    // Preservation uses the ordinary push credential.
    const gate = await evaluateWorkflowGate(app, task, hostId);
    if (gate.kind === "unverified") throw new Error(gate.detail);
    if (gate.kind === "approved") {
      throw new Error("The approved workflow changes can only be pushed through task promotion");
    }
    if (gate.kind === "held") {
      throw new Error("The changes to .github/workflows/ need operator approval before pushing");
    }

    const repo = await resolveRepoRefResult(app, project);
    if (!repo.ok) throw new Error(repo.detail);
    if (!repo.value) throw new Error("Could not resolve the project's GitHub repo");
    const token = await resolveGitHubToken(app, repo.value, "write");
    if (!token) throw new Error("No GitHub push credentials available");

    const push = await pushHostBranch(app, hostId, worktreePath, branchName, token);
    if (!push.ok || !push.value.ok) {
      throw new Error((push.ok ? push.value.detail : push.detail) ?? "Git push failed");
    }
    if (!push.value.behindRemote) recordTaskPush(app, task.id, push.value.pushedSha ?? null);
    return null;
  } catch (err) {
    return `Could not preserve the task branch on origin: ${err instanceof Error ? err.message : String(err)}`;
  }
}
