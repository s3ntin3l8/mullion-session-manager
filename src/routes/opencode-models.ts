import type { FastifyInstance } from "fastify";
import { CLI_MODEL_LISTERS } from "../services/spawn-models.js";

export async function opencodeModelsRoute(app: FastifyInstance) {
  // GET /api/{opencode,agy,codex,mcode,grok}/models. A bare array, matching
  // every other list endpoint in this app. Do NOT wrap it in `{ models }`: the
  // frontend's `request<string[]>` only asserts the type, so the mismatch once
  // crashed ModelsSection's `.map()` silently past `tsc`.
  for (const { agent, list } of CLI_MODEL_LISTERS) {
    app.get(`/api/${agent}/models`, async (_request, reply) => {
      reply.type("application/json");
      return await list();
    });
  }
}
