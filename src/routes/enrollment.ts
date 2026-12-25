import type { FastifyInstance } from "fastify";
import {
  clearHostSession,
  recordHostSelfReport,
  renewMachineCredential,
  rotateSession,
  verifyHostSession,
  type HostRegistration,
  type RegisterAgentInput,
} from "../services/host-registry.js";
import { refreshHostProtocolSoon } from "../services/host-agents.js";
import { MACHINE_FINGERPRINT_RE } from "../services/machine-fingerprint.js";
import { followCredentialRenewal } from "./agent-channel.js";

// Issue #245 / roadmap 7.1 — the primary-side half of agent-initiated
// registration — plus, below, issue #248 / roadmap 7.3's graceful
// deregistration. Primary-only (registered from src/app.ts's primary branch
// only — an agent has no `hosts` table to register other agents into).
//
// One route, two very different things it can mean, disambiguated by
// whether `hostId` is present:
//   - No hostId: a fresh registration. Neither bootstrap credential is
//     accepted any more: fleet-secret enrollment (MULLION_ENROLLMENT_SECRET)
//     was removed in #3535 and the per-host token claim in #3617, so such a
//     request is refused with a pointer to pairing (POST /api/internal/pair).
//   - hostId present: a renewal, by machine credential (#2568) or, with
//     `token`, by the agent's CURRENT session id.
//
// Issue #3619 — an agent no longer advertises an address the primary keeps:
// a `baseUrl` it still sends is accepted and ignored.

interface RegisterBody {
  // Absent only when `machineCredential` is presented instead (issue #2568).
  token?: string;
  hostId?: string;
  // Issue #2568 — the agent's persisted machine credential; with `hostId` it
  // re-registers the agent by identity, not by bootstrap token.
  machineCredential?: string;
  // Issue #2568 — the agent persists an identity and wants a credential
  // issued on this (first) registration.
  wantsMachineCredential?: boolean;
  hostname: string;
  name?: string;
  capabilities?: unknown;
  // Issue #1721 / roadmap 8.7 — the agent's own platform ("darwin" |
  // "linux" | …), free-form and informational. Optional: an agent build
  // that predates the field does not send it, and the column stays null.
  platform?: string;
  // Issue #3181 — sha256 hex of the machine's OS id; a hint, never an identity.
  machineFingerprint?: string;
}

const registerSchema = {
  body: {
    type: "object",
    required: ["hostname"],
    additionalProperties: false,
    properties: {
      token: { type: "string", minLength: 1 },
      hostId: { type: "string", minLength: 1 },
      machineCredential: { type: "string", minLength: 1 },
      wantsMachineCredential: { type: "boolean" },
      // Issue #3619 — declared so an agent that still sends an address keeps
      // registering; the value is ignored (a host stores no address).
      baseUrl: { type: "string" },
      hostname: { type: "string", minLength: 1 },
      name: { type: "string" },
      capabilities: {},
      // Issue #1721 — DECLARED, because the schema below is
      // `additionalProperties: false` and Fastify's `removeAdditional`
      // strips an undeclared key before the handler ever sees it. That is
      // the same version-skew mechanism the taskId/initialPromptApplied
      // fields rely on — except here the field is additive, so an OLD
      // primary (which strips it) and a NEW agent (which sends it) simply
      // mean "no platform recorded", never a failed registration.
      platform: { type: "string" },
      machineFingerprint: { type: "string", pattern: MACHINE_FINGERPRINT_RE.source },
    },
  },
};

// Issue #3617 — the answer to a fresh registration that presents a per-host
// token. Exported so the route's tests assert the exact wording.
export const PER_HOST_TOKEN_REFUSED =
  "per-host tokens are no longer accepted: pair this host from Settings → Hosts " +
  "(Add host, or Re-pair for an existing host)";

// A shared-secret check endpoint — much tighter than internal.ts's
// INTERNAL_RATE_LIMIT (1000/min), same posture as routes/auth.ts's own
// LOGIN_RATE_LIMIT for the identical reason (CodeQL's
// js/missing-rate-limiting query, and because this is exactly the kind of
// endpoint worth bounding regardless).
const REGISTER_RATE_LIMIT = { max: 20, timeWindow: "1 minute" };

interface DeregisterBody {
  hostId: string;
  sessionId: string;
}

const deregisterSchema = {
  body: {
    type: "object",
    required: ["hostId", "sessionId"],
    additionalProperties: false,
    properties: {
      hostId: { type: "string", minLength: 1 },
      sessionId: { type: "string", minLength: 1 },
    },
  },
};

// Same rate-limit posture as REGISTER_RATE_LIMIT, same reasoning.
const DEREGISTER_RATE_LIMIT = { max: 20, timeWindow: "1 minute" };

function respond(result: HostRegistration) {
  return {
    host_id: result.hostId,
    session_id: result.sessionId,
    expires_at: result.expiresAt.toISOString(),
    // Issue #2568 — omitted (not null) when none was issued, so a legacy
    // agent's response is byte-for-byte what it was.
    ...(result.machineCredential ? { machine_credential: result.machineCredential } : {}),
  };
}

export async function enrollmentRoute(app: FastifyInstance) {
  app.post<{ Body: RegisterBody }>(
    "/api/internal/register",
    { schema: registerSchema, config: { rateLimit: REGISTER_RATE_LIMIT } },
    async (request, reply) => {
      const {
        token,
        hostId,
        machineCredential,
        wantsMachineCredential,
        hostname,
        name,
        capabilities,
        platform,
        machineFingerprint,
      } = request.body;

      // Fresh registration with a bootstrap token (no hostId, no machine
      // credential). The per-host token claim was removed (#3617) after
      // fleet-secret enrollment (#3535): pairing is the only way a host gets a
      // credential, so the request is refused before anything else is checked
      // — every shape of it gets the same pairing message — and nothing about
      // any host row is read or changed.
      if (token && !hostId && !machineCredential) {
        return reply.unauthorized(PER_HOST_TOKEN_REFUSED);
      }

      const input: RegisterAgentInput = {
        hostname,
        name,
        capabilities,
        platform,
        machineFingerprint,
        wantsMachineCredential,
      };

      // Issue #2568 — re-registration by persistent identity. Matched by host
      // id; a revoked, expired or unknown credential is a
      // plain 401 and the agent is expected NOT to retry with its bootstrap
      // token (the operator clears its state file to re-enroll).
      if (machineCredential) {
        if (!hostId) return reply.badRequest("machineCredential requires hostId");
        const renewed = renewMachineCredential(app, hostId, machineCredential, input);
        if (!renewed) return reply.unauthorized("machine credential rejected");
        // A renewal by identity always returns a credential.
        followCredentialRenewal(app, hostId, machineCredential, renewed.machineCredential!);
        app.reconfigureRemoteEventSubscriptions({ forceReconnect: [renewed.hostId] });
        app.reconfigureSshAgentFanout();
        app.reconfigureControlRelayFanout();
        return respond(renewed);
      }
      // A token reaches here only with a hostId (a fresh registration with one
      // was refused above), so it is a session renewal.
      if (!token || !hostId) return reply.badRequest("token or machineCredential is required");

      // Issue #213 cross-host capture: every path below issues a fresh
      // session credential (host-registry.ts's issueSession), which
      // remote-host-client.ts's client cache will pick up on its own on
      // this host's NEXT reconnect attempt regardless — but forcing that
      // reconnect right now, rather than waiting on whatever's left of the
      // old session's backoff/TTL, means the events subscription starts
      // using the fresh credential immediately instead of leaving a window
      // where it's needlessly still running on the old one.
      const renewed = rotateSession(app, hostId, token);
      if (!renewed) return reply.unauthorized("session renewal rejected");
      // Issue #1721 — the renewal path re-presents the agent's own
      // self-report, so the platform is refreshed here too (it used to
      // ignore the body entirely, so a host could never update it after
      // its first enrollment). Written separately from the credential
      // rotation: the self-report is informational state, the session is
      // the credential, and neither depends on the other.
      recordHostSelfReport(app, renewed.hostId, { platform });
      app.reconfigureRemoteEventSubscriptions({ forceReconnect: [renewed.hostId] });
      refreshHostProtocolSoon(app, renewed.hostId);
      // Issue #820 — no forceReconnect equivalent yet (see hosts.ts's
      // PATCH handler for the same documented gap): an already-open
      // ssh-agent-fanout connection for this host keeps its old
      // credential until it errors out on its own. Still correct to
      // call — a no-op unless this host's fan-out connection isn't open
      // yet, in which case this is what opens it.
      app.reconfigureSshAgentFanout();
      app.reconfigureControlRelayFanout();
      return respond(renewed);
    },
  );

  // Issue #248 / roadmap 7.3 — graceful deregistration. Called by an
  // agent's own onClose hook (agent-enrollment.ts) as it shuts down, so the
  // Settings host list reflects "offline" within this request's own
  // round-trip instead of waiting on host-heartbeat.ts's 3-missed-ping
  // window. Authenticated by the caller's own current session credential —
  // never a bootstrap token — via the same read-only check rotateSession
  // uses (verifyHostSession), just without minting a new session (the whole
  // point of this call is "I'm going away," not "give me a fresh
  // credential"). A manually-registered, static-Bearer-only agent has no
  // session and therefore never calls this at all (agent-enrollment.ts's
  // plugin body is a no-op without MULLION_PRIMARY_URL + a stored
  // agent-identity.json) — it degrades to heartbeat-only detection with no
  // error, per #248's own verification requirement.
  //
  // Deliberately status-only: this marks the host offline immediately but
  // does NOT cascade-terminate its live sessions the way
  // DELETE /api/hosts/:id?cascade=true does. Every dtach session an agent
  // hosts is bootstrapped into its own systemd-run scope specifically so it
  // survives an agent process restart (see mullion-agent.service's own doc
  // comment, and AGENTS.md's "non-obvious session model" invariant) — and this endpoint fires
  // on *every* graceful SIGTERM an agent receives, including a routine
  // `systemctl --user restart` during a redeploy, not just a permanent
  // decommission. Cascade-killing live sessions on every restart would
  // defeat the exact guarantee that native (non-container) architecture
  // exists for. An admin who actually wants a host's sessions terminated —
  // real decommissioning, not a restart — already has that path.
  //
  // The session credential itself IS revoked here (Hermes review, PR #530),
  // though: clearHostSession() is free — a self-registered agent holds a
  // machine identity and re-establishes a brand-new session from it on its
  // very next boot, so nothing depends on the outgoing one staying valid,
  // and leaving it live would mean a session
  // that just said "I'm going away" stays a usable inbound credential for
  // up to its full 24h TTL. This is credential hygiene, not session
  // termination — it revokes the agent's ability to authenticate, not any
  // dtach process it's currently running.
  app.post<{ Body: DeregisterBody }>(
    "/api/internal/deregister",
    { schema: deregisterSchema, config: { rateLimit: DEREGISTER_RATE_LIMIT } },
    async (request, reply) => {
      const { hostId, sessionId } = request.body;
      if (!verifyHostSession(app, hostId, sessionId)) {
        return reply.unauthorized("invalid session credential");
      }
      app.hostHeartbeatTracker?.markOffline(hostId);
      clearHostSession(app, hostId);
      reply.code(204);
    },
  );
}
