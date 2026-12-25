// #4490 — undo of a board action: a drop, "Do next" (task or epic), "Bottom of
// queue" and a move between Backlog and Ready. One action can take several
// requests, so the client names it with a token and each request records, in
// its own transaction, what it changed. Undo puts that back in one transaction
// and leaves alone whatever has changed since. In memory: after a restart there
// is nothing to undo.
import { and, eq, inArray, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { epicMarks, tasks } from "../db/schema.js";
import { epicKeyFor, type QueuePlace } from "../shared/task-queue-order.js";
import type { TaskUndoResult } from "../shared/types.js";
import { broadcastTaskEvent } from "./task-events.js";
import { recordTaskTransition, type TaskStatus } from "./task-state.js";

type Db = Pick<FastifyInstance["db"], "select" | "update" | "insert" | "delete">;

// A toast stays while it is hovered or focused, so this is far longer than its
// ten seconds.
const TTL_MS = 60 * 60 * 1000;
const MAX_ENTRIES = 100;
const TOKEN_RE = /^[A-Za-z0-9-]{8,64}$/;

export interface UndoQuery {
  undo?: string;
}

export function undoTokenOf(query: unknown): string | undefined {
  const token = (query as UndoQuery | undefined)?.undo;
  return typeof token === "string" && TOKEN_RE.test(token) ? token : undefined;
}

const SNAPSHOT_COLUMNS = {
  id: tasks.id,
  projectId: tasks.projectId,
  status: tasks.status,
  boardOrder: tasks.boardOrder,
  placedByHand: tasks.placedByHand,
  doNextAt: tasks.doNextAt,
  queuedAt: tasks.queuedAt,
  sessionId: tasks.sessionId,
  archivedAt: tasks.archivedAt,
};

export type TaskSnapshot = ReturnType<typeof snapshot>[number];

function snapshot(db: Db, ids: readonly number[] | "open") {
  return db
    .select(SNAPSHOT_COLUMNS)
    .from(tasks)
    .where(
      ids === "open"
        ? inArray(tasks.status, ["backlog", "ready", "claimed"])
        : inArray(tasks.id, [...ids]),
    )
    .all();
}

const sameState = (a: TaskSnapshot, b: TaskSnapshot) =>
  a.status === b.status &&
  a.boardOrder === b.boardOrder &&
  a.placedByHand === b.placedByHand &&
  a.doNextAt?.getTime() === b.doNextAt?.getTime() &&
  a.queuedAt?.getTime() === b.queuedAt?.getTime() &&
  a.sessionId === b.sessionId &&
  a.archivedAt?.getTime() === b.archivedAt?.getTime();

interface TaskChange {
  before: TaskSnapshot;
  after: TaskSnapshot;
  /** Something else changed it between two requests of the action. */
  lost: boolean;
}

interface EpicChange {
  repo: string;
  number: number;
  /** When it was marked (epoch ms), null for no mark. */
  before: number | null;
  after: number | null;
}

interface Entry {
  at: number;
  tasks: Map<number, TaskChange>;
  epics: Map<string, EpicChange>;
  /** Tasks this action marked "Do next". */
  marked: Set<number>;
}

// Keyed by `app.db`, which the routes' encapsulated instances share with the
// watcher's (see task-claim-request.ts).
const journals = new WeakMap<FastifyInstance["db"], Map<string, Entry>>();

function journalOf(app: FastifyInstance): Map<string, Entry> {
  let journal = journals.get(app.db);
  if (!journal) journals.set(app.db, (journal = new Map()));
  for (const [token, entry] of journal) {
    if (Date.now() - entry.at > TTL_MS) journal.delete(token);
  }
  return journal;
}

function entryFor(app: FastifyInstance, token: string): Entry {
  const journal = journalOf(app);
  let entry = journal.get(token);
  if (!entry) {
    if (journal.size >= MAX_ENTRIES) journal.delete(journal.keys().next().value!);
    entry = { at: Date.now(), tasks: new Map(), epics: new Map(), marked: new Set() };
    journal.set(token, entry);
  }
  return entry;
}

function addChange(entry: Entry, before: TaskSnapshot, after: TaskSnapshot): void {
  const known = entry.tasks.get(before.id);
  if (!known) {
    entry.tasks.set(before.id, { before, after, lost: false });
    return;
  }
  known.lost ||= !sameState(known.after, before);
  known.after = after;
}

/**
 * Runs `write` and records what it changed under `token`. Call inside the
 * transaction that writes. `ids` are the tasks it may touch; "open" is every
 * Backlog, Ready and queued one.
 */
export function recordUndo<T>(
  app: FastifyInstance,
  tx: Db,
  token: string | undefined,
  ids: readonly number[] | "open",
  write: () => T,
): T {
  if (token === undefined) return write();
  const before = snapshot(tx, ids);
  const result = write();
  const after = new Map(
    snapshot(
      tx,
      before.map((t) => t.id),
    ).map((t) => [t.id, t]),
  );
  const entry = entryFor(app, token);
  for (const row of before) {
    const now = after.get(row.id);
    if (now && !sameState(row, now)) addChange(entry, row, now);
  }
  return result;
}

export function noteUndoMark(
  app: FastifyInstance,
  token: string | undefined,
  taskId: number,
): void {
  if (token !== undefined) entryFor(app, token).marked.add(taskId);
}

const epicMarkAt = (db: Db, repo: string, number: number): number | null =>
  db
    .select({ at: epicMarks.markedAt })
    .from(epicMarks)
    .where(and(eq(epicMarks.repo, repo), eq(epicMarks.issueNumber, number)))
    .get()
    ?.at.getTime() ?? null;

export function recordEpicUndo(
  app: FastifyInstance,
  tx: Db,
  token: string | undefined,
  repo: string,
  number: number,
  write: () => void,
): void {
  if (token === undefined) return write();
  const before = epicMarkAt(tx, repo, number);
  write();
  const after = epicMarkAt(tx, repo, number);
  if (before !== after) {
    entryFor(app, token).epics.set(epicKeyFor(repo, number), { repo, number, before, after });
  }
}

/**
 * The claim pass queued a task because of a mark. That is part of the action
 * that made the mark, so its undo takes the task out of the queue again. Call
 * with the row as it was before the claim.
 */
export function noteMarkedClaim(
  app: FastifyInstance,
  before: TaskSnapshot,
  place: Pick<QueuePlace, "doNextFor" | "doNextEpic">,
): void {
  const journal = journals.get(app.db);
  if (!journal) return;
  const [current] = snapshot(app.db, [before.id]);
  if (!current) return;
  // Dispatch may have started it already: what undo expects is the queued row.
  const queued = { ...current, status: "claimed", sessionId: null };
  for (const entry of journal.values()) {
    const owns =
      place.doNextEpic !== null
        ? entry.epics.has(place.doNextEpic)
        : place.doNextFor !== null && entry.marked.has(place.doNextFor);
    if (owns) addChange(entry, before, queued);
  }
}

export function snapshotTask(app: FastifyInstance, taskId: number): TaskSnapshot | undefined {
  return snapshot(app.db, [taskId])[0];
}

/**
 * Puts one action back. Null when there is nothing under `token`.
 * `onUnqueued` hears of each task taken out of the queue again (passed in:
 * dispatch imports the modules that record here).
 */
export function applyUndo(
  app: FastifyInstance,
  token: string,
  onUnqueued: (taskId: number) => void = () => {},
): TaskUndoResult | null {
  const journal = journalOf(app);
  const entry = journal.get(token);
  if (!entry) return null;
  journal.delete(token);

  const restored: { before: TaskSnapshot; after: TaskSnapshot }[] = [];
  const touched = new Map<number, number>();
  let skipped = 0;
  let epicsSkipped = 0;
  app.db.transaction((tx) => {
    for (const { before, after, lost } of entry.tasks.values()) {
      const [current] = snapshot(tx, [before.id]);
      if (lost || !current || !sameState(current, after)) {
        skipped++;
        continue;
      }
      // Two writes: a change of status clears both queue flags (a trigger).
      if (before.status !== current.status) {
        tx.update(tasks)
          .set({
            status: before.status,
            // As an unclaim leaves a row that goes back to Ready.
            ...(current.status === "claimed"
              ? {
                  failureReason: null,
                  dispatchHeld: false,
                  dispatchFailingSince: null,
                  retryHostId: null,
                  retryStrandedOnHost: false,
                }
              : {}),
          })
          .where(eq(tasks.id, before.id))
          .run();
      }
      tx.update(tasks)
        .set({
          boardOrder: before.boardOrder,
          placedByHand: before.placedByHand,
          doNextAt: before.doNextAt,
          queuedAt: before.queuedAt,
        })
        .where(eq(tasks.id, before.id))
        .run();
      restored.push({ before, after: current });
      touched.set(current.projectId, before.id);
    }
    for (const epic of entry.epics.values()) {
      if (epicMarkAt(tx, epic.repo, epic.number) !== epic.after) {
        epicsSkipped++;
        continue;
      }
      const where = and(eq(epicMarks.repo, epic.repo), eq(epicMarks.issueNumber, epic.number));
      if (epic.before === null) tx.delete(epicMarks).where(where).run();
      else
        tx.update(epicMarks)
          .set({ markedAt: new Date(epic.before) })
          .where(where)
          .run();
    }
  });

  for (const { before, after } of restored) {
    if (before.status === after.status) continue;
    if (after.status === "claimed") onUnqueued(before.id);
    recordTaskTransition(app, {
      taskId: before.id,
      projectId: after.projectId,
      from: after.status as TaskStatus,
      to: before.status as TaskStatus,
      via: "undo",
    });
  }
  // Positions and marks have no transition of their own to tell the boards.
  for (const [projectId, taskId] of touched) {
    broadcastTaskEvent({ taskId, projectId, kind: "queue", ts: Date.now() });
  }
  if (entry.epics.size > 0) broadcastEpicProjects(app, [...entry.epics.values()]);
  return { restored: restored.length, skipped, epicsSkipped };
}

function broadcastEpicProjects(app: FastifyInstance, epics: readonly EpicChange[]): void {
  for (const epic of epics) {
    const rows = app.db
      .select({ id: tasks.id, projectId: tasks.projectId })
      .from(tasks)
      .where(
        and(
          eq(tasks.parentIssueNumber, epic.number),
          sql`lower(${tasks.parentIssueRepo}) = ${epic.repo.toLowerCase()}`,
        ),
      )
      .all();
    for (const [projectId, taskId] of new Map(rows.map((r) => [r.projectId, r.id]))) {
      broadcastTaskEvent({ taskId, projectId, kind: "queue", ts: Date.now() });
    }
  }
}
