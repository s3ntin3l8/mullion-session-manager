import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import {
  PREVIEW_BASE_HOST,
  createProjectPreview,
  createProjectWithDevServer,
  startPreviewStubServer,
  stopPreviewStubServer,
  stubPort,
} from "../helpers/preview-proxy-harness.js";

const tmpDb = path.join(os.tmpdir(), `preview-proxy-errors-test-${process.pid}.db`);

// The preview proxy's own error responses (split from preview-proxy.test.ts):
// what they leave out of the body, and the CORS headers they carry.

describe("preview proxy plugin (issue #28, phase 2)", () => {
  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.PREVIEW_BASE_HOST = PREVIEW_BASE_HOST;
    await startPreviewStubServer();
  });

  afterAll(async () => {
    await stopPreviewStubServer();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.PREVIEW_BASE_HOST;
  });

  // Finding AS15: these bodies used to interpolate internal detail (the
  // slug itself, the numeric project id, the upstream host id/origin)
  // straight into the unauthenticated client response — undermining the
  // auth-before-slug-resolution ordering this file otherwise deliberately
  // maintains to avoid an existence oracle (see evaluatePreviewAuth's own
  // comment). The detail must still reach an operator, just server-side —
  // via app.log.warn, never the HTTP response body.
  describe("error responses omit internal detail, which is still logged server-side (finding AS15)", () => {
    it("404 for an unknown slug carries no slug in the body, but logs it", async () => {
      const app = await buildApp();
      const warnSpy = vi.spyOn(app.log, "warn");

      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: `preview-does-not-exist.${PREVIEW_BASE_HOST}` },
      });

      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain("does-not-exist");
      // Hermes review, PR #579: the body must carry the same fixed message
      // every other preview-proxy error response does, not
      // @fastify/sensible's own notFound() default.
      expect(res.json()).toMatchObject({ message: "preview unavailable" });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ slug: "does-not-exist" }),
        expect.stringContaining("unknown preview slug"),
      );
      await app.close();
    });

    it("503 for a project with no devServerUrl carries no project id in the body, but logs it", async () => {
      const app = await buildApp();
      const projectId = await createProjectWithDevServer(app, null);
      const slug = await createProjectPreview(app, projectId);
      const warnSpy = vi.spyOn(app.log, "warn");

      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
      });

      expect(res.statusCode).toBe(503);
      expect(res.body).not.toContain(String(projectId));
      expect(res.json()).toMatchObject({ message: "preview unavailable" });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ slug, projectId }),
        expect.stringContaining("no devServerUrl configured"),
      );
      await app.close();
    });

    it("502 for an unreachable dev server carries no host/origin detail in the body, but logs it", async () => {
      const app = await buildApp();
      // Port 1 is a real, always-refused loopback port (same convention the
      // multi-host tests use for "unreachable").
      const projectId = await createProjectWithDevServer(app, "1");
      const slug = await createProjectPreview(app, projectId);
      const warnSpy = vi.spyOn(app.log, "warn");

      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
      });

      expect(res.statusCode).toBe(502);
      expect(res.body).not.toContain("127.0.0.1");
      expect(res.json()).toMatchObject({ message: "preview unavailable" });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ slug }),
        expect.stringContaining("upstream unreachable"),
      );
      await app.close();
    });
  });

  // Issue #1318 — lets the dashboard's own page detect a proxy error
  // (404/401/429/502/503) via a cross-origin fetch() of the resolved
  // preview `src`, ahead of mounting the iframe (BrowserPanel.tsx). A
  // cross-origin fetch can't read anything about a response with no
  // Access-Control-Allow-Origin header at all — these responses must carry
  // one, and relayFetchResponse's success path (the previewed dev server's
  // own response) must never carry one. Responses deliberately do NOT set
  // Access-Control-Allow-Credentials: true (CodeQL
  // js/cors-misconfiguration-for-credentials); BrowserPanel.tsx probes with
  // redirect: "manual" so credentials are not transferred or exposed.
  describe("CORS headers on the proxy's own early-return errors only (issue #1318)", () => {
    const DASHBOARD_ORIGIN = "https://dashboard.example.com";

    it("404 for an unknown slug reflects the caller's Origin and varies on it", async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: {
          host: `preview-does-not-exist.${PREVIEW_BASE_HOST}`,
          origin: DASHBOARD_ORIGIN,
        },
      });
      expect(res.statusCode).toBe(404);
      expect(res.headers["access-control-allow-origin"]).toBe(DASHBOARD_ORIGIN);
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(res.headers["vary"]).toBe("Origin");
      await app.close();
    });

    it("503 for a project with no devServerUrl reflects the caller's Origin", async () => {
      const app = await buildApp();
      const projectId = await createProjectWithDevServer(app, null);
      const slug = await createProjectPreview(app, projectId);

      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}`, origin: DASHBOARD_ORIGIN },
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers["access-control-allow-origin"]).toBe(DASHBOARD_ORIGIN);
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      await app.close();
    });

    it("502 for an unreachable dev server reflects the caller's Origin", async () => {
      const app = await buildApp();
      const projectId = await createProjectWithDevServer(app, "1");
      const slug = await createProjectPreview(app, projectId);

      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}`, origin: DASHBOARD_ORIGIN },
      });
      expect(res.statusCode).toBe(502);
      expect(res.headers["access-control-allow-origin"]).toBe(DASHBOARD_ORIGIN);
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      await app.close();
    });

    it("429 for a rate-limited caller reflects the caller's Origin", async () => {
      process.env.PREVIEW_RATE_LIMIT_MAX = "1";
      try {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(app, String(stubPort));
        const slug = await createProjectPreview(app, projectId);
        const REMOTE = "203.0.113.30";

        await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          remoteAddress: REMOTE,
        });
        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}`, origin: DASHBOARD_ORIGIN },
          remoteAddress: REMOTE,
        });
        expect(res.statusCode).toBe(429);
        expect(res.headers["access-control-allow-origin"]).toBe(DASHBOARD_ORIGIN);
        expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
        await app.close();
      } finally {
        delete process.env.PREVIEW_RATE_LIMIT_MAX;
      }
    });

    it("does not set Access-Control-Allow-Origin at all when the caller sent no Origin header", async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: `preview-does-not-exist.${PREVIEW_BASE_HOST}` },
      });
      expect(res.statusCode).toBe(404);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      await app.close();
    });

    it("does not set Access-Control-Allow-Origin when the caller sent an invalid Origin header", async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: `preview-does-not-exist.${PREVIEW_BASE_HOST}`, origin: "null" },
      });
      expect(res.statusCode).toBe(404);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      await app.close();
    });

    // The security-critical half of this feature: a real, successful proxy
    // response (relayFetchResponse's own path — the previewed dev server's
    // actual content) must stay exactly as CORS-opaque as it already was.
    // Setting this header there would let the dashboard origin read an
    // arbitrary previewed app's response cross-origin — a content leak
    // across the slug boundary, not just a status-code probe.
    it("never sets Access-Control-Allow-Origin on a successful proxied response", async () => {
      const app = await buildApp();
      const projectId = await createProjectWithDevServer(app, String(stubPort));
      const slug = await createProjectPreview(app, projectId);

      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}`, origin: DASHBOARD_ORIGIN },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      await app.close();
    });
  });
});
