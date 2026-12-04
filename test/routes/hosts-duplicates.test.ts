import { describe, it, expect, vi } from "vitest";
import crypto from "node:crypto";
import { buildApp } from "../../src/app.js";
import { hosts as hostsTable } from "../../src/db/schema.js";
import { createPairedHost } from "../../src/services/host-registry.js";

describe("hosts route: possible duplicates", () => {
  // Issue #2582 / #3619 — a row stores no address, so a re-paired agent is
  // matched to its older identity-less row by the self-reported hostname.
  it("GET /api/hosts marks a re-paired agent's older identity-less offline row as a possible duplicate", async () => {
    const app = await buildApp();
    try {
      const oldId = crypto.randomUUID();
      app.db
        .insert(hostsTable)
        .values({
          id: oldId,
          name: "moved",
          origin: "enrolled",
          agentMetadata: JSON.stringify({ hostname: "moved", capabilities: null }),
          approvedAt: new Date(),
          createdAt: new Date(Date.now() - 60_000),
        })
        .run();
      const fresh = createPairedHost(app, { hostname: "moved" });
      const byId = async (id: string) => {
        app.hostHeartbeatTracker?.markOffline(oldId);
        app.hostHeartbeatTracker?.recordSuccess(fresh.hostId);
        const list = (await app.inject({ method: "GET", url: "/api/hosts" })).json();
        return list.find((h: { id: string }) => h.id === id);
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
      const after = (await app.inject({ method: "GET", url: "/api/hosts" })).json();
      expect(after.find((h: { id: string }) => h.id === fresh.hostId).possibleDuplicateOf).toEqual(
        [],
      );
    } finally {
      await app.close();
    }
  });
});
