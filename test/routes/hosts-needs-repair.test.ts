import { describe, it, expect } from "vitest";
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
  it("flags a remote host with no machine identity, and never a paired host or the primary", async () => {
    const app = await buildApp();
    try {
      const legacyId = crypto.randomUUID();
      app.db
        .insert(hosts)
        .values({ id: legacyId, name: "legacy", origin: "enrolled", approvedAt: new Date() })
        .run();
      const paired = createPairedHost(app, { hostname: "paired-agent" });

      const list = (await app.inject({ method: "GET", url: "/api/hosts" })).json() as {
        id: string;
        needsRepair: boolean;
      }[];
      const byId = (id: string) => list.find((h) => h.id === id)!;
      expect(byId(legacyId).needsRepair).toBe(true);
      expect(byId(paired.hostId).needsRepair).toBe(false);
      expect(byId("local").needsRepair).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("changes nothing else about such a host: it is still listed, and still editable", async () => {
    const app = await buildApp();
    try {
      const legacyId = crypto.randomUUID();
      app.db
        .insert(hosts)
        .values({ id: legacyId, name: "still-here", origin: "manual", approvedAt: new Date() })
        .run();
      const renamed = await app.inject({
        method: "PATCH",
        url: `/api/hosts/${legacyId}`,
        payload: { name: "renamed" },
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json()).toMatchObject({ name: "renamed", needsRepair: true });
      expect(renamed.json()).not.toHaveProperty("baseUrl");

      const list = (await app.inject({ method: "GET", url: "/api/hosts" })).json() as {
        id: string;
      }[];
      expect(list.some((h) => h.id === legacyId)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("ignores an address an older client still sends with a PATCH", async () => {
    const app = await buildApp();
    try {
      const paired = createPairedHost(app, { hostname: "box" });
      const res = await app.inject({
        method: "PATCH",
        url: `/api/hosts/${paired.hostId}`,
        payload: { name: "box-2", baseUrl: "http://169.254.169.254" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ name: "box-2" });
      expect(res.json()).not.toHaveProperty("baseUrl");
    } finally {
      await app.close();
    }
  });

  it("does not flag a revoked host: it keeps its revoked display", async () => {
    const app = await buildApp();
    try {
      const paired = createPairedHost(app, { hostname: "revoked-outbound" });
      expect(revokeMachineIdentity(app, paired.hostId)).toBe(true);

      const list = (await app.inject({ method: "GET", url: "/api/hosts" })).json() as {
        id: string;
        needsRepair: boolean;
        machineIdentityRevoked: boolean;
      }[];
      const host = list.find((h) => h.id === paired.hostId)!;
      expect(host.needsRepair).toBe(false);
      expect(host.machineIdentityRevoked).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("answers 409 with the re-pair hint for a per-host operation on a host that needs re-pair", async () => {
    const app = await buildApp();
    try {
      const legacyId = crypto.randomUUID();
      app.db
        .insert(hosts)
        .values({ id: legacyId, name: "old-box", origin: "manual", approvedAt: new Date() })
        .run();
      const res = await app.inject({ method: "GET", url: `/api/hosts/${legacyId}/config` });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toMatch(/no machine identity — re-pair it/);
    } finally {
      await app.close();
    }
  });
});
