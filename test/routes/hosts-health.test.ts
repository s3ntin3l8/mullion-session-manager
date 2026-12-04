import { describe, it, expect } from "vitest";
import { buildApp } from "../../src/app.js";
import { DEGRADED_AFTER_BUSY } from "../../src/services/host-heartbeat.js";
import { seedHostResponse } from "../helpers/hosts.js";

// What the Settings hosts panel reads: the "test connection" ping and the
// health fields on the host list (#2702).
describe("hosts route: ping and health (issue #2702)", () => {
  it("lists the reason a saturated host is degraded", async () => {
    const app = await buildApp();
    const created = await seedHostResponse(app, { name: "box-7", token: "t" });
    const id = created.json().id as string;
    // Past DEGRADED_AFTER_BUSY sweeps in a row the host is degraded, for a reason.
    app.hostHeartbeatTracker!.recordSuccess(id);
    for (let i = 0; i < DEGRADED_AFTER_BUSY; i++) app.hostHeartbeatTracker!.recordBusy(id);

    const list = await app.inject({ method: "GET", url: "/api/hosts" });
    const row = (
      list.json() as Array<{ id: string; health: string; healthReason: string | null }>
    ).find((h) => h.id === id)!;
    expect(row.health).toBe("degraded");
    expect(row.healthReason).toBe("channel saturated");

    await app.close();
  });
});
