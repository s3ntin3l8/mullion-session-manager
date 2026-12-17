/**
 * `models.list` — the models a caller can pass to spawn_child_session
 * (issue #3977). Session scope is allowed: it is read-only and describes the
 * primary host.
 */
import type { OpSpec } from "./control-socket-core.js";
import { listSpawnModels } from "../services/spawn-models.js";

export const modelOps: Record<string, OpSpec> = {
  "models.list": {
    scopes: ["full", "session"],
    handler: async ({ body, reply }) => {
      const agent =
        typeof body?.agent === "string" && body.agent.length > 0 ? body.agent : undefined;
      reply({ ok: true, status: 200, result: await listSpawnModels(agent) });
    },
  },
};
