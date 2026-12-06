import type { FastifyInstance } from "fastify";
import {
  AdoptNotAllowedError,
  UnknownHostError,
  adoptHost,
  findPossibleDuplicateMatches,
} from "../services/host-registry.js";
import { closeAgentChannel } from "./agent-channel.js";
import { AgentChannelCloseCode } from "../shared/agent-channel.js";

// Issue #3181 — the operator confirms that `oldId` is a previous identity of
// `newId` (flagged by findPossibleDuplicateMatches): the old host's project
// mappings move to the new one and the old row is deleted.
export async function hostAdoptionRoute(app: FastifyInstance) {
  app.post<{ Params: { newId: string; oldId: string } }>(
    "/api/hosts/:newId/adopt/:oldId",
    async (request, reply) => {
      const { newId, oldId } = request.params;
      const matches = findPossibleDuplicateMatches(
        app,
        (id) => app.hostHeartbeatTracker?.getHealth(id).status ?? "pending",
      );
      let result;
      try {
        result = adoptHost(app, newId, oldId, matches);
      } catch (err) {
        if (err instanceof UnknownHostError) return reply.notFound();
        if (err instanceof AdoptNotAllowedError) return reply.conflict(err.message);
        throw err;
      }
      closeAgentChannel(app, oldId, AgentChannelCloseCode.Revoked);
      app.reconfigureRemoteEventSubscriptions();
      app.reconfigureSshAgentFanout();
      app.reconfigureControlRelayFanout();
      return result;
    },
  );
}
