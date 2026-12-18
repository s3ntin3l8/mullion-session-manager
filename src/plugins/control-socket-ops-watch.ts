/**
 * `sessions.watch_pr` — a session turns the pull-request watch on or off for ITSELF
 * (#3982). Session scope only, and `onSession` pins the target to the connection's own
 * session, so there is no way to name another one or a child. It rides the same
 * `PATCH /api/sessions/:id` the dashboard uses.
 */
import { bad, routeOp, type OpSpec } from "./control-socket-core.js";
import { onSession } from "./control-socket-ops-support.js";

export const watchOps: Record<string, OpSpec> = {
  "sessions.watch_pr": routeOp(
    ["session"],
    onSession((id, { body }) =>
      typeof body?.enabled !== "boolean"
        ? bad(400, "'enabled' (true or false) is required")
        : {
            method: "PATCH",
            url: `/api/sessions/${encodeURIComponent(id)}`,
            payload: JSON.stringify({ watchPr: body.enabled }),
          },
    ),
  ),
};
