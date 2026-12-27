// #4622 — what is left of a feature build once its pull request has merged:
// close the sub-issues the merged parts built, set their tasks to `done`, and
// close the epic if nothing is missing from it. Every step can run again after
// an error or a restart; `tasks.featureFinishedAt` is written last, and until
// then task-feature-hold.ts keeps the sub-issues held.
//
// Which issues may be closed comes from GitHub's own list of the epic's
// sub-issues: a part's issue number is what an agent wrote.

import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { closeIssue, createComment, getIssueState, listIssueComments } from "./github-write.js";
import { fetchEpicSubIssues } from "./task-feature-context.js";
import { isIssueUrl } from "./task-feature-hold.js";
import { clearGithubSyncError, recordGithubSyncError } from "./task-github-sync.js";
import { settlePartsBeforeFinish } from "./task-part-push.js";
import { announceParts, listTaskParts, type TaskPart } from "./task-parts.js";
import { createRetryBackoff } from "./task-retry-backoff.js";
import { recordTaskTransition, type TaskStatus } from "./task-state.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

export interface FeatureFinishPlan {
  /** Sub-issues the merged feature contains. */
  close: number[];
  /** Whether nothing of the epic is missing. */
  closeEpic: boolean;
}

/**
 * A sub-issue is built when its last planned part merged and the others merged
 * or were dropped, so a part dropped and planned again under a new key counts
 * once. `subIssues` are the epic's, those of the epic's own repository with
 * `number`, others with `null`.
 */
export function planFeatureFinish(
  parts: Pick<TaskPart, "issueNumber" | "state">[],
  subIssues: { number: number | null; open: boolean }[],
): FeatureFinishPlan {
  const built = (issue: number | null) => {
    const own = issue === null ? [] : parts.filter((p) => p.issueNumber === issue);
    return (
      own.at(-1)?.state === "merged" &&
      own.every((p) => p.state === "merged" || p.state === "dropped")
    );
  };
  const close = subIssues.flatMap((s) => (s.number !== null && built(s.number) ? [s.number] : []));
  const complete = parts.every(
    (p) => p.state === "merged" || (p.state === "dropped" && built(p.issueNumber)),
  );
  const left = subIssues.some((s) => s.open && (s.number === null || !close.includes(s.number)));
  return { close, closeEpic: complete && !left };
}

// `since` is compared with GitHub's clock, in whole seconds; `mergedAt` is this
// host's, and may be ahead. The marker is the task's own, so reaching further
// back cannot match anything else.
const CLOCK_SKEW_MS = 60 * 60_000;

const UNSTARTED: TaskStatus[] = ["backlog", "ready", "claimed", "failed"];

/** The sub-issue's own task, unless a worker holds it, which the hold rules out. */
function finishSubIssueTasks(app: FastifyInstance, repo: string, number: number): void {
  const rows = app.db
    .select()
    .from(tasks)
    .where(and(inArray(tasks.status, UNSTARTED), isNull(tasks.supersededAt)))
    .all()
    .filter((t) => t.sessionId === null || t.status === "failed")
    .filter((t) => isIssueUrl(t.htmlUrl, repo, number));
  for (const row of rows) {
    const written = app.db
      .update(tasks)
      .set({
        status: "done",
        completedAt: new Date(),
        failureReason: null,
        failureDiagnostics: null,
      })
      .where(and(eq(tasks.id, row.id), eq(tasks.status, row.status)))
      .run();
    if (written.changes === 0) continue;
    recordTaskTransition(app, {
      taskId: row.id,
      projectId: row.projectId,
      from: row.status as TaskStatus,
      to: "done",
      via: "feature-merged",
    });
  }
}

async function finishFeature(app: FastifyInstance, task: TaskRow, project: ProjectRow) {
  await settlePartsBeforeFinish(app, task, project);
  const { repo, ref, token, subIssues } = await fetchEpicSubIssues(app, task, project);
  const { owner, repo: name } = ref;
  const own = (s: (typeof subIssues)[number]) => isIssueUrl(s.html_url, repo, s.number);
  const plan = planFeatureFinish(
    listTaskParts(app.db, task.id),
    subIssues.map((s) => ({ number: own(s) ? s.number : null, open: s.state === "open" })),
  );
  const marker = `<!-- mullion-feature-finish:${task.id} -->`;
  const pr = task.prUrl ?? `pull request #${task.prNumber}`;
  // The comment first, and only once: a retry after a failed close finds it.
  const close = async (number: number, text: string) => {
    if ((await getIssueState(token, owner, name, number)).state === "closed") return;
    const since = new Date(task.mergedAt!.getTime() - CLOCK_SKEW_MS).toISOString();
    const comments = await listIssueComments(token, owner, name, number, { since });
    if (!comments.some((c) => c.body.includes(marker))) {
      await createComment(token, owner, name, number, `${marker}\n${text}`);
    }
    await closeIssue(token, owner, name, number, "completed");
  };

  for (const number of plan.close) {
    finishSubIssueTasks(app, repo, number);
    await close(number, `Built as part of the feature of #${task.issueNumber}, merged in ${pr}.`);
  }
  if (plan.closeEpic) await close(task.issueNumber!, `The whole feature was merged in ${pr}.`);
}

const retries = createRetryBackoff<number>({
  ttlMs: 60_000,
  maxTtlMs: 60 * 60_000,
  maxEntries: 500,
});

/** The reconciler's pass over merged feature builds that are not finished. */
export async function processFeatureFinishes(app: FastifyInstance): Promise<void> {
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.featureMode, true),
        eq(tasks.status, "done"),
        isNotNull(tasks.mergedAt),
        isNotNull(tasks.issueNumber),
        isNull(tasks.featureFinishedAt),
        isNull(tasks.supersededAt),
      ),
    )
    .all();
  for (const { task, project } of rows) {
    if (!retries.shouldAttempt(task.id, Date.now())) continue;
    if (await isProjectGitHubPaused(app, project)) continue;
    retries.record(task.id, Date.now());
    try {
      await finishFeature(app, task, project);
    } catch (err) {
      app.log.warn({ err, taskId: task.id }, "feature finish: will be retried");
      const why = err instanceof Error ? err.message : String(err);
      recordGithubSyncError(app, task.id, `Closing the feature's issues failed: ${why}`);
      continue;
    }
    app.db.update(tasks).set({ featureFinishedAt: new Date() }).where(eq(tasks.id, task.id)).run();
    // #4623 — the sub-issues left open are no longer held.
    announceParts(task);
    retries.clear(task.id);
    clearGithubSyncError(app, task.id);
  }
}
