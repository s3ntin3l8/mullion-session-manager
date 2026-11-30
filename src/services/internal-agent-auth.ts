import type { FastifyInstance, FastifyRequest } from "fastify";
import { timingSafeTokenMatch } from "./crypto-utils.js";
import { AGENT_CHANNEL_AUTH_HEADER } from "./agent-channel-tunnel.js";

/**
 * Whether `request` presents the process-local token a request replayed from
 * the outbound agent channel carries (issue #2451) — the only credential an
 * agent's `/internal/*` API accepts (issue #3618). The channel itself was
 * authenticated by the machine credential, so the replay presents no bearer;
 * the token is minted per process and only ever set by the in-process replay
 * (services/agent-channel-tunnel.ts).
 */
export function matchesChannelReplayToken(app: FastifyInstance, request: FastifyRequest): boolean {
  const channelAuth = request.headers[AGENT_CHANNEL_AUTH_HEADER];
  const channelToken = app.agentChannelRequestToken ?? "";
  return (
    typeof channelAuth === "string" &&
    channelToken.length >= 32 &&
    // Issue #1059 — fixed-length per-process token; the length side channel
    // timingSafeTokenMatch leaves is fine here (see crypto-utils.ts).
    timingSafeTokenMatch(channelAuth, channelToken)
  );
}
