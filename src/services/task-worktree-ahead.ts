import type { FastifyInstance } from "fastify";
import type { tasks } from "../db/schema.js";
import { compareBranchToCommit } from "./git-diff.js";
import type { BranchHeadComparison } from "./git-diff.js";
import { resolveHostGitLog, compareHostBranchToCommit } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";

type TaskRow = typeof tasks.$inferSelect;

/** How far back a remote worktree's history is read to find the PR head. */
const REMOTE_LOG_WINDOW = 200;

export async function worktreeAheadOfPr(
  app: FastifyInstance,
  task: TaskRow,
  prHeadSha: string,
): Promise<BranchHeadComparison> {
  const none: BranchHeadComparison = {
    ahead: false,
    tip: null,
    carriesCommits: false,
    sameTree: false,
  };
  if (!task.worktreePath || !task.branchName) return none;
  const hostId = resolveTaskWorkerHost(app, task);
  if (hostId === LOCAL_HOST_ID) {
    return compareBranchToCommit(task.worktreePath, task.branchName, prHeadSha);
  }
  const comparison = await compareHostBranchToCommit(
    app,
    hostId,
    task.worktreePath,
    task.branchName,
    prHeadSha,
  );
  if (comparison.ok) return comparison.value;
  if (comparison.reason !== "unsupported") return none;

  // Older agents can only report HEAD's recent ancestors. Keep their existing
  // behavior until they support comparing both refs on the host.
  const result = await resolveHostGitLog(app, hostId, task.worktreePath, {
    skip: 0,
    limit: REMOTE_LOG_WINDOW,
    scope: "head",
  });
  if (!result.ok || result.value.forbidden) return none;
  const shas = (result.value.value ?? []).map((c) => c.sha);
  const tip = shas[0] ?? null;
  if (tip === null || tip === prHeadSha) return { ...none, tip };
  const ahead = shas.includes(prHeadSha);
  // A remote log that does not contain the PR head cannot tell "behind" from
  // "diverged". Treating that as carriesCommits would hold a checkout that
  // is merely behind, with no push that can catch it up.
  return { ...none, ahead, tip, carriesCommits: ahead };
}
