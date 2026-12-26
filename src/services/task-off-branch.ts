// The task-row side of `reattachTaskBranch` (#4523): run it on the worker's
// host before a round's commit is pushed and before a worker is started again,
// and hold the task for a human (`needsHumanReason: "off-branch"`) when the
// worktree cannot be put back on the task's branch.
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { reattachTaskBranch, type ReattachResult } from "./git-reattach-task-branch.js";
import { checkHostTaskWorktree, reattachHostTaskBranch, resolveHostBranches } from "./host-git.js";
import { deriveWorktreePath } from "./git-worktree.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import { isUnusableWorktreeNote } from "./task-worktree-repair.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { broadcastTaskEvent } from "./task-events.js";
import { CLEARED_MERGE_ERROR } from "./task-merge-human.js";
import { CLEARED_REVIEW_RUN } from "./task-review-handle.js";

type TaskRow = typeof tasks.$inferSelect;
type Refusal = Extract<ReattachResult, { outcome: "refused" }>;

/** Hosts already reported as too old for the route, so it is logged once each. */
const unsupportedHosts = new Set<string>();

async function runOnHost(app: FastifyInstance, task: TaskRow): Promise<ReattachResult | null> {
  if (!task.worktreePath || !task.branchName) return null;
  const hostId = resolveTaskWorkerHost(app, task);
  if (hostId === LOCAL_HOST_ID) return reattachTaskBranch(task.worktreePath, task.branchName);
  const result = await reattachHostTaskBranch(app, hostId, task.worktreePath, task.branchName);
  if (result.ok) return result.value;
  if (result.reason === "unsupported") {
    if (!unsupportedHosts.has(hostId)) {
      unsupportedHosts.add(hostId);
      app.log.warn({ hostId }, `task branch check skipped: ${result.detail}`);
    }
    return null;
  }
  return { outcome: "unknown", detail: result.detail };
}

/** What a human is told: where the worktree is, and what to do about it. */
export function offBranchNote(refusal: Refusal, branch: string): string {
  const sha = refusal.head.slice(0, 7);
  const where = refusal.on === null ? "a detached HEAD" : `branch ${refusal.on}`;
  const retry = "then use Retry (a failed task) or Send back.";
  const advice: Record<Refusal["reason"], string> = {
    "other-branch": `Move the commit to ${branch} if it belongs there, check out ${branch} in the worktree, ${retry}`,
    diverged: `The two have diverged: check out ${branch} in the worktree, cherry-pick what is missing from ${sha}, ${retry}`,
    behind: `It is behind the branch: check out ${branch} in the worktree, ${retry}`,
    "checked-out": `${branch} is checked out in another worktree: free it there, check it out here with ${sha} on it, ${retry}`,
    "operation-in-progress": `A rebase, merge, cherry-pick, revert or bisect is unfinished: finish or abort it, check out ${branch}, ${retry}`,
  };
  return `The worktree is on ${where} at ${sha}, not on ${branch}. ${advice[refusal.reason]}`;
}

/**
 * Puts the task's worktree back on its branch. Returns the note for a human
 * when that is refused, or null to carry on: on the branch, reattached, or
 * unanswerable (logged). A rebase or conflict round that is still under way
 * keeps its own handling.
 */
export async function reattachBeforeRound(
  app: FastifyInstance,
  task: TaskRow,
  opts: { conflictRound?: boolean } = {},
): Promise<{ note: string | null; reattached: boolean }> {
  const result = await runOnHost(app, task);
  const carryOn = { note: null, reattached: false };
  if (result === null || result.outcome === "on-branch") return carryOn;
  if (result.outcome === "unknown") {
    app.log.info(
      { taskId: task.id, detail: result.detail },
      "task branch check: could not be answered, continuing",
    );
    return carryOn;
  }
  if (result.outcome === "reattached") {
    app.log.info(
      { taskId: task.id, previousSha: result.previousSha, newSha: result.newSha },
      "task branch check: reattached the worktree to the task's branch",
    );
    return { note: null, reattached: true };
  }
  const rebasing =
    opts.conflictRound === true ||
    task.lastAutoReturnReason === "conflict" ||
    task.rebaseStartedAt !== null;
  if (result.reason === "operation-in-progress" && rebasing) return carryOn;
  app.log.warn(
    { taskId: task.id, reason: result.reason, head: result.head, on: result.on },
    "task branch check: the worktree is not on the task's branch",
  );
  return { note: offBranchNote(result, task.branchName!), reattached: false };
}

/** Holds a `reviewing` (or, for a failed retry, `failed`) task for a human. */
export function parkOffBranch(
  app: FastifyInstance,
  task: Pick<TaskRow, "id" | "projectId">,
  note: string,
): void {
  const updated = app.db
    .update(tasks)
    .set({
      needsHumanReason: "off-branch",
      ciHoldNote: note,
      // A merge hold that only waited needs a person now: say why in its place.
      mergeError: sql<string | null>`CASE WHEN merge_waiting THEN ${note} ELSE merge_error END`,
      mergeWaiting: false,
    })
    .where(eq(tasks.id, task.id))
    .run();
  if (updated.changes > 0) {
    broadcastTaskEvent({
      taskId: task.id,
      projectId: task.projectId,
      kind: "ingested",
      ts: Date.now(),
    });
  }
}

/** The note each task's unusable-worktree park was last lifted for. The same
 * one again means the folder was not the cause (git cannot check the branch
 * out, say), and lifting it on every sweep would only park it again. */
const releasedNotes = new Map<number, string>();

/** Is the park for an unusable worktree (#4643) without a cause any more: the
 * folder is missing or empty, and the task's branch is there to cut it from?
 * A host that cannot answer says no. */
async function unusableWorktreeIsGone(app: FastifyInstance, task: TaskRow): Promise<boolean> {
  if (!task.branchName || !isUnusableWorktreeNote(task.ciHoldNote)) return false;
  if (releasedNotes.get(task.id) === task.ciHoldNote) return false;
  const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get();
  if (!project) return false;
  const hostId = resolveTaskWorkerHost(app, task);
  const cwd = projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds));
  if (cwd === null) return false;
  const worktreePath = task.worktreePath ?? deriveWorktreePath(cwd, task.branchName);
  const checked = await checkHostTaskWorktree(app, hostId, worktreePath, cwd);
  if (!checked.ok || checked.value.state !== "broken") return false;
  if (checked.value.content !== "missing" && checked.value.content !== "empty") return false;
  const branches = await resolveHostBranches(app, hostId, cwd);
  return branches.ok && branches.value.some((b) => b.name === task.branchName);
}

/** Lifts the hold once the worktree is on the branch again, or once an unusable
 * one is out of the way. A host that cannot answer leaves it. */
export async function clearOffBranchHold(app: FastifyInstance, task: TaskRow): Promise<void> {
  const answered = await runOnHost(app, task);
  const onBranch = answered?.outcome === "on-branch" || answered?.outcome === "reattached";
  const gone = !onBranch && (await unusableWorktreeIsGone(app, task));
  if (!onBranch && !gone) return;
  const result = onBranch ? answered : null;
  const updated = app.db
    .update(tasks)
    .set({
      // The conflict note the failed return left, so conflicts are handled
      // again. First: it has a `needsHumanReason` of its own.
      ...(gone && task.mergeError?.startsWith("Conflicts with") ? CLEARED_MERGE_ERROR : {}),
      needsHumanReason: null,
      ciHoldNote: null,
      // The branch just gained commits no review has seen.
      ...(result?.outcome === "reattached"
        ? {
            reviewSessionId: null,
            reviewSeedDelivered: null,
            reviewSpawnClaimedAt: null,
            ...CLEARED_REVIEW_RUN,
            approvalCarriedAt: null,
          }
        : {}),
    })
    .where(and(eq(tasks.id, task.id), eq(tasks.needsHumanReason, "off-branch")))
    .run();
  if (updated.changes === 0) return;
  if (gone) releasedNotes.set(task.id, task.ciHoldNote!);
  app.log.info(
    { taskId: task.id, ...result },
    gone
      ? "task branch check: the unusable worktree folder is gone, hold cleared"
      : "task branch check: the worktree is on the task's branch again, hold cleared",
  );
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "ingested",
    ts: Date.now(),
  });
}
