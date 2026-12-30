import { getCachedAgents } from "../services/agent-detect.js";
import { getStoredSettings } from "../services/settings.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { listLeakedBrowserCloses } from "../services/session-browsers.js";
import { closeAgentChannel } from "./agent-channel.js";
import { isChannelHostBound, unbindChannelHost } from "../services/agent-channel-tunnel.js";
import { AgentChannelCloseCode, type HostChannelStatus } from "../shared/agent-channel.js";
import { HOST_EDITABLE_ROLES, type HostEditableRole } from "../shared/constants.js";
import {
  LOCAL_HOST_ID,
  HostHasProjectsError,
  UnknownHostError,
  acknowledgeHostIdentityReplacements,
  approveHost,
  deleteHost,
  getHostRow,
  isHostApproved,
  listHostIdentityEvents,
  listHosts,
  listPendingEnrollmentPeers,
  listRecentIdentityReplacements,
  findPossibleDuplicateMatches,
  activeSessionHostIds,
  revokeMachineIdentity,
  updateHost,
  listHostProjects,
  listProjectSessions,
  listSessionsPlacedOnHost,
  deleteProjectRows,
} from "../services/host-registry.js";
import { isBackgroundPercent, DEFAULT_BACKGROUND_CPU_PERCENT } from "../shared/background-pool.js";
import { syncBackgroundPool } from "../services/background-pool.js";
import { getRawRemoteAddress } from "../services/raw-remote-address.js";
import { terminateSessionRows } from "../services/session-terminate-rows.js";
import { countStillRunningByHost } from "../services/session-stop-owed.js";
import {
  abortHostUpdateRuns,
  dismissHostUpdateRun,
  getHostUpdateAgentStatus,
  getHostUpdateRun,
  isHostUpdateRunning,
  startHostUpdateRun,
} from "../services/host-update-run.js";
import { getRemoteHostClient, HostRequestError } from "../services/remote-host-client.js";
import { measureHostCapacity } from "../services/host-capacity.js";
import { autoFillHostCwds } from "../services/host-checkout-detect.js";
import { forwardHostRequestError, replyHostUnreachable } from "../services/host-error-reply.js";
import {
  HOST_AWAITING_APPROVAL_MESSAGE,
  hostUnreachableText,
} from "../services/remote-host-errors.js";
import { MAX_PROJECTS_ROOTS } from "../services/agent-projects-roots.js";
import { buildAgentConfig } from "./internal.js";
import { latestCliVersions } from "../services/cli-latest-versions.js";
import { appVersion, reportedVersion } from "./server-info.js";
import {
  protocolStatus,
  refreshLocalAgents,
  gateOperation,
  forceReadHostClis,
  unsupportedOperation,
  summarizeHostClis,
} from "../services/host-agents.js";
import { resolveReleaseByTag, UpdateCheckError } from "../services/update-checker.js";
import type { ReleaseByTagResult } from "../services/update-checker.js";
import type { UpdateStatus } from "../services/update-apply.js";
import { boundedProbe } from "../services/host-heartbeat.js";

interface UpdateHostBody {
  name?: string;
  // Issue #3617 — declared only so it is refused (400) rather than silently
  // stripped by Fastify's removeAdditional: a host's credential comes from
  // pairing, never from an edit.
  token?: unknown;
  // Issue #3619 — a host stores no address. Declared only so the handler can
  // drop it itself: stripped silently, a body carrying nothing else would
  // reach updateHost with nothing to set.
  baseUrl?: unknown;
  // Issue #1725 / roadmap 8.11 — park this host: it takes no new work.
  // A flag, not an action — nothing is terminated.
  drained?: boolean;
  // Issue #2239 — worker | burst. "main" is the primary's, fixed.
  role?: HostEditableRole;
  // Issue #4016 — cap on Task Master workers on this host; null = no limit.
  maxConcurrentTasks?: number | null;
  // Issue #4205 — the host's background share, 10-100; null = the default.
  backgroundCpuPercent?: number | null;
  backgroundMemoryPercent?: number | null;
  backgroundCpuBorrowPercent?: number | null;
}

// Issue #3619 — the answer to a PATCH whose only field is the removed address.
export const HOST_ADDRESS_REMOVED =
  "baseUrl was removed: a host stores no address, it connects over its outbound channel " +
  "(Re-pair it in Settings → Hosts if it cannot connect)";

// The answer to a PATCH left with nothing to set: an unknown field (a typo for
// `drained`, say) is stripped by the schema before the handler sees it.
export const HOST_NOTHING_TO_UPDATE =
  "nothing to update: send name, drained, role, maxConcurrentTasks, " +
  "backgroundCpuPercent, backgroundMemoryPercent or backgroundCpuBorrowPercent";

// Issue #3617 — the answer to a PATCH that still sends a per-host token.
export const PER_HOST_TOKEN_REMOVED =
  "per-host tokens were removed: give the host a credential by pairing it " +
  "(Add host, or Re-pair for an existing host)";

const updateHostSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    minProperties: 1,
    properties: {
      name: { type: "string", minLength: 1 },
      // Issue #3619 — `baseUrl` is gone: a host stores no address. Accepted
      // by the schema so the handler ignores it (an old client's edit still
      // renames) and refuses a body that carries nothing else.
      baseUrl: {},
      // Issue #3617 — accepted by the schema only so the handler can refuse it.
      token: {},
      // Issue #1725 — the drain flag (park the host / un-park it). A new
      // host is never parked: parking is a decision about a host that is
      // already in the fleet.
      drained: { type: "boolean" },
      // Issue #2239 — "main" is deliberately not settable: there is one
      // primary, and it is `local`.
      role: { type: "string", enum: [...HOST_EDITABLE_ROLES] },
      // Issue #4016 — a per-host cap on Task Master workers (>= 1), or null
      // for "no limit". Declared untyped on purpose: Fastify's ajv coerces
      // typed scalars ("2" -> 2, true -> 1), so the handler checks the raw value.
      maxConcurrentTasks: {},
      // Issue #4205 — untyped for the same reason.
      backgroundCpuPercent: {},
      backgroundMemoryPercent: {},
      backgroundCpuBorrowPercent: {},
    },
  },
};

function channelStatus(app: FastifyInstance, hostId: string): HostChannelStatus {
  const channel = app.agentChannels?.get(hostId);
  const bound = isChannelHostBound(app, hostId);
  const status = channel
    ? "connected"
    : bound
      ? "bound to the outbound channel, not connected"
      : "not connected";
  return {
    ready: channel !== undefined,
    bound,
    status,
    connectedAt: channel ? new Date(channel.connectedAt).toISOString() : null,
    carriedOperations: channel ? [...channel.carriedOperations] : [],
  };
}

export function onHostCredentialsChanged(app: FastifyInstance, id: string): void {
  app.hostHeartbeatTracker?.invalidateHost(id);
  // Issue #1721 — same staleness reasoning for the CAPACITY cache:
  // numbers measured against the OLD credential describe a different
  // agent, so they are dropped here rather than lingering for up to a
  // sweep interval as if they were this host's.
  app.hostCapacityTracker?.invalidateHost(id);
  app.hostAgentTracker?.invalidateHost(id);
  // Same staleness reasoning as invalidateHost above, applied to the
  // events subscription: an open socket built from the old
  // credential must not be left running until it happens to error
  // out on its own — force it closed and reopened with the fresh row.
  app.reconfigureRemoteEventSubscriptions({ forceReconnect: [id] });
  // Issue #820 — known gap, not silently dropped: unlike the events
  // subscriber above, ssh-agent-fanout.ts's reconcile() has no
  // forceReconnect, so an ALREADY-OPEN fan-out connection for this
  // host keeps running on the OLD credential until it happens to
  // error out on its own (bounded by the same reconnect backoff
  // every other case here already tolerates). Calling it anyway is
  // still correct, just not immediate: harmless no-op if this host
  // has no open fan-out connection, and it's what picks up a host
  // whose fan-out connection isn't open yet (no bridge was connected
  // until just now, say).
  app.reconfigureSshAgentFanout();
  app.reconfigureControlRelayFanout();
}

// A host with no machine credential cannot connect (getRemoteHostClient has no
// channel for it, which would surface as a 500). Per-host routes that reach
// the agent answer 409 instead.
function pendingHostReply(app: FastifyInstance, id: string, reply: FastifyReply) {
  const row = getHostRow(app, id);
  if (!row) return reply.notFound();
  // Issue #3619 — a host is reached only over its outbound channel, which only
  // a machine identity opens; a row without one (never paired, or revoked)
  // has to be re-paired first.
  if (row.machineCredentialEnc === null) {
    return reply.conflict(
      `${row.name} has no machine identity — re-pair it in Settings → Hosts first`,
    );
  }
  if (!isHostApproved(row)) {
    return reply.conflict(HOST_AWAITING_APPROVAL_MESSAGE);
  }
  return undefined;
}

export async function hostsRoute(app: FastifyInstance) {
  // Merges DB-recorded intent (name, role, drain — listHosts) with the
  // heartbeat tracker's live liveness state (see host-heartbeat.ts's own
  // doc comment for why that split exists), the same "DB row = intent,
  // in-memory map = live state, route merges the two" split CLAUDE.md
  // documents for sessions. hostHeartbeatTracker is undefined on an agent
  // (hostHeartbeatPlugin never registers there) — every host then reports
  // "pending", which this route never hits since /api/hosts itself is a
  // primary-only route.
  app.addHook("onClose", () => abortHostUpdateRuns(app));

  app.get("/api/hosts", async () => {
    const busy = activeSessionHostIds(app);
    const { staleAfterDays } = getStoredSettings(app.db).hosts;
    const now = Date.now();
    const duplicates = findPossibleDuplicateMatches(
      app,
      (id) => app.hostHeartbeatTracker?.getHealth(id).status ?? "pending",
      busy,
    );
    // Issue #2641 — browsers the primary gave up closing, by host. (Listing
    // also prunes pending closes of hosts that no longer exist, #2687.)
    const leakedByHost = new Map<string, number>();
    for (const leak of listLeakedBrowserCloses(app)) {
      leakedByHost.set(leak.hostId, (leakedByHost.get(leak.hostId) ?? 0) + 1);
    }
    const stillRunning = countStillRunningByHost(app);
    const recentReplacements = listRecentIdentityReplacements(app);
    const pendingEnrollmentPeers = listPendingEnrollmentPeers(app);
    const latest = latestCliVersions(app.config.MULLION_DEMO);
    return listHosts(app).map((host) => {
      const health = app.hostHeartbeatTracker?.getHealth(host.id) ?? {
        status: "pending" as const,
        lastSeenAt: null,
        lastCheckedAt: null,
      };
      const toIso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
      // Issue #1721 / roadmap 8.7 — the CAPACITY signal, merged here for
      // the same reason health is: one row per host, and the Fleet UI
      // (#1726) will read this list.
      //
      // The LOCAL host is measured on demand through the same function the
      // agent uses (services/host-capacity.ts's measureHostCapacity), so
      // its numbers are comparable with an agent's by construction — and
      // always fresh, where a remote host's are as fresh as the last
      // sweep. A remote host that never reported capacity gets null; a
      // remote host that STOPPED reporting keeps its last known numbers
      // with their age, so the UI can show them as stale.
      const capacity =
        host.id === LOCAL_HOST_ID
          ? { ...measureHostCapacity(app), sampledAt: new Date().toISOString() }
          : (() => {
              const entry = app.hostCapacityTracker?.get(host.id);
              if (!entry) return null;
              // The cached timestamp is a number the sweep stamped itself,
              // but the conversion below must never be the thing that
              // breaks: an unparseable instant throws a RangeError, and
              // this map runs for the WHOLE fleet.
              const sampledAt = Number.isFinite(entry.sampledAt) ? entry.sampledAt : Date.now();
              return { ...entry.capacity, sampledAt: new Date(sampledAt).toISOString() };
            })();
      // Issue #2240 — the agent CLIs this host has (null = not known yet) and
      // the Mullion version it runs. The local host's list is warmed in the
      // background rather than probed inside this request.
      if (host.id === LOCAL_HOST_ID) refreshLocalAgents(app);
      const agentEntry = app.hostAgentTracker?.get(host.id);
      const { agents, agentVersions } = summarizeHostClis(agentEntry?.clis);
      return {
        ...host,
        ...(app.hostAgentTracker?.cliList(host.id) ?? { clis: null, agentsCheckedAt: null }),
        agents,
        // Issues #3812, #4883 — per-CLI versions and the latest published ones.
        // Neither gates placement; absent/nullable so an older agent or primary
        // still reads normally.
        agentVersions,
        latestCliVersions: latest,
        capabilities: agentEntry?.capabilities ?? null,
        // Issue #3156 — null = not reported (an older agent, or nothing read yet).
        sessionEnv: agentEntry?.sessionEnv ?? null,
        protocol: protocolStatus(agentEntry?.protocol),
        // Issue #2450 — channel readiness, separate from pairing/credential
        // state (hasMachineIdentity / machineIdentityRevoked above).
        channel: channelStatus(app, host.id),
        mullionVersion:
          host.id === LOCAL_HOST_ID ? reportedVersion(app) : (agentEntry?.mullionVersion ?? null),
        // The LOCAL host's platform is this process's own — the row simply
        // never had one, because nothing self-reported it. Reporting it
        // here keeps one fact in one place: without it, the same response
        // would say `platform: null` and `capacity.platform: "linux"` for
        // the same host, and #1726's UI would have to pick a winner.
        platform: host.id === LOCAL_HOST_ID ? process.platform : host.platform,
        health: health.status,
        healthReason: health.reason ?? null,
        lastSeenAt: toIso(health.lastSeenAt ?? host.lastSeenAt?.getTime() ?? null),
        stale:
          host.id !== LOCAL_HOST_ID &&
          health.status === "offline" &&
          !busy.has(host.id) &&
          staleAfterDays > 0 &&
          host.lastSeenAt !== null &&
          now - host.lastSeenAt.getTime() > staleAfterDays * 86400_000,
        lastCheckedAt: toIso(health.lastCheckedAt),
        capacity,
        // Issue #2582 — older offline rows this one probably replaced.
        possibleDuplicateOf: (duplicates.get(host.id) ?? []).map((m) => m.id),
        // Issue #3181 — which rule flagged them: "machine" (same fingerprint)
        // wins over "hostname"; null when nothing is flagged.
        duplicateReason: (() => {
          const found = duplicates.get(host.id) ?? [];
          if (found.length === 0) return null;
          return found.some((m) => m.reason === "machine") ? "machine" : "hostname";
        })(),
        // The rule per id, parallel to possibleDuplicateOf: the operator
        // confirms each adoption on ITS evidence, not the strongest one.
        duplicateReasons: (duplicates.get(host.id) ?? []).map((m) => m.reason),
        // Issue #2641 — browsers still running on this host that the primary
        // could not close and stopped retrying.
        leakedBrowsers: leakedByHost.get(host.id) ?? 0,
        // Issue #4487 — killed sessions still running on this host.
        stillRunningSessions: stillRunning.get(host.id) ?? 0,
        // Issue #3435 — newest unacknowledged identity replacement within 30 days.
        recentIdentityReplacement: recentReplacements.get(host.id) ?? null,
        // Issue #3441 — peer address recorded when a pending host enrolled/paired.
        enrollmentPeer: host.approvalPending ? (pendingEnrollmentPeers.get(host.id) ?? null) : null,
      };
    });
  });

  app.patch<{ Params: { id: string }; Body: UpdateHostBody }>(
    "/api/hosts/:id",
    { schema: updateHostSchema },
    async (request, reply) => {
      const { id } = request.params;
      if (request.body.token !== undefined) {
        return reply.badRequest(PER_HOST_TOKEN_REMOVED);
      }
      const cap: unknown = request.body.maxConcurrentTasks;
      if (
        cap !== undefined &&
        cap !== null &&
        !(typeof cap === "number" && Number.isInteger(cap) && cap >= 1)
      ) {
        return reply.badRequest("maxConcurrentTasks must be an integer >= 1, or null for no limit");
      }
      const shareKeys = [
        "backgroundCpuPercent",
        "backgroundMemoryPercent",
        "backgroundCpuBorrowPercent",
      ] as const;
      for (const key of shareKeys) {
        const percent: unknown = request.body[key];
        if (percent !== undefined && percent !== null && !isBackgroundPercent(percent)) {
          return reply.badRequest(`${key} must be a whole number from 10 to 100, or null`);
        }
      }
      // Only a borrowing value being set is checked: a guaranteed value raised
      // above the stored one just means "no borrowing".
      const borrow = request.body.backgroundCpuBorrowPercent;
      if (borrow != null) {
        const sent = request.body.backgroundCpuPercent;
        const guaranteed =
          (sent !== undefined ? sent : getHostRow(app, id)?.backgroundCpuPercent) ??
          DEFAULT_BACKGROUND_CPU_PERCENT;
        if (borrow < guaranteed) {
          return reply.badRequest(
            `backgroundCpuBorrowPercent (${borrow}) must not be below ` +
              `the guaranteed backgroundCpuPercent (${guaranteed})`,
          );
        }
      }
      // Issue #3619 — drop the removed address; with nothing left to set the
      // update would otherwise fail inside drizzle (`No values to set`, a 500).
      // Name the address only when the body really carried one.
      const hadBaseUrl = Object.prototype.hasOwnProperty.call(request.body, "baseUrl");
      const { baseUrl: _baseUrl, ...body } = request.body;
      if (Object.keys(body).length === 0) {
        return reply.badRequest(hadBaseUrl ? HOST_ADDRESS_REMOVED : HOST_NOTHING_TO_UPDATE);
      }
      // Issue #1725 — the DRAIN flag is a placement decision, not an edit of
      // the local host's identity, and it is the one thing about the primary
      // an operator needs to be able to change: parking the primary is how
      // you drain it. Everything else about it stays uneditable.
      //
      // "Only the drain flag" means ONLY the drain flag: a body that also
      // carries a name would otherwise apply it to the primary as well —
      // renaming the primary is exactly the edit this host refuses.
      if (id === LOCAL_HOST_ID) {
        const keys = Object.keys(body);
        // Issue #4016 / #4205 — the primary has the same limits as any host.
        const editable = new Set<string>(["drained", "maxConcurrentTasks", ...shareKeys]);
        if (keys.some((key) => !editable.has(key))) {
          return reply.badRequest("the local host cannot be edited");
        }
      }
      const updated = updateHost(app, id, body);
      if (!updated) return reply.notFound();
      // Issue #4205 — not awaited: a slow or offline host must not hold up the save.
      if (shareKeys.some((key) => body[key] !== undefined)) void syncBackgroundPool(app, id);
      return updated;
    },
  );

  // Issue #3441 — approve a host awaiting approval so it becomes eligible for
  // placement, spawn targets and direct operations.
  app.post<{ Params: { id: string } }>("/api/hosts/:id/approve", async (request, reply) => {
    const { id } = request.params;
    const outcome = approveHost(app, id);
    if (outcome === "not_found") return reply.notFound();
    if (outcome === "already_approved") {
      return reply.conflict("host is already approved");
    }
    app.hostHeartbeatTracker?.invalidateHost(id);
    app.reconfigureRemoteEventSubscriptions({ forceReconnect: [id] });
    app.reconfigureSshAgentFanout();
    app.reconfigureControlRelayFanout();
    // Issue #4205 — nothing is sent to a host before it is approved.
    void syncBackgroundPool(app, id);
    return { ok: true };
  });

  // Issue #2568 — final revocation of a host's machine identity. The agent
  // is rejected on its next renewal and does not fall back to its bootstrap
  // token; the operator clears the agent's state file to re-enroll it.
  app.post<{ Params: { id: string } }>("/api/hosts/:id/revoke", async (request, reply) => {
    const { id } = request.params;
    if (id === LOCAL_HOST_ID) return reply.badRequest("the local host has no machine identity");
    if (!revokeMachineIdentity(app, id, getRawRemoteAddress(request) || null)) {
      return reply.notFound();
    }
    onHostCredentialsChanged(app, id);
    // A revoked identity must stop being served now, not at the next redial.
    closeAgentChannel(app, id, AgentChannelCloseCode.Revoked);
    reply.code(204);
  });

  // Issue #3435 — audit trail of host identity lifecycle events (newest first,
  // capped at 100) and acknowledgement of open `replaced` events.
  app.get<{ Params: { id: string } }>("/api/hosts/:id/identity-events", async (request, reply) => {
    const { id } = request.params;
    if (!getHostRow(app, id)) return reply.notFound();
    return listHostIdentityEvents(app, id);
  });

  app.post<{ Params: { id: string } }>(
    "/api/hosts/:id/identity-events/acknowledge",
    async (request, reply) => {
      const { id } = request.params;
      if (!getHostRow(app, id)) return reply.notFound();
      acknowledgeHostIdentityReplacements(app, id);
      return { ok: true };
    },
  );

  // Explicit unbind from the outbound channel (#2622). Clears the sticky binding
  // when an agent has stopped dialing, so callers can manage the host.
  app.post<{ Params: { id: string } }>("/api/hosts/:id/unbind", async (request, reply) => {
    const { id } = request.params;
    if (id === LOCAL_HOST_ID) return reply.notFound("local host cannot be unbound");
    const host = getHostRow(app, id);
    if (!host) return reply.notFound(`host ${id} not found`);
    // A connected channel is in use: unbinding it would send the host's
    // requests to the advertised URL while the agent is still dialed in.
    if (app.agentChannels?.has(id)) {
      return reply.conflict(`host ${id} has a connected outbound channel; disconnect it first`);
    }
    unbindChannelHost(app, id);
    app.log.info({ hostId: id }, "host unbound from outbound channel");
    return { ok: true };
  });

  // Connection-test ping for the Settings hosts panel — `local` is always
  // considered online (it's this same process); a remote host is pinged
  // over its outbound channel.
  app.post<{ Params: { id: string } }>("/api/hosts/:id/ping", async (request, reply) => {
    const { id } = request.params;
    if (id === LOCAL_HOST_ID) return { online: true };
    const pending = pendingHostReply(app, id, reply);
    if (pending) return pending;
    // Issue #3515 — the result is recorded the way a sweep's would be, and
    // the answer is the verdict that recording leaves behind, so Test can
    // never say online while placement (which reads the same tracker) says
    // offline. A busy channel keeps the previous verdict, as in the sweep.
    // With the heartbeat off nothing is recorded and the raw probe answers.
    // Bounded like the sweep's probe, so a request can never hang the click.
    const probe = await boundedProbe(app, id);
    const health = app.recordHostProbe?.(id, probe) ?? null;
    return { online: health ? health.status === "online" : probe !== "down" };
  });

  // Issue #2090 — "Detect now": run the auto-detect sweep for this host on
  // demand (Settings -> Projects & discovery). It applies the same rules as the
  // host-came-online trigger and does NOTHING while
  // `settings.autoDetectHostCheckouts` is off — the response says so
  // (`enabled: false`) rather than failing, so the button can explain itself.
  app.post<{ Params: { id: string } }>(
    "/api/hosts/:id/detect-checkouts",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const { id } = request.params;
      if (id !== LOCAL_HOST_ID) {
        const row = getHostRow(app, id);
        if (!row) return reply.notFound();
        if (!isHostApproved(row)) return reply.conflict(HOST_AWAITING_APPROVAL_MESSAGE);
      }
      return autoFillHostCwds(app, { hostId: id });
    },
  );

  // Issue #4881 — "Check again": detect this host's CLIs now. The tracker is
  // updated before the answer, so placement sees a new CLI at once.
  app.post<{ Params: { id: string } }>(
    "/api/hosts/:id/agents/refresh",
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: "1 minute",
          // Per host, so "Check all hosts" is not capped by the fleet's size.
          keyGenerator: (request) => `${request.ip} ${(request.params as { id: string }).id}`,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      if (id === LOCAL_HOST_ID) {
        const clis = await getCachedAgents(true);
        app.hostAgentTracker?.recordClis(id, clis);
      } else {
        const pending = pendingHostReply(app, id, reply);
        if (pending) return pending;
        // The shared texts name a host by id; a person reads these.
        const name = getHostRow(app, id)?.name || id;
        const named = (text: string) => text.replace(id, () => name);
        const gate = await gateOperation(app, id, "agent-refresh");
        if (!gate.ok) {
          return reply
            .code(gate.code === "unreachable" ? 503 : 501)
            .send({ ...gate, message: named(gate.message) });
        }
        try {
          await forceReadHostClis(app, id);
        } catch (err) {
          if (err instanceof HostRequestError) {
            // Advertised by a build that has since been rolled back.
            if (err.statusCode === 404) {
              return reply.code(501).send(unsupportedOperation(name, "agent-refresh"));
            }
            return forwardHostRequestError(reply, err);
          }
          app.log.warn({ hostId: id, err }, "host unreachable, agent CLIs not re-checked");
          return reply.serviceUnavailable(named(hostUnreachableText(id, err)));
        }
      }
      return app.hostAgentTracker?.cliList(id) ?? { clis: null, agentsCheckedAt: null };
    },
  );

  // Issue #247 / roadmap 7.4 — per-agent effective-config visibility for the
  // Settings host-detail panel. `local` has no /internal/config to call
  // (the primary never registers internalRoutes — see src/app.ts's role
  // branch), so it's built via the same buildAgentConfig() the agent-side
  // route itself calls, instead of round-tripping through RemoteHostClient
  // — one shared function, not two independently-maintained object
  // literals that could drift apart (independent review, PR #527).
  app.get<{ Params: { id: string } }>("/api/hosts/:id/config", async (request, reply) => {
    const { id } = request.params;
    if (id === LOCAL_HOST_ID) return buildAgentConfig(app);
    const pending = pendingHostReply(app, id, reply);
    if (pending) return pending;
    try {
      return await getRemoteHostClient(app, id).config.read();
    } catch (err) {
      // The agent responded and said no — a build too old to have
      // /internal/config yet (404) forwards verbatim; a rejected
      // credential (401/403) still folds into the same 503 as a
      // genuine connectivity failure (forwardHostRequestError's own #458
      // anti-login-confusion precedent) since raw-forwarding it would read
      // to a browser like "you need to log in," which it isn't. Either way
      // this is not a misleading "Host X is unreachable" for a host that's
      // actually perfectly reachable (Hermes review, PR #527, same
      // distinction issue #244 already makes in projects.ts).
      if (err instanceof HostRequestError) return forwardHostRequestError(reply, err);
      app.log.warn({ hostId: id, err }, "host unreachable, config unavailable");
      return reply.serviceUnavailable(hostUnreachableText(id, err));
    }
  });

  // Issue #1951 follow-up — edit a REMOTE host's project roots from the config
  // dialog. The roots are the agent's own containment barrier for its file and
  // git routes, so the decision is the AGENT's: it validates the list, may be
  // pinned by its operator (PROJECTS_ROOTS_LOCKED), and persists the change.
  // This route only relays that and translates the agent's refusal (HTTP 422
  // `{status, error}` — a 4xx so the body survives RemoteHostClient) into the
  // status a browser should see. `roots: null` removes the saved override and
  // goes back to the host's env value. The local host is not editable here: its
  // roots are Settings → Projects & discovery's (a DB value), not an env one.
  app.put<{ Params: { id: string }; Body: { roots: string[] | null } }>(
    "/api/hosts/:id/config/projects-roots",
    {
      schema: {
        body: {
          type: "object",
          required: ["roots"],
          additionalProperties: false,
          properties: {
            roots: {
              anyOf: [
                { type: "null" },
                {
                  type: "array",
                  minItems: 1,
                  maxItems: MAX_PROJECTS_ROOTS,
                  items: { type: "string", minLength: 1, maxLength: 1024 },
                },
              ],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      if (id === LOCAL_HOST_ID) {
        return reply.badRequest(
          "This machine's project roots are set in Settings → Projects & discovery",
        );
      }
      const pending = pendingHostReply(app, id, reply);
      if (pending) return pending;
      try {
        return await getRemoteHostClient(app, id).config.setProjectsRoots(request.body.roots);
      } catch (err) {
        if (err instanceof HostRequestError) {
          if (err.statusCode === 404) {
            return reply.code(501).send({
              statusCode: 501,
              error: "Not Implemented",
              message: "This host's Mullion is too old to change its project roots — upgrade it",
            });
          }
          if (err.statusCode === 422) {
            try {
              const refusal = JSON.parse(err.body) as { status?: unknown; error?: unknown };
              if (typeof refusal.error === "string") {
                return refusal.status === 409
                  ? reply.conflict(refusal.error)
                  : reply.badRequest(refusal.error);
              }
            } catch {
              // fall through to the generic forwarding below
            }
          }
          return forwardHostRequestError(reply, err);
        }
        app.log.warn({ hostId: id, err }, "host unreachable, project roots not changed");
        return replyHostUnreachable(reply, id, err, "changing the project roots");
      }
    },
  );

  // Issue #647 / roadmap 7.8 — per-host update status for the Settings ->
  // Hosts row: the agent's own version (via the existing #247/7.4 config
  // fetch), whether it's already on the primary's version, and — if not —
  // whether the primary's own release actually has a downloadable asset to
  // send it (resolveReleaseByTag can legitimately come back empty: a dev
  // build with no matching tag, or a release whose build-tarball job hasn't
  // finished — see that function's own doc comment). That last case is
  // surfaced as `updatable: false` with a reason, not a 502 that would read
  // like GitHub itself is down.
  app.get<{ Params: { id: string } }>("/api/hosts/:id/update", async (request, reply) => {
    const { id } = request.params;
    if (id === LOCAL_HOST_ID) {
      return reply.badRequest("the local host updates from Settings → Server, not here");
    }
    const pending = pendingHostReply(app, id, reply);
    if (pending) return pending;
    const client = getRemoteHostClient(app, id);

    // Issue #4351 — while a run is under way the agent may be restarting, so
    // the row is answered from the run alone, with the agent's status as the run
    // last read it.
    const run = getHostUpdateRun(app, id) ?? undefined;
    const fromRun = () => ({
      // Empty when the agent cannot be asked.
      hostVersion: run!.phase === "done" ? run!.version : "",
      primaryVersion: appVersion,
      upToDate: run!.phase === "done",
      updatable: false,
      unavailableReason: null,
      unavailableCode: null,
      unavailableRetryAt: null,
      assetUrl: null,
      checksumUrl: null,
      status: getHostUpdateAgentStatus(app, id) ?? { phase: "idle" as const },
      run,
    });
    if (run && isHostUpdateRunning(app, id)) return fromRun();

    // The primary's own release, as a host's update row reads when the host
    // cannot be updated from here (the "updates" operation is not negotiated).
    const updatesUnavailable = (hostVersion: string) => ({
      hostVersion,
      primaryVersion: appVersion,
      upToDate: hostVersion === appVersion,
      updatable: false,
      unavailableReason:
        "This agent's build predates auto-update — update it by hand once (see deploy/README.md), after which every future update can go through this button.",
      unavailableCode: "agent-too-old" as const,
      unavailableRetryAt: null,
      assetUrl: null,
      checksumUrl: null,
      status: { phase: "unavailable" as const },
      ...(run ? { run } : {}),
    });

    let hostVersion: string;
    try {
      hostVersion = (await client.config.read()).version;
    } catch (err) {
      if (err instanceof HostRequestError) return forwardHostRequestError(reply, err);
      app.log.warn({ hostId: id, err }, "host unreachable, update status unavailable");
      // A finished run's result outlives an agent that did not come back.
      if (run) return fromRun();
      return reply.serviceUnavailable(hostUnreachableText(id, err));
    }

    if (!(await gateOperation(app, id, "updates")).ok) return updatesUnavailable(hostVersion);

    let status: UpdateStatus;
    try {
      status = await client.config.updateStatus();
    } catch (err) {
      // A 404 here specifically means this agent's build predates #647's
      // /internal/updates/* routes (the "updates" operation, issue #2569) —
      // not any other 4xx, which would be conflated with a version-skew
      // message that tells the operator to do the wrong thing.
      if (err instanceof HostRequestError && err.statusCode === 404) {
        return updatesUnavailable(hostVersion);
      }
      if (err instanceof HostRequestError) return forwardHostRequestError(reply, err);
      app.log.warn({ hostId: id, err }, "host unreachable, update status unavailable");
      return reply.serviceUnavailable(hostUnreachableText(id, err));
    }

    const upToDate = hostVersion === appVersion;
    let release: ReleaseByTagResult | null = null;
    // Independent review — distinguished from "no asset yet" below: a
    // failed lookup (GitHub unreachable, rate-limited, ...) is a different,
    // transient condition, and reporting it with the "no asset yet, wait
    // for the build" message actively misleads an operator into waiting on
    // a build that already finished. resolveReleaseByTag itself now caches
    // this failure briefly (see its own FAILURE_CACHE_TTL_MS comment), so
    // this route's own 4s poll interval no longer hammers GitHub while this
    // branch is hit repeatedly.
    let lookupError: UpdateCheckError | null = null;
    if (!upToDate) {
      try {
        release = await resolveReleaseByTag(app.config.MULLION_UPDATE_REPO, appVersion);
      } catch (err) {
        if (!(err instanceof UpdateCheckError)) throw err;
        lookupError = err;
        app.log.warn(
          { repo: app.config.MULLION_UPDATE_REPO, statusCode: err.statusCode },
          "release lookup unavailable for host update",
        );
      }
    }

    const updatable = !upToDate && Boolean(release?.assetUrl) && Boolean(release?.checksumUrl);
    let unavailableCode: "no-asset" | "github-rate-limited" | "lookup-failed" | null = null;
    let unavailableReason: string | null = null;
    if (lookupError) {
      unavailableCode = lookupError.retryAt === undefined ? "lookup-failed" : "github-rate-limited";
      unavailableReason =
        "Could not check the primary's own release right now — this is usually transient (a GitHub outage or rate limit); try again shortly.";
    } else if (!upToDate && !updatable) {
      unavailableCode = "no-asset";
      unavailableReason =
        "The primary's own release has no downloadable asset yet — try again once its build finishes, or update the fleet by hand.";
    }

    return {
      hostVersion,
      primaryVersion: appVersion,
      upToDate,
      updatable,
      unavailableReason,
      unavailableCode,
      unavailableRetryAt: lookupError?.retryAt ?? null,
      assetUrl: release?.assetUrl ?? null,
      checksumUrl: release?.checksumUrl ?? null,
      status,
      ...(run ? { run } : {}),
    };
  });

  // Issue #647 / roadmap 7.8 — triggers an already-registered agent's own
  // self-update to the PRIMARY's currently running version (not "latest on
  // GitHub" — see resolveReleaseByTag's own doc comment on why that
  // distinction matters), proxied over the existing signed/authenticated
  // internal channel. Per-host only, deliberately: no "update all hosts" —
  // a fleet-wide concurrent apply is how every host goes down at once, and
  // at a small fleet size the convenience buys nothing.
  app.post<{ Params: { id: string }; Querystring: { force?: string } }>(
    "/api/hosts/:id/update/apply",
    async (request, reply) => {
      const { id } = request.params;
      if (id === LOCAL_HOST_ID) {
        return reply.badRequest("the local host updates from Settings → Server, not here");
      }
      const pending = pendingHostReply(app, id, reply);
      if (pending) return pending;

      // Issue #4351 — one run per host; checked again when the run starts.
      if (isHostUpdateRunning(app, id)) {
        return reply.conflict("an update is already running on this host");
      }

      const client = getRemoteHostClient(app, id);

      // Independent review — the frontend only renders the Update button when
      // the GET route above reported `updatable: true`, but this route has no
      // server-side equivalent check: a stale poll response, a direct API
      // call, or a race could otherwise trigger a redundant re-install/
      // restart on an already-current agent.
      try {
        const hostVersion = (await client.config.read()).version;
        if (hostVersion === appVersion) {
          return reply.badRequest("this host is already on the primary's version");
        }
      } catch (err) {
        if (err instanceof HostRequestError) return forwardHostRequestError(reply, err);
        app.log.warn({ hostId: id, err }, "host unreachable, update apply failed");
        return reply.serviceUnavailable(hostUnreachableText(id, err));
      }

      let release;
      try {
        release = await resolveReleaseByTag(app.config.MULLION_UPDATE_REPO, appVersion);
      } catch (err) {
        if (!(err instanceof UpdateCheckError)) throw err;
        return reply.badGateway(`could not resolve the primary's own release: ${err.message}`);
      }
      if (!release?.assetUrl || !release.checksumUrl) {
        return reply.badRequest(
          "the primary's own release has no downloadable asset yet — cannot update this agent to it",
        );
      }

      // Issue #4351 — the run holds the host, waits for what is running there,
      // updates and checks the sessions; GET .../update reports its progress.
      const run = startHostUpdateRun(app, {
        hostId: id,
        hostName: getHostRow(app, id)?.name || id,
        release: {
          version: appVersion,
          assetUrl: release.assetUrl,
          checksumUrl: release.checksumUrl,
        },
        force: request.query.force === "true",
      });
      if (!run) return reply.conflict("an update is already running on this host");
      reply.code(202);
      return run;
    },
  );

  // Issue #4351 — dismisses a finished run's result (lost sessions, or why it
  // did not update).
  app.delete<{ Params: { id: string } }>("/api/hosts/:id/update/run", async (request, reply) => {
    if (!dismissHostUpdateRun(app, request.params.id)) {
      return reply.conflict("an update is still running on this host");
    }
    reply.code(204);
  });

  // A remote host with projects 409s by default (client must move/delete
  // them first); `?cascade=true` instead best-effort terminates, before
  // deleting rows, every live session of this host's projects (on whichever
  // host it runs) and every one placed on this host. Cascade is
  // best-effort by design: an already-unreachable agent can't be told to
  // terminate anything, and that must not block removing the (now useless)
  // host row.
  app.delete<{ Params: { id: string }; Querystring: { cascade?: string } }>(
    "/api/hosts/:id",
    async (request, reply) => {
      const { id } = request.params;
      if (id === LOCAL_HOST_ID) return reply.badRequest("the local host cannot be deleted");
      const cascade = request.query.cascade === "true";

      if (cascade) {
        const hostProjects = listHostProjects(app, id);
        // The host's projects' sessions wherever they run, plus those placed
        // here from projects that live elsewhere. Before the rows are deleted
        // and the host's channel is closed.
        const doomed = new Map(
          [
            ...hostProjects.flatMap((project) => listProjectSessions(app, project.id)),
            ...listSessionsPlacedOnHost(app, id),
          ].map((session) => [session.id, session]),
        );
        await terminateSessionRows(app, [...doomed.values()]);
        // Rows, not just the live processes above: a project's ON DELETE
        // CASCADE (schema.ts) takes its sessions with it, so the host row
        // below is never left referenced by a dangling project.
        deleteProjectRows(
          app,
          hostProjects.map((project) => project.id),
        );
      }

      try {
        deleteHost(app, id, { cascade });
        closeAgentChannel(app, id, AgentChannelCloseCode.Revoked);
      } catch (err) {
        if (err instanceof UnknownHostError) return reply.notFound();
        if (err instanceof HostHasProjectsError) {
          return reply.conflict(
            `host still has ${err.projectCount} project(s) — pass ?cascade=true`,
          );
        }
        // "cannot delete the local host"
        return reply.badRequest(err instanceof Error ? err.message : String(err));
      }
      // Issue #213 cross-host capture: closes this host's events
      // subscription immediately — otherwise it would keep reconnecting
      // (and failing, since getHostRow(app, id) now returns undefined)
      // until the next fallback reconcile tick.
      app.reconfigureRemoteEventSubscriptions();
      // Issue #820 — same immediate-teardown reasoning, for
      // ssh-agent-fanout.ts's own desired set: a deleted host must not
      // keep an open (or reconnecting) fan-out connection around either.
      app.reconfigureSshAgentFanout();
      app.reconfigureControlRelayFanout();
      reply.code(204);
    },
  );
}
