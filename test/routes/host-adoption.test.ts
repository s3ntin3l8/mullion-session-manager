import { describe, it, expect, vi } from "vitest";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { hosts, projects, sessions } from "../../src/db/schema.js";
import {
  createPairedHost,
  getHostRow,
  renewMachineCredential,
  rePairHost,
} from "../../src/services/host-registry.js";
import { type App, listedHost, open, useHostsRouteApps } from "../helpers/hosts-routes.js";

// Issue #3181 — a re-paired machine is recognised by a fingerprint hint; the
// operator then adopts the old host. Never automatic.
useHostsRouteApps();

const FP = "a".repeat(64);
const FP2 = "b".repeat(64);

function pair(app: App, opts: { fp?: string; platform?: string; ageSec?: number } = {}) {
  const { hostId } = createPairedHost(app, {
    hostname: `h-${crypto.randomUUID()}`,
    platform: opts.platform ?? "win32",
    machineFingerprint: opts.fp,
  });
  if (opts.ageSec) {
    app.db
      .update(hosts)
      .set({ createdAt: new Date(Date.now() - opts.ageSec * 1000) })
      .where(eq(hosts.id, hostId))
      .run();
  }
  return hostId;
}

function addProject(app: App, hostId: string, extra: Partial<typeof projects.$inferInsert> = {}) {
  return app.db
    .insert(projects)
    .values({ name: `p-${crypto.randomUUID()}`, cwd: "/work/p", hostId, ...extra })
    .returning()
    .get();
}

// The background sweep rewrites tracker state, so pin the verdicts instead.
async function health(app: App, verdicts: Record<string, "online" | "offline">) {
  await app.ready();
  const tracker = app.hostHeartbeatTracker!;
  const real = tracker.getHealth.bind(tracker);
  vi.spyOn(tracker, "getHealth").mockImplementation((id: string) => {
    const status = verdicts[id];
    return status ? { status, lastSeenAt: null, lastCheckedAt: null } : real(id);
  });
}

const adopt = (app: App, n: string, o: string) =>
  app.inject({ method: "POST", url: `/api/hosts/${n}/adopt/${o}` });

describe("hosts route: fingerprint match and adopt (issue #3181)", () => {
  it("flags the older row with the same fingerprint and platform, with and without an identity", async () => {
    const app = await open();
    const oldId = pair(app, { fp: FP, ageSec: 60 });
    const fresh = pair(app, { fp: FP });
    await health(app, { [oldId]: "offline", [fresh]: "online" });
    const row = await listedHost(app, fresh);
    expect(row?.possibleDuplicateOf).toEqual([oldId]);
    expect(row?.duplicateReason).toBe("machine");
    expect((await listedHost(app, oldId))?.possibleDuplicateOf).toEqual([]);
  });

  it("does not flag a different platform, a different fingerprint, an online old row or one with a live session", async () => {
    const app = await open();
    const diffPlatform = pair(app, { fp: FP, platform: "linux", ageSec: 90 });
    const diffFp = pair(app, { fp: FP2, ageSec: 80 });
    const online = pair(app, { fp: FP, ageSec: 70 });
    const noFp = pair(app, { ageSec: 60 });
    const fresh = pair(app, { fp: FP });
    await health(app, {
      [diffPlatform]: "offline",
      [diffFp]: "offline",
      [noFp]: "offline",
      [online]: "online",
      [fresh]: "online",
    });
    const row = await listedHost(app, fresh);
    expect(row?.possibleDuplicateOf).toEqual([]);
    expect(row?.duplicateReason).toBeNull();
  });

  it("does not flag an old row with a live session, own or inherited from its project", async () => {
    const app = await open();
    const ownSession = pair(app, { fp: FP, ageSec: 90 });
    const inherited = pair(app, { fp: FP, ageSec: 80 });
    const fresh = pair(app, { fp: FP });
    await health(app, { [ownSession]: "offline", [inherited]: "offline", [fresh]: "online" });
    const p1 = addProject(app, "local");
    app.db
      .insert(sessions)
      .values({ projectId: p1.id, command: "bash", hostId: ownSession, status: "active" })
      .run();
    const p2 = addProject(app, inherited);
    app.db.insert(sessions).values({ projectId: p2.id, command: "bash", status: "active" }).run();
    expect((await listedHost(app, fresh))?.possibleDuplicateOf).toEqual([]);
    expect((await adopt(app, fresh, ownSession)).statusCode).toBe(409);
  });

  it("flags nothing for a fingerprint two online hosts report (cloned image)", async () => {
    const app = await open();
    const oldId = pair(app, { fp: FP, ageSec: 90 });
    const cloneA = pair(app, { fp: FP, ageSec: 60 });
    const cloneB = pair(app, { fp: FP });
    await health(app, { [oldId]: "offline", [cloneA]: "online", [cloneB]: "online" });
    expect((await listedHost(app, cloneB))?.possibleDuplicateOf).toEqual([]);
    expect((await adopt(app, cloneB, oldId)).statusCode).toBe(409);
  });

  it("adopt moves host_cwds, host_cwds_meta and host_id and deletes the old row", async () => {
    const app = await open();
    const oldId = pair(app, { fp: FP, ageSec: 60 });
    const fresh = pair(app, { fp: FP });
    const other = pair(app, { fp: FP2 });
    await health(app, { [oldId]: "offline", [fresh]: "online", [other]: "online" });
    // owned by the old host, with a mapping on another host
    const owned = addProject(app, oldId, {
      hostCwds: JSON.stringify({ [other]: "/other/p" }),
      hostCwdsMeta: JSON.stringify({ auto: [oldId], declined: [], managed: [oldId] }),
    });
    // mapped on the old host only
    const mapped = addProject(app, "local", {
      hostCwds: JSON.stringify({ [oldId]: "C:\\old" }),
      hostCwdsMeta: JSON.stringify({ auto: [], declined: [oldId], managed: [] }),
    });
    // mapped on both: the new path wins
    const both = addProject(app, "local", {
      hostCwds: JSON.stringify({ [oldId]: "C:\\old", [fresh]: "C:\\new" }),
    });

    // owned by the old host while the new host already has its own path
    const ownedBoth = addProject(app, oldId, {
      hostCwds: JSON.stringify({ [fresh]: "/own/new" }),
      hostCwdsMeta: JSON.stringify({ auto: [], declined: [oldId, fresh], managed: [] }),
    });

    const res = await adopt(app, fresh, oldId);
    expect(res.statusCode).toBe(200);
    expect(getHostRow(app, oldId)).toBeUndefined();

    const get = (id: number) => app.db.select().from(projects).where(eq(projects.id, id)).get()!;
    expect(get(owned.id).hostId).toBe(fresh);
    expect(JSON.parse(get(owned.id).hostCwds!)).toEqual({ [other]: "/other/p" });
    expect(JSON.parse(get(owned.id).hostCwdsMeta!)).toEqual({
      auto: [fresh],
      declined: [],
      managed: [fresh],
    });
    expect(JSON.parse(get(mapped.id).hostCwds!)).toEqual({ [fresh]: "C:\\old" });
    // the old decline would contradict the entry it just moved
    expect(get(mapped.id).hostCwdsMeta).toBeNull();
    expect(JSON.parse(get(both.id).hostCwds!)).toEqual({ [fresh]: "C:\\new" });
    expect(get(ownedBoth.id).cwd).toBe("/own/new");
    expect(JSON.stringify(get(ownedBoth.id))).not.toContain(oldId);
    expect(get(ownedBoth.id).hostCwdsMeta ?? "").not.toContain(fresh);
    for (const p of [owned, mapped, both]) {
      expect(JSON.stringify(get(p.id))).not.toContain(oldId);
    }
  });

  it("refuses an unflagged pair, unknown hosts and local, changing nothing", async () => {
    const app = await open();
    const a = pair(app, { fp: FP, ageSec: 60 });
    const b = pair(app, { fp: FP2 });
    await health(app, { [a]: "offline", [b]: "online" });
    const p = addProject(app, a);
    expect((await adopt(app, b, a)).statusCode).toBe(409);
    expect((await adopt(app, b, "nope")).statusCode).toBe(404);
    expect((await adopt(app, "nope", a)).statusCode).toBe(404);
    expect((await adopt(app, "local", a)).statusCode).toBe(409);
    expect(getHostRow(app, a)).toBeDefined();
    expect(app.db.select().from(projects).where(eq(projects.id, p.id)).get()!.hostId).toBe(a);
  });

  it("a host that omits machineFingerprint behaves as before (no machine flag)", async () => {
    const app = await open();
    const oldId = pair(app, { ageSec: 60 });
    const fresh = pair(app);
    await health(app, { [oldId]: "offline", [fresh]: "online" });
    expect((await listedHost(app, fresh))?.possibleDuplicateOf).toEqual([]);
  });

  it("keeps the fingerprint across renewal and re-pair, and refreshes it when reported", async () => {
    const app = await open();
    const reg = createPairedHost(app, { hostname: "h", platform: "win32", machineFingerprint: FP });
    const stored = () =>
      JSON.parse(app.db.select().from(hosts).where(eq(hosts.id, reg.hostId)).get()!.agentMetadata!)
        .machineFingerprint;
    expect(stored()).toBe(FP);
    // A report without one (older agent, unreadable OS id) must not erase it.
    const renewed = renewMachineCredential(app, reg.hostId, reg.machineCredential!, {
      hostname: "h",
    });
    expect(stored()).toBe(FP);
    expect(renewed).not.toBeNull();
    rePairHost(app, reg.hostId, { hostname: "h", machineFingerprint: FP2 });
    expect(stored()).toBe(FP2);
  });

  it("rejects a malformed machineFingerprint on register and pair", async () => {
    const app = await open();
    const register = await app.inject({
      method: "POST",
      url: "/api/internal/register",
      payload: { hostname: "h", token: "t", hostId: "x", machineFingerprint: "not-hex" },
    });
    expect(register.statusCode).toBe(400);
    const pairRes = await app.inject({
      method: "POST",
      url: "/api/internal/pair",
      payload: {
        code: "x",
        requestId: "12345678",
        hostname: "h",
        machineFingerprint: "A".repeat(64),
      },
    });
    expect(pairRes.statusCode).toBe(400);
  });
});
