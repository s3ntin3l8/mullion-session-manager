/**
 * `sessions.show_html` — an agent puts a static chart or mockup in a dashboard
 * pane, always for the caller's own session: the target is resolved by
 * `resolveTargetSessionId`. At session scope a body `sessionId` naming another
 * session is a 403; full scope (an auth-disabled primary gives every local
 * connection full scope) must name the session, which the clients fill in from
 * `MULLION_SESSION_ID`, and the write goes to the session the connection is pinned
 * to (a relayed remote-host session is pinned to its primary-side id).
 *
 * The HTML is stored, never interpreted: see services/session-html-items.ts
 * for the limits and the storage, and HtmlItemPane.tsx for the sandbox.
 */
import type { OpSpec } from "./control-socket-core.js";
import { bad } from "./control-socket-core.js";
import {
  resolveTargetSessionId,
  sessionRowIsActive,
} from "../services/control-session-authority.js";
import { addHtmlItem, HtmlItemError } from "../services/session-html-items.js";

export const htmlOps: Record<string, OpSpec> = {
  "sessions.show_html": {
    scopes: ["full", "session"],
    handler: async ({ app, conn, body, reply }) => {
      const target = resolveTargetSessionId(conn, body);
      if (!target.ok) {
        reply(target.reply);
        return;
      }
      if (!sessionRowIsActive(app, target.id)) {
        reply(bad(409, "this session is no longer active"));
        return;
      }
      try {
        const item = await addHtmlItem(app.pty.sessionsDir, target.id, {
          title: body?.title,
          html: body?.html,
        });
        reply({ ok: true, status: 200, result: { sessionId: Number(target.id), ...item } });
      } catch (err) {
        if (err instanceof HtmlItemError) {
          reply(bad(err.status, err.message));
          return;
        }
        app.log.error({ err }, "sessions.show_html failed to store an item");
        reply(bad(500, "could not store the item"));
      }
    },
  },
};
