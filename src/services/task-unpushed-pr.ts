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
// A Hermes run reviews a clone of the pull request head, so a verdict it
// already ingested does not cover the tip this push adds. Clearing the run
// handle after a successful push makes the next dispatch review that tip;
// auto-approve will not spend the old verdict on it. A session review reads
// the worktree itself, so its handle stays.
import { isTaskHostHeld } from "./session-live-info.js";
import { runTaskStep } from "./task-slow-work.js";
import type { FastifyInstance } from "fastify";
import { and, eq, isNotNull, or } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { isAheadHeld } from "./task-ahead-hold.js";
import { getPullRequestByNumber } from "./github-write.js";
import { resolveGitHubToken } from "./github-integration.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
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
        await runTaskStep(app, task.id, async () => {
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
          const { ahead } = await worktreeAheadOfPr(app, task, headSha);
          if (!ahead) return;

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
