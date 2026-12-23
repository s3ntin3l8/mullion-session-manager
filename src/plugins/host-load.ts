import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { startHostLoadSampling } from "../services/host-load.js";

// Registered for BOTH roles: the primary measures itself and an agent reports
// to the primary. Starts a timer on Windows only — see services/host-load.ts.
export const hostLoadPlugin = fp(async (app: FastifyInstance) => {
  const stop = startHostLoadSampling();
  app.addHook("onClose", () => {
    stop();
  });
});
