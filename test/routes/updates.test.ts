import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { clearUpdateCheckCacheForTests } from "../../src/services/update-checker.js";
import { seedAgentIdentity, clearAgentIdentity } from "../helpers/internal-routes.js";

// The apply endpoint launches scripts/self-update.sh via a detached
// `systemd-run --user --scope` child (mirroring pty-manager.ts's
// bootstrapMaster) — mocked here so tests assert the argv it would launch
// with instead of actually spawning a real subprocess. vi.mock's factory is
// hoisted above every import/const in this file, so spawnMock itself must
// be created via vi.hoisted() — a plain `const spawnMock = vi.fn()` above
// this call would still be in its temporal dead zone when the factory runs.
const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    // The pty plugin's `systemctl` call at boot is not a launch these tests count.
    spawn: (file: string, ...rest: unknown[]) =>
      file === "systemctl" ? { on: () => {} } : spawnMock(file, ...rest),
  };
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const tmpDb = path.join(os.tmpdir(), `updates-test-${process.pid}.db`);
const VALID_ASSET_URL =
  "https://github.com/s3ntin3l8/mullion-session-manager/releases/download/v0.1.5/mullion-0.1.5.tgz";
const VALID_CHECKSUM_URL =
  "https://github.com/s3ntin3l8/mullion-session-manager/releases/download/v0.1.5/mullion-0.1.5.tgz.sha256";

describe("updates route", () => {
  let mullionHome: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    // No need to clear MULLION_HOME here — test/setup.ts clears it (and
    // every other schema-defined config var) once per test file before the
    // first test runs, and the afterEach below clears it again after every
    // test that sets it, so "unset" assertions never see a developer's shell
    // value or a previous test's own assignment.
    mullionHome = fs.mkdtempSync(path.join(os.tmpdir(), "updates-test-home-"));
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    clearUpdateCheckCacheForTests();
    spawnMock.mockReset();
    spawnMock.mockReturnValue({ on: vi.fn(), unref: vi.fn() });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.MULLION_HOME;
    delete process.env.MULLION_SERVICE_UNIT;
    delete process.env.MULLION_DEMO;
    delete process.env.MULLION_DEMO_VERSION;
    fs.rmSync(mullionHome, { recursive: true, force: true });
  });

  describe("GET /api/updates/check", () => {
    it("reports applyAvailable: false when MULLION_HOME is unset (a dev checkout)", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, [{ tag_name: "v0.1.4" }]));
      const app = await buildApp();

      const res = await app.inject({ method: "GET", url: "/api/updates/check" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ applyAvailable: false });
      await app.close();
    });

    it("reports applyAvailable: true when MULLION_HOME is set", async () => {
      process.env.MULLION_HOME = mullionHome;
      fetchMock.mockResolvedValueOnce(jsonResponse(200, [{ tag_name: "v0.1.4" }]));
      const app = await buildApp();

      const res = await app.inject({ method: "GET", url: "/api/updates/check" });

      expect(res.json()).toMatchObject({ applyAvailable: true });
      await app.close();
    });

    it("a demo instance reports MULLION_DEMO_VERSION as the current version, so screenshots do not change at a release", async () => {
      process.env.MULLION_DEMO = "true";
      process.env.MULLION_DEMO_VERSION = "1.0.0";
      fetchMock.mockResolvedValueOnce(jsonResponse(200, [{ tag_name: "v1.1.0" }]));
      const app = await buildApp();

      const res = await app.inject({ method: "GET", url: "/api/updates/check" });

      expect(res.json()).toMatchObject({ currentVersion: "1.0.0", updateAvailable: true });
      await app.close();
    });

    it("ignores MULLION_DEMO_VERSION outside a demo: a real install reports its own version", async () => {
      process.env.MULLION_DEMO_VERSION = "1.0.0";
      fetchMock.mockResolvedValueOnce(jsonResponse(200, [{ tag_name: "v0.0.1" }]));
      const app = await buildApp();

      const res = await app.inject({ method: "GET", url: "/api/updates/check" });

      expect(res.json().currentVersion).not.toBe("1.0.0");
      await app.close();
    });

    it("reports an available update from the latest release, including its checksum asset", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, [
          {
            tag_name: "v99.0.0",
            html_url: "https://github.com/x/y/releases/tag/v99.0.0",
            assets: [
              { name: "mullion-99.0.0.tgz", browser_download_url: VALID_ASSET_URL },
              { name: "mullion-99.0.0.tgz.sha256", browser_download_url: VALID_CHECKSUM_URL },
            ],
          },
        ]),
      );
      const app = await buildApp();

      const res = await app.inject({ method: "GET", url: "/api/updates/check" });

      expect(res.json()).toMatchObject({
        latestVersion: "99.0.0",
        updateAvailable: true,
        assetUrl: VALID_ASSET_URL,
        checksumUrl: VALID_CHECKSUM_URL,
      });
      expect(res.json()).toHaveProperty("checkedAt");
      await app.close();
    });

    it("returns 502 when the GitHub releases lookup fails", async () => {
      fetchMock.mockResolvedValueOnce(new Response("nope", { status: 500 }));
      const app = await buildApp();

      const res = await app.inject({ method: "GET", url: "/api/updates/check" });

      expect(res.statusCode).toBe(502);
      await app.close();
    });

    it("bypasses the in-memory cache when force=true and returns a fresh result from GitHub", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, [{ tag_name: "v0.1.5" }]));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, [{ tag_name: "v99.0.0" }]));
      const app = await buildApp();

      // First call populates the cache with v0.1.5.
      const first = await app.inject({ method: "GET", url: "/api/updates/check" });
      expect(first.json()).toMatchObject({ latestVersion: "0.1.5", updateAvailable: false });

      // Second call with force=true should skip the cache and hit GitHub again.
      const second = await app.inject({ method: "GET", url: "/api/updates/check?force=true" });
      expect(second.json()).toMatchObject({ latestVersion: "99.0.0", updateAvailable: true });

      // A third call without force should still return the now-refreshed cached result.
      const third = await app.inject({ method: "GET", url: "/api/updates/check" });
      expect(third.json()).toMatchObject({ latestVersion: "99.0.0", updateAvailable: true });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      await app.close();
    });

    it("rate-limits forced checks (force=true) to 5 per 10 minutes per IP, returning 429 beyond that", async () => {
      fetchMock.mockImplementation(async () => jsonResponse(200, [{ tag_name: "v0.1.5" }]));
      const app = await buildApp();

      // 5 calls should succeed (the limit for a 10-minute window).
      for (let i = 0; i < 5; i++) {
        const res = await app.inject({ method: "GET", url: "/api/updates/check?force=true" });
        expect(res.statusCode).toBe(200);
      }

      // The 6th call should be rate-limited.
      const blocked = await app.inject({ method: "GET", url: "/api/updates/check?force=true" });
      expect(blocked.statusCode).toBe(429);

      // A non-forced check should still work.
      const normal = await app.inject({ method: "GET", url: "/api/updates/check" });
      expect(normal.statusCode).toBe(200);

      await app.close();
    });
  });

  describe("GET /api/updates/status", () => {
    it("reports 'unavailable' when MULLION_HOME is unset", async () => {
      const app = await buildApp();

      const res = await app.inject({ method: "GET", url: "/api/updates/status" });

      expect(res.json()).toEqual({ phase: "unavailable" });
      await app.close();
    });

    it("reports 'idle' when MULLION_HOME is set but no update has ever run", async () => {
      process.env.MULLION_HOME = mullionHome;
      const app = await buildApp();

      const res = await app.inject({ method: "GET", url: "/api/updates/status" });

      expect(res.json()).toEqual({ phase: "idle" });
      await app.close();
    });

    it("reflects the current contents of .update-status.json", async () => {
      process.env.MULLION_HOME = mullionHome;
      fs.writeFileSync(
        path.join(mullionHome, ".update-status.json"),
        JSON.stringify({ phase: "installing", version: "0.1.5", updatedAt: 12345 }),
      );
      const app = await buildApp();

      const res = await app.inject({ method: "GET", url: "/api/updates/status" });

      expect(res.json()).toMatchObject({ phase: "installing", version: "0.1.5" });
      expect(res.json()).not.toHaveProperty("elapsedSeconds"); // no startedAt
      await app.close();
    });
  });

  describe("POST /api/updates/apply", () => {
    it("refuses when MULLION_HOME is unset", async () => {
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: { version: "0.1.5", assetUrl: VALID_ASSET_URL, checksumUrl: VALID_CHECKSUM_URL },
      });

      expect(res.statusCode).toBe(400);
      expect(spawnMock).not.toHaveBeenCalled();
      await app.close();
    });

    it("rejects a malformed body (bad version pattern)", async () => {
      process.env.MULLION_HOME = mullionHome;
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: {
          version: "not-a-version",
          assetUrl: VALID_ASSET_URL,
          checksumUrl: VALID_CHECKSUM_URL,
        },
      });

      expect(res.statusCode).toBe(400);
      await app.close();
    });

    it("rejects an assetUrl that isn't hosted on github.com", async () => {
      process.env.MULLION_HOME = mullionHome;
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: {
          version: "0.1.5",
          assetUrl: "https://evil.example.com/payload.tgz",
          checksumUrl: VALID_CHECKSUM_URL,
        },
      });

      expect(res.statusCode).toBe(400);
      await app.close();
    });

    it("rejects a checksumUrl that isn't hosted on github.com", async () => {
      process.env.MULLION_HOME = mullionHome;
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: {
          version: "0.1.5",
          assetUrl: VALID_ASSET_URL,
          checksumUrl: "https://evil.example.com/payload.tgz.sha256",
        },
      });

      expect(res.statusCode).toBe(400);
      await app.close();
    });

    it("rejects a body missing checksumUrl", async () => {
      process.env.MULLION_HOME = mullionHome;
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: { version: "0.1.5", assetUrl: VALID_ASSET_URL },
      });

      expect(res.statusCode).toBe(400);
      await app.close();
    });

    it("refuses with 409 when an update is already in progress (fresh status)", async () => {
      process.env.MULLION_HOME = mullionHome;
      fs.writeFileSync(
        path.join(mullionHome, ".update-status.json"),
        JSON.stringify({
          phase: "installing",
          version: "0.1.4",
          updatedAt: Math.floor(Date.now() / 1000) - 2400,
          startedAt: Math.floor(Date.now() / 1000) - 2400,
        }),
      );
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: { version: "0.1.5", assetUrl: VALID_ASSET_URL, checksumUrl: VALID_CHECKSUM_URL },
      });

      expect(res.statusCode).toBe(409);
      expect(spawnMock).not.toHaveBeenCalled();
      const status = await app.inject({ method: "GET", url: "/api/updates/status" });
      expect(status.json().elapsedSeconds).toBeGreaterThanOrEqual(2400);
      await app.close();
    });

    it("does NOT block on a stale in-flight status (crashed/rebooted host recovery)", async () => {
      process.env.MULLION_HOME = mullionHome;
      const scriptDir = path.join(mullionHome, "current", "scripts");
      fs.mkdirSync(scriptDir, { recursive: true });
      fs.writeFileSync(path.join(scriptDir, "self-update.sh"), "#!/usr/bin/env bash\n");
      // Left mid-phase by a process that never reached completion — e.g. a
      // SIGKILL/OOM/host reboot during a prior update — older than
      // STALE_STATUS_SECONDS (3600s). See Hermes review, PR #54.
      fs.writeFileSync(
        path.join(mullionHome, ".update-status.json"),
        JSON.stringify({
          phase: "installing",
          version: "0.1.4",
          updatedAt: Math.floor(Date.now() / 1000) - 3700,
        }),
      );
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: { version: "0.1.5", assetUrl: VALID_ASSET_URL, checksumUrl: VALID_CHECKSUM_URL },
      });

      expect(res.statusCode).toBe(202);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      await app.close();
    });

    it("returns 500 when this release predates self-update.sh", async () => {
      process.env.MULLION_HOME = mullionHome;
      // No current/scripts/self-update.sh created — simulates an install
      // whose currently-running release shipped before this feature.
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: { version: "0.1.5", assetUrl: VALID_ASSET_URL, checksumUrl: VALID_CHECKSUM_URL },
      });

      expect(res.statusCode).toBe(500);
      expect(spawnMock).not.toHaveBeenCalled();
      await app.close();
    });

    it("launches self-update.sh detached via systemd-run and returns 202", async () => {
      process.env.MULLION_HOME = mullionHome;
      const scriptDir = path.join(mullionHome, "current", "scripts");
      fs.mkdirSync(scriptDir, { recursive: true });
      const scriptPath = path.join(scriptDir, "self-update.sh");
      fs.writeFileSync(scriptPath, "#!/usr/bin/env bash\n");
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: { version: "0.1.5", assetUrl: VALID_ASSET_URL, checksumUrl: VALID_CHECKSUM_URL },
      });

      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ phase: "downloading", version: "0.1.5" });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const [command, argv, opts] = spawnMock.mock.calls[0];
      expect(command).toBe("systemd-run");
      // No MULLION_SERVICE_UNIT override is set, so the last arg is whatever
      // resolveServiceUnit's cgroup autodetection finds on *this* host — not
      // necessarily the "mullion.service" default. A CI/dev host running
      // this test suite from inside its own systemd .service unit (or any
      // other real .service cgroup) would make an exact-value assertion here
      // flaky, so only the shape is checked; the override path below is
      // where the exact resolved value is verified.
      expect(argv.slice(0, -1)).toEqual([
        "--user",
        "--scope",
        "--collect",
        "-u",
        "mullion-update-0.1.5",
        "--",
        scriptPath,
        "0.1.5",
        VALID_ASSET_URL,
        VALID_CHECKSUM_URL,
        mullionHome,
        process.execPath,
      ]);
      expect(argv.at(-1)).toMatch(/\.service$/);
      expect(opts).toMatchObject({ cwd: mullionHome, stdio: "ignore" });

      await app.close();
    });

    it("passes MULLION_SERVICE_UNIT as the resolved unit when set", async () => {
      process.env.MULLION_HOME = mullionHome;
      process.env.MULLION_SERVICE_UNIT = "custom-mullion.service";
      const scriptDir = path.join(mullionHome, "current", "scripts");
      fs.mkdirSync(scriptDir, { recursive: true });
      const scriptPath = path.join(scriptDir, "self-update.sh");
      fs.writeFileSync(scriptPath, "#!/usr/bin/env bash\n");
      const app = await buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: { version: "0.1.5", assetUrl: VALID_ASSET_URL, checksumUrl: VALID_CHECKSUM_URL },
      });

      expect(res.statusCode).toBe(202);
      const [, argv] = spawnMock.mock.calls[0];
      expect(argv.at(-1)).toBe("custom-mullion.service");

      await app.close();
    });
  });

  // Issue #647 / roadmap 7.8 — the invariant the whole feature's security
  // posture rests on: updatesRoute (this file) is registered ONLY on the
  // primary branch of src/app.ts. An agent's equivalent surface lives under
  // /internal/updates/* instead (test/routes/internal.test.ts), behind that
  // file's own bearer/session/signature gate — never here, since the agent
  // role never registers authPlugin at all.
  describe("agent role (issue #647 — /api/updates/* must not exist)", () => {
    afterEach(() => {
      delete process.env.MULLION_ROLE;
      clearAgentIdentity();
    });

    it("404s /api/updates/check, /api/updates/status, and /api/updates/apply", async () => {
      process.env.MULLION_ROLE = "agent";
      seedAgentIdentity();
      const app = await buildApp();

      const check = await app.inject({ method: "GET", url: "/api/updates/check" });
      const status = await app.inject({ method: "GET", url: "/api/updates/status" });
      const apply = await app.inject({
        method: "POST",
        url: "/api/updates/apply",
        payload: { version: "0.1.5", assetUrl: VALID_ASSET_URL, checksumUrl: VALID_CHECKSUM_URL },
      });

      expect(check.statusCode).toBe(404);
      expect(status.statusCode).toBe(404);
      expect(apply.statusCode).toBe(404);
      expect(spawnMock).not.toHaveBeenCalled();

      await app.close();
    });
  });
});
