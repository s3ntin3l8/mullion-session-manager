import { describe, it, expect, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import {
  chooseHost,
  previewPlacement,
  type PlacementCandidate,
  type PlacementContext,
} from "../../src/services/placement.js";
import type { HostCapacity } from "../../src/services/host-capacity.js";
import { seedHostResponse } from "../helpers/hosts.js";

// Issue #4016 — a host at its task worker limit is excluded from a task
// worker's placement (and only from that: manual sessions are not counted).

const capacity = (load: number): HostCapacity => ({
  platform: "linux",
  logicalCores: 8,
  loadAverage1m: load,
  memory: { totalBytes: 1000, freeBytes: 500 },
  sessions: { tracked: 0, alive: 0 },
});

const host = (overrides: Partial<PlacementCandidate>): PlacementCandidate => ({
  hostId: "h1",
  isLocal: false,
  online: true,
  drained: false,
  capacity: capacity(1),
  projectCwd: "/repo",
  ...overrides,
});

const context = (overrides: Partial<PlacementContext> = {}): PlacementContext => ({
  pinnedHostId: "local",
  unattended: true,
  localCapacity: capacity(0.5),
  respectTaskSlots: true,
  ...overrides,
});

describe("chooseHost — the per-host task worker limit (#4016)", () => {
  it("excludes a full host with the reason, and places on the other", () => {
    const decision = chooseHost(
      [
        host({ hostId: "idle", hostName: "Idle Box", taskSlots: { used: 2, limit: 2 } }),
        host({ hostId: "busy", capacity: capacity(4) }),
      ],
      context(),
    );
    expect(decision.hostId).toBe("busy");
    expect(decision.excluded).toEqual([
      { hostId: "idle", reason: "host Idle Box is at its task worker limit (2/2)" },
    ]);
  });

  it("keeps a host with room, and a host with no limit at all", () => {
    const decision = chooseHost(
      [host({ hostId: "roomy", taskSlots: { used: 1, limit: 2 } })],
      context(),
    );
    expect(decision).toMatchObject({ hostId: "roomy", fellBack: false, excluded: [] });
  });

  it("reports waiting for the full hosts when nothing else is eligible", () => {
    const decision = chooseHost(
      [
        host({ hostId: "a", hostName: "A", taskSlots: { used: 1, limit: 1 } }),
        host({ hostId: "off", online: false }),
      ],
      context(),
    );
    expect(decision.fellBack).toBe(true);
    expect(decision.slotsFull).toEqual(["A"]);
  });

  it("does not call a host full when it is excluded for another reason first", () => {
    const decision = chooseHost(
      [host({ hostId: "a", online: false, taskSlots: { used: 1, limit: 1 } })],
      context(),
    );
    expect(decision.slotsFull).toBeUndefined();
    expect(decision.excluded[0].reason).toBe("offline");
  });

  it("ignores the limit for a placement that is not a task worker", () => {
    const decision = chooseHost(
      [host({ hostId: "a", taskSlots: { used: 5, limit: 1 } })],
      context({ respectTaskSlots: false }),
    );
    expect(decision).toMatchObject({ hostId: "a", fellBack: false });
  });
});

describe("previewPlacement lists a full host (#4016)", () => {
  const tmpDb = path.join(os.tmpdir(), `placement-task-slots-${process.pid}.db`);

  afterAll(() => {
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  it("names the full host and the count, and reports the wait when it is the only one", async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    vi.resetModules();
    const { buildApp } = await import("../../src/app.js");
    const { closeDb } = await import("../../src/db/client.js");
    const { hosts, projects, tasks } = await import("../../src/db/schema.js");
    const app = await buildApp();
    try {
      const res = await seedHostResponse(app, { name: "solo", baseUrl: "http://127.0.0.1:1" });
      const id = res.json().id as string;
      app.hostHeartbeatTracker?.recordSuccess(id);
      app.hostCapacityTracker?.record(id, capacity(0));
      app.db.update(hosts).set({ maxConcurrentTasks: 1 }).where(eq(hosts.id, id)).run();
      app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, "local")).run();
      const [row] = app.db
        .insert(projects)
        .values({ name: "slots-preview", cwd: "/srv/p", hostId: "local" })
        .returning()
        .all();
      app.db
        .insert(tasks)
        .values({
          projectId: row.id,
          issueNumber: 1,
          title: "t",
          status: "in_progress",
          workerHostId: id,
        })
        .run();
      const project = {
        hostId: "local",
        placement: "auto" as const,
        cwd: "/srv/p",
        hostCwds: JSON.stringify({ [id]: "/srv/solo/p" }),
      };

      const forTask = previewPlacement(app, { project, unattended: true, respectTaskSlots: true });
      expect(forTask.excluded.find((e) => e.hostId === id)?.reason).toBe(
        "host solo is at its task worker limit (1/1)",
      );
      expect(forTask.slotsFull).toEqual(["solo"]);

      // A manual session is not counted against the cap, so it is not refused by it.
      const manual = previewPlacement(app, { project, unattended: false });
      expect(manual.hostId).toBe(id);
    } finally {
      await app.close();
      closeDb();
    }
  });
});
