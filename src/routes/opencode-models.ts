import type { FastifyInstance } from "fastify";
import { CLI_MODEL_LISTERS } from "../services/spawn-models.js";
import { gateOperation } from "../services/host-agents.js";
import { listHosts } from "../services/host-registry.js";
import { getRemoteHostClient } from "../services/remote-host-client.js";
import { LOCAL_HOST_ID } from "../shared/constants.js";
import type { ModelList } from "../shared/api-types/agents.js";

// A demo renders where no agent CLI is installed: codex on this machine, then on
// any other host, so Settings shows a model that only one host offers.
const DEMO_CODEX = [["gpt-6-astra", "gpt-6-sol"], ["gpt-6-sol"]];

export async function opencodeModelsRoute(app: FastifyInstance) {
  // The last answer of each host and CLI, kept while the host is offline or
  // too old to answer.
  const lastGood = new Map<string, string[]>();

  async function hostModels(
    hostId: string,
    { agent, list }: (typeof CLI_MODEL_LISTERS)[number],
  ): Promise<string[]> {
    const local = hostId === LOCAL_HOST_ID;
    if (app.config.MULLION_DEMO && agent === "codex") return DEMO_CODEX[local ? 0 : 1];
    const key = `${hostId} ${agent}`;
    const cached = lastGood.get(key) ?? [];
    try {
      if (!local) {
        if (app.hostHeartbeatTracker?.getHealth(hostId).status === "offline") return cached;
        if (!(await gateOperation(app, hostId, "model-lists")).ok) return cached;
      }
      const answer = local
        ? await list()
        : await getRemoteHostClient(app, hostId).config.models(agent);
      // An agent's answer is only cast to a list, not checked.
      const models = Array.isArray(answer) ? answer : cached;
      lastGood.set(key, models);
      return models;
    } catch (err) {
      app.log.debug({ err, hostId, agent }, "model list not read");
      return cached;
    }
  }

  // GET /api/models/:cli[?host=] — one CLI's models, each with the hosts that
  // offer it. Without `host`, every registered host is merged.
  app.get<{ Params: { cli: string }; Querystring: { host?: string } }>(
    "/api/models/:cli",
    async (request, reply) => {
      const lister = CLI_MODEL_LISTERS.find(({ agent }) => agent === request.params.cli);
      if (!lister) return reply.notFound("unknown CLI");
      const { host } = request.query;
      const wanted = listHosts(app).filter((row) => host === undefined || row.id === host);
      if (wanted.length === 0) return reply.notFound("unknown host");
      // This machine first, so the merged list keeps its order.
      wanted.sort((a, b) => Number(b.id === LOCAL_HOST_ID) - Number(a.id === LOCAL_HOST_ID));
      const lists = await Promise.all(
        wanted.map(async ({ id, name }) => ({ id, name, models: await hostModels(id, lister) })),
      );
      // A host with no list (CLI missing, never answered) says nothing about a model.
      const offering = lists.filter((entry) => entry.models.length > 0);
      const byModel = new Map<string, string[]>();
      for (const { id, models } of offering) {
        for (const model of models) byModel.set(model, [...(byModel.get(model) ?? []), id]);
      }
      return {
        hosts: offering.map(({ id, name }) => ({ id, name })),
        models: Array.from(byModel, ([id, hosts]) => ({ id, hosts })),
      } satisfies ModelList;
    },
  );
}
