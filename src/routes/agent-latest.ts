import type { FastifyInstance } from "fastify";
import { refreshLatestCliVersions } from "../services/cli-latest-versions.js";

export async function agentLatestRoute(app: FastifyInstance) {
  app.post(
    "/api/agents/latest/refresh",
    { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } },
    async () => ({
      latestCliVersions: await refreshLatestCliVersions(app.config.MULLION_DEMO),
    }),
  );
}
