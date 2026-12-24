import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import {
  runAsGitHubCaller,
  setGitHubRequestStatsLogger,
} from "../services/github-request-stats.js";
import { setGitHubBudgetLogger } from "../services/github-budget.js";

// Labels the GitHub requests an HTTP request causes (#4253), and gives the
// request counter somewhere to log. Background sweeps label themselves.
export const githubRequestStatsPlugin = fp(async (app: FastifyInstance) => {
  setGitHubRequestStatsLogger(app.log);
  setGitHubBudgetLogger(app.log);

  // preHandler, not onRequest: the async context set in onRequest is lost
  // while a request body is parsed.
  app.addHook("preHandler", (request, _reply, done) => {
    const webhook = request.routeOptions.url === "/api/webhooks/github";
    runAsGitHubCaller(webhook ? "webhook" : "request", done);
  });

  app.addHook("onClose", async () => {
    setGitHubRequestStatsLogger(undefined);
    setGitHubBudgetLogger(undefined);
  });
});
