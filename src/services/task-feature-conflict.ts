// #4621 — an approved feature build whose pull request conflicts with the default
// branch goes back to review. The next-step sweep then sends it to its
// orchestrator, which merges the default branch in.
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { getPullRequestByNumber } from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { isTaskHostHeld } from "./session-live-info.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { POST_APPROVE_CONFLICT, reopenDoneTask } from "./task-reopen-done.js";
import { createRetryBackoff } from "./task-retry-backoff.js";
import { runTaskStep, runTaskWork } from "./task-slow-work.js";

const CHECK_MS = 2 * 60_000;
const checks = createRetryBackoff<number>({ ttlMs: CHECK_MS, maxTtlMs: CHECK_MS, maxEntries: 500 });

export async function processFeatureConflicts(app: FastifyInstance): Promise<void> {
  const config = resolveTaskMasterConfig(app);
  if (!config.enabled) return;
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.featureMode, true),
        eq(tasks.status, "done"),
        isNull(tasks.endedSupersededAt),
        isNotNull(tasks.prNumber),
        isNull(tasks.mergedAt),
        isNull(tasks.archivedAt),
      ),
    )
    .all();
  for (const { task, project } of rows) {
    await runTaskStep(app, task.id, "featureConflicts", async () => {
      if (task.needsHumanReason === "off-branch" || isTaskHostHeld(app, task)) return;
      if (!checks.shouldAttempt(task.id, Date.now())) return;
      if (await isProjectGitHubPaused(app, project)) return;
      checks.record(task.id, Date.now());
      try {
        const ref = await resolveRepoRef(app, project);
        const token = ref && (await resolveGitHubToken(app, ref, "read"));
        if (!token) return;
        const pr = await getPullRequestByNumber(token, ref.owner, ref.repo, task.prNumber!);
        if (pr.state !== "open" || pr.mergeableState !== "dirty") return;
        await runTaskWork(app, task.id, async () => {
          // The approval is not carried: what is merged will not be what was approved.
          await reopenDoneTask(app, task, project, {
            label: "feature conflict",
            via: POST_APPROVE_CONFLICT,
            message:
              "Back in review: the pull request conflicts with the default branch. The orchestrator is sent to merge it in.",
          });
        });
      } catch (err) {
        app.log.warn({ err, taskId: task.id }, "task reconcile: feature conflict check failed");
      }
    });
  }
}
