import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { buildApp } from "../../src/app.js";
import { hostIdentityEvents, hosts } from "../../src/db/schema.js";
import { PER_HOST_TOKEN_REFUSED } from "../../src/routes/enrollment.js";
import { createPairedHost, getHostRow, listHosts } from "../../src/services/host-registry.js";
import { getRemoteHostClient } from "../../src/services/remote-host-client.js";
import { HostUnreachableError } from "../../src/services/remote-host-errors.js";
import { seedHost, seedHostResponse } from "../helpers/hosts.js";

// Claiming a host opens a fan-out connection to its (unroutable, fake)
// baseUrl, and app.close() waits ~10 s on that connect; on a loaded CI shard
// the default 20 s budget is not enough (seen on #2596). The close runs in
// afterEach, so the hook budget is raised with the test budget.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// test/setup.ts gives this file its own SQLite database. A fresh app per test,
// as before: the register route is rate limited to 20/min per client.
let app: FastifyInstance;
beforeEach(async () => {
  app = await buildApp();
});
afterEach(async () => {
  await app.close();
});

const register = (payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/api/internal/register", payload });
const deregister = (payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/api/internal/deregister", payload });
/** A fresh registration from a host named "box" (the suites below that send one). */
const registerBox = (payload: Record<string, unknown>) => register({ hostname: "box", ...payload });

/**
 * Mints a one-time pairing code (POST /api/host-pairings) and redeems it at
 * POST /api/internal/pair — the only way a host gets a machine credential
 * since #3617. `payload` overrides the redeem body (hostname defaults to "box").
 */
async function pairWithCode(payload: Record<string, unknown> = {}) {
  const pairing = await app.inject({ method: "POST", url: "/api/host-pairings", payload: {} });
  const { code } = pairing.json() as { code: string };
  return app.inject({
    method: "POST",
    url: "/api/internal/pair",
    payload: { code, requestId: crypto.randomUUID(), hostname: "box", ...payload },
  });
}

describe("POST /api/internal/register (issue #245 / roadmap 7.1)", () => {
  // Issue #3617 — the per-host token claim is gone: a fresh registration
  // that presents a row's own token is refused with the pairing message and
  // changes nothing.
  it("refuses a fresh registration with a host row's per-host token", async () => {
    const created = await seedHost(app, { name: "pre-provisioned", baseUrl: null });
    const before = getHostRow(app, created.id);

    const res = await register({
      token: "claim-me",
      baseUrl: "http://10.0.0.5:4000",
      hostname: "box-5",
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().message).toBe(PER_HOST_TOKEN_REFUSED);
    expect(getHostRow(app, created.id)).toEqual(before);
  });

  it("refuses a token that matches no host row with the same message", async () => {
    const res = await register({
      token: "no-such-token",
      baseUrl: "http://10.0.0.6:4000",
      hostname: "box-6",
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().message).toBe(PER_HOST_TOKEN_REFUSED);
  });

  // Issue #3619 — a host stores no address, so the URL checks that only
  // validated one are gone: an agent that still sends a baseUrl (any value) is
  // accepted, and the field is ignored.
  it("accepts and ignores a baseUrl an older agent still sends", async () => {
    await app.ready();
    const reg = createPairedHost(app, { hostname: "old-agent" });
    for (const baseUrl of ["http://169.254.169.254", "http://100.64.0.10:4000", "not a url"]) {
      const res = await register({
        token: reg.sessionId,
        hostId: reg.hostId,
        baseUrl,
        hostname: "old-agent",
      });
      expect(res.statusCode).toBe(200);
      reg.sessionId = res.json().session_id;
      expect(res.json()).not.toHaveProperty("session_secret");
    }
    expect(getHostRow(app, reg.hostId)).not.toHaveProperty("baseUrl");
  });

  it("renews a session when hostId + the current session id are presented", async () => {
    const registered = createPairedHost(app, { hostname: "x" });

    const renewed = await register({
      token: registered.sessionId,
      hostId: registered.hostId,
      baseUrl: "http://10.0.0.9:4000",
      hostname: "x",
    });
    expect(renewed.statusCode).toBe(200);
    const renewedBody = renewed.json();
    expect(renewedBody.host_id).toBe(registered.hostId);
    expect(renewedBody.session_id).not.toBe(registered.sessionId);
  });

  // The same platform refresh over both renewal credentials: the session id
  // and the machine credential, each rotated by the renewal before it.
  it.each([
    {
      via: "session",
      baseUrl: "http://10.0.0.19:4000",
      first: (reg: ReturnType<typeof createPairedHost>) => ({ token: reg.sessionId }),
      next: (body: Record<string, string>) => ({ token: body.session_id }),
    },
    {
      via: "machine-credential",
      baseUrl: "http://10.0.0.20:4000",
      first: (reg: ReturnType<typeof createPairedHost>) => ({
        machineCredential: reg.machineCredential,
      }),
      next: (body: Record<string, string>) => ({ machineCredential: body.machine_credential }),
    },
  ])(
    "refreshes hosts.platform on $via renewal and preserves it when omitted",
    async ({ baseUrl, first, next }) => {
      const registered = createPairedHost(app, { hostname: "x", platform: "linux" });
      expect(getHostRow(app, registered.hostId)?.platform).toBe("linux");
      const renewal = { hostId: registered.hostId, baseUrl, hostname: "x" };

      const updated = await register({ ...first(registered), ...renewal, platform: "darwin" });
      expect(updated.statusCode).toBe(200);
      expect(getHostRow(app, registered.hostId)?.platform).toBe("darwin");

      const omitted = await register({ ...next(updated.json()), ...renewal });
      expect(omitted.statusCode).toBe(200);
      expect(getHostRow(app, registered.hostId)?.platform).toBe("darwin");
    },
  );

  it("force-reconnects the events subscription after a session renewal", async () => {
    await app.ready();
    const registered = createPairedHost(app, { hostname: "x" });

    const spy = vi.spyOn(app, "reconfigureRemoteEventSubscriptions").mockImplementation(() => {});
    await register({
      token: registered.sessionId,
      hostId: registered.hostId,
      baseUrl: "http://10.0.0.52:4000",
      hostname: "x",
    });

    expect(spy).toHaveBeenCalledWith({ forceReconnect: [registered.hostId] });
  });

  it("401s a renewal with a stale/wrong session id, without falling back to bootstrap validation", async () => {
    const created = await seedHost(app, { name: "no-fallback", baseUrl: null });
    const res = await register({
      token: "claim-bootstrap-secret",
      hostId: created.id,
      baseUrl: "http://10.0.0.10:4000",
      hostname: "x",
    });
    expect(res.statusCode).toBe(401);
  });

  it("400s a missing required field", async () => {
    const res = await register({ token: "x", baseUrl: "http://x:1" }); // no hostname
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /api/internal/deregister (issue #248 / roadmap 7.3)", () => {
  async function registerAgent() {
    await app.ready();
    const reg = createPairedHost(app, { hostname: "x" });
    return { hostId: reg.hostId, sessionId: reg.sessionId };
  }

  it("marks the host offline immediately when the current session id is presented", async () => {
    const agent = await registerAgent();

    expect(app.hostHeartbeatTracker?.getHealth(agent.hostId).status).toBe("pending");

    const res = await deregister(agent);
    expect(res.statusCode).toBe(204);
    expect(app.hostHeartbeatTracker?.getHealth(agent.hostId).status).toBe("offline");
  });

  it("401s with a wrong session id and does not mark the host offline", async () => {
    const { hostId } = await registerAgent();

    const res = await deregister({ hostId, sessionId: "not-the-right-session-id" });
    expect(res.statusCode).toBe(401);
    expect(app.hostHeartbeatTracker?.getHealth(hostId).status).toBe("pending");
  });

  it("401s for an unknown hostId", async () => {
    const res = await deregister({ hostId: "does-not-exist", sessionId: "anything" });
    expect(res.statusCode).toBe(401);
  });

  it("400s a missing required field", async () => {
    const res = await deregister({ hostId: "x" }); // no sessionId
    expect(res.statusCode).toBe(400);
  });

  it("does not delete the host row or its projects (status-only, unlike DELETE /api/hosts/:id?cascade=true)", async () => {
    const agent = await registerAgent();

    const res = await deregister(agent);
    expect(res.statusCode).toBe(204);
    expect(getHostRow(app, agent.hostId)).toBeDefined();
  });

  it("revokes the session credential — a repeat deregister with the same session id 401s", async () => {
    const agent = await registerAgent();

    expect((await deregister(agent)).statusCode).toBe(204);
    expect((await deregister(agent)).statusCode).toBe(401);
  });

  it("revokes the session credential — the deregistered session can no longer renew", async () => {
    const agent = await registerAgent();

    await deregister(agent);

    const renewal = await register({
      token: agent.sessionId,
      hostId: agent.hostId,
      baseUrl: "http://10.0.1.5:4000",
      hostname: "x",
    });
    expect(renewal.statusCode).toBe(401);
  });
});

// Issue #3617 — the per-host token claim is gone. A fresh registration that
// presents a host row's static per-host token is refused with a message that
// points at pairing, whatever state the row is in, and nothing about any row
// changes. (Issue #3439 had already refused the claim for a row with a live
// identity; now no row is claimable at all.) test/setup.ts gives this file
// its own SQLite database.

describe("a per-host token is refused at register (issue #3617)", () => {
  const snapshot = () => ({
    hosts: app.db.select().from(hosts).all(),
    events: app.db.select().from(hostIdentityEvents).all(),
  });

  const expectRefused = (res: Awaited<ReturnType<typeof registerBox>>) => {
    expect(res.statusCode).toBe(401);
    expect(res.json().message).toBe(PER_HOST_TOKEN_REFUSED);
    expect(res.json().message).toMatch(/pair this host/);
    expect(res.json().message).toMatch(/Add host/);
    expect(res.json().message).toMatch(/Re-pair/);
  };

  it.each([
    { kind: "no identity", baseUrl: null, revoke: false },
    { kind: "a live identity", baseUrl: "http://127.0.0.1:1", revoke: false },
    { kind: "a revoked identity", baseUrl: "http://127.0.0.1:1", revoke: true },
  ])("refuses the token of a row with $kind and changes no row", async ({ baseUrl, revoke }) => {
    const created = {
      ...((await seedHostResponse(app, { name: "legacy", baseUrl })).json() as { id: string }),
      // The row stores no token any more (#3619); any token is refused alike.
      token: "legacy-per-host-token",
    };
    if (revoke) {
      app.db
        .update(hosts)
        .set({ machineCredentialEnc: null, machineCredentialRevokedAt: new Date() })
        .where(eq(hosts.id, created.id))
        .run();
    }
    const before = snapshot();

    // Every shape of a fresh registration: with and without an address, and
    // with and without asking for a machine identity.
    expectRefused(await registerBox({ token: created.token, wantsMachineCredential: true }));
    expectRefused(await registerBox({ token: created.token, baseUrl: "http://127.0.0.1:2" }));
    expectRefused(await registerBox({ token: created.token }));

    expect(snapshot()).toEqual(before);
  });

  it("answers an unknown token with the same refusal", async () => {
    await seedHostResponse(app, { name: "other" });
    const before = snapshot();

    expectRefused(
      await registerBox({
        token: crypto.randomBytes(32).toString("hex"),
        wantsMachineCredential: true,
      }),
    );

    expect(snapshot()).toEqual(before);
  });
});

// Issue #2568 — persistent machine identity and renewable machine credentials.
// test/setup.ts gives this file its own SQLite database.
describe("machine identity (issue #2568)", () => {
  const enrolledRows = () =>
    app.db
      .select()
      .from(hosts)
      .all()
      .filter((h) => h.origin === "enrolled");

  const registerIdentity = (payload: Record<string, unknown>) =>
    registerBox({ baseUrl: "http://10.1.0.1:4000", ...payload });

  // Every enrollment below names its own baseUrl.
  const enroll = (payload: Record<string, unknown>) => pairWithCode(payload);

  it("issues a credential once on enrollment and stores it on the host row", async () => {
    const res = await enroll({ baseUrl: "http://10.1.0.10:4000" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.machine_credential).toMatch(/^[0-9a-f]{64}$/);
    const row = getHostRow(app, body.host_id)!;
    expect(row.machineCredentialEnc).toBeTruthy();
    expect(app.encryption.decryptString(row.machineCredentialEnc!)).toBe(body.machine_credential);
    expect(listHosts(app).find((h) => h.id === body.host_id)?.hasMachineIdentity).toBe(true);
  });

  it("keeps one host row across repeated registration with the identity", async () => {
    const first = (await enroll({ baseUrl: "http://10.1.0.20:4000" })).json();
    const before = enrolledRows().length;
    let credential = first.machine_credential as string;
    for (let i = 0; i < 3; i++) {
      const res = await registerIdentity({
        hostId: first.host_id,
        machineCredential: credential,
        baseUrl: "http://10.1.0.20:4000",
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.host_id).toBe(first.host_id);
      expect(body.machine_credential).not.toBe(credential);
      credential = body.machine_credential;
    }
    expect(enrolledRows().length).toBe(before);
  });

  it("gives two agents with the same advertised URL distinct identities", async () => {
    const a = (await enroll({ baseUrl: "http://shared.example:4000", hostname: "clone" })).json();
    const b = (await enroll({ baseUrl: "http://shared.example:4000", hostname: "clone" })).json();
    expect(a.host_id).not.toBe(b.host_id);
    expect(a.machine_credential).not.toBe(b.machine_credential);
    // A's credential does not authenticate B's row.
    const cross = await registerIdentity({
      hostId: b.host_id,
      machineCredential: a.machine_credential,
    });
    expect(cross.statusCode).toBe(401);
  });

  it("accepts the previous credential after a lost renewal response", async () => {
    const first = (await enroll({ baseUrl: "http://10.1.0.30:4000" })).json();
    // Renewal whose response the agent never receives.
    const lost = (
      await registerIdentity({ hostId: first.host_id, machineCredential: first.machine_credential })
    ).json();
    // The agent retries with the credential it still holds.
    const retry = await registerIdentity({
      hostId: first.host_id,
      machineCredential: first.machine_credential,
    });
    expect(retry.statusCode).toBe(200);
    // It converges on the credential already issued rather than rotating again.
    expect(retry.json().machine_credential).toBe(lost.machine_credential);
    // And that credential works.
    const next = await registerIdentity({
      hostId: first.host_id,
      machineCredential: retry.json().machine_credential,
    });
    expect(next.statusCode).toBe(200);
  });

  it("drops the previous credential once the grace period has passed", async () => {
    const first = (await enroll({ baseUrl: "http://10.1.0.31:4000" })).json();
    await registerIdentity({ hostId: first.host_id, machineCredential: first.machine_credential });
    app.db
      .update(hosts)
      .set({ machineCredentialRotatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
      .where(eq(hosts.id, first.host_id))
      .run();
    const res = await registerIdentity({
      hostId: first.host_id,
      machineCredential: first.machine_credential,
    });
    expect(res.statusCode).toBe(401);
  });

  it("treats revocation as final", async () => {
    // A legacy row's per-host token, presented after the revoke below.
    await seedHost(app, { name: "claimable", baseUrl: null });
    const first = (await enroll({ baseUrl: "http://10.1.0.40:4000" })).json();
    const created = { id: first.host_id as string };

    const revoke = await app.inject({ method: "POST", url: `/api/hosts/${created.id}/revoke` });
    expect(revoke.statusCode).toBe(204);

    const renew = await registerIdentity({
      hostId: created.id,
      machineCredential: first.machine_credential,
    });
    expect(renew.statusCode).toBe(401);
    // No per-host token wins the identity back (#3617: none claims anything).
    const reclaim = await registerIdentity({
      token: "claim-token",
      wantsMachineCredential: true,
      baseUrl: "http://10.1.0.40:4000",
    });
    expect(reclaim.statusCode).toBe(401);
    expect(listHosts(app).find((h) => h.id === created.id)?.machineIdentityRevoked).toBe(true);
  });

  it("404s revoking an unknown host and refuses the local host", async () => {
    const unknown = await app.inject({ method: "POST", url: "/api/hosts/nope/revoke" });
    expect(unknown.statusCode).toBe(404);
    const local = await app.inject({ method: "POST", url: "/api/hosts/local/revoke" });
    expect(local.statusCode).toBe(400);
  });

  it("401s an unknown host id or a wrong credential", async () => {
    const first = (await enroll({ baseUrl: "http://10.1.0.50:4000" })).json();
    expect(
      (await registerIdentity({ hostId: "ghost", machineCredential: first.machine_credential }))
        .statusCode,
    ).toBe(401);
    expect(
      (await registerIdentity({ hostId: first.host_id, machineCredential: "0".repeat(64) }))
        .statusCode,
    ).toBe(401);
  });

  it("400s a registration with neither token nor credential", async () => {
    expect((await registerIdentity({})).statusCode).toBe(400);
    expect((await registerIdentity({ machineCredential: "x" })).statusCode).toBe(400);
  });

  // Issue #2572 — an outbound-capable agent advertises no address.
  describe("registration without an advertised URL (issue #2572)", () => {
    const registerNoUrl = (payload: Record<string, unknown>) =>
      register({ hostname: "laptop", ...payload });

    const pairNoUrl = () => pairWithCode({ hostname: "laptop" });

    it("enrolls a host with no baseUrl and keeps it addressable as a remote host", async () => {
      const res = await pairNoUrl();
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const row = getHostRow(app, body.host_id)!;
      expect(row).not.toHaveProperty("baseUrl");
      expect(row.origin).toBe("enrolled");
      expect(listHosts(app).find((h) => h.id === body.host_id)?.hasMachineIdentity).toBe(true);
      // Reached over its channel, so a client exists; an inbound-only call is
      // refused as unreachable instead of dialing nothing.
      const client = getRemoteHostClient(app, body.host_id);
      await expect(client.config.devServerStatus(1, "http")).rejects.toBeInstanceOf(
        HostUnreachableError,
      );
      expect(await client.ping()).toBe(false);
    });

    it("gives two url-less agents their own rows (identity, not address)", async () => {
      const a = (await pairNoUrl()).json();
      const b = (await pairNoUrl()).json();
      expect(a.host_id).not.toBe(b.host_id);
    });

    it("keeps identity on a rerun: renewal without a URL reuses the row", async () => {
      const first = (await enroll({ baseUrl: "http://10.1.0.90:4000" })).json();
      const res = await registerNoUrl({
        hostId: first.host_id,
        machineCredential: first.machine_credential,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().host_id).toBe(first.host_id);
    });

    // Issue #3617 — a bootstrap token is refused with the pairing message
    // before the address is even looked at.
    it("refuses a legacy registration (no machine identity) without a URL", async () => {
      const res = await registerNoUrl({ token: "fleet-secret" });
      expect(res.statusCode).toBe(401);
      expect(res.json().message).toMatch(/pair this host/);
    });
  });
});

// Issue #2452 — the credential transitions have deterministic results, and
// none of them lets stale bootstrap state win back revoked authority:
//   renewal         every identity-authenticated renewal rotates the credential
//   revoke          POST /api/hosts/:id/revoke — final
// plus a primary restart, which must change none of those outcomes. The
// per-host token re-arm (rotate-token) was removed in #3617: re-pairing is the
// only way back. test/setup.ts gives this file its own SQLite database.
const HOUR = 60 * 60 * 1000;

describe("credential transitions (issue #2452)", () => {
  const renew = (hostId: string, machineCredential: string, extra = {}) =>
    registerBox({ hostId, machineCredential, ...extra });
  const post = (url: string) => app.inject({ method: "POST", url });

  // A host paired from a one-time code (the only way a host gets a machine
  // credential since #3617).
  async function pairedHost(name: string) {
    const paired = await pairWithCode({ hostname: name });
    expect(paired.statusCode).toBe(200);
    const first = paired.json() as { host_id: string; machine_credential: string };
    return { id: first.host_id, first };
  }

  describe("renewal", () => {
    it("rotates the credential on every renewal and keeps the previous one valid for the 24 h grace only", async () => {
      const { id, first } = await pairedHost("renewing");
      expect(first.host_id).toBe(id);
      const second = (await renew(id, first.machine_credential)).json();
      const third = (await renew(id, second.machine_credential)).json();
      const creds = [first, second, third].map((r) => r.machine_credential as string);
      expect(new Set(creds).size).toBe(3);

      // Only one previous credential is honoured: the one just replaced.
      const stale = await renew(id, first.machine_credential);
      expect(stale.statusCode).toBe(401);
      const prev = await renew(id, second.machine_credential);
      expect(prev.statusCode).toBe(200);
      // ...converging on the credential already issued, not rotating further.
      expect(prev.json().machine_credential).toBe(third.machine_credential);

      app.db
        .update(hosts)
        .set({ machineCredentialRotatedAt: new Date(Date.now() - 25 * HOUR) })
        .where(eq(hosts.id, id))
        .run();
      expect((await renew(id, second.machine_credential)).statusCode).toBe(401);
      // The current credential never depended on the grace window.
      expect((await renew(id, third.machine_credential)).statusCode).toBe(200);
    });

    it("rejects an expired credential", async () => {
      const { id, first } = await pairedHost("expiring");
      app.db
        .update(hosts)
        .set({ machineCredentialExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(hosts.id, id))
        .run();
      expect((await renew(id, first.machine_credential)).statusCode).toBe(401);
    });

    it("survives a primary restart: the rotated credential and one row remain", async () => {
      const { id, first } = await pairedHost("restarting");
      const rotated = (await renew(id, first.machine_credential)).json();
      const rows = listHosts(app).length;

      await app.close();
      app = await buildApp();

      expect(listHosts(app)).toHaveLength(rows);
      const afterRestart = await renew(id, rotated.machine_credential);
      expect(afterRestart.statusCode).toBe(200);
      expect(afterRestart.json().host_id).toBe(id);
      expect(listHosts(app)).toHaveLength(rows);
    });
  });

  describe("revocation", () => {
    it("is final: no credential slot regains the host, and a token registration is refused outright, across a restart", async () => {
      const { id, first } = await pairedHost("revoked");
      // A legacy row's per-host token: with no hostId it exercises the blanket
      // per-host-token refusal (#3617), not the revocation itself.
      await seedHost(app, { name: "legacy-token" });
      const token = "legacy-per-host-token";
      const rotated = (await renew(id, first.machine_credential)).json();

      expect((await post(`/api/hosts/${id}/revoke`)).statusCode).toBe(204);
      // Idempotent.
      expect((await post(`/api/hosts/${id}/revoke`)).statusCode).toBe(204);

      const attempts = async () => [
        // current credential, grace-slot credential (revocation), then a token
        // registration with and without asking for identity (blanket refusal)
        (await renew(id, rotated.machine_credential)).statusCode,
        (await renew(id, first.machine_credential)).statusCode,
        (await registerBox({ token, wantsMachineCredential: true })).statusCode,
        (await registerBox({ token, baseUrl: "http://10.2.0.1:4000" })).statusCode,
      ];
      expect(await attempts()).toEqual([401, 401, 401, 401]);

      await app.close();
      app = await buildApp();
      expect(await attempts()).toEqual([401, 401, 401, 401]);
      const row = getHostRow(app, id)!;
      expect(row.machineCredentialEnc).toBeNull();
      expect(row.machineCredentialPrevEnc).toBeNull();
      expect(row.sessionIdEnc).toBeNull();
    });

    it("does not let a new pairing take over a revoked row", async () => {
      const enrolled = (await pairWithCode({ baseUrl: "http://10.2.0.1:4000" })).json();
      await post(`/api/hosts/${enrolled.host_id}/revoke`);
      const before = listHosts(app).length;
      const again = await pairWithCode({ baseUrl: "http://10.2.0.1:4000" });
      // A fresh pairing is a NEW host, never the revoked identity.
      expect(again.statusCode).toBe(200);
      expect(again.json().host_id).not.toBe(enrolled.host_id);
      expect(listHosts(app)).toHaveLength(before + 1);
      expect((await renew(enrolled.host_id, enrolled.machine_credential)).statusCode).toBe(401);
    });
  });

  // Issue #3617 — the per-host token re-arm is gone: a revoked host stays
  // revoked until it is re-paired.
  it("offers no rotate-token re-arm for a revoked host", async () => {
    const { id, first } = await pairedHost("no-rearm");
    await post(`/api/hosts/${id}/revoke`);
    expect((await post(`/api/hosts/${id}/rotate-token`)).statusCode).toBe(404);
    expect(listHosts(app).find((h) => h.id === id)?.machineIdentityRevoked).toBe(true);
    expect((await renew(id, first.machine_credential)).statusCode).toBe(401);
  });

  it("offers no operator endpoint that rotates a machine credential directly", async () => {
    const { id } = await pairedHost("no-rotate-endpoint");
    for (const suffix of ["rotate-credential", "rotate-machine-credential", "credential"]) {
      const res = await post(`/api/hosts/${id}/${suffix}`);
      expect(res.statusCode, suffix).toBe(404);
    }
  });
});
