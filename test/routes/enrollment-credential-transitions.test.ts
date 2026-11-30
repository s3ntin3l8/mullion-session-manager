import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { hosts } from "../../src/db/schema.js";
import { getHostRow, listHosts } from "../../src/services/host-registry.js";
import { seedHost } from "../helpers/hosts.js";

// Issue #2452 — the credential transitions have deterministic results, and
// none of them lets stale bootstrap state win back revoked authority:
//   renewal         every identity-authenticated renewal rotates the credential
//   revoke          POST /api/hosts/:id/revoke — final
// plus a primary restart, which must change none of those outcomes. The
// per-host token re-arm (rotate-token) was removed in #3617: re-pairing is the
// only way back.
const tmpDb = path.join(os.tmpdir(), `enrollment-transitions-test-${process.pid}.db`);
const HOUR = 60 * 60 * 1000;

describe("credential transitions (issue #2452)", () => {
  let app: FastifyInstance;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  beforeEach(async () => {
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  const register = (payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/internal/register",
      payload: { hostname: "box", ...payload },
    });
  const renew = (hostId: string, machineCredential: string, extra = {}) =>
    register({ hostId, machineCredential, ...extra });
  const post = (url: string) => app.inject({ method: "POST", url });

  // A host paired from a one-time code (the only way a host gets a machine
  // credential since #3617).
  async function pairedHost(name: string) {
    const pairing = await app.inject({ method: "POST", url: "/api/host-pairings", payload: {} });
    const { code } = pairing.json() as { code: string };
    const paired = await app.inject({
      method: "POST",
      url: "/api/internal/pair",
      payload: { code, requestId: crypto.randomUUID(), hostname: name },
    });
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
        (await register({ token, wantsMachineCredential: true })).statusCode,
        (await register({ token, baseUrl: "http://10.2.0.1:4000" })).statusCode,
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
      const pairing = await app.inject({ method: "POST", url: "/api/host-pairings", payload: {} });
      const { code } = pairing.json() as { code: string };
      const enrolled = (
        await app.inject({
          method: "POST",
          url: "/api/internal/pair",
          payload: {
            code,
            requestId: crypto.randomUUID(),
            hostname: "box",
            baseUrl: "http://10.2.0.1:4000",
          },
        })
      ).json();
      await post(`/api/hosts/${enrolled.host_id}/revoke`);
      const before = listHosts(app).length;
      const pairing2 = await app.inject({ method: "POST", url: "/api/host-pairings", payload: {} });
      const { code: code2 } = pairing2.json() as { code: string };
      const again = await app.inject({
        method: "POST",
        url: "/api/internal/pair",
        payload: {
          code: code2,
          requestId: crypto.randomUUID(),
          hostname: "box",
          baseUrl: "http://10.2.0.1:4000",
        },
      });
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
