import type { FastifyInstance } from "fastify";
import { managedCli } from "../shared/agent-clis.js";
import { autoUpdateStates } from "../services/cli-auto-update.js";
import { cliJobStatuses, startCliJob } from "../services/cli-jobs.js";
import { startCliSignIn } from "../services/cli-sign-in.js";
import { gateOperation } from "../services/host-agents.js";
import { LOCAL_HOST_ID, getHostRow } from "../services/host-registry.js";
import { readHostSettings, writeHostSettings } from "../services/host-settings.js";
import { pendingHostReply } from "./hosts.js";
import { CHANGE_PARAMS, type ChangeParams } from "./internal-cli-change.js";

export async function cliJobsRoute(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/hosts/:id/agents/jobs", async (request, reply) => {
    const { id } = request.params;
    if (!getHostRow(app, id)) return reply.notFound();
    const autoState = autoUpdateStates(app, id);
    return Object.fromEntries(
      Object.entries(await cliJobStatuses(app, id)).map(([bin, status]) => [
        bin,
        { ...status, ...autoState(bin) },
      ]),
    );
  });

  // The HTTP API takes a person's credential only: a session's token is for the
  // control socket, whose `hosts.set` calls this route.
  app.put<{ Params: { id: string; cli: string }; Body: { on: boolean } }>(
    "/api/hosts/:id/agents/:cli/auto-update",
    {
      schema: {
        params: { type: "object", properties: { cli: CHANGE_PARAMS.cli } },
        body: { type: "object", required: ["on"], properties: { on: { type: "boolean" } } },
      },
    },
    async (request, reply) => {
      const { id, cli } = request.params;
      if (!getHostRow(app, id)) return reply.notFound();
      const others = (readHostSettings(app, id).autoUpdateClis ?? []).filter((b) => b !== cli);
      writeHostSettings(app, id, {
        autoUpdateClis: request.body.on ? [...others, cli] : others,
      });
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { id: string; cli: string } }>(
    "/api/hosts/:id/agents/:cli/sign-in",
    { schema: { params: { type: "object", properties: { cli: CHANGE_PARAMS.cli } } } },
    async (request, reply) => {
      const { id } = request.params;
      if (!getHostRow(app, id)) return reply.notFound();
      if (id !== LOCAL_HOST_ID) {
        const pending = pendingHostReply(app, id, reply);
        if (pending) return pending;
      }
      const result = await startCliSignIn(app, id, managedCli(request.params.cli)!);
      return "refused" in result ? reply.conflict(result.refused) : result;
    },
  );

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
      const started = await startCliJob(app, id, cli, action);
      if ("blocked" in started) return reply.conflict(started.blocked);
      return reply.code(202).send(started.job);
    },
  );
}
