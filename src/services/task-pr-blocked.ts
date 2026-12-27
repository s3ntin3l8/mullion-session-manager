// #4636 — says why a task's PR cannot be merged in the projects where neither
// the auto-approve sweep nor the merge sweep reads it. Display only: it writes
// `tasks.prBlockedNote` / `prBlockedKind` and nothing else, anywhere.
// `reconcileTasks` (task-reconciler.ts) calls it once per tick.

import { and, eq, isNotNull, isNull, notInArray, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { resolveGitHubToken, resolveMullionReviewLogins } from "./github-integration.js";
import { isProjectGitHubPaused } from "./github-project-pause.js";
import { fetchPullRequestReviewThreads } from "./github-write.js";
import { isRedCheckConclusion, latestCheckRunsByName, type CheckRunResult } from "./github.js";
import { readPrCheckRuns } from "./pr-check-runs.js";
import { isTaskHostHeld } from "./session-live-info.js";
import { isCodeScanningCheck, sanitiseCiUnfixableReason } from "./task-ci-return-hold.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { describeBlockingThreads } from "./task-merge-human.js";
import { fetchCurrentCiStatus } from "./task-review-gate.js";
import { runTaskStep } from "./task-slow-work.js";

const READ_INTERVAL_MS = 5 * 60_000;
const MAX_READS_PER_SWEEP = 10;
const readAt = new Map<number, number>();

type Block = {
  note: string;
  kind: NonNullable<(typeof tasks.$inferSelect)["prBlockedKind"]>;
};

function describeRedChecks(red: CheckRunResult[]): Block {
  const names = red.map((c) =>
    isCodeScanningCheck(c) && c.detail ? `${c.name}: ${c.detail}` : c.name,
  );
  return {
    note: names.join("; "),
    kind: red.every(isCodeScanningCheck) ? "code-scanning" : "checks",
  };
}

/**
 * What blocks the task's PR now; `null` for nothing, `"unknown"` when GitHub
 * did not answer enough to say, which leaves the stored note as it is.
 */
async function readBlock(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<Block | null | "unknown"> {
  const current = await fetchCurrentCiStatus(app, task, project);
  if (!current) return "unknown";
  if (current.merged || current.prState === "closed") return null;
  const { repoRef, headSha } = current;
  const token = await resolveGitHubToken(app, repoRef, "read");
  if (!token) return "unknown";

  const checks = await readPrCheckRuns(app, task, token, repoRef, headSha, "pr-blocked");
  // Red checks rank first, so without them nothing below can be reported.
  if (!checks.ok) return "unknown";
  const red = latestCheckRunsByName(checks.runs).filter((c) => isRedCheckConclusion(c.conclusion));
  if (red.length > 0) return describeRedChecks(red);

  if (current.mergeable === false || current.mergeableState === "dirty") {
    return { note: `Merge conflict with ${current.baseRef}`, kind: "conflict" };
  }
  // GitHub is still computing mergeability.
  if (current.mergeable === null || current.mergeableState === "unknown") return "unknown";
  if (current.mergeableState !== "blocked") return null;

  const threads = await fetchPullRequestReviewThreads(
    token,
    repoRef.owner,
    repoRef.repo,
    task.prNumber!,
  );
  if (threads.truncated) return "unknown";
  const blocking = await describeBlockingThreads(threads, (viewer) =>
    resolveMullionReviewLogins(app, repoRef, viewer),
  );
  return blocking ? { note: blocking.message, kind: "threads" } : null;
}

/** Stores the answer, unless the task moved on while GitHub was being read. */
function recordBlock(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  block: Block | null,
): void {
  app.db
    .update(tasks)
    .set({
      prBlockedNote: block ? sanitiseCiUnfixableReason(block.note) : null,
      prBlockedKind: block?.kind ?? null,
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, task.status),
        isNull(tasks.mergedAt),
        isNull(tasks.endedSupersededAt),
        task.status === "done" ? isNull(tasks.mergeRequestedAt) : undefined,
      ),
    )
    .run();
}

/**
 * Reads the PRs of `reviewing` tasks in projects without `autoApprove`, and of
 * `done` tasks whose merge was never requested: the two sets the auto-approve
 * and merge sweeps do not select.
 */
export async function processBlockedPrs(app: FastifyInstance): Promise<void> {
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        isNotNull(tasks.prNumber),
        isNull(tasks.mergedAt),
        isNull(tasks.endedSupersededAt),
        or(
          and(
            eq(tasks.status, "reviewing"),
            // `auto_approve` is nullable: NULL is off too.
            or(eq(projects.autoApprove, false), isNull(projects.autoApprove)),
          ),
          and(eq(tasks.status, "done"), isNull(tasks.mergeRequestedAt)),
        ),
      ),
    )
    .all();

  // A task that was merged or left those states keeps no note.
  const ids = rows.map((r) => r.task.id);
  app.db
    .update(tasks)
    .set({ prBlockedNote: null, prBlockedKind: null })
    .where(and(isNotNull(tasks.prBlockedNote), notInArray(tasks.id, ids)))
    .run();
  const live = new Set(ids);
  for (const id of readAt.keys()) {
    if (!live.has(id)) readAt.delete(id);
  }
  if (!resolveTaskMasterConfig(app).enabled) return;

  // Longest unread first, so the cap cannot starve the tasks past it.
  rows.sort((a, b) => (readAt.get(a.task.id) ?? 0) - (readAt.get(b.task.id) ?? 0));
  const now = Date.now();
  let reads = 0;
  for (const { task, project } of rows) {
    if (reads >= MAX_READS_PER_SWEEP) return;
    await runTaskStep(app, task.id, "blockedPrs", async () => {
      if (isTaskHostHeld(app, task)) return;
      const last = readAt.get(task.id);
      if (last !== undefined && now - last < READ_INTERVAL_MS) return;
      if (await isProjectGitHubPaused(app, project, "read")) return;
      reads++;
      readAt.set(task.id, now);
      try {
        const block = await readBlock(app, task, project);
        if (block !== "unknown") recordBlock(app, task, block);
      } catch (err) {
        app.log.warn(
          { err, taskId: task.id, prNumber: task.prNumber },
          "task reconcile: could not read what blocks the PR — retrying later",
        );
      }
    });
  }
}

/** Test-only: the read times are module-level. */
export function resetBlockedPrReadsForTests(): void {
  readAt.clear();
}
