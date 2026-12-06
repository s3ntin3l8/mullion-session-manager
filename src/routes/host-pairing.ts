import type { FastifyInstance, FastifyRequest } from "fastify";
import type { HostPairingCreated, HostPairingSummary } from "../shared/types.js";
import { MACHINE_FINGERPRINT_RE } from "../services/machine-fingerprint.js";
import {
  issueHostPairingCode,
  listHostPairings,
  pairingRedeemWouldProceed,
  redeemHostPairingCode,
  revokeHostPairing,
} from "../services/host-pairing.js";
import {
  extractAutomationBearer,
  findLiveAutomationTokenByBearerHeader,
  touchAutomationTokenLastUsed,
} from "../services/automation-tokens.js";
import { isAuthEnabled, isRequestAuthenticated } from "../services/auth.js";
import { isIpAllowed } from "../services/cidr.js";
import { requestScheme } from "../services/request-scheme.js";
import { getRawRemoteAddress } from "../services/raw-remote-address.js";
import { createFailureRateLimiter } from "../services/failure-rate-limiter.js";
import {
  buildPairingLink,
  normalizePairingOrigin,
  PAIRING_CODE_PATTERN,
} from "../shared/pairing-link.js";
import {
  getHostRow,
  LOCAL_HOST_ID,
  recordHostIdentityEvent,
  type HostRegistration,
} from "../services/host-registry.js";
import { onHostCredentialsChanged } from "./hosts.js";
import { refreshHostProtocolSoon } from "../services/host-agents.js";
import { closeAgentChannel } from "./agent-channel.js";
import { AgentChannelCloseCode } from "../shared/agent-channel.js";

// Issue #2449 — one-time execution-host pairing. The dashboard half
// (POST/GET/DELETE /api/host-pairings) sits behind normal auth; the redeem
// half (POST /api/internal/pair) is public, authenticated by the code itself.
// The wire contract is documented in docs/multi-host.md.

// The authenticated issue route has its own bucket (the per-route config makes
// it a separate counter from the redeem route and the app-wide default).
const ISSUE_RATE_LIMIT = { max: 20, timeWindow: "1 minute" };
// The unauthenticated redeem counts FAILED attempts only (401/400): a success
// consumes a one-time code and unrelated traffic is not counted, so neither can
// exhaust it. Keyed on the raw peer, which behind a reverse proxy is the proxy
// (docs/auth.md, "Current limitations"), so the bucket is shared; a request that
// carries a live code (or a same-request retry) therefore bypasses the block, so
// other clients' junk cannot deny a legitimate pairing.
const REDEEM_FAILURE_LIMIT = { max: 20, windowMs: 60_000 };

interface CreateBody {
  label?: string;
  hostId?: string;
}

interface RedeemBody {
  code: string;
  requestId: string;
  hostname: string;
  name?: string;
  platform?: string;
  machineFingerprint?: string;
  capabilities?: unknown;
}

const createSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      label: { type: "string", maxLength: 80 },
      hostId: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
};

const redeemSchema = {
  body: {
    type: "object",
    required: ["code", "requestId", "hostname"],
    additionalProperties: false,
    properties: {
      code: { type: "string", minLength: 1, maxLength: 256 },
      // The Helper's per-attempt id, persisted before the first call so a
      // retry after a lost response lands on the same host.
      requestId: { type: "string", minLength: 8, maxLength: 128 },
      hostname: { type: "string", minLength: 1, maxLength: 255 },
      name: { type: "string", maxLength: 120 },
      // Issue #3619 — still declared so an agent that sends an address keeps
      // pairing; the value is ignored (a host stores no address).
      baseUrl: { type: "string" },
      platform: { type: "string", maxLength: 64 },
      // Issue #3181 — sha256 hex of the machine's OS id; a hint, never an identity.
      machineFingerprint: { type: "string", pattern: MACHINE_FINGERPRINT_RE.source },
      capabilities: {
        type: "array",
        maxItems: 64,
        items: { type: "string", maxLength: 64 },
      },
    },
  },
};

function respond(result: HostRegistration) {
  return {
    host_id: result.hostId,
    session_id: result.sessionId,
    expires_at: result.expiresAt.toISOString(),
    machine_credential: result.machineCredential,
  };
}

export async function hostPairingRoute(app: FastifyInstance) {
  const redeemFailures = createFailureRateLimiter(REDEEM_FAILURE_LIMIT);
  // Requests whose code matched a live pairing; they never count as failures.
  const matchedRedeems = new WeakSet<object>();

  app.post<{ Body: CreateBody }>(
    "/api/host-pairings",
    {
      schema: createSchema,
      config: {
        rateLimit: {
          ...ISSUE_RATE_LIMIT,
          // Issue #3440 — key per automation token id so one token's flood
          // never blocks another token (e.g. from the same controller IP).
          keyGenerator: (request: FastifyRequest) => {
            const matched = findLiveAutomationTokenByBearerHeader(
              app,
              request.headers.authorization,
            );
            if (matched) return `automation-token:${matched.id}`;
            return request.ip;
          },
        },
      },
    },
    async (request, reply) => {
      const automationToken = findLiveAutomationTokenByBearerHeader(
        app,
        request.headers.authorization,
      );
      if (automationToken) {
        if (
          automationToken.allowedCidrs &&
          !isIpAllowed(getRawRemoteAddress(request), automationToken.allowedCidrs)
        ) {
          return reply.unauthorized("automation token not allowed from this address");
        }
      } else {
        if (isAuthEnabled(app.config) && !isRequestAuthenticated(request.headers, app.config)) {
          return reply.unauthorized("authentication required");
        }
        if (extractAutomationBearer(request.headers.authorization) !== null) {
          return reply.unauthorized("invalid automation token");
        }
      }

      const hostId = request.body?.hostId;
      if (automationToken) {
        const requiredScope = hostId !== undefined ? "repair" : "enroll";
        if (!automationToken.scopes.includes(requiredScope)) {
          return reply.forbidden(`automation token lacks ${requiredScope} scope`);
        }
      }

      if (hostId !== undefined) {
        if (hostId === LOCAL_HOST_ID) return reply.badRequest("cannot re-pair the local host");
        if (!getHostRow(app, hostId)) return reply.notFound("host not found");
      }
      const pairing = issueHostPairingCode(app, {
        label: request.body?.label,
        hostId,
        mintedByTokenId: automationToken?.id ?? null,
        requireApproval: automationToken?.requireApproval ?? false,
      });
      if (automationToken) {
        touchAutomationTokenLastUsed(app, automationToken.id);
        recordHostIdentityEvent(
          app,
          hostId ?? null,
          "code_minted",
          getRawRemoteAddress(request) || null,
          automationToken.label,
        );
      }
      // MULLION_PUBLIC_URL (validated at boot) wins: behind a proxy the Host
      // header and scheme may not be what a Helper can reach.
      const url =
        (app.config.MULLION_PUBLIC_URL && normalizePairingOrigin(app.config.MULLION_PUBLIC_URL)) ||
        `${requestScheme(request)}://${request.headers.host}`;
      const created: HostPairingCreated = {
        id: pairing.id,
        // The link and code are shown to the operator once; they are never
        // logged and never stored in plaintext.
        pairing_link: buildPairingLink({ url, code: pairing.code }),
        url,
        code: pairing.code,
        expires_at: pairing.expiresAt.toISOString(),
      };
      return created;
    },
  );

  app.get("/api/host-pairings", async () =>
    listHostPairings(app).map((p): HostPairingSummary => ({
      id: p.id,
      label: p.label,
      state: p.state,
      expires_at: p.expiresAt.toISOString(),
      created_at: p.createdAt.toISOString(),
      host_id: p.hostId,
      minted_by_token_id: p.mintedByTokenId,
    })),
  );

  app.delete<{ Params: { id: string } }>("/api/host-pairings/:id", async (request, reply) => {
    if (!revokeHostPairing(app, request.params.id)) return reply.notFound();
    reply.code(204);
  });

  app.post<{ Body: RedeemBody }>(
    "/api/internal/pair",
    {
      schema: redeemSchema,
      // Replaces the plugin's every-request counter with the failure-only one.
      config: { rateLimit: false },
      preValidation: async (request, reply) => {
        if (!redeemFailures.isBlocked(request.ip)) return;
        // Blocked address: the body is parsed but not yet validated, so check
        // its shape, then do the hash lookup. Only non-matching requests get 429.
        const body = request.body as Partial<RedeemBody> | null | undefined;
        if (
          typeof body?.code === "string" &&
          typeof body.requestId === "string" &&
          PAIRING_CODE_PATTERN.test(body.code) &&
          pairingRedeemWouldProceed(app, body.code, body.requestId)
        ) {
          matchedRedeems.add(request);
          return;
        }
        reply.header("retry-after", String(redeemFailures.retryAfterSeconds(request.ip)));
        return reply.tooManyRequests("too many failed pairing attempts");
      },
      onResponse: async (request, reply) => {
        if (matchedRedeems.has(request)) return;
        if (reply.statusCode === 400 || reply.statusCode === 401) {
          redeemFailures.recordFailure(request.ip);
        }
      },
    },
    async (request, reply) => {
      const { code, requestId, hostname, name, platform, machineFingerprint, capabilities } =
        request.body;
      // A malformed code can never match; reject before touching the table.
      if (!PAIRING_CODE_PATTERN.test(code)) return reply.unauthorized("invalid pairing code");
      const result = redeemHostPairingCode(
        app,
        code,
        {
          requestId,
          hostname,
          name,
          platform,
          machineFingerprint,
          capabilities,
        },
        getRawRemoteAddress(request) || null,
      );
      // Uniform answer for unknown, expired, revoked and replayed codes.
      if (!result) return reply.unauthorized("invalid pairing code");
      // Disconnect any displaced agent holding an open channel for this host
      // immediately rather than waiting for the periodic credential recheck.
      closeAgentChannel(app, result.hostId, AgentChannelCloseCode.Expired);
      onHostCredentialsChanged(app, result.hostId);
      refreshHostProtocolSoon(app, result.hostId);
      return respond(result);
    },
  );
}
