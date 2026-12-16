/**
 * Browser ops from the control-socket `OPS` table (move-only slice, issue #3889).
 */
import type { OpSpec } from "./control-socket-core.js";
import { json, routeOp } from "./control-socket-core.js";
import { enc } from "./control-socket-support.js";
import { onSession } from "./control-socket-ops-support.js";

export const browserOps: Record<string, OpSpec> = {
  // Phase 4 (#189) — request/response, not a stream: `executeBrowserAction`
  // (browser-automation.ts) already returns a full snapshot/console/errors
  // envelope in one shot, so there's nothing here that needs multiplexing
  // the way PTY output or a live events feed does. Same target-id shape as
  // sessions.get/scrollback/rename above — `body.sessionId` is stripped
  // before forwarding (it's this socket's own targeting field, not part of
  // AgentAction's schema) so the REST route only ever sees the action body
  // it actually expects.
  "browser.action": routeOp(
    ["full", "session"],
    onSession((id, { body }) => {
      const { sessionId: _sessionId, ...actionBody } = body ?? {};
      return { method: "POST", url: `/api/sessions/${enc(id)}/browser`, payload: json(actionBody) };
    }),
  ),
  // Same shape as browser.action — `body.sessionId` targets the session,
  // the rest (`by`/`value`/`name`/`limit`) is FindElementsBody verbatim.
  "browser.find": routeOp(
    ["full", "session"],
    onSession((id, { body }) => {
      const { sessionId: _sessionId, ...findBody } = body ?? {};
      const url = `/api/sessions/${enc(id)}/browser/find`;
      return { method: "POST", url, payload: json(findBody) };
    }),
  ),
  // The way out of a `binding_unavailable` browser: drops the session's
  // binding so its next browser call resolves its current host and checkout.
  "browser.unbind": routeOp(
    ["full", "session"],
    onSession((id) => ({ method: "DELETE", url: `/api/sessions/${enc(id)}/browser` })),
  ),
  // Read-only inspect of which browser pane(s) a session is bound to —
  // same target-id shape as sessions.get, no request body beyond sessionId.
  "browser.bindings": routeOp(
    ["full", "session"],
    onSession((id) => ({ method: "GET", url: `/api/sessions/${enc(id)}/browser` })),
  ),
};
