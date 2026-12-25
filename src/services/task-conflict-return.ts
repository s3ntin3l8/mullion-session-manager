// Judging a finished conflict return (#4353): one that got the branch onto a
// newer base did its job even if the base has moved again since, so the task
// gets its rebase attempts back and a later conflict counts as a new one.
// Judged once per return, and counted in `rebaseOutrunCount`, which bounds it.
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { resolveTaskWorkerHost } from "./session-live-info.js";
import { baseAdvancedOnHost, readBranchTip } from "./task-rebase-ancestry.js";
import { runTaskWork } from "./task-slow-work.js";
import { MAX_REBASE_OUTRUNS, readPrHeadSha } from "./worker-rapid-exit.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

/** A conflict round that was handed to review and has no verdict on record.
 * `resumeRoundReason` with no seed says the round that just ended was the
 * conflict return itself, not a later reject. A retry keeps both, and records
 * `conflictReturnProgress` instead. */
function awaitsJudgement(task: TaskRow): boolean {
  return (
    task.status === "reviewing" &&
    task.lastAutoReturnReason === "conflict" &&
    task.resumeRoundReason === "conflict" &&
    task.resumeSeedPrompt === null &&
    task.conflictReturnProgress === null
  );
}

/**
 * Records whether the ended conflict return made progress, and gives the rebase
 * attempts back when it did. Does nothing until the worktree's head is the
 * PR's. Anything unreadable after that counts as no progress. Mutates `task`
 * in memory to match the row.
 */
export async function judgeConflictReturn(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
): Promise<void> {
  if (!awaitsJudgement(task) || !task.worktreePath || !task.branchName) return;
  let advanced: boolean | null = null;
  try {
    const hostId = resolveTaskWorkerHost(app, task);
    const tip = await readBranchTip(app, hostId, task.worktreePath, task.branchName);
    // Not pushed yet (or unreadable): a later tick judges it.
    if (!tip || (await readPrHeadSha(app, task, project)) !== tip) return;
    if (task.roundStartHeadSha) {
      advanced = await baseAdvancedOnHost(
        app,
        hostId,
        task.worktreePath,
        task.roundStartHeadSha,
        tip,
      );
    }
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task conflict return: could not check whether it made progress — counting it as none",
    );
  }
  const refund = advanced === true && task.rebaseOutrunCount < MAX_REBASE_OUTRUNS;
  const patch: Partial<TaskRow> = {
    conflictReturnProgress: refund,
    ...(refund ? { rebaseAttempts: 0, rebaseOutrunCount: task.rebaseOutrunCount + 1 } : {}),
  };
  const written = app.db
    .update(tasks)
    .set(patch)
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        eq(tasks.lastAutoReturnReason, "conflict"),
        isNull(tasks.conflictReturnProgress),
      ),
    )
    .run();
  if (written.changes === 0) return;
  Object.assign(task, patch);
  app.log.info(
    { taskId: task.id, advanced, refund, outruns: task.rebaseOutrunCount },
    refund
      ? "task conflict return: the branch is on a newer base — rebase attempts reset"
      : "task conflict return: no rebase attempts given back",
  );
}

/** The sweep over every reviewing task whose conflict return awaits judgement:
 * it runs before anything could return or rebase the task again. */
export async function processConflictReturns(app: FastifyInstance): Promise<void> {
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        eq(tasks.lastAutoReturnReason, "conflict"),
        isNull(tasks.conflictReturnProgress),
        isNull(tasks.mergedAt),
        isNull(tasks.archivedAt),
      ),
    )
    .all();
  await Promise.all(
    rows.map(async ({ task, project }) => {
      try {
        await runTaskWork(app, task.id, () => judgeConflictReturn(app, task, project));
      } catch (err) {
        app.log.warn({ err, taskId: task.id }, "task conflict return: judging it failed");
      }
    }),
  );
}
