import type { FastifyInstance } from "fastify";
import { githubRequestStats } from "../services/github-request-stats.js";

// Read by an operator with `curl` (docs/github-integration.md). Behind the
// same auth gate as every other /api/* route.
export async function githubRequestStatsRoute(app: FastifyInstance): Promise<void> {
  app.get("/api/github/request-stats", async () => githubRequestStats());
}
