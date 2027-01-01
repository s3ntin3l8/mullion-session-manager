// Push a reviewing task's head onto the pull request it already has (#3385).
//
// `retryStrandedDraftPRs` only selects `prNumber IS NULL`. The pre-dispatch
// hold (`holdForUnpushedHead`) retries the push only while no review is
// attached. After a session review has been spawned, or a Hermes run has
// already ended, approving a workflow change records `workflowApprovedSha`
// and nothing pushes — the pull request stays on the old head. Only a task
// with that approval recorded is selected: a normal reviewing task is not an
// extra pull-request read on every tick.
//
// The push is `openDraftPRForTask`'s existing-PR branch, a force-with-lease,
// so this only fires when the pull request head is a strict ancestor of the
// worktree tip (`worktreeAheadOfPr`). A tip that is merely unequal — behind,
// or diverged — is not pushed.
//
// Nothing is pushed while the worker is in a turn or has a background command
// running (#4631).
//
// A Hermes run reviews a clone of the pull request head, so a verdict it
// already ingested does not cover the tip this push adds. Clearing the run
// handle after a successful push makes the next dispatch review that tip;
// auto-approve will not spend the old verdict on it. A session review reads
// the worktree itself, so its handle stays, unless the worker ended a turn
// after its verdict.
import { isTaskHostHeld } from "./session-live-info.js";
import { runTaskStep } from "./task-slow-work.js";
import type { FastifyInstance } from "fastify";
import { and, eq, isNotNull, or } from "drizzle-orm";
import { projects, sessions, tasks } from "../db/schema.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { resolveBackend } from "./session-backend.js";
import {
  defaultDeriveStatusInfo,
  deriveSessionStatus,
  turnEndedOnApiError,
} from "./session-status.js";
import { getStoredSettings } from "./settings.js";
import { CLOCK_SKEW_TOLERANCE_MS } from "./worker-rapid-exit.js";
import { afterPush } from "./task-late-commits.js";
import { isAheadHeld } from "./task-ahead-hold.js";
import { getPullRequestByNumber } from "./github-write.js";
import { resolveGitHubToken } from "./github-integration.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveSessionHostId, resolveTaskWorkerHost } from "./session-live-info.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { recordGithubSyncError } from "./task-github-sync.js";
import { CLEARED_REVIEW_RUN } from "./task-review-handle.js";
import { createRetryBackoff } from "./task-retry-backoff.js";
import { UNPUSHED_HEAD_MAX_PUSHES } from "./task-unpushed-hold.js";
import { worktreeAheadOfPr } from "./task-worktree-ahead.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

const MAX_PER_SWEEP = 20;
// How often a task that is not ahead is compared again. Flat, not the push
// ledger: a no-op must not ramp that ledger to its hour ceiling.
const HEAD_READ_TTL_MS = 60_000;
const headReadBackoff = createRetryBackoff<number>({
  ttlMs: HEAD_READ_TTL_MS,
  maxTtlMs: HEAD_READ_TTL_MS,
  maxEntries: 500,
});

/** Test hook: forget when a task's head was last read. */
export function resetUnpushedPrHeadRead(taskId: number): void {
  headReadBackoff.clear(taskId);
}

export interface UnpushedExistingPrDeps {
  /** The draft-PR retry ledger. Approving a workflow change clears it. */
  backoff: {
    shouldAttempt(taskId: number, now: number): boolean;
    record(taskId: number, now: number): { attempts: number };
  };
  /** `maybeOpenDraftPR` — the existing-PR branch pushes, it does not open another. */
  push(task: TaskRow, project: ProjectRow): Promise<string | null>;
}

export async function retryUnpushedExistingPrs(
  app: FastifyInstance,
  deps: UnpushedExistingPrDeps,
): Promise<void> {
  if (!resolveTaskMasterConfig(app).enabled) return;
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        isNotNull(tasks.prNumber),
        isNotNull(tasks.workflowApprovedSha),
        or(
          isNotNull(tasks.reviewSessionId),
          and(isNotNull(tasks.reviewRunId), eq(tasks.reviewRunIngestedId, tasks.reviewRunId)),
        ),
      ),
    )
    .all();
  if (rows.length === 0) return;

  const byHost = new Map<string, typeof rows>();
  for (const row of rows) {
    const hostId = resolveTaskWorkerHost(app, row.task);
    const group = byHost.get(hostId) ?? [];
    group.push(row);
    byHost.set(hostId, group);
  }

  const now = Date.now();
  let attempted = 0;
  await Promise.all(
    [...byHost.values()].map(async (hostRows) => {
      for (const { task, project } of hostRows) {
        await runTaskStep(app, task.id, "unpushedPrs", async () => {
          if (task.prNumber === null || isTaskHostHeld(app, task) || isAheadHeld(task)) return;
          if (!deps.backoff.shouldAttempt(task.id, now)) return;
          if (!headReadBackoff.shouldAttempt(task.id, now)) return;
          if (await isProjectGitHubPaused(app, project, "read")) return;
          if (attempted >= MAX_PER_SWEEP) return;
          // Synchronous with the cap check: two host loops only interleave at await.
          attempted++;
          headReadBackoff.record(task.id, now);

          const headSha = await pullRequestHeadSha(app, task, project);
          if (headSha === null) return;
          const { ahead, tip } = await worktreeAheadOfPr(app, task, headSha);
          if (!ahead) return;
          // Read before the push, so a worker woken during it cannot hide.
          const worker = await readWorker(app, task);
          if (worker.busy) return;

          const recorded = deps.backoff.record(task.id, now);
          const failure = await deps.push(task, project);
          if (failure !== null) {
            if (
              failure !== "workflow-approval-required" &&
              recorded.attempts >= UNPUSHED_HEAD_MAX_PUSHES
            ) {
              recordGithubSyncError(
                app,
                task.id,
                `The branch's latest commits could not be pushed after ${recorded.attempts} attempts. The review is held until the pull request carries that head. Clean the worktree or fix the push.`,
              );
            }
            return;
          }
          clearUncoveredSessionVerdict(app, task.id, worker.turnEndedAt, tip ?? headSha);
          // The run reviewed the old pull request head. Drop the handle so the
          // next dispatch reviews the tip this push added, and auto-approve
          // cannot spend the old verdict on it.
          if (task.reviewRunId !== null && task.reviewRunIngestedId === task.reviewRunId) {
            app.db
              .update(tasks)
              .set({ ...CLEARED_REVIEW_RUN, reviewSpawnClaimedAt: null })
              .where(
                and(
                  eq(tasks.id, task.id),
                  eq(tasks.status, "reviewing"),
                  eq(tasks.reviewRunId, task.reviewRunId),
                ),
              )
              .run();
          }
        });
      }
    }),
  );
}

interface WorkerState {
  busy: boolean;
  /** When the worker last ended a turn (its host's clock), if that is known. */
  turnEndedAt: number | null;
}

/** An unreachable host, or a live worker with no turn end to show, is busy. */
async function readWorker(app: FastifyInstance, task: TaskRow): Promise<WorkerState> {
  const gone: WorkerState = { busy: false, turnEndedAt: null };
  if (task.sessionId === null) return gone;
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
  if (session === undefined) return gone;
  const id = String(session.id);
  try {
    const backend = resolveBackend(app, resolveSessionHostId(app, session));
    const idleMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
    const info = (await backend.liveStatus([id], idleMs))[id];
    const turnEndedAt = info?.workFinishedAt ?? info?.lastTurnEndedAt ?? null;
    if (session.status !== "active") return { busy: false, turnEndedAt };
    if (info) {
      const derived = deriveSessionStatus({
        dbStatus: session.status,
        info: defaultDeriveStatusInfo(info),
      });
      if (derived.status === "exited") return { busy: false, turnEndedAt };
      const ended = info.workFinishedAt !== null || turnEndedOnApiError(derived.status);
      const running = info.agentTurnInFlight === true || info.outstandingBackgroundTasks.length > 0;
      return { busy: !ended || running, turnEndedAt };
    }
    const dead = (await backend.liveness([id]))[id] === "dead";
    return { busy: !dead, turnEndedAt };
  } catch (err) {
    app.log.info({ err, taskId: task.id }, "task reconcile: could not read the worker's state");
    return { busy: true, turnEndedAt: null };
  }
}

/**
 * Clears an ingested session verdict unless the worker's last turn is known to
 * have ended before it: only then did the reviewer's worktree hold the commits.
 */
function clearUncoveredSessionVerdict(
  app: FastifyInstance,
  taskId: number,
  turnEndedAt: number | null,
  headSha: string,
): void {
  const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
  if (row === undefined || row.reviewSessionId === null) return;
  if (row.reviewFindingsIngestedSessionId !== row.reviewSessionId) return;
  const verdictAt = row.lastReviewVerdictAt?.getTime() ?? null;
  const covered =
    turnEndedAt !== null && verdictAt !== null && turnEndedAt < verdictAt - CLOCK_SKEW_TOLERANCE_MS;
  if (!covered) afterPush(app, taskId, headSha);
}

async function pullRequestHeadSha(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<string | null> {
  if (task.prNumber === null) return null;
  try {
    const repoRef = await resolveRepoRef(app, project);
    if (!repoRef) return null;
    const token = await resolveGitHubToken(app, repoRef, "read");
    if (!token) return null;
    const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
    return pr.headSha || null;
  } catch (err) {
    app.log.info(
      { err, taskId: task.id },
      "task reconcile: could not read the pull request head to retry its push",
    );
    return null;
  }
}
