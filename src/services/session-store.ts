import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { getDb } from "../db/client.js";
import { projects, sessions } from "../db/schema.js";
import { decideSessionGithubRole } from "./session-github-role.js";

type Db = ReturnType<typeof getDb>;
/** A database or an open transaction on it (the writes a route batches). */
type DbOrTx = Pick<Db, "select" | "update">;

export type SessionRow = typeof sessions.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;

export interface SessionListFilter {
  projectId?: number;
  kind?: SessionRow["kind"];
  status?: SessionRow["status"];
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

// Tolerant: a corrupt `env` column must not block replacing the session.
function parseEnv(raw: string | null): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a REPLACEMENT session (promote, restore) launches with from the row it
 * replaces. Where it runs and what conversation it resumes stay the caller's.
 */
export function replacementLaunchOptions(app: FastifyInstance, row: SessionRow) {
  return {
    projectId: row.projectId,
    command: row.command,
    name: row.name ?? undefined,
    nameLocked: row.nameLocked,
    skipPermissions: row.skipPermissions ?? undefined,
    model: row.model ?? undefined,
    smallModel: row.smallModel ?? undefined,
    env: parseEnv(row.env),
    // A replaced child relaunches with the constraints it had.
    background: row.parentSessionId !== null ? true : undefined,
    // #4628 — and with the GitHub access it had.
    githubRole: decideSessionGithubRole(app, row),
  };
}

/** Every session row matching all the given filters (none → the whole table). */
export function listSessionRows(db: Db, filter: SessionListFilter = {}): SessionRow[] {
  const conditions = [
    filter.projectId !== undefined ? eq(sessions.projectId, filter.projectId) : undefined,
    filter.kind !== undefined ? eq(sessions.kind, filter.kind) : undefined,
    filter.status !== undefined ? eq(sessions.status, filter.status) : undefined,
    filter.parentSessionId !== undefined
      ? eq(sessions.parentSessionId, filter.parentSessionId)
      : undefined,
  ].filter((c) => c !== undefined);
  return conditions.length > 0
    ? db
        .select()
        .from(sessions)
        .where(and(...conditions))
        .all()
    : db.select().from(sessions).all();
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
