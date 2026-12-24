import { describe, it, expect, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";

// Pure config read-out — no PtyManager/DB content involved beyond the
// standard per-test-file isolated DB, matching test/setup.ts's convention.
const tmpDb = path.join(os.tmpdir(), `server-info-test-${process.pid}.db`);

describe("server-info route", () => {
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
  });

  it("returns read-only diagnostics without ever exposing DB_ENCRYPTION_KEY", async () => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    // No need to restore NODE_ENV or clear DB_ENCRYPTION_KEY/PREVIEW_BASE_HOST
    // here — test/setup.ts now forces NODE_ENV to "test" and clears every
    // other schema-defined config var once per test file, so a developer's
    // shell never leaks into these assertions.
    const app = await buildApp();

    const res = await app.inject({ method: "GET", url: "/api/server-info" });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body).toMatchObject({
      role: "primary",
      nodeEnv: "test",
      encryptionEnabled: false,
      sessionsDir: expect.any(String),
      dbPath: tmpDb,
      uptimeSeconds: expect.any(Number),
      rateLimit: { max: expect.any(Number), window: expect.any(String) },
      projectsRoots: expect.any(String),
      crsConfigDir: expect.any(String),
      previewsEnabled: false,
      previewBaseHost: "",
      previewAuthRequired: false,
      taskMasterEnabled: false,
      taskMasterEnv: {
        enabled: false,
        maxConcurrent: expect.any(Number),
        budgetMinutes: expect.any(Number),
        progressCommentMinutes: expect.any(Number),
        rateLimitGraceMinutes: expect.any(Number),
        rateLimitMaxParkHours: expect.any(Number),
        issueLabel: expect.any(String),
        pollIntervalSeconds: expect.any(Number),
      },
      runtimeEnv: {
        githubPollActiveSeconds: expect.any(Number),
        githubPollQuietSeconds: expect.any(Number),
        githubPollQuietWebhookSeconds: expect.any(Number),
        githubPollStaleThresholdSeconds: expect.any(Number),
        hostHeartbeatSeconds: expect.any(Number),
        browserFramerate: expect.any(Number),
        browserMaxInstances: expect.any(Number),
        browserEnabled: false,
        deviceDiscoveryEnabled: expect.any(Boolean),
        deviceEmulatorHeadless: expect.any(Boolean),
        deviceEmulatorGpu: expect.any(String),
        logLevel: expect.any(String),
      },
      running: {
        browserEnabled: false,
        browserMaxInstances: expect.any(Number),
        deviceDiscoveryEnabled: expect.any(Boolean),
      },
      features: { browser: false, devices: false, deviceDiscovery: expect.any(Boolean) },
    });
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(typeof body.version).toBe("string");
    expect(body.version.length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain("DB_ENCRYPTION_KEY");

    await app.close();
    delete process.env.DATABASE_URL;
  });

  it("reports encryptionEnabled true when a key is configured", async () => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    // Must decode to exactly 32 bytes (security audit finding AS3) — src/app.ts's
    // boot-invariant block now refuses to boot on a key that doesn't.
    process.env.DB_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64url");
    const app = await buildApp();

    const res = await app.inject({ method: "GET", url: "/api/server-info" });
    expect(res.json().encryptionEnabled).toBe(true);

    await app.close();
    delete process.env.DATABASE_URL;
    delete process.env.DB_ENCRYPTION_KEY;
  });

  it("reports previewsEnabled true and the configured base host when PREVIEW_BASE_HOST is set", async () => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.PREVIEW_BASE_HOST = "preview.example.com";
    const app = await buildApp();

    const res = await app.inject({ method: "GET", url: "/api/server-info" });
    expect(res.json()).toMatchObject({
      previewsEnabled: true,
      previewBaseHost: "preview.example.com",
    });

    await app.close();
    delete process.env.DATABASE_URL;
    delete process.env.PREVIEW_BASE_HOST;
  });

  it("reports previewAuthRequired true when PREVIEW_AUTH_REQUIRED is set (issue #383)", async () => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.PREVIEW_AUTH_REQUIRED = "true";
    // app.ts's own boot invariant requires in-process auth to be configured
    // whenever PREVIEW_AUTH_REQUIRED is on — this also turns authPlugin's
    // gate on for /api/server-info itself, hence the Bearer header below.
    const testAuthToken = "test-server-info-auth-token-0123456789";
    process.env.MULLION_AUTH_TOKEN = testAuthToken;
    process.env.MULLION_SESSION_SECRET = "test-session-secret-0123456789";
    const app = await buildApp();

    const res = await app.inject({
      method: "GET",
      url: "/api/server-info",
      headers: { authorization: `Bearer ${testAuthToken}` },
    });
    expect(res.json().previewAuthRequired).toBe(true);

    await app.close();
    delete process.env.DATABASE_URL;
    delete process.env.PREVIEW_AUTH_REQUIRED;
    delete process.env.MULLION_AUTH_TOKEN;
    delete process.env.MULLION_SESSION_SECRET;
  });

  it("reports taskMasterEnabled true when MULLION_TASK_MASTER_ENABLED is set", async () => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    const app = await buildApp();

    const res = await app.inject({ method: "GET", url: "/api/server-info" });
    expect(res.json().taskMasterEnabled).toBe(true);

    await app.close();
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  // Settings UI follow-up — taskMasterEnabled now reports the *resolved*
  // value: a settings override must win over the env default in both
  // directions (env true, settings off; and, in the sibling test below,
  // env false, settings on), while taskMasterEnv keeps reporting the raw
  // env value unchanged either way.
  it("resolves taskMasterEnabled from settings when it overrides an env default of true", async () => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    const app = await buildApp();

    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { enabled: "off" } },
    });

    const res = await app.inject({ method: "GET", url: "/api/server-info" });
    const body = res.json();
    expect(body.taskMasterEnabled).toBe(false);
    expect(body.taskMasterEnv.enabled).toBe(true);

    await app.close();
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  it("resolves taskMasterEnabled from settings when it overrides an env default of false", async () => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    const app = await buildApp();

    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { enabled: "on" } },
    });

    const res = await app.inject({ method: "GET", url: "/api/server-info" });
    const body = res.json();
    expect(body.taskMasterEnabled).toBe(true);
    expect(body.taskMasterEnv.enabled).toBe(false);

    await app.close();
    delete process.env.DATABASE_URL;
  });

  it("a demo instance reports MULLION_DEMO_VERSION; the key alone changes nothing", async () => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_DEMO_VERSION = "1.0.0";
    const real = await buildApp();
    const realVersion = (await real.inject({ method: "GET", url: "/api/server-info" })).json()
      .version;
    await real.close();
    expect(realVersion).not.toBe("1.0.0");

    process.env.MULLION_DEMO = "true";
    const demo = await buildApp();
    const res = await demo.inject({ method: "GET", url: "/api/server-info" });
    expect(res.json().version).toBe("1.0.0");
    await demo.close();

    // The safety net: a demo with an empty or malformed key still reports the real version.
    for (const bad of ["", "next", "1.0"]) {
      process.env.MULLION_DEMO_VERSION = bad;
      const odd = await buildApp();
      const body = (await odd.inject({ method: "GET", url: "/api/server-info" })).json();
      expect(body.version, `MULLION_DEMO_VERSION=${JSON.stringify(bad)}`).toBe(realVersion);
      await odd.close();
    }
    delete process.env.MULLION_DEMO;
    delete process.env.MULLION_DEMO_VERSION;
    delete process.env.DATABASE_URL;
  });

  it("reports the normalized MULLION_PUBLIC_URL as publicUrl, null when unset", async () => {
    process.env.DATABASE_URL = `file:${tmpDb}`;
    const unset = await buildApp();
    expect(
      (await unset.inject({ method: "GET", url: "/api/server-info" })).json().publicUrl,
    ).toBeNull();
    await unset.close();

    process.env.MULLION_PUBLIC_URL = "https://mullion.example.com";
    try {
      const set = await buildApp();
      const res = await set.inject({ method: "GET", url: "/api/server-info" });
      expect(res.json().publicUrl).toBe("https://mullion.example.com");
      await set.close();
    } finally {
      delete process.env.MULLION_PUBLIC_URL;
    }
  });
});
