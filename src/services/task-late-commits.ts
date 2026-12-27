// #4570 — commits a worker made after its task was handed off. A worker that
// waited for a long test run is woken after the push and may rebase or commit
// again; without this its work stays on the host.
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, sessions, tasks } from "../db/schema.js";
import { getPullRequestByNumber } from "./github-write.js";
import { resolveGitHubToken } from "./github-integration.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { resolveHostGitStatus, resolveRepoRef } from "./host-git.js";
import { resolveBackend } from "./session-backend.js";
import { killSession } from "./session-lifecycle.js";
import { onTaskHost, resolveSessionHostId, resolveTaskWorkerHost } from "./session-live-info.js";
import { defaultDeriveStatusInfo, deriveSessionStatus } from "./session-status.js";
import { getStoredSettings } from "./settings.js";
import { isAheadHeld } from "./task-ahead-hold.js";
import { CLOCK_SKEW_TOLERANCE_MS, REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { openDraftPRForTask } from "./task-promote.js";
import { readTip } from "./task-rebase-tip.js";
import { createRetryBackoff } from "./task-retry-backoff.js";
import { CLEARED_REVIEW_RUN, hasIngestedCurrentReview } from "./task-review-handle.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { resetAutoApproveBackoff } from "./task-reconciler-shared.js";
import { runTaskStep } from "./task-slow-work.js";
import { clearUnpushedHoldState } from "./task-unpushed-hold.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

// A refused push, and a pull request head somebody else moved, are not re-read
// on every tick.
const RETRY_TTL_MS = 60_000;
const backoff = createRetryBackoff<string>({
  ttlMs: RETRY_TTL_MS,
  maxTtlMs: 60 * 60_000,
  maxEntries: 500,
});
// A spawn claim older than this is abandoned (task-reconciler-review-spawn.ts).
const SPAWN_CLAIM_STALE_MS = 10 * 60_000;

/** The branch tip when it is not the commit Mullion last pushed, else null. */
async function movedTip(app: FastifyInstance, task: TaskRow): Promise<string | null> {
  if (task.lastPushedHeadSha === null) return null;
  const tip = await readTip(app, task, resolveTaskWorkerHost(app, task));
  if (tip === null || tip === "unsupported" || tip.branchSha === null) return null;
  return tip.branchSha === task.lastPushedHeadSha ? null : tip.branchSha;
}

/**
 * Whether the worktree holds commits the reviewed pull request head does not.
 * Only for a head Mullion pushed: anything else is for the existing holds.
 */
export async function hasUnpushedLateCommits(
  app: FastifyInstance,
  task: TaskRow,
  prHeadSha: string,
): Promise<boolean> {
  if (task.lastPushedHeadSha !== prHeadSha) return false;
  if ((await movedTip(app, task)) === null) return false;
  // A dirty tree is left to approval's own refusal, which pushes nothing and
  // parks the task for a person after a few tries.
  const hostId = resolveTaskWorkerHost(app, task);
  const read = await resolveHostGitStatus(app, hostId, task.worktreePath!);
  return !read.ok || read.value.status?.isClean !== false;
}

function reviewRunning(task: TaskRow): boolean {
  const spawning =
    task.reviewSpawnClaimedAt !== null &&
    task.reviewSessionId === null &&
    task.reviewRunId === null &&
    Date.now() - task.reviewSpawnClaimedAt.getTime() < SPAWN_CLAIM_STALE_MS;
  const attached = task.reviewSessionId !== null || task.reviewRunId !== null;
  return spawning || (attached && !hasIngestedCurrentReview(task));
}

/** No turn will end any more, so the newer commits are a person's to push. */
async function parkIfWorkerGone(app: FastifyInstance, task: TaskRow): Promise<boolean> {
  if (task.sessionId === null) return false;
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  if (session === undefined || session.status === "active") return false;
  if (task.needsHumanReason === null && (await movedTip(app, task)) !== null) {
    app.db
      .update(tasks)
      .set({ needsHumanReason: "head-diverged", headDivergence: null })
      .where(
        and(eq(tasks.id, task.id), eq(tasks.status, "reviewing"), isNull(tasks.needsHumanReason)),
      )
      .run();
  }
  return true;
}

/** Whether the worker ended a turn since the last push and nothing of it still runs. */
async function workerIdleSincePush(app: FastifyInstance, task: TaskRow): Promise<boolean> {
  if (task.sessionId === null || task.lastPushedAt === null) return false;
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  if (session === undefined) return false;
  const id = String(session.id);
  const idleMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  const backend = resolveBackend(app, resolveSessionHostId(app, session));
  const info = (await backend.liveStatus([id], idleMs))[id];
  if (!info || info.workFinishedAt === null) return false;
  if (info.workFinishedAt < task.lastPushedAt.getTime() - CLOCK_SKEW_TOLERANCE_MS) return false;
  if (info.agentTurnInFlight === true || info.outstandingBackgroundTasks.length > 0) return false;
  const derived = deriveSessionStatus({
    dbStatus: session.status,
    info: defaultDeriveStatusInfo(info),
  });
  return derived.status === "finished";
}

/** The new head is reviewed like any other: no verdict on the old one counts. */
export function afterPush(app: FastifyInstance, taskId: number, headSha: string | null): void {
  const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (row === undefined || row.status !== "reviewing") return;
  app.db
    .update(tasks)
    .set({
      headDivergence: null,
      // The head moved, so no outage on record can give an attempt back.
      rebaseInterruptedBy: null,
      // No rebase attempt is given back: a new conflict parks the task again.
      ...(row.needsHumanReason === "rebase-exhausted"
        ? {
            needsHumanReason: null,
            mergeError: null,
            mergeWaiting: false,
            mergeBlockedThreads: null,
            mergeOverrideHeadSha: null,
          }
        : {}),
      // A parked review round is re-armed as a human's push would re-arm it
      // (reannounceCappedTasksAfterHumanPush), and here rather than there: that
      // runs after auto-approve and reads a cached head.
      ...(row.autoReturnCapAnnouncedAt !== null
        ? {
            autoReturnCapAnnouncedAt: null,
            ...CLEARED_NEEDS_HUMAN,
            lastReviewedHeadSha: headSha,
            // #4626 — the next verdict is not about the round that was parked.
            humanPushRearmed: true,
          }
        : {}),
      reviewSessionId: null,
      reviewSeedDelivered: null,
      reviewSpawnClaimedAt: null,
      ...CLEARED_REVIEW_RUN,
      approvalCarriedAt: null,
      reviewingAt: new Date(),
      inconclusiveReviewRearmCount: 0,
    })
    .where(and(eq(tasks.id, taskId), eq(tasks.status, "reviewing")))
    .run();
  clearUnpushedHoldState(taskId);
  resetAutoApproveBackoff(taskId);
  // A push only runs once the review ended, so only an idle TUI can be left.
  if (row.reviewSessionId !== null) {
    void killSession(app, row.reviewSessionId).catch((err) => {
      app.log.warn(
        { err, taskId, reviewSessionId: row.reviewSessionId },
        "task late push: failed to kill the superseded review session",
      );
    });
  }
}

async function pushOne(app: FastifyInstance, task: TaskRow, project: ProjectRow): Promise<void> {
  if (task.needsHumanReason === "off-branch" || isAheadHeld(task) || reviewRunning(task)) return;
  // An auto-rebase worker has the worktree; task-rebase-push.ts owns its push.
  const rebasing = task.rebaseStartedAt;
  if (rebasing !== null && Date.now() - rebasing.getTime() < REBASE_ATTEMPT_STALE_MS) return;
  if (await parkIfWorkerGone(app, task)) return;
  if (!(await workerIdleSincePush(app, task))) return;
  const tip = await movedTip(app, task);
  const expected = task.lastPushedHeadSha;
  if (tip === null || expected === null) return;

  // A workflow approval is retried at once: this sweep has to push that head,
  // not the later one that keeps the old verdict (task-unpushed-pr.ts).
  const key = `${task.id}:${expected}:${tip}:${task.workflowApprovedSha}`;
  if (!backoff.shouldAttempt(key, Date.now())) return;
  const hostId = resolveTaskWorkerHost(app, task);
  // A clean tree on the task's branch, with no rebase or merge left half done.
  const state = await readTip(app, task, hostId);
  if (state === null || state === "unsupported" || state.inProgress) return;
  if (state.headSha !== tip || state.branchSha !== tip) return;
  const read = await resolveHostGitStatus(app, hostId, task.worktreePath!);
  const status = read.ok ? read.value.status : null;
  if (!status?.isClean || status.branch !== task.branchName) return;

  if (await isProjectGitHubPaused(app, project)) return;
  backoff.record(key, Date.now());
  const repoRef = await resolveRepoRef(app, project);
  const token = repoRef ? await resolveGitHubToken(app, repoRef, "read") : null;
  if (!repoRef || !token) return;
  const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber!);
  // Somebody else's head is left to the divergence hold.
  if (pr.merged || pr.state === "closed" || pr.headSha !== expected) return;

  // Leased on the commit just compared: a push landing now is refused.
  const outcome = await openDraftPRForTask(
    app,
    task,
    project,
    hostId,
    { expectedRemoteSha: expected, sourceSha: tip },
    () => afterPush(app, task.id, tip),
  );
  if (!outcome.ok) {
    app.log.info(
      { taskId: task.id, reason: outcome.reason, detail: outcome.detail },
      "task late push: the worker's newer commits were not pushed",
    );
    return;
  }
  app.log.info({ taskId: task.id, headSha: tip }, "task late push: pushed");
}

/** Each task fails alone: one unreadable host never stalls the others. */
export async function pushLateCommits(app: FastifyInstance): Promise<void> {
  if (!resolveTaskMasterConfig(app).enabled) return;
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        isNotNull(tasks.prNumber),
        isNotNull(tasks.lastPushedHeadSha),
        isNotNull(tasks.worktreePath),
        isNotNull(tasks.branchName),
        isNull(tasks.mergedAt),
        isNull(tasks.supersededAt),
        isNull(tasks.pendingReviewReturn),
      ),
    )
    .all();
  await Promise.all(
    rows.map(({ task, project }) =>
      runTaskStep(app, task.id, "lateCommits", async () => {
        try {
          await onTaskHost(app, task, () => pushOne(app, task, project));
        } catch (err) {
          app.log.warn({ err, taskId: task.id }, "task late push: failed");
        }
      }),
    ),
  );
}
