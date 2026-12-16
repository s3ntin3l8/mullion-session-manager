/**
 * Project ops from the control-socket `OPS` table (move-only slice, issue #3889).
 * Dock-config and setup-recipe ops stay in their existing modules.
 */
import { eq } from "drizzle-orm";
import { projects, sessions } from "../db/schema.js";
import {
  extractIdField,
  sessionRowIsActive,
  resolveParentSessionId,
} from "../services/control-session-authority.js";
import type { OpSpec } from "./control-socket-core.js";
import { buildAuthHeaders, injectRoute, routeOp } from "./control-socket-core.js";
import {
  CROSS_PROJECT_DISABLED,
  allowedSpawnTargets,
  enc,
  projectCoordinates,
} from "./control-socket-support.js";
import { onProject, onField } from "./control-socket-ops-support.js";

export const projectOps: Record<string, OpSpec> = {
  "projects.list": routeOp(["full"], () => ({ method: "GET", url: "/api/projects" })),
  // Phase 4 (#134, PR6) — reachable at session scope: an agent inside a
  // session asking "what launchers does my own project have" with no
  // `projectId` at all is the shape `mullion project actions` actually uses
  // — see resolveTargetProjectId. Multi-host proxying (a project on a
  // remote agent host) is inherited for free through app.inject() against
  // the real route, same as every other op here.
  "projects.actions": routeOp(
    ["full", "session"],
    onProject((id) => ({ method: "GET", url: `/api/projects/${enc(id)}/actions` })),
  ),
  // Issue #2110 — the projects a coordinator session may spawn a child in:
  // `{ id, name, hostId }` for every OTHER project, so it can name one in
  // `sessions.spawn_child`'s `project`. Only for a session whose own project is
  // a coordinator (403 otherwise) — `projects.list` stays full-scope, and a
  // session that cannot spawn elsewhere has no use for the list. The caller's
  // own project is left out (spawning there needs no `project`).
  "projects.spawn_targets": {
    scopes: ["full", "session"],
    handler: async ({ app, conn, body, reply }) => {
      const caller = resolveParentSessionId(conn, body);
      if (!caller.ok) {
        reply(caller.reply);
        return;
      }
      if (conn.scope === "session" && !sessionRowIsActive(app, caller.id)) {
        reply({ ok: false, status: 403, error: "the session is no longer active" });
        return;
      }
      const own = app.db
        .select({ projectId: sessions.projectId })
        .from(sessions)
        .where(eq(sessions.id, Number(caller.id)))
        .get();
      if (!own) {
        reply({ ok: false, status: 404, error: `unknown session ${caller.id}` });
        return;
      }
      if (own.projectId === null || !projectCoordinates(app, own.projectId)) {
        reply({ ok: false, status: 403, error: CROSS_PROJECT_DISABLED });
        return;
      }
      const [source] = app.db.select().from(projects).where(eq(projects.id, own.projectId)).all();
      const targets = allowedSpawnTargets(app, source!).map((p) => ({
        id: p.id,
        name: p.name,
        hostId: p.hostId,
      }));
      reply({ ok: true, status: 200, result: targets });
    },
  },
  // Full scope only — the operator's merged view (incl. discovered Docker
  // services). An agent uses `docks.list` for its own project's controls.
  "projects.dock": routeOp(
    ["full"],
    onField("projectId", (id) => ({ method: "GET", url: `/api/projects/${enc(id)}/dock` })),
  ),
  // GET is session-scoped (agents can read their own project's tooling);
  // SET is full-scope only — operator-authored config.
  "projects.get_tooling": routeOp(
    ["full", "session"],
    onProject((id) => ({ method: "GET", url: `/api/projects/${enc(id)}/tooling` })),
  ),
  "projects.set_tooling": {
    scopes: ["full"],
    handler: async ({ app, conn, body, reply }) => {
      const id = extractIdField(body, "projectId");
      if (id === null) {
        reply({ ok: false, status: 400, error: "'projectId' is required" });
        return;
      }
      // Forward each field that was explicitly provided. The REST routes
      // each handle their own validation and upsert independently.
      const results: Record<string, unknown> = {};
      let allOk = true;
      const base = `/api/projects/${encodeURIComponent(id)}/tooling`;
      const headers = buildAuthHeaders(app);
      const b = body ?? {};
      if (b.briefing !== undefined) {
        results.briefing = await injectRoute(app, conn, {
          method: "PUT",
          url: base,
          headers,
          payload: { briefing: b.briefing },
        });
        if ((results.briefing as { ok?: boolean })?.ok === false) allOk = false;
      }
      if (b.skill !== undefined) {
        results.skill = await injectRoute(app, conn, {
          method: "PUT",
          url: `${base}/skill`,
          headers,
          payload: { skill: b.skill },
        });
        if ((results.skill as { ok?: boolean })?.ok === false) allOk = false;
      }
      if (b.reviewerAgent !== undefined) {
        results.reviewerAgent = await injectRoute(app, conn, {
          method: "PUT",
          url: `${base}/reviewer-agent`,
          headers,
          payload: { reviewerAgent: b.reviewerAgent },
        });
        if ((results.reviewerAgent as { ok?: boolean })?.ok === false) allOk = false;
      }
      reply({ ok: allOk, ...results });
    },
  },
};
