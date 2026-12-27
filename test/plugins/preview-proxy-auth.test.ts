import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import {
  PREVIEW_COOKIE_NAME,
  PREVIEW_TOKEN_QUERY_PARAM,
  mintPreviewCookie,
  mintPreviewToken,
} from "../../src/services/preview-auth.js";
import { signPayload } from "../../src/services/signed-payload.js";
import {
  PREVIEW_BASE_HOST,
  createProjectPreview,
  createProjectWithDevServer,
  startPreviewStubServer,
  stopPreviewStubServer,
  stubPort,
} from "../helpers/preview-proxy-harness.js";

const tmpDb = path.join(os.tmpdir(), `preview-proxy-auth-test-${process.pid}.db`);

// The preview-host auth token gate (split from preview-proxy.test.ts).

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

  describe("preview-host auth token (issue #383)", () => {
    const TEST_SECRET = "test-preview-auth-secret-0123456789";

    afterAll(() => {
      delete process.env.PREVIEW_AUTH_REQUIRED;
      delete process.env.MULLION_SESSION_SECRET;
    });

    it("gate off (default): a garbage token param is ignored and passed straight through unstripped — byte-identical to before this feature existed", async () => {
      // Don't depend on run order: start from the gate's real default.
      delete process.env.PREVIEW_AUTH_REQUIRED;
      delete process.env.MULLION_AUTH_TOKEN;
      const app = await buildApp();
      const projectId = await createProjectWithDevServer(app, String(stubPort));
      const slug = await createProjectPreview(app, projectId);

      const res = await app.inject({
        method: "GET",
        url: `/?${PREVIEW_TOKEN_QUERY_PARAM}=garbage`,
        headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
      });

      expect(res.statusCode).toBe(200);
      // Gate off means buildUpstreamUrl's stripPreviewToken flag never runs
      // — the param rides straight through to the upstream dev server,
      // proving nothing about the proxy's query-string handling changed.
      expect(res.json().path).toBe(`/?${PREVIEW_TOKEN_QUERY_PARAM}=garbage`);
      await app.close();
    });

    describe("with PREVIEW_AUTH_REQUIRED=true", () => {
      const TEST_AUTH_TOKEN = "test-preview-proxy-dashboard-token-0123456789";
      // src/app.ts's own boot invariant requires in-process auth to be
      // configured whenever PREVIEW_AUTH_REQUIRED is on (see issue #383) —
      // so this also turns authPlugin's dashboard-host gate on, which is why
      // every createProjectWithDevServer/createProjectPreview setup call
      // below passes this as a Bearer header (those go to the dashboard
      // host, not a preview Host, so they don't get authPlugin's preview
      // bypass).
      const DASHBOARD_AUTH_HEADERS = { authorization: `Bearer ${TEST_AUTH_TOKEN}` };

      beforeAll(() => {
        process.env.PREVIEW_AUTH_REQUIRED = "true";
        process.env.MULLION_SESSION_SECRET = TEST_SECRET;
        process.env.MULLION_AUTH_TOKEN = TEST_AUTH_TOKEN;
      });

      afterAll(() => {
        delete process.env.PREVIEW_AUTH_REQUIRED;
        delete process.env.MULLION_SESSION_SECRET;
        delete process.env.MULLION_AUTH_TOKEN;
      });

      it("401s with no credential at all, with an explanatory body and no dashboard link when PREVIEW_AUTH_DASHBOARD_URL is unset", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);

        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
        });
        expect(res.statusCode).toBe(401);
        expect(res.headers["content-type"]).toMatch(/text\/html/);
        // Same regression this whole feature was invisible to before
        // stripFramingHeaders ran unconditionally: a browser rendering this
        // 401 inside the preview iframe needs helmet's own
        // X-Frame-Options/CSP gone, or it never sees this body at all.
        expect(res.headers["x-frame-options"]).toBeUndefined();
        expect(res.headers["content-security-policy"]).toBeUndefined();
        expect(res.body).toContain("requires authentication");
        expect(res.body).not.toContain("<a href");
        await app.close();
      });

      // Issue #1310 — the same 401 page links back to the dashboard once an
      // operator has configured where that is.
      it("401 body links to PREVIEW_AUTH_DASHBOARD_URL when configured, HTML-escaped", async () => {
        process.env.PREVIEW_AUTH_DASHBOARD_URL = "https://mullion.test/?a=1&b=2";
        try {
          const app = await buildApp();
          const projectId = await createProjectWithDevServer(
            app,
            String(stubPort),
            DASHBOARD_AUTH_HEADERS,
          );
          const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);

          const res = await app.inject({
            method: "GET",
            url: "/",
            headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          });
          expect(res.statusCode).toBe(401);
          expect(res.body).toContain(
            '<a id="mullion-preview-dashboard-link" href="https://mullion.test/?a=1&amp;b=2">',
          );
          await app.close();
        } finally {
          delete process.env.PREVIEW_AUTH_DASHBOARD_URL;
        }
      });

      // Issue #1316 — an already-authenticated dashboard session can
      // complete the bootstrap-token exchange itself instead of the visitor
      // manually re-finding this preview in the dashboard's own UI: the 401
      // body's script rewrites the plain dashboardUrl link above to point at
      // routes/previews.ts's GET /api/previews/:slug/open, using only the
      // dashboard URL's origin (any path component is discarded) plus a
      // slug it reads client-side, never one embedded server-side.
      it("401 body's inline script points the link at the dashboard origin's open-preview route, with no server-side slug", async () => {
        process.env.PREVIEW_AUTH_DASHBOARD_URL = "https://mullion.test/some/path?a=1";
        try {
          const app = await buildApp();
          const projectId = await createProjectWithDevServer(
            app,
            String(stubPort),
            DASHBOARD_AUTH_HEADERS,
          );
          const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);

          const res = await app.inject({
            method: "GET",
            url: "/",
            headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          });
          expect(res.statusCode).toBe(401);
          const scriptMatch = res.body.match(/<script nonce="[^"]+">.*<\/script>/);
          expect(scriptMatch).not.toBeNull();
          const script = scriptMatch![0];
          expect(script).toContain('"https://mullion.test"');
          // Only the dashboard URL's origin is embedded — its path/query is
          // discarded (see buildPreviewAuthUnauthorizedHtml's own comment),
          // and no slug is server-templated in at all (see this file's
          // own doc comment above).
          expect(script).not.toContain("/some/path");
          expect(script).not.toContain(slug);
          expect(script).toContain('"/api/previews/"+encodeURIComponent(m[1])+"/open"');
          await app.close();
        } finally {
          delete process.env.PREVIEW_AUTH_DASHBOARD_URL;
        }
      });

      // Blocker from round 1 review: the inline <script> above is only ever
      // executed by a real browser if this response's own
      // content-security-policy header permits it — app.inject() doesn't
      // enforce CSP at all, so a passing body/script assertion alone proved
      // nothing about whether a browser would actually run it. This pins
      // the header itself: a nonce that matches the one embedded in the
      // script tag, and no 'unsafe-inline' (which would defeat the point of
      // scoping this to one response).
      it("401 response's own content-security-policy header permits exactly the embedded script nonce, scoped to this response only", async () => {
        process.env.PREVIEW_AUTH_DASHBOARD_URL = "https://mullion.test";
        try {
          const app = await buildApp();
          const projectId = await createProjectWithDevServer(
            app,
            String(stubPort),
            DASHBOARD_AUTH_HEADERS,
          );
          const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);

          const res = await app.inject({
            method: "GET",
            url: "/",
            headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          });
          expect(res.statusCode).toBe(401);
          const nonceMatch = res.body.match(/<script nonce="([^"]+)">/);
          expect(nonceMatch).not.toBeNull();
          const nonce = nonceMatch![1];
          const csp = res.headers["content-security-policy"] as string;
          expect(csp).toContain(`'nonce-${nonce}'`);
          expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
          await app.close();
        } finally {
          delete process.env.PREVIEW_AUTH_DASHBOARD_URL;
        }
      });

      // Issue #1318 — same CORS-readability requirement as the unauthenticated
      // 404/429/502/503 cases above, so BrowserPanel.tsx's probe can tell a
      // PREVIEW_AUTH_REQUIRED 401 apart from a real successful load too.
      it("401 with no credential reflects the caller's Origin", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);

        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: {
            host: `preview-${slug}.${PREVIEW_BASE_HOST}`,
            origin: "https://dashboard.example.com",
          },
        });
        expect(res.statusCode).toBe(401);
        expect(res.headers["access-control-allow-origin"]).toBe("https://dashboard.example.com");
        expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
        await app.close();
      });

      it("a valid bootstrap token redirects, sets the preview cookie, and strips the token from the redirect Location", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);
        const token = mintPreviewToken(TEST_SECRET, slug);

        const res = await app.inject({
          method: "GET",
          url: `/some/path?foo=bar&${PREVIEW_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}`,
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
        });

        expect(res.statusCode).toBe(302);
        expect(res.headers.location).toBe("/some/path?foo=bar");
        const cookie = res.cookies.find((c) => c.name === PREVIEW_COOKIE_NAME);
        expect(cookie).toBeDefined();
        expect(cookie?.httpOnly).toBe(true);
        // app.inject() is always plain HTTP with no x-forwarded-proto here,
        // so this is the plain-http fallback branch — see the sibling https
        // test below for the Secure/SameSite=None/Partitioned branch.
        expect(cookie?.sameSite).toBe("Lax");
        await app.close();
      });

      it("sets Secure/SameSite=None/Partitioned when the request arrived over https (via X-Forwarded-Proto, since app.inject() has no real TLS socket)", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);
        const token = mintPreviewToken(TEST_SECRET, slug);

        const res = await app.inject({
          method: "GET",
          url: `/?${PREVIEW_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}`,
          headers: {
            host: `preview-${slug}.${PREVIEW_BASE_HOST}`,
            "x-forwarded-proto": "https",
          },
        });

        expect(res.statusCode).toBe(302);
        const cookie = res.cookies.find((c) => c.name === PREVIEW_COOKIE_NAME);
        expect(cookie).toBeDefined();
        expect(cookie?.secure).toBe(true);
        expect(cookie?.sameSite).toBe("None");
        expect((cookie as unknown as { partitioned?: boolean }).partitioned).toBe(true);
        await app.close();
      });

      it("401s a bootstrap token sent as the preview cookie", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);

        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          cookies: { [PREVIEW_COOKIE_NAME]: mintPreviewToken(TEST_SECRET, slug) },
        });
        expect(res.statusCode).toBe(401);
        expect(res.headers["content-type"]).toMatch(/text\/html/);
        await app.close();
      });

      it("a valid preview cookie proxies normally (200)", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);
        const cookieValue = mintPreviewCookie(TEST_SECRET, slug);

        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          cookies: { [PREVIEW_COOKIE_NAME]: cookieValue },
        });
        expect(res.statusCode).toBe(200);
        await app.close();
      });

      // Finding AS12 — a still-valid cookie old enough to warrant a sliding
      // refresh proxies normally on the SAME response (not a redirect) while
      // also carrying a fresh Set-Cookie with a later issuedAt, extending
      // its practical lifetime for a preview that's genuinely still in use.
      //
      // Builds the aging cookie directly via signPayload (bypassing
      // mintPreviewCookie's own Date.now() call) rather than vi.useFakeTimers
      // around app.inject() — this request does a real async fetch to the
      // stub upstream server, and faking Date globally around that risks
      // entangling with whatever real timers/microtasks that round trip
      // depends on. This way "now" stays real throughout; only the cookie's
      // own issuedAt is backdated.
      it("silently re-mints (Set-Cookie) an aging-but-still-valid preview cookie, without redirecting", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);

        // Past PREVIEW_COOKIE_REFRESH_AGE_MS (half of the 24h TTL) but still
        // well within the full TTL itself.
        const agingIssuedAt = Date.now() - 13 * 60 * 60 * 1000; // 13h ago
        const cookieValue = signPayload(TEST_SECRET, {
          purpose: "cookie",
          slug,
          issuedAt: agingIssuedAt,
        });

        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          cookies: { [PREVIEW_COOKIE_NAME]: cookieValue },
        });

        // Proxies normally — no redirect, unlike the bootstrap-token exchange.
        expect(res.statusCode).toBe(200);
        const refreshed = res.cookies.find((c) => c.name === PREVIEW_COOKIE_NAME);
        expect(refreshed).toBeDefined();
        expect(refreshed?.value).not.toBe(cookieValue);
        await app.close();
      });

      // The refreshed cookie is Set-Cookie'd via reply.setCookie() in the
      // onRequest hook, *before* relayFetchResponse (http-proxy.ts) later
      // does reply.header("set-cookie", <upstream's own values>) for a
      // response like this one. @fastify/cookie defers its own Set-Cookie
      // writes to an onSend hook that reads whatever's on the reply at that
      // point and appends to it (see setCookies() in
      // node_modules/@fastify/cookie/index.js) — so this proves the append,
      // not overwrite, actually holds for a real dev server response that
      // sets its own cookies, not just the "/" stub (which sets none) the
      // sibling test above uses.
      it("a sliding refresh survives alongside an upstream response that sets its own cookies", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);

        const agingIssuedAt = Date.now() - 13 * 60 * 60 * 1000; // 13h ago
        const cookieValue = signPayload(TEST_SECRET, {
          purpose: "cookie",
          slug,
          issuedAt: agingIssuedAt,
        });

        const res = await app.inject({
          method: "GET",
          url: "/two-cookies",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          cookies: { [PREVIEW_COOKIE_NAME]: cookieValue },
        });

        expect(res.statusCode).toBe(200);
        const setCookieValues = Array.isArray(res.headers["set-cookie"])
          ? res.headers["set-cookie"]
          : [res.headers["set-cookie"]];
        expect(setCookieValues.some((c) => c?.startsWith("a=1"))).toBe(true);
        expect(setCookieValues.some((c) => c?.startsWith("b=2"))).toBe(true);
        const refreshed = res.cookies.find((c) => c.name === PREVIEW_COOKIE_NAME);
        expect(refreshed).toBeDefined();
        expect(refreshed?.value).not.toBe(cookieValue);
        await app.close();
      });

      it("does not re-mint a freshly minted preview cookie on every request", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);
        const cookieValue = mintPreviewCookie(TEST_SECRET, slug);

        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          cookies: { [PREVIEW_COOKIE_NAME]: cookieValue },
        });

        expect(res.statusCode).toBe(200);
        expect(res.cookies.find((c) => c.name === PREVIEW_COOKIE_NAME)).toBeUndefined();
        await app.close();
      });

      it("401s a preview cookie past its full 24h TTL, not just refresh-worthy", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);

        const expiredIssuedAt = Date.now() - 25 * 60 * 60 * 1000; // 25h ago
        const cookieValue = signPayload(TEST_SECRET, {
          purpose: "cookie",
          slug,
          issuedAt: expiredIssuedAt,
        });

        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          cookies: { [PREVIEW_COOKIE_NAME]: cookieValue },
        });

        expect(res.statusCode).toBe(401);
        await app.close();
      });

      it("401s a tampered token", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);
        const token = mintPreviewToken(TEST_SECRET, slug);

        const res = await app.inject({
          method: "GET",
          url: `/?${PREVIEW_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}x`,
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
        });
        expect(res.statusCode).toBe(401);
        await app.close();
      });

      it("401s a token minted for a different slug (defense in depth)", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);
        const otherProjectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const otherSlug = await createProjectPreview(app, otherProjectId, DASHBOARD_AUTH_HEADERS);
        const tokenForOtherSlug = mintPreviewToken(TEST_SECRET, otherSlug);

        const res = await app.inject({
          method: "GET",
          url: `/?${PREVIEW_TOKEN_QUERY_PARAM}=${encodeURIComponent(tokenForOtherSlug)}`,
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
        });
        expect(res.statusCode).toBe(401);
        await app.close();
      });

      it("401s a preview cookie minted for a different slug", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);
        const otherProjectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const otherSlug = await createProjectPreview(app, otherProjectId, DASHBOARD_AUTH_HEADERS);
        const cookieForOtherSlug = mintPreviewCookie(TEST_SECRET, otherSlug);

        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          cookies: { [PREVIEW_COOKIE_NAME]: cookieForOtherSlug },
        });
        expect(res.statusCode).toBe(401);
        await app.close();
      });

      it("never forwards a stale/invalid token query param to the stub upstream dev server once a valid cookie takes over", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);
        const cookieValue = mintPreviewCookie(TEST_SECRET, slug);

        // A stale/invalid token still riding the URL (e.g. a bookmarked link
        // from before the cookie existed) alongside an already-valid cookie —
        // the cookie check takes over and the request proxies normally, but
        // the (invalid) token param must still never reach the upstream dev
        // server, its access logs, or its outbound Referer.
        const res = await app.inject({
          method: "GET",
          url: `/asset.js?${PREVIEW_TOKEN_QUERY_PARAM}=invalid-or-expired`,
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          cookies: { [PREVIEW_COOKIE_NAME]: cookieValue },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().path).toBe("/asset.js");
        await app.close();
      });

      it("rate-limits repeated failed preview-auth attempts (429) per-IP, without throttling a valid cookie (CodeQL js/missing-rate-limiting)", async () => {
        const app = await buildApp();
        const projectId = await createProjectWithDevServer(
          app,
          String(stubPort),
          DASHBOARD_AUTH_HEADERS,
        );
        const slug = await createProjectPreview(app, projectId, DASHBOARD_AUTH_HEADERS);
        // TEST-NET-3 (RFC 5737) — unique to this test so its counter can't
        // collide with any other test's default injected remoteAddress.
        const REMOTE = "203.0.113.5";

        let lastStatus = 0;
        for (let i = 0; i < 31; i++) {
          const res = await app.inject({
            method: "GET",
            url: "/",
            headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
            remoteAddress: REMOTE,
          });
          lastStatus = res.statusCode;
        }
        // Max is 30 failed attempts per window — the 31st trips the limiter.
        expect(lastStatus).toBe(429);

        // A different client (distinct remoteAddress) is unaffected — the
        // bound is per-IP, not global.
        const otherClient = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          remoteAddress: "203.0.113.6",
        });
        expect(otherClient.statusCode).toBe(401);

        // A valid cookie from the SAME (rate-limited-for-failures) client
        // still proxies normally — only failed attempts count against the
        // bound, so a legitimately authenticated session is never throttled
        // by its own traffic volume.
        const cookieValue = mintPreviewCookie(TEST_SECRET, slug);
        const authed = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          cookies: { [PREVIEW_COOKIE_NAME]: cookieValue },
          remoteAddress: REMOTE,
        });
        expect(authed.statusCode).toBe(200);

        await app.close();
      });
    });
  });
});
