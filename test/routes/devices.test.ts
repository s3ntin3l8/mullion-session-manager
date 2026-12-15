import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import { buildTestAppOnPlatform, warmSqliteBinding } from "../helpers/app.js";
import { closeDb } from "../../src/db/client.js";
import { makePng } from "../helpers/png.js";
import { devices } from "../../src/db/schema.js";
import { listAvds } from "../../src/services/avd-manager.js";
import { REVERSE_REMOVE_TIMEOUT_MS } from "../../src/services/device-manager.js";
import type { Device } from "../../src/services/device-manager.js";

// A device's spawn() bootstraps a real systemd-run scope the same way a
// session's master does — faked here for the same reason
// test/helpers/sessions-routes.ts fakes it (AGENTS.md's "a test must never let
// a real systemd-run fire" invariant, issue #1137). This file never awaits
// spawn() to actually finish (it's fire-and-forget from getOrCreate, per
// device-manager.ts's own doc comment) — every test here asserts the
// route/DB layer's own immediate behavior, not a real adb/scrcpy boot,
// which needs live hardware this suite has no access to.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

vi.mock("../../src/services/avd-manager.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, listAvds: vi.fn() };
});

const tmpDb = path.join(os.tmpdir(), `devices-test-${process.pid}.db`);

/**
 * Install a fake adb connection on a device, for the rest of the test.
 *
 * The device's boot is FIRE-AND-FORGET (device-manager.ts's own comment) and
 * it assigns `this.adb` when the connection comes up — so a plain property
 * assignment can be overwritten while the test is still running, and the
 * action then runs against the REAL adb instead of the fake one. That is a
 * race, and it is why this file's action assertions fail in isolation and
 * pass (or fail) depending on what else the suite is doing (#3736).
 *
 * A getter that ignores writes keeps the fake in place for the whole test.
 * Two consequences follow from swallowing the writes, and both are the point
 * of doing it:
 *
 *   - the boot's own `waitForBootCompleted(this.adb, …)` now polls the FAKE
 *     for `getprop sys.boot_completed` until BOOT_TIMEOUT_MS, so the mocks
 *     see boot traffic and that fire-and-forget loop can outlive the test
 *     body;
 *   - the teardown's `this.adb = null` is swallowed too, so a future
 *     "stop clears the adb" assertion in this file could never pass. The
 *     device this file creates is discarded with the app, so there is
 *     nothing to release that a later assertion would want to see.
 */
function installFakeAdb(device: object | undefined, adb: unknown): void {
  if (!device) {
    // Without this, a missing device surfaces as
    // "Object.defineProperty called on non-object", which names nothing.
    throw new Error("installFakeAdb: there is no device to install the fake adb on");
  }
  Object.defineProperty(device, "adb", {
    configurable: true,
    get: () => adb,
    set: () => {},
  });
}

describe("devices routes", () => {
  // Issue #1720 (roadmap 8.6) — the Android device panel is LINUX-ONLY (its
  // emulator runs in a `systemd --user` scope), so on a non-Linux host the
  // panel is off and every device route answers 400. This file asserts the
  // panel's ENABLED behaviour, so the host platform is stubbed for the whole
  // test — the same technique test/services/scope.test.ts uses for its own
  // darwin case.
  //
  // The stub covers the whole test (not just the build) because the app's
  // plugins read the platform when Fastify makes them ready, and the panel's
  // gate is read at REQUEST time.
  let originalPlatform: NodeJS.Platform;
  beforeEach(async () => {
    // The binding must be loaded BEFORE the platform is stubbed — see
    // warmSqliteBinding()'s own doc comment.
    await warmSqliteBinding();
    originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  });
  beforeEach(() => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    vi.mocked(listAvds).mockReset().mockResolvedValue(["dev35"]);
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.DEVICE_ENABLED;
    delete process.env.DEVICE_AVDMANAGER_PATH;
  });

  describe("with DEVICE_ENABLED unset (default off)", () => {
    it("POST /api/devices rejects with 400", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("GET /api/devices still returns 200 (an empty live map is a valid answer)", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({ method: "GET", url: "/api/devices" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
    });

    it("GET /api/devices/:id 404s for a nonexistent row", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({ method: "GET", url: "/api/devices/999" });
      expect(res.statusCode).toBe(404);
    });

    it("POST /api/devices/:id/action rejects with 400 regardless of row existence", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({
        method: "POST",
        url: "/api/devices/1/action",
        payload: { action: "screenshot" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("POST /api/devices/pair rejects with 400", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({
        method: "POST",
        url: "/api/devices/pair",
        payload: { pairingAddress: "192.168.1.23:41234", pairingCode: "123456" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("POST /api/devices/:id/start rejects with 400 (guard runs before the row lookup)", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({ method: "POST", url: "/api/devices/999/start" });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/Device panel is disabled/);
    });

    it("PATCH /api/devices/:id rejects with 400", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({
        method: "PATCH",
        url: "/api/devices/1",
        payload: { address: "192.168.1.23:37251" },
      });
      expect(res.statusCode).toBe(400);
    });

    // /stop and DELETE are deliberately UNGUARDED — tearing a device down
    // must keep working while the feature is off (routes/devices.ts's own
    // comment on the /start guard claims exactly that, so these two pin the
    // claim). Creation is gated, so the row has to be inserted directly.
    it("POST /api/devices/:id/stop still works with the feature off (teardown is never gated)", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const [row] = app.db
        .insert(devices)
        .values({ kind: "emulator", avdName: "dev35", status: "active" })
        .returning()
        .all();
      vi.spyOn(app.device, "terminate").mockResolvedValueOnce(undefined);

      const stop = await app.inject({ method: "POST", url: `/api/devices/${row.id}/stop` });
      expect(stop.statusCode).toBe(204);

      const got = await app.inject({ method: "GET", url: `/api/devices/${row.id}` });
      expect(got.json().status).toBe("killed");
    });

    it("DELETE /api/devices/:id still works with the feature off (teardown is never gated)", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const [row] = app.db
        .insert(devices)
        .values({ kind: "emulator", avdName: "dev35", status: "active" })
        .returning()
        .all();
      vi.spyOn(app.device, "terminate").mockResolvedValueOnce(undefined);

      const del = await app.inject({ method: "DELETE", url: `/api/devices/${row.id}` });
      expect(del.statusCode).toBe(204);

      const got = await app.inject({ method: "GET", url: `/api/devices/${row.id}` });
      expect(got.statusCode).toBe(404);
    });
  });

  describe("with DEVICE_ENABLED=true", () => {
    beforeEach(() => {
      process.env.DEVICE_ENABLED = "true";
      process.env.DEVICE_AVDMANAGER_PATH = "/opt/sdk/avdmanager";
    });

    it("POST /api/devices creates a row and returns 201 with the expected shape", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35", name: "My Emulator" },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body).toMatchObject({
        avdName: "dev35",
        name: "My Emulator",
        status: "active",
        hostId: "local",
        projectId: null,
      });
      expect(typeof body.id).toBe("number");
    });

    it("POST /api/devices persists the allocated port on the row via onPortAssigned (issue #1325's reattach durability)", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;

      // onPortAssigned fires synchronously at the very start of spawn(),
      // before the fire-and-forget systemd-run bootstrap even starts (see
      // that field's own comment in device-manager.ts) — already reflected
      // in the row by the time getOrCreate() (awaited by this route) has
      // returned, not just eventually.
      const [row] = app.db.select().from(devices).where(eq(devices.id, id)).all();
      expect(typeof row.port).toBe("number");
    });

    it("a fresh spawn() on a NEW app instance (simulating a Mullion restart) skips a port persisted by a still-active, not-yet-reattached row (issue #1328)", async () => {
      // Plain buildApp(), not buildTestAppOnPlatform("linux") — this test closes app1 itself,
      // mid-test, to force devicePlugin's own DeviceManager construction on
      // app2 to start from a genuinely empty `allocatedPorts` (see
      // buildTestApp's own header on why manual closes use buildApp
      // directly, e.g. test/routes/actions.test.ts). Imported dynamically,
      // not as a top-level static import — see mock-pty.ts's own header on
      // why a static import of anything that transitively loads "node-pty"
      // must never land above this file's own vi.mock("node:child_process",
      // ...) factory in evaluation order.
      const { buildApp } = await import("../../src/app.js");
      const app1 = await buildApp();
      const created = await app1.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const [row] = app1.db.select().from(devices).where(eq(devices.id, created.json().id)).all();
      const survivingPort = row.port;
      expect(typeof survivingPort).toBe("number");

      // Simulate a restart: close WITHOUT ever calling DELETE — the row
      // stays `status: "active"` with its port persisted, and (crucially)
      // nobody calls getOrCreate() for this id again, so reservePort()
      // never fires for it on the next app's manager either.
      await app1.close();

      const app2 = await buildApp();
      // devicePlugin's construction-time read (src/plugins/device.ts) must
      // have already reserved `survivingPort` on app2's DeviceManager
      // BEFORE this second, unrelated device's own allocatePort() call.
      const secondCreated = await app2.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const [secondRow] = app2.db
        .select()
        .from(devices)
        .where(eq(devices.id, secondCreated.json().id))
        .all();
      expect(secondRow.port).not.toBe(survivingPort);

      await app2.close();
    });

    it("GET /api/devices lists a created row", async () => {
      const app = await buildTestAppOnPlatform("linux");
      await app.inject({ method: "POST", url: "/api/devices", payload: { avdName: "dev35" } });
      const res = await app.inject({ method: "GET", url: "/api/devices" });
      expect(res.statusCode).toBe(200);
      const rows = res.json();
      expect(rows).toHaveLength(1);
      expect(rows[0].avdName).toBe("dev35");
    });

    it("DELETE /api/devices/:id tears the device down and REMOVES the row, returning 204", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;

      const del = await app.inject({ method: "DELETE", url: `/api/devices/${id}` });
      expect(del.statusCode).toBe(204);

      // The whole point of the hard-delete rework: a killed row used to be
      // indistinguishable from a stopped one in GET /api/devices, which is
      // how a deleted device could sit in the list forever with no control
      // left to clear it. The row must be GONE, not flipped.
      const got = await app.inject({ method: "GET", url: `/api/devices/${id}` });
      expect(got.statusCode).toBe(404);
      const list = await app.inject({ method: "GET", url: "/api/devices" });
      expect(list.json()).toHaveLength(0);
    });

    it("DELETE /api/devices/:id keeps the row as killed and returns 500 when teardown throws", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;
      // Two-phase delete: the row is the only handle on a possibly-surviving
      // systemd scope, so a failed teardown must never discard it.
      vi.spyOn(app.device, "terminate").mockRejectedValueOnce(new Error("scope is busy"));

      const del = await app.inject({ method: "DELETE", url: `/api/devices/${id}` });
      expect(del.statusCode).toBe(500);

      const got = await app.inject({ method: "GET", url: `/api/devices/${id}` });
      expect(got.statusCode).toBe(200);
      expect(got.json().status).toBe("killed");
    });

    it("POST /api/devices/:id/stop flips status to killed and keeps the row", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;

      const stop = await app.inject({ method: "POST", url: `/api/devices/${id}/stop` });
      expect(stop.statusCode).toBe(204);

      const got = await app.inject({ method: "GET", url: `/api/devices/${id}` });
      expect(got.statusCode).toBe(200);
      expect(got.json().status).toBe("killed");
    });

    it("POST /api/devices/:id/stop keeps the row killed and returns 500 when teardown throws", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;
      vi.spyOn(app.device, "terminate").mockRejectedValueOnce(new Error("scope is busy"));

      const stop = await app.inject({ method: "POST", url: `/api/devices/${id}/stop` });
      expect(stop.statusCode).toBe(500);

      const got = await app.inject({ method: "GET", url: `/api/devices/${id}` });
      expect(got.json().status).toBe("killed");
    });

    it("POST /api/devices/:id/stop 404s for a nonexistent row", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({ method: "POST", url: "/api/devices/999/stop" });
      expect(res.statusCode).toBe(404);
    });

    it("POST /api/devices/:id/start flips a stopped row back to active and returns the row", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;
      await app.inject({ method: "POST", url: `/api/devices/${id}/stop` });

      const start = await app.inject({ method: "POST", url: `/api/devices/${id}/start` });
      expect(start.statusCode).toBe(200);
      expect(start.json()).toMatchObject({ id, status: "active" });

      const got = await app.inject({ method: "GET", url: `/api/devices/${id}` });
      expect(got.json().status).toBe("active");
    });

    it("POST /api/devices/:id/start reverts a stopped row to killed and 400s when getOrCreate throws", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;
      await app.inject({ method: "POST", url: `/api/devices/${id}/stop` });
      vi.spyOn(app.device, "getOrCreate").mockRejectedValueOnce(
        new Error("no emulator named dev35"),
      );

      const start = await app.inject({ method: "POST", url: `/api/devices/${id}/start` });
      expect(start.statusCode).toBe(400);
      expect(start.json().message).toMatch(/no emulator named dev35/);

      // Not left stranded as "active" with nothing behind it — that would
      // hide the Stop button the user needs to recover.
      const got = await app.inject({ method: "GET", url: `/api/devices/${id}` });
      expect(got.json().status).toBe("killed");
    });

    it("POST /api/devices/:id/start 404s for a nonexistent row", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({ method: "POST", url: "/api/devices/999/start" });
      expect(res.statusCode).toBe(404);
    });

    it("POST /api/devices/:id/start tears the scope it just made down and 404s when the row is deleted mid-start", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;
      await app.inject({ method: "POST", url: `/api/devices/${id}/stop` });

      // DELETE landing while getOrCreate() is in flight — getOrCreate
      // awaits (isScopeAlive/allocatePort), so the whole DELETE can run in
      // that window. Simulated by removing the row from inside the mocked
      // call and then resolving it as if the spawn had succeeded.
      vi.spyOn(app.device, "getOrCreate").mockImplementationOnce(async () => {
        app.db.delete(devices).where(eq(devices.id, id)).run();
        return {} as never;
      });
      const terminate = vi.spyOn(app.device, "terminate").mockResolvedValueOnce(undefined);

      const start = await app.inject({ method: "POST", url: `/api/devices/${id}/start` });
      expect(start.statusCode).toBe(404);

      // The scope we just made is torn down instead of orphaned: its
      // identifying row is gone, so nothing else could ever stop it again.
      expect(terminate).toHaveBeenCalledWith(String(id), "emulator");
      const got = await app.inject({ method: "GET", url: `/api/devices/${id}` });
      expect(got.statusCode).toBe(404);
    });

    it("POST /api/devices/:id/start rolls the device back down and 409s when it is stopped mid-start", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;
      await app.inject({ method: "POST", url: `/api/devices/${id}/stop` });

      // A Stop click landing while Start is inside getOrCreate()'s await —
      // the sidebar's two buttons make this a normal double-click sequence.
      // Last write wins: the stop stays stopped, and the scope this start
      // brought up is rolled back rather than left running behind a
      // "killed" row where no control can reach it.
      vi.spyOn(app.device, "getOrCreate").mockImplementationOnce(async () => {
        app.db.update(devices).set({ status: "killed" }).where(eq(devices.id, id)).run();
        return {} as never;
      });
      const terminate = vi.spyOn(app.device, "terminate").mockResolvedValueOnce(undefined);

      const start = await app.inject({ method: "POST", url: `/api/devices/${id}/start` });
      expect(start.statusCode).toBe(409);
      expect(start.json().message).toMatch(/stopped while starting/);
      expect(terminate).toHaveBeenCalledWith(String(id), "emulator");

      const got = await app.inject({ method: "GET", url: `/api/devices/${id}` });
      expect(got.json().status).toBe("killed");
    });

    it("DELETE /api/devices/:id 404s for a nonexistent row", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({ method: "DELETE", url: "/api/devices/999" });
      expect(res.statusCode).toBe(404);
    });

    it("POST /api/devices/:id/action 400s when the device has no live adb connection yet", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;

      const res = await app.inject({
        method: "POST",
        url: `/api/devices/${id}/action`,
        payload: { action: "screenshot" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/no live adb connection/);
    });

    it("POST /api/devices/:id/action rejects an invalid action body", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      const id = created.json().id;

      const res = await app.inject({
        method: "POST",
        url: `/api/devices/${id}/action`,
        payload: { action: "not-a-real-action" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("POST /api/devices rejects when avdName is missing", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { name: "no-avd" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("avdName is required");
    });

    it("POST /api/devices rejects a leading-dash avdName on any host before host lookup", async () => {
      const app = await buildTestAppOnPlatform("linux");
      for (const avdName of ["--platform ios --sim 9C248150", "-foo"]) {
        const res = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { avdName, hostId: "nonexistent-host" },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().message).toContain("is not a CLI flag");
        expect(res.json().message).not.toContain("Unknown host");
      }
      expect(vi.mocked(listAvds)).not.toHaveBeenCalled();
    });

    it("POST /api/devices on local host rejects an avdName not in local AVD listing", async () => {
      vi.mocked(listAvds).mockResolvedValueOnce(["pixel_7"]);
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "bogus_avd" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain('AVD "bogus_avd" was not found on host local');
    });

    it("POST /api/devices rejects when getOrCreate throws", async () => {
      const app = await buildTestAppOnPlatform("linux");
      vi.spyOn(app.device, "getOrCreate").mockRejectedValueOnce(new Error("boot failure"));
      const res = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("boot failure");
    });

    it("GET /api/devices/:id rejects non-integer id with 400", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({ method: "GET", url: "/api/devices/abc" });
      expect(res.statusCode).toBe(400);
    });

    it("GET /api/devices/:id returns device info for valid row", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const created = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName: "dev35", name: "Dev" },
      });
      const id = created.json().id;
      const res = await app.inject({ method: "GET", url: `/api/devices/${id}` });
      expect(res.statusCode).toBe(200);
      expect(res.json().id).toBe(id);
    });

    it("DELETE /api/devices/:id rejects non-integer id with 400", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res = await app.inject({ method: "DELETE", url: "/api/devices/abc" });
      expect(res.statusCode).toBe(400);
    });

    it("POST /api/devices/:id/action rejects non-integer id with 400 and nonexistent with 404", async () => {
      const app = await buildTestAppOnPlatform("linux");
      const res1 = await app.inject({
        method: "POST",
        url: "/api/devices/abc/action",
        payload: { action: "screenshot" },
      });
      expect(res1.statusCode).toBe(400);

      const res2 = await app.inject({
        method: "POST",
        url: "/api/devices/999/action",
        payload: { action: "screenshot" },
      });
      expect(res2.statusCode).toBe(404);
    });

    describe("action execution against live adbConnection", () => {
      it("executes screenshot, tap, swipe, text, key, and logcat actions", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const created = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { avdName: "dev35" },
        });
        const id = created.json().id;
        const device = app.device.get(String(id))!;

        // A real multi-display device prefixes the PNG with a screencap warning.
        const FAKE_PNG = makePng(40, 20);
        const spawnWait = vi
          .fn()
          .mockResolvedValue(
            Buffer.concat([Buffer.from("[Warning] Multiple displays were found\n"), FAKE_PNG]),
          );
        const spawnWaitText = vi.fn().mockResolvedValue("log output");
        installFakeAdb(device, {
          subprocess: {
            noneProtocol: {
              spawnWait,
              spawnWaitText,
            },
          },
        });
        // "text" goes through the scrcpy control channel, not the adb shell
        // (Hermes review — see device-drivers/android.ts's own shellQuoteArg
        // comment) — `controller` is a getter derived from `scrcpyClient`.
        const injectText = vi.fn().mockResolvedValue(undefined);
        (device as unknown as { scrcpyClient: unknown }).scrcpyClient = {
          controller: { injectText },
        };

        // Screenshot
        const rScreen = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "screenshot" },
        });
        expect(rScreen.statusCode).toBe(200);
        expect(rScreen.json().screenshot).toBe(Buffer.from(FAKE_PNG).toString("base64"));
        expect(spawnWait).toHaveBeenCalledWith(["'screencap'", "'-p'"]);

        // maxWidth downscales to a JPEG of at most that width; scale is reported.
        const rSmall = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "screenshot", maxWidth: 10 },
        });
        expect(rSmall.statusCode).toBe(200);
        expect(rSmall.json()).toMatchObject({
          mimeType: "image/jpeg",
          width: 10,
          height: 5,
          nativeWidth: 40,
          nativeHeight: 20,
        });
        const jpegBytes = Buffer.from(rSmall.json().screenshot, "base64");
        expect(jpegBytes[0]).toBe(0xff);
        expect(jpegBytes[1]).toBe(0xd8);

        // maxWidth: 0 returns the unmodified native PNG.
        const rNative = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "screenshot", maxWidth: 0 },
        });
        expect(rNative.json().mimeType).toBe("image/png");
        expect(rNative.json().screenshot).toBe(Buffer.from(FAKE_PNG).toString("base64"));

        // A signature + IEND without a readable header is a 502, not an image.
        spawnWait.mockResolvedValueOnce(
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            Buffer.from("junk"),
            Buffer.from("IEND\0\0\0\0", "latin1"),
          ]),
        );
        const rBad = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "screenshot" },
        });
        expect(rBad.statusCode).toBe(502);

        // Negative maxWidth is an invalid body.
        const rNeg = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "screenshot", maxWidth: -1 },
        });
        expect(rNeg.statusCode).toBe(400);

        // No PNG in the output at all → 502 carrying the head of the output.
        spawnWait.mockResolvedValueOnce(Buffer.from("screencap: not allowed\x00"));
        const rNoPng = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "screenshot" },
        });
        expect(rNoPng.statusCode).toBe(502);
        expect(rNoPng.json().message).toBe(
          "screencap did not return a PNG: screencap: not allowed?",
        );

        // Tap
        const rTap = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "tap", x: 10, y: 20 },
        });
        expect(rTap.statusCode).toBe(200);
        expect(rTap.json()).toEqual({ ok: true });
        expect(spawnWaitText).toHaveBeenCalledWith(["'input'", "'tap'", "'10'", "'20'"]);

        // Swipe (with duration)
        const rSwipe1 = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "swipe", x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 100 },
        });
        expect(rSwipe1.statusCode).toBe(200);
        expect(spawnWaitText).toHaveBeenCalledWith([
          "'input'",
          "'swipe'",
          "'1'",
          "'2'",
          "'3'",
          "'4'",
          "'100'",
        ]);

        // Swipe (without duration)
        const rSwipe2 = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "swipe", x1: 5, y1: 6, x2: 7, y2: 8 },
        });
        expect(rSwipe2.statusCode).toBe(200);
        expect(spawnWaitText).toHaveBeenCalledWith([
          "'input'",
          "'swipe'",
          "'5'",
          "'6'",
          "'7'",
          "'8'",
        ]);

        // Text
        const rText = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "text", text: "hello" },
        });
        expect(rText.statusCode).toBe(200);
        expect(injectText).toHaveBeenCalledWith("hello");

        // Key
        const rKey = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "key", androidKeyCode: 4 },
        });
        expect(rKey.statusCode).toBe(200);
        expect(spawnWaitText).toHaveBeenCalledWith(["'input'", "'keyevent'", "'4'"]);

        // Logcat (default lines, no filter)
        const rLog1 = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "logcat" },
        });
        expect(rLog1.statusCode).toBe(200);
        expect(rLog1.json()).toEqual({ logcat: "log output" });
        expect(spawnWaitText).toHaveBeenCalledWith(["'logcat'", "'-d'", "'-t'", "'200'"]);

        // Logcat (lines and filter)
        const rLog2 = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "logcat", lines: 50, filter: "MyTag:D" },
        });
        expect(rLog2.statusCode).toBe(200);
        expect(spawnWaitText).toHaveBeenCalledWith([
          "'logcat'",
          "'-d'",
          "'-t'",
          "'50'",
          "'MyTag:D'",
        ]);
      });

      // Hermes follow-up review suggestion on PR #1324 — "a test that
      // captures the args a mocked spawnWaitText receives (or asserts a
      // shell-injecting `text` string stays a single quoted token) would
      // lock the security fix in." The values below are exactly what the
      // adb `exec:` transport re-tokenizes through the device's own shell
      // (`sh -c`) if left unescaped: a space re-splits the token, `;`/`$()`
      // execute, and an embedded `'` would otherwise terminate the quoting
      // early. shellQuoteArg's `'...'.replace(/'/g, "'\\''")` handles all
      // three — asserted here against the actual argv spawnWaitText
      // receives, not just against shellQuoteArg in isolation, so a
      // regression in how routes/devices.ts calls it is caught too.
      it("neutralizes shell metacharacters in the logcat filter via POSIX single-quote escaping", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const created = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { avdName: "dev35" },
        });
        const id = created.json().id;
        const device = app.device.get(String(id))!;

        const spawnWaitText = vi.fn().mockResolvedValue("log output");
        installFakeAdb(device, {
          subprocess: { noneProtocol: { spawnWaitText } },
        });

        const res = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "logcat", filter: "MyTag:D; rm -rf / #$(whoami)'" },
        });
        expect(res.statusCode).toBe(200);
        expect(spawnWaitText).toHaveBeenCalledWith([
          "'logcat'",
          "'-d'",
          "'-t'",
          "'200'",
          // The embedded `'` closes and re-opens the quoted token
          // (`'\''`) rather than breaking out of it — the whole filter
          // still arrives at `sh -c` as ONE argument, never re-tokenized
          // into `;`/`$()` as separate shell commands.
          "'MyTag:D; rm -rf / #$(whoami)'\\'''",
        ]);
      });

      it("opens a URL on an Android row, reversing a loopback port and dropping it on stop (#3559)", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const created = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { avdName: "dev35" },
        });
        const id = created.json().id;
        const device = app.device.get(String(id))!;

        const spawnWaitText = vi
          .fn()
          .mockResolvedValue("Starting: Intent { act=android.intent.action.VIEW }");
        const addExternal = vi.fn().mockResolvedValue("tcp:5173");
        const remove = vi.fn().mockResolvedValue(undefined);
        installFakeAdb(device, {
          subprocess: { noneProtocol: { spawnWaitText } },
          reverse: { addExternal, remove },
          close: vi.fn().mockResolvedValue(undefined),
        });

        const res = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "openurl", url: "http://127.0.0.1:5173/" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ ok: true });
        expect(addExternal).toHaveBeenCalledWith("tcp:5173", "tcp:5173");
        expect(spawnWaitText).toHaveBeenCalledWith([
          "'am'",
          "'start'",
          "'-a'",
          "'android.intent.action.VIEW'",
          "'-d'",
          "'http://127.0.0.1:5173/'",
        ]);

        const bad = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "openurl", url: "tel:123" },
        });
        expect(bad.statusCode).toBe(400);

        const stop = await app.inject({ method: "POST", url: `/api/devices/${id}/stop` });
        expect(stop.statusCode).toBe(204);
        expect(remove).toHaveBeenCalledWith("tcp:5173");
      });

      it("bounds the reverse removals on stop when adb no longer answers (#3559)", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const created = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { avdName: "dev35" },
        });
        const id = created.json().id;
        const device = app.device.get(String(id))!;
        // A transport that dropped: every removal hangs forever.
        const remove = vi.fn(() => new Promise<void>(() => {}));
        installFakeAdb(device, {
          reverse: { addExternal: vi.fn().mockResolvedValue("tcp:1"), remove },
          close: vi.fn().mockResolvedValue(undefined),
        });
        for (const port of [3000, 5173, 8080]) await (device as Device).reversePort(port);

        const stopping = app.inject({ method: "POST", url: `/api/devices/${id}/stop` });
        // All three removals start together, well inside the first bound: run
        // one after another, only the first would have started by now.
        await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(3), {
          timeout: REVERSE_REMOVE_TIMEOUT_MS / 2,
        });
        // And the hanging removals do not hang the stop, nor are they repeated
        // by an overlapping teardown.
        expect((await stopping).statusCode).toBe(204);
        expect(remove).toHaveBeenCalledTimes(3);
      });

      it("400s on a logcat action whose optional fields have the wrong type", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const created = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { avdName: "dev35" },
        });
        const id = created.json().id;
        installFakeAdb(app.device.get(String(id)), {
          subprocess: { noneProtocol: { spawnWaitText: vi.fn() } },
        });

        const badLines = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "logcat", lines: "200" },
        });
        expect(badLines.statusCode).toBe(400);

        const badFilter = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "logcat", filter: 123 },
        });
        expect(badFilter.statusCode).toBe(400);
      });
    });

    describe("clipboard action (issue #1422)", () => {
      const createDeviceWithController = async (
        app: Awaited<ReturnType<typeof buildTestAppOnPlatform>>,
      ) => {
        const created = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { avdName: "dev35" },
        });
        const id = created.json().id;
        const device = app.device.get(String(id))!;
        // The route's own top-level guard requires `device.adbConnection`
        // for EVERY action verb, clipboard included, even though clipboard
        // (like `text`) never touches the adb shell — same reason the
        // existing screenshot/tap/swipe/text/key/logcat test above sets
        // both `adb` and `scrcpyClient`.
        installFakeAdb(device, {
          subprocess: { noneProtocol: { spawnWait: vi.fn(), spawnWaitText: vi.fn() } },
        });
        const setClipboard = vi.fn().mockResolvedValue(undefined);
        (device as unknown as { scrcpyClient: unknown }).scrcpyClient = {
          controller: { injectText: vi.fn(), setClipboard },
        };
        return { id, device, setClipboard };
      };

      it("get returns { text: null } when nothing has been cached yet", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const { id } = await createDeviceWithController(app);

        const res = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "get" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ text: null });
      });

      it("get returns the value the device's own clipboard stream delivered", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const { id, device } = await createDeviceWithController(app);

        let push!: (text: string) => void;
        const stream = new ReadableStream<string>({
          start(controller) {
            push = (text) => controller.enqueue(text);
          },
        });
        (device as unknown as { scrcpyClient: { clipboard: unknown } }).scrcpyClient.clipboard =
          stream;
        // pumpClipboard() is normally kicked off by spawn() — this suite's
        // spawn() is fire-and-forget against a faked systemd-run and never
        // reaches "streaming" (see this file's own header comment), so it's
        // invoked directly here, the same way the private pump is exercised
        // in test/services/device-manager.test.ts.
        void (device as unknown as { pumpClipboard(): Promise<void> }).pumpClipboard();
        push("copied on device");

        await vi.waitFor(async () => {
          const res = await app.inject({
            method: "POST",
            url: `/api/devices/${id}/action`,
            payload: { action: "clipboard", op: "get" },
          });
          expect(res.json()).toEqual({ text: "copied on device" });
        });
      });

      it("get returns the value a prior set wrote, and set validates oversize text", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const { id, setClipboard } = await createDeviceWithController(app);

        const rSet = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "set", text: "hello clipboard" },
        });
        expect(rSet.statusCode).toBe(200);
        expect(rSet.json()).toEqual({ ok: true });
        expect(setClipboard).toHaveBeenCalledWith({
          sequence: 0n,
          paste: false,
          content: "hello clipboard",
        });

        const rGet = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "get" },
        });
        expect(rGet.json()).toEqual({ text: "hello clipboard" });

        // Oversize text (matching CLIPBOARD_MAX_BYTES, the same scrcpy
        // protocol limit the WS route's clipboard message enforces) is
        // rejected before ever reaching Device.setClipboard/the controller.
        const oversized = "€".repeat((1 << 18) / 3);
        const rOversize = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "set", text: oversized },
        });
        expect(rOversize.statusCode).toBe(400);
        expect(setClipboard).toHaveBeenCalledTimes(1);
      });

      it("set with --paste forwards paste: true", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const { id, setClipboard } = await createDeviceWithController(app);

        await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "set", text: "pasted", paste: true },
        });
        expect(setClipboard).toHaveBeenCalledWith({
          sequence: 0n,
          paste: true,
          content: "pasted",
        });
      });

      it("400s get and set when device.controller is not live yet", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const created = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { avdName: "dev35" },
        });
        const id = created.json().id;
        // No scrcpyClient assigned at all — `controller` stays undefined,
        // same "boot window between adb and scrcpy" case `text` guards
        // against.
        installFakeAdb(app.device.get(String(id)), {
          subprocess: { noneProtocol: { spawnWaitText: vi.fn() } },
        });

        const rGet = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "get" },
        });
        expect(rGet.statusCode).toBe(400);
        expect(rGet.json().message).toMatch(/no live scrcpy control connection/);

        const rSet = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "set", text: "x" },
        });
        expect(rSet.statusCode).toBe(400);
        expect(rSet.json().message).toMatch(/no live scrcpy control connection/);
      });

      it("400s a clipboard body with an invalid or missing op", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const { id } = await createDeviceWithController(app);

        const res1 = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard" },
        });
        expect(res1.statusCode).toBe(400);

        const res2 = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "not-a-real-op" },
        });
        expect(res2.statusCode).toBe(400);

        const res3 = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "set" },
        });
        expect(res3.statusCode).toBe(400);

        // Hermes review — `get` takes no fields of its own; a stray
        // `text`/`paste` alongside it must 400 rather than be silently
        // ignored, same strict posture logcat's own optional fields get.
        const res4 = await app.inject({
          method: "POST",
          url: `/api/devices/${id}/action`,
          payload: { action: "clipboard", op: "get", text: "unexpected" },
        });
        expect(res4.statusCode).toBe(400);
      });
    });

    describe("physical devices", () => {
      it("POST /api/devices with kind: physical creates a row with kind/serial persisted, avdName/port null", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const res = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:37251", name: "My Pixel" },
        });
        expect(res.statusCode).toBe(201);
        const body = res.json();
        expect(body).toMatchObject({
          kind: "physical",
          serial: "192.168.1.23:37251",
          avdName: null,
          name: "My Pixel",
          status: "active",
        });

        const [row] = app.db.select().from(devices).where(eq(devices.id, body.id)).all();
        expect(row.port).toBeNull();
      });

      it("POST /api/devices with kind: physical rejects a second row for an address an active row already owns (issue #1350)", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const first = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:37251" },
        });
        expect(first.statusCode).toBe(201);

        const second = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:37251" },
        });
        expect(second.statusCode).toBe(409);

        const rows = app.db
          .select()
          .from(devices)
          .where(eq(devices.serial, "192.168.1.23:37251"))
          .all();
        expect(rows).toHaveLength(1);
      });

      it("POST /api/devices with kind: physical allows re-adding an address once the prior row is killed", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const first = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:37251" },
        });
        const firstId = first.json().id;

        await app.inject({ method: "DELETE", url: `/api/devices/${firstId}` });

        const second = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:37251" },
        });
        expect(second.statusCode).toBe(201);
        expect(second.json().id).not.toBe(firstId);
      });

      it("POST /api/devices/:id/start rejects a stop→re-add→start cycle that would put two active rows on one address (issue #1350)", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const first = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:37251" },
        });
        const firstId = first.json().id;
        await app.inject({ method: "POST", url: `/api/devices/${firstId}/stop` });

        // Only ACTIVE rows are checked, so re-adding the address of a
        // stopped row is legal (that is what makes stop/start on two rows
        // for one phone work) — and it is exactly the window /start has to
        // close, since start is the only remaining write path that flips a
        // row back to active.
        const second = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:37251" },
        });
        expect(second.statusCode).toBe(201);

        const start = await app.inject({ method: "POST", url: `/api/devices/${firstId}/start` });
        expect(start.statusCode).toBe(409);
        expect(start.json().message).toMatch(/already active/);

        // Still stopped: the guard runs before any row/status mutation.
        const got = await app.inject({ method: "GET", url: `/api/devices/${firstId}` });
        expect(got.json().status).toBe("killed");
      });

      it("POST /api/devices with kind: physical rejects a malformed address", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const res = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "not-an-address" },
        });
        expect(res.statusCode).toBe(400);
      });

      it("POST /api/devices with kind: physical rejects an out-of-range port", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const res = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:99999" },
        });
        expect(res.statusCode).toBe(400);
      });

      it("POST /api/devices with kind: physical rejects a body that also sets avdName", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const res = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:37251", avdName: "dev35" },
        });
        expect(res.statusCode).toBe(400);
      });

      it("POST /api/devices without kind: physical rejects a body that sets address", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const res = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { avdName: "dev35", address: "192.168.1.23:37251" },
        });
        expect(res.statusCode).toBe(400);
      });

      it("POST /api/devices/pair delegates to app.device.pair with the validated address/code", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const pair = vi.spyOn(app.device, "pair").mockResolvedValueOnce(undefined);
        const res = await app.inject({
          method: "POST",
          url: "/api/devices/pair",
          payload: { pairingAddress: "192.168.1.23:41234", pairingCode: "123456" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ ok: true });
        expect(pair).toHaveBeenCalledWith("192.168.1.23:41234", "123456");
      });

      it("POST /api/devices/pair rejects a malformed pairing code", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const res = await app.inject({
          method: "POST",
          url: "/api/devices/pair",
          payload: { pairingAddress: "192.168.1.23:41234", pairingCode: "12" },
        });
        expect(res.statusCode).toBe(400);
      });

      it("POST /api/devices/pair surfaces a pair() failure as 400", async () => {
        const app = await buildTestAppOnPlatform("linux");
        vi.spyOn(app.device, "pair").mockRejectedValueOnce(new Error("bad pairing code"));
        const res = await app.inject({
          method: "POST",
          url: "/api/devices/pair",
          payload: { pairingAddress: "192.168.1.23:41234", pairingCode: "123456" },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().message).toContain("bad pairing code");
      });

      it("DELETE /api/devices/:id passes the row's own kind through to terminate() — not a hardcoded emulator assumption", async () => {
        const app = await buildTestAppOnPlatform("linux");
        const created = await app.inject({
          method: "POST",
          url: "/api/devices",
          payload: { kind: "physical", address: "192.168.1.23:37251" },
        });
        const id = created.json().id;
        const terminate = vi.spyOn(app.device, "terminate").mockResolvedValueOnce(undefined);

        const res = await app.inject({ method: "DELETE", url: `/api/devices/${id}` });
        expect(res.statusCode).toBe(204);
        expect(terminate).toHaveBeenCalledWith(String(id), "physical");
      });

      describe("PATCH /api/devices/:id (issue #1347)", () => {
        it("rewrites serial in place — reconnecting via getOrCreate with the NEW address, without touching id/name/projectId/createdAt", async () => {
          const app = await buildTestAppOnPlatform("linux");
          const created = await app.inject({
            method: "POST",
            url: "/api/devices",
            payload: { kind: "physical", address: "192.168.1.23:37251", name: "My Pixel" },
          });
          const before = created.json();

          const terminate = vi.spyOn(app.device, "terminate").mockResolvedValueOnce(undefined);
          const getOrCreate = vi.spyOn(app.device, "getOrCreate");

          const res = await app.inject({
            method: "PATCH",
            url: `/api/devices/${before.id}`,
            payload: { address: "192.168.1.23:41999" },
          });

          expect(res.statusCode).toBe(200);
          const after = res.json();
          expect(after).toMatchObject({
            id: before.id,
            name: before.name,
            projectId: before.projectId,
            kind: "physical",
            serial: "192.168.1.23:41999",
            status: "active",
          });
          expect(after.createdAt).toBe(before.createdAt);

          // The stale connection (still pointed at the OLD address) must be
          // torn down BEFORE reconnecting — getOrCreate()'s own
          // `existing.isAlive` early-return would otherwise make the new
          // address a silent no-op. See routes/devices.ts's own comment.
          expect(terminate).toHaveBeenCalledWith(String(before.id), "physical");
          expect(getOrCreate).toHaveBeenCalledWith(
            expect.objectContaining({
              id: String(before.id),
              kind: "physical",
              serial: "192.168.1.23:41999",
            }),
          );

          const [row] = app.db.select().from(devices).where(eq(devices.id, before.id)).all();
          expect(row.serial).toBe("192.168.1.23:41999");
        });

        it("rejects editing an emulator row with 400", async () => {
          const app = await buildTestAppOnPlatform("linux");
          const created = await app.inject({
            method: "POST",
            url: "/api/devices",
            payload: { avdName: "dev35" },
          });
          const id = created.json().id;

          const res = await app.inject({
            method: "PATCH",
            url: `/api/devices/${id}`,
            payload: { address: "192.168.1.23:41999" },
          });
          expect(res.statusCode).toBe(400);
        });

        it("rejects a malformed address with 400", async () => {
          const app = await buildTestAppOnPlatform("linux");
          const created = await app.inject({
            method: "POST",
            url: "/api/devices",
            payload: { kind: "physical", address: "192.168.1.23:37251" },
          });
          const id = created.json().id;

          const res = await app.inject({
            method: "PATCH",
            url: `/api/devices/${id}`,
            payload: { address: "not-an-address" },
          });
          expect(res.statusCode).toBe(400);
        });

        it("persists an edit on a stopped row WITHOUT starting it — no implicit start, no 400", async () => {
          const app = await buildTestAppOnPlatform("linux");
          const created = await app.inject({
            method: "POST",
            url: "/api/devices",
            payload: { kind: "physical", address: "192.168.1.23:37251" },
          });
          const id = created.json().id;
          // Stopped, NOT deleted (DELETE now removes the row outright) —
          // a phone whose address rotated is edited exactly while it's down.
          const stop = await app.inject({ method: "POST", url: `/api/devices/${id}/stop` });
          expect(stop.statusCode).toBe(204);

          const terminate = vi.spyOn(app.device, "terminate");
          const getOrCreate = vi.spyOn(app.device, "getOrCreate");

          const res = await app.inject({
            method: "PATCH",
            url: `/api/devices/${id}`,
            payload: { address: "192.168.1.23:41999" },
          });
          expect(res.statusCode).toBe(200);
          expect(res.json()).toMatchObject({
            id,
            status: "killed",
            serial: "192.168.1.23:41999",
          });
          expect(terminate).not.toHaveBeenCalled();
          expect(getOrCreate).not.toHaveBeenCalled();
        });

        it("rejects an address another ACTIVE row already owns with 409", async () => {
          const app = await buildTestAppOnPlatform("linux");
          const owner = await app.inject({
            method: "POST",
            url: "/api/devices",
            payload: { kind: "physical", address: "192.168.1.23:37251" },
          });
          const other = await app.inject({
            method: "POST",
            url: "/api/devices",
            payload: { kind: "physical", address: "192.168.1.99:37251" },
          });
          expect(owner.statusCode).toBe(201);
          expect(other.statusCode).toBe(201);

          const res = await app.inject({
            method: "PATCH",
            url: `/api/devices/${other.json().id}`,
            payload: { address: "192.168.1.23:37251" },
          });
          expect(res.statusCode).toBe(409);
          expect(res.json().message).toMatch(/already active for address/);
        });

        it("404s for a nonexistent row", async () => {
          const app = await buildTestAppOnPlatform("linux");
          const res = await app.inject({
            method: "PATCH",
            url: "/api/devices/999",
            payload: { address: "192.168.1.23:41999" },
          });
          expect(res.statusCode).toBe(404);
        });

        it("rejects a non-integer id with 400", async () => {
          const app = await buildTestAppOnPlatform("linux");
          const res = await app.inject({
            method: "PATCH",
            url: "/api/devices/abc",
            payload: { address: "192.168.1.23:41999" },
          });
          expect(res.statusCode).toBe(400);
        });
      });
    });
  });
});
