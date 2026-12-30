import { describe, it, expect, vi } from "vitest";
import crypto from "node:crypto";
import Fastify from "fastify";
import { hosts } from "../../src/db/schema.js";
import { createPairedHost, revokeMachineIdentity } from "../../src/services/host-registry.js";
import { bindChannelHost } from "../../src/services/agent-channel-tunnel.js";
import { DEGRADED_AFTER_BUSY } from "../../src/services/host-heartbeat.js";
import {
  type App,
  connectedHost,
  listedHost,
  open,
  patchHost,
  remoteHostId,
  useHostsRouteApps,
} from "../helpers/hosts-routes.js";
import { detectedClis } from "../helpers/detected-clis.js";

// The host list's per-host fields and the small per-host routes, split from
// hosts.test.ts (pinned by the file-size ratchet) as sibling suites.
useHostsRouteApps();

// What the Settings hosts panel reads: the "test connection" ping and the
// health fields on the host list (#2702).
describe("hosts route: ping and health (issue #2702)", () => {
  it("lists the reason a saturated host is degraded", async () => {
    const app = await open();
    const id = await remoteHostId(app, "box-7");
    // Past DEGRADED_AFTER_BUSY sweeps in a row the host is degraded, for a reason.
    app.hostHeartbeatTracker!.recordSuccess(id);
    for (let i = 0; i < DEGRADED_AFTER_BUSY; i++) app.hostHeartbeatTracker!.recordBusy(id);

    const row = await listedHost(app, id);
    expect(row?.health).toBe("degraded");
    expect(row?.healthReason).toBe("channel saturated");
  });
});

// Issue #2569 — the update probe asks the negotiated protocol before it asks
// the host: an agent that never listed "updates" is not updatable from here.
describe("per-host update probe, gated on negotiated support (issue #2569)", () => {
  it("reports updatable: false without asking a host that did not negotiate updates", async () => {
    const hits: string[] = [];
    const agent = Fastify();
    agent.get("/internal/config", async () => ({
      role: "agent",
      version: "0.0.1",
      projectsRoots: [],
      sessionsDir: "/x",
    }));
    agent.addHook("onRequest", async (req) => {
      hits.push(req.url);
    });
    const { app, id } = await connectedHost("legacy-protocol-agent", agent);
    app.hostAgentTracker?.record(id, {
      clis: null,
      capabilities: null,
      mullionVersion: null,
      protocol: { protocolVersion: 0, legacy: true, operations: ["sessions"], launchOptions: [] },
    });

    const res = await app.inject({ method: "GET", url: `/api/hosts/${id}/update` });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ updatable: false, status: { phase: "unavailable" } });
    expect(hits).not.toContain("/internal/updates/status");
  });
});

describe("GET /api/hosts sessionEnv (issue #3156)", () => {
  it("is null while unknown and the tracker's reading once read", async () => {
    const app = await open();
    const id = await remoteHostId(app, "env", "http://127.0.0.1:4005");
    expect(await listedHost(app, id)).toMatchObject({ sessionEnv: null });
    const sessionEnv = {
      shell: "/bin/zsh",
      interactiveResolve: "fallback" as const,
      reason: "timeout" as const,
      path: ["/usr/bin"],
      recoveredKeys: [],
    };
    app.hostAgentTracker?.record(id, {
      clis: detectedClis(["claude"]),
      capabilities: null,
      sessionEnv,
      mullionVersion: "0.3.40",
    });
    expect(await listedHost(app, id)).toMatchObject({ sessionEnv });
  });
});

describe("GET /api/hosts agent CLI versions (issue #3812)", () => {
  it("exposes the per-agent map and flags a remote CLI older than the primary's", async () => {
    const app = await open();
    const id = await remoteHostId(app, "mac");
    app.hostAgentTracker?.record("local", {
      clis: detectedClis(["claude", "codex"], { claude: "2.1.331", codex: "0.174.0" }),
      capabilities: null,
      mullionVersion: "0.3.75",
    });
    app.hostAgentTracker?.record(id, {
      clis: detectedClis(["claude", "codex"], { claude: "2.1.331", codex: "0.170.0" }),
      capabilities: null,
      mullionVersion: "0.3.75",
    });

    const row = await listedHost(app, id);
    expect(row?.agentVersions).toEqual({ claude: "2.1.331", codex: "0.170.0" });
    expect(row?.agentVersionWarnings).toEqual([
      expect.objectContaining({
        agent: "codex",
        version: "0.170.0",
        primaryVersion: "0.174.0",
      }),
    ]);
  });

  it("keeps a host that predates the version map readable", async () => {
    const app = await open();
    const id = await remoteHostId(app, "old");
    app.hostAgentTracker?.record(id, {
      clis: detectedClis(["claude"]),
      capabilities: null,
      mullionVersion: "0.2.0",
    });

    expect(await listedHost(app, id)).toMatchObject({
      clis: detectedClis(["claude"]),
      agents: ["claude"],
      agentVersions: {},
      agentVersionWarnings: [],
    });
  });
});

describe("hosts route channel binding (#2622)", () => {
  it("reports a bound host as 'bound to the outbound channel, not connected' and supports unbinding", async () => {
    const app = await open();
    const hostId = await remoteHostId(app, "bound-host");
    const channelOf = async () => (await listedHost(app, hostId))?.channel;
    const unbind = (id: string) => app.inject({ method: "POST", url: `/api/hosts/${id}/unbind` });
    const unbound = { ready: false, bound: false, status: "not connected" };

    // Initially not bound
    expect(await channelOf()).toMatchObject(unbound);

    // Bind the host
    bindChannelHost(app, hostId);

    expect(await channelOf()).toMatchObject({
      ready: false,
      bound: true,
      status: "bound to the outbound channel, not connected",
    });

    // A connected channel refuses the unbind
    app.agentChannels.set(hostId, { carriedOperations: [] } as never);
    expect((await unbind(hostId)).statusCode).toBe(409);
    app.agentChannels.delete(hostId);

    // Unbind
    const unbindRes = await unbind(hostId);
    expect(unbindRes.statusCode).toBe(200);
    expect(unbindRes.json()).toEqual({ ok: true });

    // After unbinding
    expect(await channelOf()).toMatchObject(unbound);

    // 404 for local and unknown hosts
    expect((await unbind("local")).statusCode).toBe(404);
    expect((await unbind("nope")).statusCode).toBe(404);
  });
});

/** A host row with no machine identity (an old manual-token or legacy-agent row). */
function legacyHost(app: App, name: string, origin: "enrolled" | "manual", extra = {}) {
  const id = crypto.randomUUID();
  app.db
    .insert(hosts)
    .values({ id, name, origin, approvedAt: new Date(), ...extra })
    .run();
  return id;
}

describe("hosts route: possible duplicates", () => {
  // Issue #2582 / #3619 — a row stores no address, so a re-paired agent is
  // matched to its older identity-less row by the self-reported hostname.
  it("GET /api/hosts marks a re-paired agent's older identity-less offline row as a possible duplicate", async () => {
    const app = await open();
    const oldId = legacyHost(app, "moved", "enrolled", {
      agentMetadata: JSON.stringify({ hostname: "moved", capabilities: null }),
      createdAt: new Date(Date.now() - 60_000),
    });
    const fresh = createPairedHost(app, { hostname: "moved" });
    const byId = async (id: string) => {
      app.hostHeartbeatTracker?.markOffline(oldId);
      app.hostHeartbeatTracker?.recordSuccess(fresh.hostId);
      return (await listedHost(app, id))!;
    };
    await vi.waitFor(async () => {
      expect((await byId(fresh.hostId)).possibleDuplicateOf).toEqual([oldId]);
    });
    expect((await byId(oldId)).possibleDuplicateOf).toEqual([]);
    // The leftover still needs re-pair: the flag is derived from the row only.
    expect((await byId(oldId)).needsRepair).toBe(true);
    expect((await byId(fresh.hostId)).needsRepair).toBe(false);

    expect((await app.inject({ method: "DELETE", url: `/api/hosts/${oldId}` })).statusCode).toBe(
      204,
    );
    expect((await listedHost(app, fresh.hostId))?.possibleDuplicateOf).toEqual([]);
  });
});

// Issue #3619 (follows #3476, #3578) — a row with no machine identity (an old
// manual-token or legacy-agent row) is never deleted: it stays listed and
// editable, and is reported as needing re-pair. The upgrade from rows that
// still carried an address or token is covered by
// test/db/hosts-drop-address-migration.test.ts.
describe("GET /api/hosts: needsRepair (issue #3619)", () => {
  it("flags a remote host with no machine identity, and never a paired host or the primary", async () => {
    const app = await open();
    const legacyId = legacyHost(app, "legacy", "enrolled");
    const paired = createPairedHost(app, { hostname: "paired-agent" });

    expect((await listedHost(app, legacyId))?.needsRepair).toBe(true);
    expect((await listedHost(app, paired.hostId))?.needsRepair).toBe(false);
    expect((await listedHost(app, "local"))?.needsRepair).toBe(false);
  });

  it("changes nothing else about such a host: it is still listed, and still editable", async () => {
    const app = await open();
    const legacyId = legacyHost(app, "still-here", "manual");
    const renamed = await patchHost(app, legacyId, { name: "renamed" });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: "renamed", needsRepair: true });
    expect(renamed.json()).not.toHaveProperty("baseUrl");

    expect(await listedHost(app, legacyId)).toBeDefined();
  });

  it("ignores an address an older client still sends with a PATCH", async () => {
    const app = await open();
    const paired = createPairedHost(app, { hostname: "box" });
    const res = await patchHost(app, paired.hostId, {
      name: "box-2",
      baseUrl: "http://169.254.169.254",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: "box-2" });
    expect(res.json()).not.toHaveProperty("baseUrl");
  });

  it("does not flag a revoked host: it keeps its revoked display", async () => {
    const app = await open();
    const paired = createPairedHost(app, { hostname: "revoked-outbound" });
    expect(revokeMachineIdentity(app, paired.hostId)).toBe(true);

    const host = (await listedHost(app, paired.hostId))!;
    expect(host.needsRepair).toBe(false);
    expect(host.machineIdentityRevoked).toBe(true);
  });

  it("answers 409 with the re-pair hint for a per-host operation on a host that needs re-pair", async () => {
    const app = await open();
    const legacyId = legacyHost(app, "old-box", "manual");
    const res = await app.inject({ method: "GET", url: `/api/hosts/${legacyId}/config` });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/no machine identity — re-pair it/);
  });
});
