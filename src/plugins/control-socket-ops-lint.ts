/**
 * `issues.lint` (issue #4169) — session scope is allowed: it reads nothing and
 * changes nothing, it only judges the text it is given.
 */
import { json, routeOp, unscoped, type OpSpec } from "./control-socket-core.js";

export const lintOps: Record<string, OpSpec> = {
  // `unscoped`: there is no target row to pin to.
  "issues.lint": routeOp(
    ["full", "session"],
    unscoped(({ body }) => ({
      method: "POST",
      url: "/api/issues/lint",
      payload: json({
        title: body?.title,
        body: body?.body,
        labels: body?.labels,
        sceneNames: body?.sceneNames,
      }),
    })),
  ),
};
