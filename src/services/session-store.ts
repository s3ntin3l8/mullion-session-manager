import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { getDb } from "../db/client.js";
import { projects, sessionEvents, sessions } from "../db/schema.js";

type Db = ReturnType<typeof getDb>;
/** A database or an open transaction on it (the writes a route batches). */
type DbOrTx = Pick<Db, "select" | "update">;

export type SessionRow = typeof sessions.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;

export interface SessionListFilter {
  projectId?: number;
  kind?: SessionRow["kind"];
  status?: SessionRow["status"];
  /** false: every session that was not killed (the dashboard's poll). */
  killed?: boolean;
  parentSessionId?: number;
}

export function getSessionRow(db: DbOrTx, id: number): SessionRow | undefined {
  const [row] = db.select().from(sessions).where(eq(sessions.id, id)).all();
  return row;
}

export function getProjectRow(db: Db, id: number): ProjectRow | undefined {
  const [row] = db.select().from(projects).where(eq(projects.id, id)).all();
  return row;
}

/** Every session row matching all the given filters (none → the whole table). */
export function listSessionRows(db: Db, filter: SessionListFilter = {}): SessionRow[] {
  const { projectId, kind, status, killed, parentSessionId } = filter;
  return db
    .select()
    .from(sessions)
    .where(
      and(
        projectId !== undefined ? eq(sessions.projectId, projectId) : undefined,
        kind !== undefined ? eq(sessions.kind, kind) : undefined,
        status !== undefined ? eq(sessions.status, status) : undefined,
        killed !== undefined ? (killed ? eq : ne)(sessions.status, "killed") : undefined,
        parentSessionId !== undefined ? eq(sessions.parentSessionId, parentSessionId) : undefined,
      ),
    )
    .all();
}

/** The stored model choices of a session (a parent's, to inherit into a child). */
export function getSessionModels(
  db: Db,
  id: number,
): { model: string | null; smallModel: string | null } | undefined {
  const [row] = db
    .select({ model: sessions.model, smallModel: sessions.smallModel })
    .from(sessions)
    .where(eq(sessions.id, id))
    .all();
  return row;
}

/**
 * An explicit rename: also pins the title against live OSC title updates
 * (issue #69). Returns the updated row, or undefined for an unknown id. A
 * UNIQUE violation (sessions_stack_identity_unique) propagates for the caller
 * to map to a 409.
 */
export function renameSessionRow(db: DbOrTx, id: number, name: string): SessionRow | undefined {
  const updated = db
    .update(sessions)
    .set({ name, nameLocked: true })
    .where(eq(sessions.id, id))
    .returning()
    .all();
  return updated[0];
}

/**
 * #3982 — turns a session's pull-request watch on or off. Turning it on (from off) starts a
 * fresh count of wake-ups. A Task Master session (its own loop handles the PR) cannot watch.
 */
export function setSessionWatchPr(
  db: DbOrTx,
  id: number,
  enabled: boolean,
): "ok" | "missing" | "task" {
  const row = db
    .select({ taskId: sessions.taskId, watchPr: sessions.watchPr })
    .from(sessions)
    .where(eq(sessions.id, id))
    .get();
  if (!row) return "missing";
  if (row.taskId !== null) return enabled ? "task" : "ok";
  // Already on: leave the count alone, or a session could reset its own cap.
  if (enabled && row.watchPr) return "ok";
  db.update(sessions)
    .set(enabled ? { watchPr: true, watchPrWakes: 0 } : { watchPr: false })
    .where(eq(sessions.id, id))
    .run();
  return "ok";
}

/**
 * The last title each session's agent gave its terminal, from the session's
 * events: what is left of it once the session has ended, or until something
 * re-attaches to it after a restart. Without the leading status symbol, which
 * is out of date. A session the user named needs no lookup and is left out.
 */
export function lastSessionTitles(
  db: DbOrTx,
  rows: readonly Pick<SessionRow, "id" | "nameLocked">[],
): Map<number, string> {
  const ids = rows.filter((row) => !row.nameLocked).map((row) => row.id);
  const titles = new Map<number, string>();
  // `sessions.id` below is spelled out: drizzle writes a column of the outer
  // table without its name, which the inner query reads as its own `id`.
  const title = sql`json_extract(${sessionEvents.payload}, '$.title')`;
  for (let i = 0; i < ids.length; i += 500) {
    const found = db
      .select({
        id: sessions.id,
        title: sql<string | null>`(
          select ${title} from ${sessionEvents}
          where ${sessionEvents.sessionId} = sessions.id
            and ${sessionEvents.kind} = 'title_change' and ${title} <> ''
          order by ${sessionEvents.ts} desc, ${sessionEvents.id} desc limit 1)`,
      })
      .from(sessions)
      .where(inArray(sessions.id, ids.slice(i, i + 500)))
      .all();
    for (const row of found) {
      if (row.title) titles.set(row.id, row.title.replace(/^\p{So}\s+/u, ""));
    }
  }
  return titles;
}

/**
 * Makes a child a session of its own, as the end of its parent does. With
 * `keepSlot` it still counts against its parent (`detachedFromSessionId`).
 */
export function detachSessionRow(db: DbOrTx, id: number, keepSlot: boolean): void {
  db.update(sessions)
    .set({
      parentSessionId: null,
      ...(keepSlot ? { detachedFromSessionId: sql`parent_session_id` } : {}),
    })
    .where(and(eq(sessions.id, id), isNotNull(sessions.parentSessionId)))
    .run();
}

/** Records an attach (the "last attached" timestamp). */
export function touchSessionAttached(db: Db, id: number): void {
  db.update(sessions).set({ lastAttachedAt: new Date() }).where(eq(sessions.id, id)).run();
}

/**
 * Sets the project's devServerUrl only while it is still null. False when
 * another accepted offer already set it (zero affected rows).
 */
export function setProjectDevServerUrlIfUnset(db: Db, projectId: number, url: string): boolean {
  const updated = db
    .update(projects)
    .set({ devServerUrl: url })
    .where(and(eq(projects.id, projectId), isNull(projects.devServerUrl)))
    .run();
  return updated.changes > 0;
}

/**
 * A restore replaced an interrupted session: in ONE transaction, hand its owned
 * worktree to the replacement (so the reclaim sweep, which keys on the old row,
 * cannot remove it from under the restored session), spend the old row's
 * restore offer, and dismiss it ("exited" -> "killed", which is what
 * killSession does for an exited row and what makes the UI drop it). Plain
 * column writes rather than createSessionRecord's `ownedWorktree`, which would
 * re-run the dependency-install recipe on a tree that is already set up.
 */
export function handOverRestoredSession(db: Db, fromId: number, toId: number): void {
  const from = getSessionRow(db, fromId);
  db.transaction((tx) => {
    // Dismiss first, and hand the worktree over only if THIS call won the
    // dismissal: a concurrent DELETE that already dismissed the old row owns
    // its columns, and a second claim on the worktree must not be made.
    const dismissed = tx
      .update(sessions)
      .set({
        status: "killed",
        interruptedAt: null,
        restoreAgentSessionId: null,
        restoredAsSessionId: toId,
        worktreeBranch: null,
        worktreeRepoCwd: null,
      })
      .where(and(eq(sessions.id, fromId), eq(sessions.status, "exited")))
      .run();
    if (dismissed.changes === 1 && from?.worktreeBranch && from.worktreeRepoCwd) {
      tx.update(sessions)
        .set({ worktreeBranch: from.worktreeBranch, worktreeRepoCwd: from.worktreeRepoCwd })
        .where(eq(sessions.id, toId))
        .run();
    }
  });
}
