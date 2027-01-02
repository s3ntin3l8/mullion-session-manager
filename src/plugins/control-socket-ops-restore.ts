/**
 * `sessions.restore` — the "Restore session" button for an agent: brings back a
 * session the host's reboot killed (POST /api/sessions/:id/restore).
 *
 * At session scope the target's project must be one the caller may start
 * children in (its own, or one it coordinates), and the replacement may not be
 * more permissive than the caller. A Task Master session, or a child of one,
 * may not restore at all: its work is its task. Anything out of reach is one uniform 403.
 */
import { eq } from "drizzle-orm";
import { projects, sessions } from "../db/schema.js";
import { extractIdField, sessionRowIsActive } from "../services/control-session-authority.js";
import { crossProjectAllowed } from "../services/cross-project.js";
import { decideSessionGithubRole } from "../services/session-github-role.js";
import { bad, routeOp, unscoped, type OpContext, type OpSpec } from "./control-socket-core.js";
import { enc } from "./control-socket-support.js";

const RESTORE_REFUSED = "no such session, or this session may not restore it";

function mayRestore({ app, conn }: OpContext, targetId: string): boolean {
  if (conn.scope === "full") return true;
  if (conn.sessionId === null || !sessionRowIsActive(app, conn.sessionId)) return false;
  const load = (id: string) =>
    app.db
      .select({ session: sessions, project: projects })
      .from(sessions)
      .innerJoin(projects, eq(projects.id, sessions.projectId))
      .where(eq(sessions.id, Number(id)))
      .get();
  const caller = load(conn.sessionId);
  const target = load(targetId);
  if (!caller || !target) return false;
  // A child of a task session has no taskId of its own; its role says so.
  if (decideSessionGithubRole(app, caller.session) !== "manual") return false;
  if (target.session.skipPermissions && !caller.session.skipPermissions) return false;
  return crossProjectAllowed(caller.project, target.project);
}

export const restoreOps: Record<string, OpSpec> = {
  "sessions.restore": routeOp(
    ["full", "session"],
    unscoped((ctx) => {
      const id = extractIdField(ctx.body, "sessionId");
      if (id === null) return bad(400, "'sessionId' is required");
      if (!mayRestore(ctx, id)) return bad(403, RESTORE_REFUSED);
      return {
        method: "POST",
        url: `/api/sessions/${enc(id)}/restore`,
        // Not the whole row: its command and env can carry credentials.
        shape: (result) => {
          const { id: replacement, resumed } = result as { id: number; resumed: boolean };
          return { id: replacement, restoredFrom: Number(id), resumed };
        },
      };
    }),
  ),
};
