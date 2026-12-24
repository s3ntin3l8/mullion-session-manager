import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { refreshUsageForEvent } from "../services/task-usage.js";

// Issue #4176 — reads a task session's token usage when its turn ends or it
// exits. Primary only (the agent role has no DB); a remote session's events
// arrive through the remote event subscriber (event-store.ts). Not a
// remoteEventBus listener: that bus counts listeners to mean live demand.
export const taskUsagePlugin = fp(async (app: FastifyInstance) => {
  if (app.config.MULLION_ROLE !== "primary") return;
  const unsubscribe = app.pty.onEvent((event) => refreshUsageForEvent(app, event));
  app.addHook("onClose", () => unsubscribe());
});
