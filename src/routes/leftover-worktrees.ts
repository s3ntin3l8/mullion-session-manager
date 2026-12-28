// #4682 — Settings → Storage: folders left in `.mullion-worktrees/` on any host.
import type { FastifyInstance } from "fastify";
import {
  listUnownedLeftovers,
  removeUnownedLeftover,
} from "../services/leftover-worktree-inventory.js";

export async function leftoverWorktreesRoute(app: FastifyInstance) {
  app.get("/api/storage/leftover-worktrees", async () => ({
    checkouts: await listUnownedLeftovers(app),
  }));

  app.post<{ Body: { projectId: number; hostId: string; name: string; force?: boolean } }>(
    "/api/storage/leftover-worktrees/remove",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          required: ["projectId", "hostId", "name"],
          additionalProperties: false,
          properties: {
            projectId: { type: "integer", minimum: 1 },
            hostId: { type: "string", minLength: 1, maxLength: 128 },
            name: { type: "string", minLength: 1, maxLength: 255 },
            force: { type: "boolean" },
          },
        },
      },
    },
    async (request, reply) => {
      const result = await removeUnownedLeftover(app, {
        ...request.body,
        force: request.body.force === true,
      });
      return result ?? reply.notFound("Project not found on that host");
    },
  );
}
