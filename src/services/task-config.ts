import type { FastifyInstance } from "fastify";
import { getStoredSettings } from "./settings.js";
import type { ResolvedTaskMasterConfig } from "../shared/types.js";
export type { ResolvedTaskMasterConfig } from "../shared/types.js";

// The one place Task Master's settings are read. The issue label and the poll
// interval are not part of it: they stay MULLION_TASK_* variables.
//
// Read from the DB on every call, so a settings PATCH takes effect on the very
// next one (sweep, claim, reconcile tick). Callers on a hot loop should call
// this once per tick and thread the result down.
export function resolveTaskMasterConfig(app: FastifyInstance): ResolvedTaskMasterConfig {
  const { taskMaster } = getStoredSettings(app.db);
  return {
    ...taskMaster,
    enabled: taskMaster.enabled === "on",
    skipPermissions: taskMaster.skipPermissions === "on",
  };
}
