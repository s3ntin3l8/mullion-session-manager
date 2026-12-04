import { describe, it, expect, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import { buildApp } from "../../src/app.js";
import { hosts } from "../../src/db/schema.js";
import { PER_HOST_TOKEN_REFUSED } from "../../src/routes/enrollment.js";
import { getHostRow } from "../../src/services/host-registry.js";
import {
  LEGACY_ENROLLMENT_SECRET_WARNING,
  legacyHostDeprecationNotices,
} from "../../src/services/legacy-host-deprecation.js";

const FLEET_SECRET = "fleet-secret-3535"; // pragma: allowlist secret
// Unroutable on purpose: a claimed host's baseUrl is dialled for the event
// fan-out, and a refused connection is what this fixture wants (no live
// agent behind it).
const UNREACHABLE = "http://127.0.0.1:1";

type App = Awaited<ReturnType<typeof buildApp>>;

/** A pre-provisioned (manual) host row; the token it was provisioned with is not stored. */
function seedManualHost(app: App, name: string): string {
  const id = crypto.randomUUID();
  app.db.insert(hosts).values({ id, name, origin: "manual", approvedAt: new Date() }).run();
  return id;
}

const listHosts = async (app: App) =>
  (await app.inject({ method: "GET", url: "/api/hosts" })).json() as Array<{
    id: string;
    name: string;
    needsRepair: boolean;
  }>;

const register = (app: App, token: string, hostname: string) =>
  app.inject({
    method: "POST",
    url: "/api/internal/register",
    payload: { token, baseUrl: UNREACHABLE, hostname },
  });

describe("removed legacy host entry points (issue #3535)", () => {
  // Claiming a host opens a fan-out connection to its (unroutable, fake)
  // baseUrl, and app.close() waits on that connect.
  vi.setConfig({ testTimeout: 60_000 });

  // Each test builds its own app (some set env first); the afterEach closes
  // it, with the same 60 s budget the close had inside the test.
  let app: App | undefined;
  afterEach(async () => {
    delete process.env.MULLION_ENROLLMENT_SECRET; // first: restored even if the close throws
    await app?.close();
    app = undefined;
  }, 60_000);

  it("POST /api/hosts no longer exists (404)", async () => {
    app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/hosts",
      payload: { name: "legacy-host", baseUrl: UNREACHABLE, token: "some-token" },
    });
    expect(res.statusCode).toBe(404);
    expect((await listHosts(app)).some((h) => h.name === "legacy-host")).toBe(false);
  });

  it("POST /api/internal/register with the former fleet secret answers 401 and creates no host row", async () => {
    process.env.MULLION_ENROLLMENT_SECRET = FLEET_SECRET;
    app = await buildApp();
    const refused = await register(app, FLEET_SECRET, "box-1");
    const unknown = await register(app, "no-such-token", "box-1");
    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual(unknown.json());
    expect(refused.json().message).toBe(PER_HOST_TOKEN_REFUSED);

    expect((await listHosts(app)).some((h) => h.name === "box-1")).toBe(false);
  });

  // Issue #3617 — the per-host token claim is gone too. An existing row that
  // still holds a token is kept (its "needs re-pair" chip says so), but its
  // token no longer registers anything.
  it("refuses an existing pre-provisioned host's per-host token and keeps the row", async () => {
    app = await buildApp();
    const hostId = seedManualHost(app, "pre-existing");
    const before = getHostRow(app, hostId);

    const first = await register(app, "per-host-token-existing", "box-a");
    expect(first.statusCode).toBe(401);
    expect(first.json().message).toBe(PER_HOST_TOKEN_REFUSED);
    expect(getHostRow(app, hostId)).toEqual(before);
    expect((await listHosts(app)).find((h) => h.id === hostId)!.needsRepair).toBe(true);
  });

  it("paired host via POST /api/internal/pair still lists with origin 'enrolled' and rotate-token is gone (404)", async () => {
    app = await buildApp();
    const pairingRes = await app.inject({
      method: "POST",
      url: "/api/host-pairings",
      payload: { label: "paired-box" },
    });
    expect(pairingRes.statusCode).toBe(200);
    const { code } = pairingRes.json() as { code: string };

    const pairRes = await app.inject({
      method: "POST",
      url: "/api/internal/pair",
      payload: {
        code,
        requestId: crypto.randomUUID(),
        hostname: "paired-box",
        baseUrl: UNREACHABLE,
      },
    });
    expect(pairRes.statusCode).toBe(200);
    const { host_id: hostId } = pairRes.json() as { host_id: string };

    const listRes = await app.inject({ method: "GET", url: "/api/hosts" });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json().find((h: { id: string }) => h.id === hostId);
    expect(listed).toBeDefined();
    expect(listed.origin).toBe("enrolled");

    const rotateRes = await app.inject({
      method: "POST",
      url: `/api/hosts/${hostId}/rotate-token`,
    });
    expect(rotateRes.statusCode).toBe(404);
  });

  it("warns at boot if MULLION_ENROLLMENT_SECRET is still set, and omits allowLegacyHosts from /api/server-info", async () => {
    process.env.MULLION_ENROLLMENT_SECRET = FLEET_SECRET;
    app = await buildApp();
    expect([...legacyHostDeprecationNotices()]).toContain(LEGACY_ENROLLMENT_SECRET_WARNING);
    const info = await app.inject({ method: "GET", url: "/api/server-info" });
    expect(info.statusCode).toBe(200);
    expect("allowLegacyHosts" in info.json()).toBe(false);
  });
});
