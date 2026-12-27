import type { FastifyInstance } from "fastify";
import { eq, or } from "drizzle-orm";
import { sessions, sessionUsage, tasks } from "../db/schema.js";

// Issue #4628 — the one place that decides whose GitHub access a session gets
// (session-github-auth.ts turns the answer into a token). A child never gets
// more than its parent: the spawn, the recovery after a restart and every
// relaunch ask here.

/** Which stream a session belongs to. */
export type SessionGithubRole = "manual" | "worker" | "reviewer";

/** What a session whose origin cannot be worked out gets: the read-only role,
 * never the user's own account. */
const UNKNOWN_ROLE: SessionGithubRole = "reviewer";

export interface SessionGithubRoleSubject {
  /** Set for a session that already has a row. */
  id?: number;
  /** `sessions.github_role`, or the role a replacement session takes over. */
  githubRole?: SessionGithubRole | null;
  taskId?: number | null;
  /** Set by the Task Master spawn sites (CreateSessionParams.taskRole). */
  taskRole?: "worker" | "reviewer";
  parentSessionId?: number | null;
}

/** The role of a session, from its stored value or, for a session that has
 * none (being spawned, or a row older than the column), from where it came. */
export function decideSessionGithubRole(
  app: FastifyInstance,
  subject: SessionGithubRoleSubject,
  seen: ReadonlySet<number> = new Set(),
): SessionGithubRole {
  if (subject.githubRole) return subject.githubRole;
  const { id, taskId, parentSessionId } = subject;
  if (id !== undefined) {
    const [task] = app.db
      .select({ reviewSessionId: tasks.reviewSessionId })
      .from(tasks)
      .where(or(eq(tasks.sessionId, id), eq(tasks.reviewSessionId, id)))
      .all();
    if (task) return task.reviewSessionId === id ? "reviewer" : "worker";
  }
  if (taskId != null) {
    if (id === undefined) return subject.taskRole ?? "worker";
    // The task has moved on to another session: the usage row still says
    // what this one was spawned for.
    const [usage] = app.db
      .select({ role: sessionUsage.role })
      .from(sessionUsage)
      .where(eq(sessionUsage.sessionId, id))
      .all();
    return usage?.role === "worker" || usage?.role === "reviewer" ? usage.role : UNKNOWN_ROLE;
  }
  if (parentSessionId != null) {
    // A parent chain that loops back on itself has no origin to read.
    if (seen.has(parentSessionId)) return UNKNOWN_ROLE;
    const [parent] = app.db.select().from(sessions).where(eq(sessions.id, parentSessionId)).all();
    return parent
      ? decideSessionGithubRole(app, parent, new Set([...seen, parentSessionId]))
      : UNKNOWN_ROLE;
  }
  return "manual";
}
