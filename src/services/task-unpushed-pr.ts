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
// so this only fires when the worktree tip is a strict ancestor of the pull
// request head (`worktreeAheadOfPr`). A tip that is merely unequal — behind,
// or diverged — is not pushed.
import type { FastifyInstance } from "fastify";
import { and, eq, isNotNull, or } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { githubRateLimitRemainingMs, isGitHubRateLimited } from "./github-fetch.js";
import { getPullRequestByNumber } from "./github-write.js";
import { resolveGitHubToken } from "./github-integration.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { worktreeAheadOfPr } from "./task-worktree-ahead.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

const MAX_PER_SWEEP = 20;

export interface UnpushedExistingPrDeps {
  /** The draft-PR retry ledger. Approving a workflow change clears it. */
  backoff: {
    shouldAttempt(taskId: number, now: number): boolean;
    record(taskId: number, now: number): void;
  };
  /** `maybeOpenDraftPR` — the existing-PR branch pushes, it does not open another. */
  push(task: TaskRow, project: ProjectRow): Promise<string | null>;
}

export async function retryUnpushedExistingPrs(
  app: FastifyInstance,
  deps: UnpushedExistingPrDeps,
): Promise<void> {
  if (!resolveTaskMasterConfig(app).enabled) return;
  if (isGitHubRateLimited()) {
    app.log.debug(
      { sweep: "retryUnpushedExistingPrs", resumeInMs: githubRateLimitRemainingMs() },
      "task reconcile: skipping sweep — GitHub rate limit is in effect",
    );
    return;
  }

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
        if (attempted >= MAX_PER_SWEEP || isGitHubRateLimited()) return;
        if (task.prNumber === null || !deps.backoff.shouldAttempt(task.id, now)) continue;
        // Synchronous with the cap check: two host loops only interleave at await.
        attempted++;
        deps.backoff.record(task.id, now);

        const headSha = await pullRequestHeadSha(app, task, project);
        if (headSha === null) continue;
        const { ahead } = await worktreeAheadOfPr(app, task, headSha);
        if (!ahead) continue;
        await deps.push(task, project);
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
