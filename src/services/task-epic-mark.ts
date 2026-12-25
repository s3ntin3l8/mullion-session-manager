// #4490 — "Do next" for an epic: a mark per epic issue, which every Ready or
// queued task of that epic ranks with (shared/task-queue-order.ts).
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { epicMarks, tasks } from "../db/schema.js";
import { requestDoNextClaim } from "./task-claim-request.js";
import { broadcastTaskEvent } from "./task-events.js";
import { recordEpicUndo } from "./task-undo.js";

export type EpicMarkOutcome =
  | { ok: true; notice: string | null }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "refused"; detail: string };

/** The epic's tasks, whatever their status. */
function tasksOfEpic(db: Pick<FastifyInstance["db"], "select">, repo: string, number: number) {
  return db
    .select({ id: tasks.id, projectId: tasks.projectId, state: tasks.parentIssueState })
    .from(tasks)
    .where(
      and(
        eq(tasks.parentIssueNumber, number),
        sql`lower(${tasks.parentIssueRepo}) = ${repo.toLowerCase()}`,
      ),
    )
    .all();
}

/** Tells the boards, once per project that holds a task of the epic. */
function announce(app: FastifyInstance, repo: string, number: number): void {
  const byProject = new Map(tasksOfEpic(app.db, repo, number).map((t) => [t.projectId, t.id]));
  for (const [projectId, taskId] of byProject) {
    broadcastTaskEvent({ taskId, projectId, kind: "queue", ts: Date.now() });
  }
}

/** Marks an epic. Marking again keeps the first time. */
export function markEpic(
  app: FastifyInstance,
  repo: string,
  number: number,
  undo?: string,
): EpicMarkOutcome {
  const key = repo.toLowerCase();
  const outcome = app.db.transaction((tx): EpicMarkOutcome => {
    const children = tasksOfEpic(tx, key, number);
    if (children.length === 0) return { ok: false, reason: "not-found" };
    if (children.some((t) => t.state === "closed")) {
      return { ok: false, reason: "refused", detail: "This epic is closed" };
    }
    recordEpicUndo(app, tx, undo, key, number, () => {
      tx.insert(epicMarks)
        .values({ repo: key, issueNumber: number, markedAt: new Date() })
        .onConflictDoNothing()
        .run();
    });
    return { ok: true, notice: null };
  });
  if (!outcome.ok) return outcome;
  announce(app, key, number);
  requestDoNextClaim(app);
  return outcome;
}

/** Removes an epic's mark, if it has one: by hand, or because the epic closed. */
export function removeEpicMark(app: FastifyInstance, repo: string, number: number): void {
  const removed = app.db
    .delete(epicMarks)
    .where(and(eq(epicMarks.repo, repo.toLowerCase()), eq(epicMarks.issueNumber, number)))
    .run();
  if (removed.changes > 0) announce(app, repo, number);
}
