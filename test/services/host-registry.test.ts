import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { hosts, projects, sessions } from "../../src/db/schema.js";
import {
  LOCAL_HOST_ID,
  clearHostSession,
  createPairedHost,
  deleteHost,
  findPossibleDuplicateMatches,
  getHostRow,
  HostHasProjectsError,
  listHosts,
  renewMachineCredential,
  revokeMachineIdentity,
  rotateSession,
  UnknownHostError,
  updateHost,
  verifyHostSession,
} from "../../src/services/host-registry.js";

function createHost(app: Awaited<ReturnType<typeof buildApp>>, input: { name: string }) {
  const id = crypto.randomUUID();
  const [row] = app.db
    .insert(hosts)
    .values({
      id,
      name: input.name,
      origin: "manual",
      approvedAt: new Date(),
    })
    .returning()
    .all();
  return { id: row.id, origin: row.origin };
}

const tmpDb = path.join(os.tmpdir(), `host-registry-test-${process.pid}.db`);

describe("host-registry", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  it("seeds exactly the local host on a fresh DB", async () => {
    const app = await buildApp();
    expect(listHosts(app)).toEqual([expect.objectContaining({ id: LOCAL_HOST_ID, isLocal: true })]);
    await app.close();
  });

  it("updateHost leaves an existing session untouched", async () => {
    const app = await buildApp();
    const { hostId } = createPairedHost(app, { hostname: "i" });
    const before = getHostRow(app, hostId)!.sessionIdEnc;
    expect(before).not.toBeNull();

    updateHost(app, hostId, { name: "renamed" });

    expect(getHostRow(app, hostId)!.sessionIdEnc).toBe(before);
    await app.close();
  });

  it("updateHost returns undefined for an unknown id", async () => {
    const app = await buildApp();
    expect(updateHost(app, "nope", { name: "x" })).toBeUndefined();
    await app.close();
  });

  it("deleteHost refuses to delete the local host", async () => {
    const app = await buildApp();
    expect(() => deleteHost(app, LOCAL_HOST_ID)).toThrow(/local host/);
    await app.close();
  });

  it("deleteHost throws UnknownHostError for a missing id", async () => {
    const app = await buildApp();
    expect(() => deleteHost(app, "does-not-exist")).toThrow(UnknownHostError);
    await app.close();
  });

  it("deleteHost throws HostHasProjectsError when a remote host still owns projects", async () => {
    const app = await buildApp();
    const { seedHost } = await import("../helpers/hosts.js");
    const summary = await seedHost(app, { name: "c", baseUrl: "http://c:1", token: "t" });
    const projRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "p", cwd: "/x", hostId: summary.id },
    });
    expect(projRes.statusCode).toBe(201);
    expect(() => deleteHost(app, summary.id)).toThrow(HostHasProjectsError);
    await app.close();
  });

  it("deleteHost succeeds for a remote host with no projects", async () => {
    const app = await buildApp();
    const summary = createHost(app, { name: "d" });
    expect(() => deleteHost(app, summary.id)).not.toThrow();
    expect(getHostRow(app, summary.id)).toBeUndefined();
    await app.close();
  });

  it("createHost sets origin: manual, and local reports origin: manual too", async () => {
    const app = await buildApp();
    const summary = createHost(app, { name: "e" });
    expect(summary.origin).toBe("manual");
    expect(listHosts(app)).toContainEqual(
      expect.objectContaining({ id: LOCAL_HOST_ID, origin: "manual" }),
    );
    await app.close();
  });

  // Issue #3619 — a remote host with no machine credential at all needs
  // re-pairing; a revoked identity has its own display and is not flagged.
  describe("needsRepair (issue #3619)", () => {
    const flagOf = (app: Awaited<ReturnType<typeof buildApp>>, id: string) =>
      listHosts(app).find((h) => h.id === id)?.needsRepair;

    it("flags a remote host with no machine identity, and never the local host", async () => {
      const app = await buildApp();
      try {
        const manual = createHost(app, { name: "old" });
        expect(flagOf(app, manual.id)).toBe(true);
        expect(flagOf(app, LOCAL_HOST_ID)).toBe(false);
      } finally {
        await app.close();
      }
    });

    it("does not flag a paired host, or one whose identity an operator revoked", async () => {
      const app = await buildApp();
      try {
        const paired = createPairedHost(app, { hostname: "paired" });
        expect(flagOf(app, paired.hostId)).toBe(false);
        const { hostId } = createPairedHost(app, { hostname: "revoked" });
        expect(revokeMachineIdentity(app, hostId)).toBe(true);
        expect(flagOf(app, hostId)).toBe(false);
        expect(listHosts(app).find((h) => h.id === hostId)?.machineIdentityRevoked).toBe(true);
      } finally {
        await app.close();
      }
    });
  });

  // Issue #245 / roadmap 7.1 — agent-initiated registration & rotation.
  describe("createPairedHost / rotateSession", () => {
    // The grace slot is written by a renewal only (the per-host token claim
    // is gone, #3617). The window slides on use: the holder of the displaced credential stays
    // valid as long as it keeps presenting it, and it lapses 24 h after its
    // last presentation.
    it("slides the grace window on use and lapses it 24 h after the last presentation", async () => {
      const app = await buildApp();
      const input = { baseUrl: "http://a:4000", hostname: "a", wantsMachineCredential: true };
      const claimed = createPairedHost(app, input);
      const created = { id: claimed.hostId };
      // A renewal with the current credential rotates it: the credential the
      // agent holds becomes the grace copy.
      const rotated = renewMachineCredential(app, created.id, claimed.machineCredential!, input)!;
      expect(rotated.machineCredential).not.toBe(claimed.machineCredential);

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const t0 = Date.now();
        vi.setSystemTime(new Date(t0 + 12 * 3600_000));
        const graced = renewMachineCredential(app, created.id, claimed.machineCredential!, input);
        expect(graced).not.toBeNull();
        // Converges onto the already-issued current credential; it does not
        // rotate further.
        expect(graced!.machineCredential).toBe(rotated.machineCredential);
        // +24 h from the rotation, but only 12 h since the last presentation:
        // the window slid on that presentation, so it is still accepted.
        vi.setSystemTime(new Date(t0 + 24 * 3600_000));
        expect(
          renewMachineCredential(app, created.id, claimed.machineCredential!, input)
            ?.machineCredential,
        ).toBe(rotated.machineCredential);
        // 25 h with no presentation: the grace has lapsed.
        vi.setSystemTime(new Date(t0 + 49 * 3600_000));
        expect(
          renewMachineCredential(app, created.id, claimed.machineCredential!, input),
        ).toBeNull();
      } finally {
        vi.useRealTimers();
        // Closed here too, so an assertion that throws does not leave the app
        // open for the rest of the file (every test here opens its own).
        await app.close();
      }
    });

    it("createPairedHost records the agent's reported platform", async () => {
      const app = await buildApp();
      const result = createPairedHost(app, {
        hostname: "box-60",
        platform: "linux",
      });
      expect(getHostRow(app, result.hostId)!.platform).toBe("linux");
      expect(listHosts(app).find((h) => h.id === result.hostId)?.platform).toBe("linux");
      await app.close();
    });

    it("leaves the platform null when the agent reports none", async () => {
      const app = await buildApp();
      const result = createPairedHost(app, {
        hostname: "box-61",
      });
      expect(getHostRow(app, result.hostId)!.platform).toBeNull();
      await app.close();
    });

    it("createPairedHost creates a brand-new host row with origin: enrolled and a machine identity", async () => {
      const app = await buildApp();
      const result = createPairedHost(app, {
        hostname: "fresh-box",
        capabilities: { browser: true },
      });

      const row = getHostRow(app, result.hostId)!;
      expect(row).toBeDefined();
      expect(row.name).toBe("fresh-box"); // falls back to hostname when no `name` given
      expect(row).not.toHaveProperty("baseUrl");
      expect(row.origin).toBe("enrolled");
      expect(row).not.toHaveProperty("authTokenEnc");
      expect(row.machineCredentialEnc).not.toBeNull();
      expect(row.sessionIdEnc).not.toBeNull();
      expect(JSON.parse(row.agentMetadata!)).toEqual({
        hostname: "fresh-box",
        capabilities: { browser: true },
      });

      const summary = listHosts(app).find((h) => h.id === result.hostId);
      expect(summary).toMatchObject({ origin: "enrolled" });
      expect(summary).not.toHaveProperty("hasToken");

      await app.close();
    });

    it("createPairedHost prefers an explicit name over the hostname fallback", async () => {
      const app = await buildApp();
      const result = createPairedHost(app, {
        hostname: "raw-hostname",
        name: "Home Server",
      });
      expect(getHostRow(app, result.hostId)!.name).toBe("Home Server");
      await app.close();
    });

    it("rotateSession issues a fresh session when the presented session id matches", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });

      const renewed = rotateSession(app, registered.hostId, registered.sessionId);
      expect(renewed).not.toBeNull();
      expect(renewed!.hostId).toBe(registered.hostId);
      // A genuinely fresh credential, not the same one echoed back.
      expect(renewed!.sessionId).not.toBe(registered.sessionId);
      expect(renewed).not.toHaveProperty("sessionSecret");

      // The OLD session id no longer works — issueSession overwrote it.
      expect(rotateSession(app, registered.hostId, registered.sessionId)).toBeNull();
      // The NEW one does.
      const renewedAgain = rotateSession(app, registered.hostId, renewed!.sessionId);
      expect(renewedAgain).not.toBeNull();

      await app.close();
    });

    it("rotateSession returns null for a wrong session id", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });
      expect(rotateSession(app, registered.hostId, "not-the-right-session-id")).toBeNull();
      await app.close();
    });

    // Hermes review (PR #528): a correctly-matched session id that has
    // already passed its TTL must NOT renew — otherwise the 24h TTL is
    // purely advisory and never actually bounds a leaked credential.
    it("rotateSession returns null for a session id that matches but has already expired", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });
      app.db
        .update(hosts)
        .set({ sessionExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(hosts.id, registered.hostId))
        .run();
      expect(rotateSession(app, registered.hostId, registered.sessionId)).toBeNull();
      await app.close();
    });

    it("rotateSession returns null for an unknown hostId", async () => {
      const app = await buildApp();
      expect(rotateSession(app, "does-not-exist", "anything")).toBeNull();
      await app.close();
    });

    it("rotateSession returns null for a host that was never registered (no session yet)", async () => {
      const app = await buildApp();
      const created = createHost(app, { name: "g" });
      expect(rotateSession(app, created.id, "anything")).toBeNull();
      await app.close();
    });
  });

  // Issue #248 / roadmap 7.3 — verifyHostSession is rotateSession's
  // read-only counterpart: same matching rules, no side effects.
  describe("verifyHostSession", () => {
    it("returns true for a live session's own id", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });
      expect(verifyHostSession(app, registered.hostId, registered.sessionId)).toBe(true);
      await app.close();
    });

    it("does not mint a new session as a side effect (unlike rotateSession)", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });
      verifyHostSession(app, registered.hostId, registered.sessionId);
      // The original session id must still verify — a side-effecting
      // implementation would have overwritten it, exactly like rotateSession
      // does (see the "OLD session id no longer works" assertion above).
      expect(verifyHostSession(app, registered.hostId, registered.sessionId)).toBe(true);
      await app.close();
    });

    it("returns false for a wrong session id", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });
      expect(verifyHostSession(app, registered.hostId, "not-the-right-session-id")).toBe(false);
      await app.close();
    });

    it("returns false for a session id that matches but has already expired", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });
      app.db
        .update(hosts)
        .set({ sessionExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(hosts.id, registered.hostId))
        .run();
      expect(verifyHostSession(app, registered.hostId, registered.sessionId)).toBe(false);
      await app.close();
    });

    it("returns false for an unknown hostId", async () => {
      const app = await buildApp();
      expect(verifyHostSession(app, "does-not-exist", "anything")).toBe(false);
      await app.close();
    });

    // Independent review, PR #530: pins the cross-host-replay invariant —
    // one host's session id must never verify against a DIFFERENT host's
    // id, which is exactly what would let a deregister call for host A
    // (attacker-controlled session) mark host B offline instead.
    it("returns false when one host's valid session id is presented against a different hostId", async () => {
      const app = await buildApp();
      const hostA = createPairedHost(app, { hostname: "a" });
      const hostB = createPairedHost(app, { hostname: "b" });
      expect(verifyHostSession(app, hostB.hostId, hostA.sessionId)).toBe(false);
      // Sanity check: each session does verify against its own host.
      expect(verifyHostSession(app, hostA.hostId, hostA.sessionId)).toBe(true);
      expect(verifyHostSession(app, hostB.hostId, hostB.sessionId)).toBe(true);
      await app.close();
    });

    it("returns false for a host that was never registered (no session yet)", async () => {
      const app = await buildApp();
      const created = createHost(app, { name: "g" });
      expect(verifyHostSession(app, created.id, "anything")).toBe(false);
      await app.close();
    });
  });

  // Issue #248 / roadmap 7.3 (Hermes review, PR #530) — clearHostSession
  // revokes a session outright, unlike verifyHostSession's read-only check.
  describe("clearHostSession", () => {
    it("makes the cleared session id fail verifyHostSession afterward", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });
      expect(verifyHostSession(app, registered.hostId, registered.sessionId)).toBe(true);

      clearHostSession(app, registered.hostId);

      expect(verifyHostSession(app, registered.hostId, registered.sessionId)).toBe(false);
      await app.close();
    });

    it("also makes the cleared session id fail rotateSession afterward", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });
      clearHostSession(app, registered.hostId);
      expect(rotateSession(app, registered.hostId, registered.sessionId)).toBeNull();
      await app.close();
    });

    it("is a no-op (no throw) for a host with no session to clear", async () => {
      const app = await buildApp();
      const created = createHost(app, { name: "g" });
      expect(() => clearHostSession(app, created.id)).not.toThrow();
      await app.close();
    });

    it("does not delete the host row itself, only the session fields", async () => {
      const app = await buildApp();
      const registered = createPairedHost(app, { hostname: "x" });
      clearHostSession(app, registered.hostId);
      expect(getHostRow(app, registered.hostId)).toBeDefined();
      await app.close();
    });
  });
  // Issue #2582 / #3619 — a row stores no address, so the self-reported
  // hostname is the only thing left to match on, and only an identity-less
  // (needs re-pair) older row may be matched on it.
  describe("findPossibleDuplicates (issue #2582, #3619)", () => {
    const findPossibleDuplicates = (
      app: Parameters<typeof findPossibleDuplicateMatches>[0],
      healthOf: (id: string) => string,
    ) =>
      new Map(
        [...findPossibleDuplicateMatches(app, healthOf)].map(([k, v]) => [k, v.map((m) => m.id)]),
      );
    let appRef: Awaited<ReturnType<typeof buildApp>> | undefined;
    const backdate = (hostId: string, ageSec: number) =>
      appRef!.db
        .update(hosts)
        .set({ createdAt: new Date(Date.now() - ageSec * 1000) })
        .where(eq(hosts.id, hostId))
        .run();
    // A paired row: it holds a machine identity.
    const enroll = (hostname: string, ageSec: number) => {
      const { hostId } = createPairedHost(appRef!, { hostname });
      backdate(hostId, ageSec);
      return hostId;
    };
    // An identity-less enrolled row (the removed fleet-secret path).
    const legacy = (hostname: string, ageSec: number) => {
      const hostId = crypto.randomUUID();
      appRef!.db
        .insert(hosts)
        .values({
          id: hostId,
          name: hostname,
          origin: "enrolled",
          agentMetadata: JSON.stringify({ hostname, capabilities: null }),
          approvedAt: new Date(),
          createdAt: new Date(Date.now() - ageSec * 1000),
        })
        .run();
      return hostId;
    };
    const n = () => `h-${crypto.randomUUID()}`;

    it("reports the rule per matched row, not one for the whole list (issue #3181)", async () => {
      appRef = await buildApp();
      const name = n();
      const FP = "c".repeat(64);
      const byName = legacy(name, 120);
      const old = createPairedHost(appRef, {
        hostname: n(),
        platform: "win32",
        machineFingerprint: FP,
      }).hostId;
      backdate(old, 100);
      const fresh = createPairedHost(appRef, {
        hostname: name,
        platform: "win32",
        machineFingerprint: FP,
      }).hostId;
      const health = (id: string) => (id === fresh ? "online" : "offline");
      const found = findPossibleDuplicateMatches(appRef, health).get(fresh);
      expect(found).toEqual([
        { id: byName, reason: "hostname" },
        { id: old, reason: "machine" },
      ]);
      await appRef.close();
    });

    it("flags the re-paired row when an offline identity-less row shares its hostname", async () => {
      appRef = await buildApp();
      const name = n();
      const stale = legacy(name, 100);
      const fresh = enroll(name, 0);
      const health = (id: string) => (id === stale ? "offline" : "online");
      const map = findPossibleDuplicates(appRef, health);
      expect(map.get(fresh)).toEqual([stale]);
      expect(map.has(stale)).toBe(false);
      await appRef.close();
    });

    it("flags a legacy (identity-less) row by hostname when its successor is legacy too", async () => {
      appRef = await buildApp();
      const name = n();
      const stale = legacy(name, 100);
      const fresh = legacy(name, 0);
      const map = findPossibleDuplicates(appRef, (id) => (id === stale ? "offline" : "online"));
      expect(map.get(fresh)).toEqual([stale]);
      expect(map.has(stale)).toBe(false);
      await appRef.close();
    });

    it("never offers an identity-bearing row on hostname alone", async () => {
      appRef = await buildApp();
      const name = n();
      const stale = enroll(name, 100);
      const fresh = enroll(name, 0);
      expect(stale).not.toBe(fresh);
      // Both rows survive, and nothing is flagged or pruned on a hostname.
      expect(getHostRow(appRef, stale)).toBeDefined();
      expect(getHostRow(appRef, fresh)).toBeDefined();
      const map = findPossibleDuplicates(appRef, (id) => (id === stale ? "offline" : "online"));
      expect(map.size).toBe(0);
      await appRef.close();
    });

    it("never flags a row with a different hostname", async () => {
      appRef = await buildApp();
      const stale = legacy(n(), 100);
      const fresh = enroll(n(), 0);
      const map = findPossibleDuplicates(appRef, (id) => (id === stale ? "offline" : "online"));
      expect(map.has(fresh)).toBe(false);
      await appRef.close();
    });

    it("does not flag rows that are both online", async () => {
      appRef = await buildApp();
      const name = n();
      const a = legacy(name, 100);
      const b = enroll(name, 0);
      expect(findPossibleDuplicates(appRef, () => "online").has(b)).toBe(false);
      expect(findPossibleDuplicates(appRef, () => "online").has(a)).toBe(false);
      await appRef.close();
    });

    it("does not offer a host with an active session", async () => {
      appRef = await buildApp();
      const name = n();
      const stale = legacy(name, 100);
      const fresh = enroll(name, 0);
      const [project] = appRef.db
        .insert(projects)
        .values({ name: "p", cwd: "/tmp/p", hostId: stale })
        .returning()
        .all();
      appRef.db.insert(sessions).values({ projectId: project.id, command: "bash" }).run();
      const health = (id: string) => (id === stale ? "offline" : "online");
      expect(findPossibleDuplicates(appRef, health).has(fresh)).toBe(false);
      await appRef.close();
    });

    it("clears the flag once the stale row is deleted", async () => {
      appRef = await buildApp();
      const name = n();
      const stale = legacy(name, 100);
      const fresh = enroll(name, 0);
      const health = (id: string) => (id === stale ? "offline" : "online");
      expect(findPossibleDuplicates(appRef, health).has(fresh)).toBe(true);
      deleteHost(appRef, stale);
      expect(findPossibleDuplicates(appRef, health).has(fresh)).toBe(false);
      await appRef.close();
    });
  });
});
