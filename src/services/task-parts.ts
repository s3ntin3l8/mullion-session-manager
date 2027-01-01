// #4621 — the parts of a feature build (`task_parts`): the plan its orchestrator
// stores, and the child session each part is given to. Database only, so the
// session lifecycle can import it; the pushes are in task-part-push.ts.
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions, taskParts, tasks } from "../db/schema.js";
import { broadcastTaskEvent } from "./task-events.js";

type Db = Pick<FastifyInstance["db"], "select" | "insert" | "update">;
export type TaskPart = typeof taskParts.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;

export const MAX_TASK_PARTS = 50;

// The columns that are reset together.
/** The part does not wait for a worker slot, and holds none. */
export const NO_SLOT_WAIT = {
  slotWaitSince: null,
  slotNeeds: null,
  slotOfferedAt: null,
  slotOfferedHostId: null,
} as const;
/** No child builds the part. */
const NO_CHILD = { state: "planned", sessionId: null, branch: null, childWorking: false } as const;
/** What the pushes of an earlier child's branch left behind. */
const NO_PUSH = {
  prTitle: null,
  workflowChange: null,
  workflowApprovedSha: null,
  branchDeletedAt: null,
} as const;

export interface PlannedPart {
  key: string;
  title: string;
  issueNumber?: number | null;
  /** A tier or an exact model name; empty means the Tasks step's. */
  model?: string | null;
  /** Gives the part up. Only for one that has not merged. */
  dropped?: boolean;
}

/** #4623 — tells open boards to read a task's parts again. */
export function announceParts(task: Pick<TaskRow, "id" | "projectId">): void {
  broadcastTaskEvent({
    taskId: task.id,
    projectId: task.projectId,
    kind: "ingested",
    ts: Date.now(),
  });
}

/** `announceParts` for a caller that has only the part's id. */
export function announcePartsOf(app: FastifyInstance, partId: number): void {
  const found = app.db
    .select({ task: tasks })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .where(eq(taskParts.id, partId))
    .get();
  if (found) announceParts(found.task);
}

/** What the orchestrator (and the board) is told about a part. */
export function describePart(part: TaskPart) {
  const { key, title, issueNumber, model, state, sessionId, branch, prNumber, prUrl } = part;
  return { key, title, issueNumber, model, state, sessionId, branch, prNumber, prUrl };
}

export function listTaskParts(db: Pick<Db, "select">, taskId: number): TaskPart[] {
  return db
    .select()
    .from(taskParts)
    .where(eq(taskParts.taskId, taskId))
    .orderBy(taskParts.id)
    .all();
}

/** Whether a part was ever given to a child: its commits may be in the branch. */
export function hasStartedParts(app: FastifyInstance, taskId: number): boolean {
  return listTaskParts(app.db, taskId).some((part) => part.branch !== null);
}

/** The feature build whose orchestrator is this session, while it is working. */
export function findFeatureBuild(db: Pick<Db, "select">, sessionId: number): TaskRow | undefined {
  return db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.sessionId, sessionId),
        eq(tasks.featureMode, true),
        eq(tasks.status, "in_progress"),
        isNull(tasks.mergedAt),
      ),
    )
    .get();
}

/** The part this session builds, with its feature build. */
export function findPartOfChild(
  app: FastifyInstance,
  sessionId: number,
): { part: TaskPart; task: TaskRow } | undefined {
  return app.db
    .select({ part: taskParts, task: tasks })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .innerJoin(sessions, eq(taskParts.sessionId, sessions.id))
    .where(
      and(
        eq(taskParts.sessionId, sessionId),
        eq(sessions.status, "active"),
        eq(tasks.featureMode, true),
        eq(tasks.status, "in_progress"),
        isNull(tasks.mergedAt),
      ),
    )
    .get();
}

/**
 * Stores the plan. Parts are matched by key: a known one gets the new title and
 * issue and keeps its state, a new one starts as `planned`. A part that is left
 * out is dropped if nobody started it and kept otherwise.
 */
export function setTaskParts(
  app: FastifyInstance,
  taskId: number,
  plan: readonly PlannedPart[],
): { ok: true; parts: TaskPart[] } | { ok: false; detail: string } {
  const keys = new Set(plan.map((p) => p.key));
  if (keys.size !== plan.length) return { ok: false, detail: "Two parts have the same key" };
  return app.db.transaction((tx) => {
    const known = new Map(listTaskParts(tx, taskId).map((part) => [part.key, part]));
    const merged = plan.find((p) => p.dropped && known.get(p.key)?.state === "merged");
    if (merged) return { ok: false as const, detail: `Part ${merged.key} is already merged` };
    for (const { key, title, issueNumber = null, model = null, dropped = false } of plan) {
      const part = known.get(key);
      if (!part) {
        const state = dropped ? "dropped" : "planned";
        tx.insert(taskParts).values({ taskId, key, title, issueNumber, model, state }).run();
        continue;
      }
      const revived = part.state === "dropped" && part.branch === null;
      const state = dropped ? "dropped" : revived ? "planned" : part.state;
      tx.update(taskParts)
        .set({ title, issueNumber, model, state })
        .where(eq(taskParts.id, part.id))
        .run();
    }
    for (const part of known.values()) {
      if (keys.has(part.key) || part.state !== "planned") continue;
      tx.update(taskParts).set({ state: "dropped" }).where(eq(taskParts.id, part.id)).run();
    }
    return { ok: true as const, parts: listTaskParts(tx, taskId) };
  });
}

/** Why no child can be started for this part now, or null. */
export function partSpawnRefusal(db: Pick<Db, "select">, part: TaskPart): string | null {
  const { key, state, prNumber, sessionId } = part;
  if (state === "merged" || state === "dropped") return `Part ${key} is ${state}`;
  if (prNumber !== null) {
    return (
      `Part ${key} already has pull request #${prNumber}. Prompt its child session, or drop the ` +
      "part and plan the rest under a new key"
    );
  }
  if (sessionId === null) return null;
  const child = db
    .select({ status: sessions.status })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get();
  return child?.status === "active" ? `Part ${key} is being built by session ${sessionId}` : null;
}

/** The task a part belongs to, if there is such a part. */
export function partTaskId(tx: Db, partId: number | undefined): number | undefined {
  if (partId === undefined) return undefined;
  return tx.select().from(taskParts).where(eq(taskParts.id, partId)).get()?.taskId;
}

/** Gives a part to the child just inserted, in the insert's own transaction.
 * Returns why not when another child got it first. */
export function linkPart(
  tx: Db,
  partId: number,
  child: { sessionId: number; branch: string },
): string | null {
  const part = tx.select().from(taskParts).where(eq(taskParts.id, partId)).get();
  if (!part) return "The part no longer exists";
  const refusal = partSpawnRefusal(tx, part);
  if (refusal !== null) return refusal;
  tx.update(taskParts)
    .set({
      ...child,
      state: "working",
      childWorking: true,
      ...NO_SLOT_WAIT,
      ...NO_PUSH,
    })
    .where(eq(taskParts.id, partId))
    .run();
  return null;
}

/** Undoes `linkPart` for a child whose creation is rolled back. */
export function unlinkPart(app: FastifyInstance, sessionId: number): void {
  const found = app.db
    .select({ task: tasks })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .where(and(eq(taskParts.sessionId, sessionId), eq(taskParts.state, "working")))
    .get();
  if (!found) return;
  app.db
    .update(taskParts)
    .set(NO_CHILD)
    .where(and(eq(taskParts.sessionId, sessionId), eq(taskParts.state, "working")))
    .run();
  announceParts(found.task);
}

/** A feature build that starts over on a new branch has none of its parts. */
export function restartParts(tx: Db, taskId: number): void {
  tx.update(taskParts)
    .set({ ...NO_CHILD, ...NO_SLOT_WAIT, ...NO_PUSH, prNumber: null, prUrl: null })
    .where(and(eq(taskParts.taskId, taskId), ne(taskParts.state, "dropped")))
    .run();
}

/** The part whose workflow change the task shows for approval. Keep in step
 * with `workflowChangeColumn` (task-store.ts), which shows it. */
export function findHeldPart(app: FastifyInstance, taskId: number): TaskPart | undefined {
  return listTaskParts(app.db, taskId).find(
    (part) => part.workflowChange !== null && (part.state === "working" || part.state === "review"),
  );
}

/** Records a push that has, or found, its pull request. */
export function recordPartPullRequest(
  app: FastifyInstance,
  partId: number,
  pr: { number: number; url: string },
): void {
  app.db
    .update(taskParts)
    .set({ prNumber: pr.number, prUrl: pr.url, state: "review" })
    .where(and(eq(taskParts.id, partId), inArray(taskParts.state, ["working", "review"])))
    .run();
}

/** Parts with a branch on origin that nothing needs any more. */
export function partsWithSpentBranch(app: FastifyInstance): { part: TaskPart; task: TaskRow }[] {
  return app.db
    .select({ part: taskParts, task: tasks })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .where(isNull(taskParts.branchDeletedAt))
    .all()
    .filter(
      ({ part, task }) =>
        part.branch !== null && (part.state === "merged" || task.mergedAt !== null),
    );
}

/** Parts in review whose task still runs, or one task's. */
export function partsInReview(
  app: FastifyInstance,
  taskId?: number,
): { part: TaskPart; task: TaskRow }[] {
  return app.db
    .select({ part: taskParts, task: tasks })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .where(
      and(
        eq(taskParts.state, "review"),
        isNull(tasks.mergedAt),
        ne(tasks.status, "cancelled"),
        taskId === undefined ? undefined : eq(taskParts.taskId, taskId),
      ),
    )
    .all()
    .filter(({ part }) => part.prNumber !== null);
}
