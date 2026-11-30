import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { hostIdentityEvents, hosts } from "../../src/db/schema.js";
import { PER_HOST_TOKEN_REFUSED } from "../../src/routes/enrollment.js";
import { seedHostResponse } from "../helpers/hosts.js";

// Issue #3617 — the per-host token claim is gone. A fresh registration that
// presents a host row's static per-host token is refused with a message that
// points at pairing, whatever state the row is in, and nothing about any row
// changes. (Issue #3439 had already refused the claim for a row with a live
// identity; now no row is claimable at all.)
const tmpDb = path.join(os.tmpdir(), `enrollment-per-host-token-test-${process.pid}.db`);

describe("a per-host token is refused at register (issue #3617)", () => {
  let app: FastifyInstance;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  // A fresh app per test: the register route is rate limited to 20/min per
  // client, which a shared app would trip.
  beforeEach(async () => {
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
  });

  const register = (payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/internal/register",
      payload: { hostname: "box", ...payload },
    });

  const snapshot = () => ({
    hosts: app.db.select().from(hosts).all(),
    events: app.db.select().from(hostIdentityEvents).all(),
  });

  const expectRefused = (res: Awaited<ReturnType<typeof register>>) => {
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
    expectRefused(await register({ token: created.token, wantsMachineCredential: true }));
    expectRefused(await register({ token: created.token, baseUrl: "http://127.0.0.1:2" }));
    expectRefused(await register({ token: created.token }));

    expect(snapshot()).toEqual(before);
  });

  it("answers an unknown token with the same refusal", async () => {
    await seedHostResponse(app, { name: "other" });
    const before = snapshot();

    expectRefused(
      await register({
        token: crypto.randomBytes(32).toString("hex"),
        wantsMachineCredential: true,
      }),
    );

    expect(snapshot()).toEqual(before);
  });
});
