// What a task's worktree holds after an auto-rebase attempt, on whichever host
// runs its worker. Shared by the push sweep (task-rebase-push.ts) and by the
// attempt judge (task-auto-rebase.ts), which must not discard the record of a
// completed rebase the pull request does not carry yet (#4260).
import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { operationInProgress } from "./git-branch-ops.js";
import { resolveCommitSha } from "./git-refs.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getBranchHeadSha } from "./github-write.js";
import { resolveHostWorktreeTipState, resolveRepoRef } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { readPrHeadSha } from "./worker-rapid-exit.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

export interface TipState {
  headSha: string | null;
  branchSha: string | null;
  inProgress: boolean;
}

/**
 * HEAD, the branch tip and a stopped rebase/merge, on the worker's host. Null
 * when unreadable right now; `"unsupported"` when the host's agent cannot say.
 */
export async function readTip(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
): Promise<TipState | "unsupported" | null> {
  const cwd = task.worktreePath;
  const branch = task.branchName;
  if (!cwd || !branch) return null;
  try {
    if (hostId !== LOCAL_HOST_ID) {
      const res = await resolveHostWorktreeTipState(app, hostId, cwd, branch);
      if (!res.ok) return res.reason === "unsupported" ? "unsupported" : null;
      if (typeof res.value !== "object" || res.value === null) return null;
      return {
        headSha: res.value.headSha,
        branchSha: res.value.branchSha,
        inProgress: res.value.operationInProgress !== false,
      };
    }
    const [headSha, branchSha, inProgress] = await Promise.all([
      resolveCommitSha(cwd, "HEAD"),
      resolveCommitSha(cwd, `refs/heads/${branch}`),
      operationInProgress(cwd),
    ]);
    return { headSha, branchSha, inProgress };
  } catch {
    return null;
  }
}

/** Why `tip` is not a finished rebase of the attempt that started at `spawnHead`, or null. */
export function unfinishedRebaseReason(tip: TipState, spawnHead: string): string | null {
  if (tip.inProgress) return "a rebase or merge is still in progress";
  if (tip.headSha === null || tip.headSha !== tip.branchSha) {
    return "the worktree HEAD is not the task branch tip";
  }
  if (tip.headSha === spawnHead) return "the branch has not moved off the attempt's starting head";
  return null;
}

/**
 * The tip of the pull request's base branch on GitHub, which is what the worker
 * is told to rebase onto (not necessarily the default branch). Null when unreadable.
 */
export async function readBaseBranchHead(
  app: FastifyInstance,
  project: ProjectRow,
  baseRef: string,
): Promise<string | null> {
  try {
    const repoRef = await resolveRepoRef(app, project);
    const token = repoRef ? await resolveGitHubToken(app, repoRef, "read") : null;
    if (!repoRef || !token) return null;
    return await getBranchHeadSha(token, repoRef.owner, repoRef.repo, baseRef);
  } catch {
    return null;
  }
}

/**
 * The head and base a new attempt starts from. An unreadable PR head never
 * replaces an earlier attempt's record with nothing: that record is kept, and a
 * first attempt takes the branch tip instead (a push is still leased on it, so a
 * pull request on any other head is left alone). A null head means neither can
 * be read, and no attempt may be spawned: the sweep could never find its rebase.
 */
export async function readSpawnRecord(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  hostId: string,
  branchName: string,
  baseRef: string,
): Promise<{ headSha: string | null; baseSha: string | null }> {
  const headSha = await readPrHeadSha(app, task, project);
  const baseSha = await readBaseBranchHead(app, project, baseRef);
  if (headSha !== null) return { headSha, baseSha };
  if (task.rebaseSpawnHeadSha !== null) {
    return { headSha: task.rebaseSpawnHeadSha, baseSha: baseSha ?? task.rebaseSpawnBaseSha };
  }
  const tip = await readTip(app, { ...task, branchName }, hostId);
  return { headSha: typeof tip === "object" ? (tip?.branchSha ?? null) : null, baseSha };
}

/**
 * True when the attempt's record must be kept: the worktree holds a finished
 * rebase and the pull request is still on the head the attempt started from, or
 * either side cannot be read right now (an agent too old to report the worktree
 * included). A recorded push fact does not release it: the branch may have moved
 * on since that push.
 */
export async function hasUnpushedRebase(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<boolean> {
  const spawnHead = task.rebaseSpawnHeadSha;
  if (spawnHead === null || !task.worktreePath || !task.branchName) return false;
  const tip = await readTip(app, task, resolveTaskWorkerHost(app, task));
  const read = tip !== null && tip !== "unsupported";
  if (read && unfinishedRebaseReason(tip, spawnHead) !== null) return false;
  const prHead = await readPrHeadSha(app, task, project);
  return prHead === null || prHead === spawnHead;
}

type RebasePusher = (app: FastifyInstance, task: TaskRow, project: ProjectRow) => Promise<boolean>;
let pusher: RebasePusher | null = null;

/** task-rebase-push.ts registers here: it sits above task-auto-rebase.ts
 * (through task-promote.ts), which therefore cannot import it. */
export function registerRebasePusher(fn: RebasePusher): void {
  pusher = fn;
}

/** Push this task's finished rebase now. False when nothing was pushed. */
export async function pushRecordedRebase(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<boolean> {
  return (await pusher?.(app, task, project)) ?? false;
}
