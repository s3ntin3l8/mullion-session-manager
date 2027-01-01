import type { FastifyInstance } from "fastify";
import { MANAGED_CLIS, managedCli } from "../shared/agent-clis.js";
import type { CliAction } from "../shared/types.js";
import { changeCli } from "../services/cli-change.js";
import { cliJobStatuses, startCliJob } from "../services/cli-jobs.js";
import { gateOperation } from "../services/host-agents.js";
import { LOCAL_HOST_ID, getHostRow } from "../services/host-registry.js";
import { AGENTS_REFRESH_RATE_LIMIT } from "./internal-rate-limits.js";

interface ChangeParams {
  cli: string;
  action: CliAction;
}

// The two ids are all a caller chooses. A request body is never read.
const CHANGE_PARAMS = {
  cli: { type: "string", enum: MANAGED_CLIS.map((cli) => cli.bin) },
  action: { type: "string", enum: ["install", "update"] },
};

/** Issue #4994 — the agent's half, behind the internal API's credential. */
export function registerCliChangeRoute(app: FastifyInstance): void {
  app.post<{ Params: ChangeParams }>(
    "/internal/agents/:cli/:action",
    {
      ...AGENTS_REFRESH_RATE_LIMIT,
      schema: { params: { type: "object", properties: CHANGE_PARAMS } },
    },
    async (request) => changeCli(managedCli(request.params.cli)!, request.params.action),
  );
}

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
