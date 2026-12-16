/**
 * Connection probes and host-level operator ops from the control-socket `OPS`
 * table (move-only slice, issue #3889).
 */
import type { OpSpec } from "./control-socket-core.js";
import { routeOp } from "./control-socket-core.js";

export const hostOps: Record<string, OpSpec> = {
  ping: {
    scopes: ["full", "session"],
    handler: ({ reply }) => {
      reply({ ok: true, status: 200, result: { pong: true } });
    },
  },
  // Which scope this connection authenticated at ("full" for the operator's
  // token or an auth-disabled install, "session" for a session's hook token
  // or a relayed connection). The MCP server asks once so it confirms a
  // full-scope-only destructive tool with the human only where the op could
  // actually run (src/mcp/confirm.mjs); at session scope it lets the op 403.
  "connection.info": {
    scopes: ["full", "session"],
    handler: ({ conn, reply }) => {
      reply({ ok: true, status: 200, result: { scope: conn.scope } });
    },
  },
  // Full scope only, matching the plan's allowlist — the set of installed
  // agent CLIs on the host is operator-facing config, not something an
  // in-session agent needs to query about itself.
  "agents.list": routeOp(["full"], () => ({ method: "GET", url: "/api/agents" })),
  // Full scope only — issue #944, same posture as agents.list: bundle-sync
  // status is operator-facing host config, not something an in-session
  // agent needs to introspect about itself.
  "bundle.status": routeOp(["full"], () => ({ method: "GET", url: "/api/bundle-sync/status" })),
  "bundle.resync": routeOp(["full"], () => ({
    method: "POST",
    url: "/api/bundle-sync/resync",
    payload: "{}",
  })),
  // Issue #945 — full scope only, same reasoning: removing Mullion's own
  // integration from the host is an operator action, never something an
  // in-session agent should be able to trigger against its own host.
  "bundle.remove": routeOp(["full"], () => ({
    method: "POST",
    url: "/api/bundle-sync/remove",
    payload: "{}",
  })),
};
