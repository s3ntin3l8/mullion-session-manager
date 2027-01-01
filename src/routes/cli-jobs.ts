import type { FastifyInstance } from "fastify";
import { managedCli } from "../shared/agent-clis.js";
import { cliJobStatuses, startCliJob } from "../services/cli-jobs.js";
import { gateOperation } from "../services/host-agents.js";
import { LOCAL_HOST_ID, getHostRow } from "../services/host-registry.js";
import { pendingHostReply } from "./hosts.js";
import { CHANGE_PARAMS, type ChangeParams } from "./internal-cli-change.js";

export async function cliJobsRoute(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/hosts/:id/agents/jobs", async (request, reply) => {
    const { id } = request.params;
    if (!getHostRow(app, id)) return reply.notFound();
    return cliJobStatuses(app, id);
  });

  // Answers at once: the job's state is read with the route above.
  app.post<{ Params: ChangeParams & { id: string } }>(
    "/api/hosts/:id/agents/:cli/:action",
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: "1 minute",
          keyGenerator: (request) => `${request.ip} ${(request.params as { id: string }).id}`,
        },
      },
      schema: {
        params: { type: "object", properties: { id: { type: "string" }, ...CHANGE_PARAMS } },
      },
    },
    async (request, reply) => {
      const { id, action } = request.params;
      const cli = managedCli(request.params.cli)!;
      const host = getHostRow(app, id);
      if (!host) return reply.notFound();
      if (id !== LOCAL_HOST_ID) {
        const pending = pendingHostReply(app, id, reply);
        if (pending) return pending;
        const gate = await gateOperation(app, id, "agent-change");
        if (!gate.ok) {
          const message = gate.message.replace(id, () => host.name);
          return reply.code(gate.code === "unreachable" ? 503 : 501).send({ ...gate, message });
        }
      }
      const started = startCliJob(app, id, cli, action);
      if ("blocked" in started) return reply.conflict(started.blocked);
      return reply.code(202).send(started.job);
    },
  );
}
