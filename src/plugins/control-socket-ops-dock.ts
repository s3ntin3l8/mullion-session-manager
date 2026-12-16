/**
 * Dock-control and preview ops from the control-socket `OPS` table
 * (move-only slice, issue #3889).
 */
import { findRunningControlSession } from "../services/dock-control.js";
import { extractIdField, resolveTargetProjectId } from "../services/control-session-authority.js";
import type { OpContext, OpSpec, ReplyPayload } from "./control-socket-core.js";
import { bad, json, pinned, routeOp } from "./control-socket-core.js";
import { enc } from "./control-socket-support.js";
import { onProject, waitOutputFor } from "./control-socket-ops-support.js";

/** #3049 — the running session of a dock control of the caller's own project,
 * from `body.dockControlId`. The project is pinned like every `docks.*` op
 * (resolveTargetProjectId); no running session is a 404, same as an unknown one.
 * #3051: a Docker log monitor's session is found by its `docker-logs:` name. */
async function resolveDockSessionId(
  ctx: OpContext,
): Promise<{ ok: true; id: string } | { ok: false; reply: ReplyPayload }> {
  const project = resolveTargetProjectId(ctx.app, ctx.conn, ctx.body);
  if (!project.ok) return project;
  const controlId = extractIdField(ctx.body, "dockControlId");
  if (controlId === null) return { ok: false, reply: bad(400, "'dockControlId' is required") };
  const row = await findRunningControlSession(ctx.app, Number(project.id), controlId);
  return row
    ? { ok: true, id: String(row.id) }
    : { ok: false, reply: bad(404, "Dock control is not running") };
}

/** The `branch` / `worktreePath` / `hostId` a dock start or switch may carry. */
function dockTargetFields(body: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["branch", "worktreePath", "hostId"]) {
    const value = body?.[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

export const dockOps: Record<string, OpSpec> = {
  // #3049 — the same wait, on the running session of one of the caller's OWN
  // project's dock controls (a dock session is never the caller's child).
  "docks.wait_for_output": {
    scopes: ["full", "session"],
    handler: async (ctx) => {
      const target = await resolveDockSessionId(ctx);
      if (!target.ok) {
        ctx.reply(target.reply);
        return;
      }
      await waitOutputFor(ctx, target.id);
    },
  },
  // #2494 — an agent may list/start/stop the dock controls of its OWN project
  // (never another's, never previews/devices). At session scope the project
  // comes from the session record (onProject → resolveTargetProjectId); an
  // unknown control is a 404. #3051: that includes the project's Docker log
  // monitors, but never a Compose stack action (also a 404). Full scope names
  // the project explicitly, as before.
  "docks.list": routeOp(
    ["full", "session"],
    onProject((id) => ({ method: "GET", url: `/api/projects/${enc(id)}/dock/controls` })),
  ),
  "docks.start": routeOp(
    ["full", "session"],
    onProject((id, ctx) => {
      const controlId = extractIdField(ctx.body, "dockControlId");
      if (controlId === null) return bad(400, "'dockControlId' is required");
      return {
        method: "POST",
        url: `/api/projects/${enc(id)}/dock/controls/${enc(controlId)}/start`,
        payload: json(dockTargetFields(ctx.body)),
      };
    }),
  ),
  // #3049 — the running control's terminal screen as plain text.
  "docks.logs": routeOp(
    ["full", "session"],
    pinned(async (ctx) => {
      const target = await resolveDockSessionId(ctx);
      return target.ok
        ? { method: "GET", url: `/api/sessions/${enc(target.id)}/scrollback?mode=rendered` }
        : target.reply;
    }),
  ),
  "docks.switch": routeOp(
    ["full", "session"],
    onProject((id, ctx) => {
      const controlId = extractIdField(ctx.body, "dockControlId");
      if (controlId === null) return bad(400, "'dockControlId' is required");
      return {
        method: "POST",
        url: `/api/projects/${enc(id)}/dock/controls/${enc(controlId)}/switch`,
        payload: json(dockTargetFields(ctx.body)),
      };
    }),
  ),
  "docks.stop": routeOp(
    ["full", "session"],
    onProject((id, ctx) => {
      const controlId = extractIdField(ctx.body, "dockControlId");
      if (controlId === null) return bad(400, "'dockControlId' is required");
      return {
        method: "POST",
        url: `/api/projects/${enc(id)}/dock/controls/${enc(controlId)}/stop`,
      };
    }),
  ),
  // Full scope only — same posture as sessions.create: an agent inside a
  // session has no business minting a preview subdomain for an unrelated
  // project or arbitrary external URL through this socket.
  "previews.create": routeOp(["full"], ({ body }) => ({
    method: "POST",
    url: "/api/previews",
    payload: json(body),
  })),
  "previews.get": routeOp(["full"], (ctx) => {
    const slug = typeof ctx.body?.slug === "string" ? ctx.body.slug : null;
    if (slug === null || slug.length === 0) return bad(400, "'slug' is required");
    return { method: "GET", url: `/api/previews/${enc(slug)}` };
  }),
  "previews.delete": routeOp(["full"], (ctx) => {
    const slug = typeof ctx.body?.slug === "string" ? ctx.body.slug : null;
    if (slug === null || slug.length === 0) return bad(400, "'slug' is required");
    return { method: "DELETE", url: `/api/previews/${enc(slug)}` };
  }),
  // Full scope only — previews are host-global (no session/user scoping
  // column on the table), so a session-scoped connection listing all
  // previews would leak every external preview's URL to whichever session
  // happens to hold a hook token.
  "previews.list": routeOp(["full"], () => ({ method: "GET", url: "/api/previews" })),
};
