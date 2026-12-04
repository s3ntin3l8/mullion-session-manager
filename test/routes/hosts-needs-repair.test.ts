import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import { buildApp } from "../../src/app.js";
import { hosts } from "../../src/db/schema.js";
import { createPairedHost, revokeMachineIdentity } from "../../src/services/host-registry.js";

// Issue #3619 (follows #3476, #3578) — a row with no machine identity (an old
// manual-token or legacy-agent row) is never deleted: it stays listed and
// editable, and is reported as needing re-pair. The upgrade from rows that
// still carried an address or token is covered by
// test/db/hosts-drop-address-migration.test.ts.
describe("GET /api/hosts: needsRepair (issue #3619)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeEach(async () => {
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
  });

  /** A host row with no machine identity. */
  function legacyHost(name: string, origin: "enrolled" | "manual") {
    const id = crypto.randomUUID();
    app.db.insert(hosts).values({ id, name, origin, approvedAt: new Date() }).run();
    return id;
  }

  const listHosts = async () =>
    (await app.inject({ method: "GET", url: "/api/hosts" })).json() as {
      id: string;
      needsRepair: boolean;
      machineIdentityRevoked: boolean;
    }[];

  it("flags a remote host with no machine identity, and never a paired host or the primary", async () => {
    const legacyId = legacyHost("legacy", "enrolled");
    const paired = createPairedHost(app, { hostname: "paired-agent" });

    const list = await listHosts();
    const byId = (id: string) => list.find((h) => h.id === id)!;
    expect(byId(legacyId).needsRepair).toBe(true);
    expect(byId(paired.hostId).needsRepair).toBe(false);
    expect(byId("local").needsRepair).toBe(false);
  });

  it("changes nothing else about such a host: it is still listed, and still editable", async () => {
    const legacyId = legacyHost("still-here", "manual");
    const renamed = await app.inject({
      method: "PATCH",
      url: `/api/hosts/${legacyId}`,
      payload: { name: "renamed" },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: "renamed", needsRepair: true });
    expect(renamed.json()).not.toHaveProperty("baseUrl");

    expect((await listHosts()).some((h) => h.id === legacyId)).toBe(true);
  });

  it("ignores an address an older client still sends with a PATCH", async () => {
    const paired = createPairedHost(app, { hostname: "box" });
    const res = await app.inject({
      method: "PATCH",
      url: `/api/hosts/${paired.hostId}`,
      payload: { name: "box-2", baseUrl: "http://169.254.169.254" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: "box-2" });
    expect(res.json()).not.toHaveProperty("baseUrl");
  });

  it("does not flag a revoked host: it keeps its revoked display", async () => {
    const paired = createPairedHost(app, { hostname: "revoked-outbound" });
    expect(revokeMachineIdentity(app, paired.hostId)).toBe(true);

    const host = (await listHosts()).find((h) => h.id === paired.hostId)!;
    expect(host.needsRepair).toBe(false);
    expect(host.machineIdentityRevoked).toBe(true);
  });

  it("answers 409 with the re-pair hint for a per-host operation on a host that needs re-pair", async () => {
    const legacyId = legacyHost("old-box", "manual");
    const res = await app.inject({ method: "GET", url: `/api/hosts/${legacyId}/config` });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/no machine identity — re-pair it/);
  });
});
