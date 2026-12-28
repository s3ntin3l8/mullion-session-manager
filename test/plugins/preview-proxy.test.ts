import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import {
  bindBranchPreview,
  createExternalPreview,
  upsertBranchPreview,
} from "../../src/services/preview-registry.js";
import { sessions } from "../../src/db/schema.js";
import { PREVIEW_COOKIE_NAME, mintPreviewCookie } from "../../src/services/preview-auth.js";
import {
  FixedWindowCounter,
  PREVIEW_TRACKER_MAX_ENTRIES,
} from "../../src/plugins/preview-proxy.js";
import { seedHost } from "../helpers/hosts.js";
import {
  PREVIEW_BASE_HOST,
  createProjectPreview,
  createProjectWithDevServer,
  startPreviewStubServer,
  stopPreviewStubServer,
  stubPort,
} from "../helpers/preview-proxy-harness.js";
import { getRemoteHostClient } from "../../src/services/remote-host-client.js";
import type { PreviewHttpInit } from "../../src/services/remote-host-previews.js";
import * as pinned from "../../src/services/pinned-connect.js";

// Passthrough by default. The external-preview credential test lifts the SSRF
// guard for its one request: the stub upstream is on loopback, which the
// external policy refuses.
vi.mock("../../src/services/pinned-connect.js", async (importOriginal) => {
  const actual = await importOriginal<typeof pinned>();
  return {
    ...actual,
    assertAllowedUrl: vi.fn(actual.assertAllowedUrl),
    getPinnedDispatcher: vi.fn(actual.getPinnedDispatcher),
  };
});

const tmpDb = path.join(os.tmpdir(), `preview-proxy-test-${process.pid}.db`);

// Finding AS10 — direct unit test of the tracker class: driving
// PREVIEW_TRACKER_MAX_ENTRIES + 1 real HTTP requests through app.inject()
// just to exercise the cap would make this impractically slow. No app/DB
// setup needed at all — FixedWindowCounter has no Fastify dependency.
describe("FixedWindowCounter (finding AS10)", () => {
  it("never rejects a genuinely new key, even once at capacity", () => {
    const counter = new FixedWindowCounter(60_000);
    for (let i = 0; i < PREVIEW_TRACKER_MAX_ENTRIES + 1; i++) {
      expect(counter.hit(`ip-${i}`, 30)).toBe(false);
    }
  });

  it("evicts the oldest entry once at capacity, bounding total size", () => {
    const counter = new FixedWindowCounter(60_000);
    for (let i = 0; i < PREVIEW_TRACKER_MAX_ENTRIES + 1; i++) {
      counter.hit(`ip-${i}`, 30);
    }
    expect(counter.size()).toBeLessThanOrEqual(PREVIEW_TRACKER_MAX_ENTRIES);
    // The very first key inserted was evicted to make room for the last —
    // its window restarts (count back to 1), proving eviction actually
    // happened rather than size() reporting something else. If it hadn't
    // been evicted, its count would already be 1 from the original insert,
    // and this second hit would bring it to 2 — still under `max`, so this
    // alone doesn't distinguish the two cases; the size() bound above is
    // the load-bearing assertion, this just corroborates it behaves sanely
    // post-eviction.
    expect(counter.hit("ip-0", 30)).toBe(false);
  });

  // Hermes review, PR #579: eviction must only fire for a genuinely NEW
  // key. Re-hitting an EXISTING key whose window has expired resets it in
  // place (Map size unchanged) — evicting on that branch too would drop
  // some *other* still-active key's counter for no reason, silently
  // resetting it and weakening the very limiter this cap exists to harden.
  it("re-hitting an existing key past its window does not evict any other key, even at capacity", () => {
    const counter = new FixedWindowCounter(1_000);
    const t0 = 1_000_000;
    // Fill to capacity, all in the same window.
    for (let i = 0; i < PREVIEW_TRACKER_MAX_ENTRIES; i++) {
      counter.hit(`ip-${i}`, 30, t0);
    }
    expect(counter.size()).toBe(PREVIEW_TRACKER_MAX_ENTRIES);

    // Re-hit an already-present key well past its window's expiry — this
    // resets that one key in place, it must NOT evict "ip-0" (or anyone
    // else) to do it.
    counter.hit("ip-1", 30, t0 + 5_000);
    expect(counter.size()).toBe(PREVIEW_TRACKER_MAX_ENTRIES);
    // "ip-0" must still be counted as live (still within max on its
    // original window) — proving it was never evicted.
    expect(counter.hit("ip-0", 1, t0 + 500)).toBe(true);
  });

  it("sweep drops entries whose window has fully expired", () => {
    // windowMs is bound once, per-instance — so "expired" vs "still-live" here is a difference in *when*
    // each key was first hit, not a different TTL per key.
    const counter = new FixedWindowCounter(1_000);
    const t0 = 1_000_000;
    counter.hit("expired", 30, t0);
    counter.hit("still-live", 30, t0 + 1_500);
    counter.sweep(t0 + 2_000);
    expect(counter.size()).toBe(1);
  });

  it("clearForTests empties the counter", () => {
    const counter = new FixedWindowCounter(60_000);
    counter.hit("a", 30);
    counter.clearForTests();
    expect(counter.size()).toBe(0);
  });
});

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

  it("proxies a request to the project's dev server and strips framing headers", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/some/asset.js",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().path).toBe("/some/asset.js");
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.headers["content-security-policy"]).toBeUndefined();
    // Non-stripped upstream headers still pass through untouched.
    expect(res.headers["x-upstream-marker"]).toBe("dev-server");

    await app.close();
  });

  // Perf audit finding A4 — @fastify/compress (app.ts) wires itself in via
  // an `onRoute` hook fired at route-registration time, not a request-time
  // global hook — so it never applies to previewProxyPlugin's responses,
  // which are dispatched entirely from a bare `onRequest` hook with no
  // Fastify route ever registered for the proxied path (registration order
  // relative to compress doesn't change this). Documented here as a
  // deliberate, known limitation (see app.ts's own comment on why) rather
  // than something a future change should assume already works.
  it("does NOT compress a large preview response — @fastify/compress's onRoute hook never fires for this onRequest-dispatched path", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/big-asset.js",
      headers: {
        host: `preview-${slug}.${PREVIEW_BASE_HOST}`,
        "accept-encoding": "gzip",
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    // The body itself round-trips byte-for-byte plain — not compressed
    // ciphertext-looking bytes.
    expect(res.payload).toBe("x".repeat(5000));

    await app.close();
  });

  it("rewrites the upstream Host header to the dev server's own host", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.json().host).toBe(`127.0.0.1:${stubPort}`);
    await app.close();
  });

  it("forwards every value of a multi-value response header (Set-Cookie)", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/two-cookies",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
    await app.close();
  });

  it("forwards a redirect as-is rather than following it", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/redirect-me",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/elsewhere");
    await app.close();
  });

  it("responds with no body for HEAD", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "HEAD",
      url: "/",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("");
    await app.close();
  });

  it("404s an unknown slug, with framing headers already stripped (else Chrome blocks the error itself)", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-does-not-exist.${PREVIEW_BASE_HOST}` },
    });
    expect(res.statusCode).toBe(404);
    // Regression guard: this used to still carry helmet's own
    // X-Frame-Options/CSP, so the iframe rendered Chrome's generic
    // "content is blocked" interstitial instead of this 404 — see
    // stripFramingHeaders's own doc comment.
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.headers["content-security-policy"]).toBeUndefined();
    await app.close();
  });

  it("503s when the project has no devServerUrl configured, with framing headers stripped", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, null);
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });
    expect(res.statusCode).toBe(503);
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.headers["content-security-policy"]).toBeUndefined();
    await app.close();
  });

  it("targets a branch preview's own port, not the project's devServerUrl (#2016)", async () => {
    const app = await buildApp();
    // No devServerUrl at all: a checkout preview would 503, a branch one serves.
    const projectId = await createProjectWithDevServer(app, null);
    const [session] = app.db
      .insert(sessions)
      .values({ projectId, command: "vite", kind: "dock" })
      .returning()
      .all();
    const row = upsertBranchPreview(app, projectId, "feat/x");
    bindBranchPreview(app, row.slug, { sessionId: session.id, upstreamPort: stubPort });

    const res = await app.inject({
      method: "GET",
      url: "/branch/asset.js",
      headers: { host: `preview-${row.slug}.${PREVIEW_BASE_HOST}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().path).toBe("/branch/asset.js");

    // Its session deleted, the port means nothing on the project's host: the
    // preview is unavailable rather than falling back to it (#2247).
    app.db.delete(sessions).run();
    const again = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-${row.slug}.${PREVIEW_BASE_HOST}` },
    });
    expect(again.statusCode).toBe(503);
    await app.close();
  });

  it("502s when the dev server is unreachable, with framing headers stripped", async () => {
    const app = await buildApp();
    // Port 1 is a real, always-refused loopback port (same convention the
    // multi-host tests use for "unreachable").
    const projectId = await createProjectWithDevServer(app, "1");
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });
    expect(res.statusCode).toBe(502);
    expect(res.headers["x-frame-options"]).toBeUndefined();
    expect(res.headers["content-security-policy"]).toBeUndefined();
    await app.close();
  });

  it("leaves ordinary dashboard-host requests unaffected", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/api/server-info" });
    expect(res.statusCode).toBe(200);
    expect(res.json().previewsEnabled).toBe(true);
    await app.close();
  });

  it("honors a full-URL devServerUrl's own host, not just a bare port", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, `http://127.0.0.1:${stubPort}/`);
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().host).toBe(`127.0.0.1:${stubPort}`);
    await app.close();
  });

  it("preserves a full-URL devServerUrl's own base path as a prefix", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, `http://127.0.0.1:${stubPort}/sub`);
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/asset.js?v=1",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });
    expect(res.statusCode).toBe(200);
    // "/sub" (devServerUrl's own path) + "/asset.js?v=1" (the browser's
    // request) — not just "/asset.js?v=1", which is what plain
    // `new URL(requestPath, base)` resolution would silently collapse to
    // (an absolute-path reference replaces the base's path entirely; see
    // buildUpstreamUrl's own comment).
    expect(res.json().path).toBe("/sub/asset.js?v=1");
    await app.close();
  });

  it("refuses an external-kind preview whose stored URL points at loopback (issue #250)", async () => {
    const app = await buildApp();
    // Seeds the row directly via the service layer rather than
    // POST /api/previews: the route's SSRF guard (previews.test.ts,
    // url-guard.test.ts) rejects a loopback URL like this stub server's,
    // by design. Before issue #250 that made this a *proxy mechanics* test
    // — the row couldn't be created through the product, but once it
    // existed the proxy happily fetched it. The connect-time guard now
    // re-runs the same policy against the row on every request instead of
    // trusting that it was validated when it was written, so the fetch
    // never leaves the process.
    //
    // That's why there is no hermetic "external preview proxies a body"
    // test any more: under the external policy the only reachable stub is
    // one bound to loopback, which is exactly what the guard exists to
    // refuse. The proxying itself is unchanged and identical for both
    // kinds — resolveUpstreamBase hands back a base URL and everything
    // downstream is shared (see its own comment) — and is covered by the
    // project-kind cases above.
    const preview = createExternalPreview(app, `http://127.0.0.1:${stubPort}/ext-path`);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-${preview.slug}.${PREVIEW_BASE_HOST}` },
    });
    // 502, not a 404/503: the external row resolved fine and produced its
    // stored origin — the guard is what stopped it, one step later.
    expect(res.statusCode).toBe(502);
    // Finding AS15: the blocked origin used to be interpolated straight into
    // the response body — leaked to an unauthenticated caller. It must stay
    // out of the client-facing body now (generic message only); the detail
    // is still available server-side, via the SSRF-guard warn log this same
    // request triggers (see the dedicated AS15 describe block below for the
    // logging-side assertion).
    expect(res.body).not.toContain(`127.0.0.1:${stubPort}`);
    expect(res.json()).toMatchObject({ message: "preview unavailable" });
    await app.close();
  });

  // The other half of that split — a *project*-kind preview on the very same
  // loopback stub must keep working, since an admin-configured dev server on
  // loopback is the normal case — is already covered above by "honors a
  // full-URL devServerUrl's own host". Together the two pin the policy split:
  // collapse them into one policy and exactly one of the pair breaks.

  it("502s a remote-hosted project's preview when its owning agent is unreachable (issue #28 phase 6)", async () => {
    // The real two-hop-through-a-live-agent path is covered end-to-end in
    // test/integration/multi-host-preview.test.ts (two real buildApp()
    // instances) — this just proves the primary attempts the two-hop
    // forward (via RemoteHostClient's previews.http) rather than the old
    // phase-5-and-earlier "not supported yet" 503, and fails gracefully
    // (502, not a 500/hang) when the agent can't actually be reached.
    const app = await buildApp();
    const host = await seedHost(app, { name: "remote-box", baseUrl: "http://127.0.0.1:1" });
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        name: "remote-proxy-test",
        cwd: "/x",
        hostId: host.id,
      },
    });
    const projectId = created.json().id as number;
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { devServerUrl: "5173" },
    });
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });
    expect(res.statusCode).toBe(502);
    await app.close();
  });

  it("installs no onRequest hook when PREVIEW_BASE_HOST is unset, even for a real slug", async () => {
    // Create a genuinely valid, resolvable preview while the feature is
    // enabled — proving the DB row exists and would serve successfully
    // (per the very first test in this file) — then rebuild the app with
    // PREVIEW_BASE_HOST unset and confirm that exact same slug's Host
    // header no longer does anything special. A made-up slug would 404
    // either way (hook installed-but-unresolvable vs. hook not installed
    // at all look identical); reusing a real one is what actually proves
    // the hook itself is gone, not just that this particular slug failed
    // to resolve.
    const upApp = await buildApp();
    const projectId = await createProjectWithDevServer(upApp, String(stubPort));
    const slug = await createProjectPreview(upApp, projectId);
    await upApp.close();

    delete process.env.PREVIEW_BASE_HOST;
    const downApp = await buildApp();
    // Not "/" — rootRoute serves that unconditionally regardless of Host,
    // which would make this pass even if the hook were still (wrongly)
    // installed and merely failing to route "/" correctly. A path no
    // other route claims isolates what's actually under test.
    const res = await downApp.inject({
      method: "GET",
      url: "/definitely-not-a-real-route",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });
    expect(res.statusCode).toBe(404);
    process.env.PREVIEW_BASE_HOST = PREVIEW_BASE_HOST;
    await downApp.close();
  });

  it("strips forwarded-address headers before the upstream hop (the actual 421 regression)", async () => {
    // A Traefik-style front end sets these on every request it forwards; a
    // dev server that trusts x-forwarded-host over host (as this bug's
    // reporting app did) would see the *public* preview hostname instead
    // of its own — reproducing the "Misdirected Request" 421 this whole
    // change exists to fix. Also proves an unrelated pass-through header
    // still survives, so this isn't just "everything got dropped".
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: {
        host: `preview-${slug}.${PREVIEW_BASE_HOST}`,
        "x-forwarded-host": `preview-${slug}.${PREVIEW_BASE_HOST}`,
        "x-forwarded-proto": "https",
        "x-forwarded-port": "443",
        "x-forwarded-for": "203.0.113.5",
        "x-forwarded-prefix": "/whatever",
        forwarded: "for=203.0.113.5;proto=https",
        "x-real-ip": "203.0.113.5",
        "x-keep": "still-here",
      },
    });

    expect(res.statusCode).toBe(200);
    const upstreamHeaders = res.json().headers as Record<string, string | undefined>;
    expect(res.json().host).toBe(`127.0.0.1:${stubPort}`);
    expect(upstreamHeaders["x-forwarded-host"]).toBeUndefined();
    expect(upstreamHeaders["x-forwarded-proto"]).toBeUndefined();
    expect(upstreamHeaders["x-forwarded-port"]).toBeUndefined();
    expect(upstreamHeaders["x-forwarded-for"]).toBeUndefined();
    expect(upstreamHeaders["x-forwarded-prefix"]).toBeUndefined();
    expect(upstreamHeaders["forwarded"]).toBeUndefined();
    expect(upstreamHeaders["x-real-ip"]).toBeUndefined();
    expect(upstreamHeaders["x-keep"]).toBe("still-here");
    await app.close();
  });

  // Finding AS4 — a `kind: "project"` preview with a local devServerUrl (or
  // a `kind: "external"` preview — same direct-fetch hop, see
  // buildUpstreamRequestHeaders' own call at this site) must never forward
  // either credential a client attaches to reach the preview proxy itself
  // onward to a target this proxy doesn't control. Mirrors the agent-side
  // hop's own `extraExcluded: ["authorization"]` (http-proxy.ts/internal.ts)
  // — this is the primary's own direct-fetch hop, which used to pass no
  // exclusions at all.
  it("never forwards Authorization or the mullion_preview auth cookie to the upstream dev server", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);
    const cookieValue = mintPreviewCookie(app.config.MULLION_SESSION_SECRET, slug);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: {
        host: `preview-${slug}.${PREVIEW_BASE_HOST}`,
        authorization: "Bearer forwarded-token-must-not-leak",
        "proxy-authorization": "Basic forwarded-proxy-token-must-not-leak",
      },
      cookies: {
        [PREVIEW_COOKIE_NAME]: cookieValue,
        "unrelated-cookie": "keep-me",
      },
    });

    expect(res.statusCode).toBe(200);
    const upstreamHeaders = res.json().headers as Record<string, string | undefined>;
    expect(upstreamHeaders["authorization"]).toBeUndefined();
    expect(upstreamHeaders["proxy-authorization"]).toBeUndefined();
    // The preview auth cookie is stripped, but an unrelated cookie the
    // browser happens to also send survives — proves this isn't just
    // dropping the whole Cookie header.
    expect(upstreamHeaders["cookie"]).not.toContain(PREVIEW_COOKIE_NAME);
    expect(upstreamHeaders["cookie"]).toContain("unrelated-cookie=keep-me");
    await app.close();
  });

  it("strips a Cookie header down to nothing when the preview auth cookie was the only cookie present", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);
    const cookieValue = mintPreviewCookie(app.config.MULLION_SESSION_SECRET, slug);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
      cookies: { [PREVIEW_COOKIE_NAME]: cookieValue },
    });

    expect(res.statusCode).toBe(200);
    const upstreamHeaders = res.json().headers as Record<string, string | undefined>;
    expect(upstreamHeaders["cookie"]).toBeUndefined();
    await app.close();
  });

  // What a gateway forward-auth deployment attaches to a preview request, plus
  // Mullion's own session cookie and the previewed app's cookies. The last two
  // cookies only contain a stripped name, so they must survive.
  const gatewayRequestHeaders = {
    cookie: [
      "authentik_proxy_1a2b3c4d=gateway-session", // pragma: allowlist secret
      "mullion_session=dashboard-session",
      "my_gateway=custom-session",
      "app_session=keep-me",
      "x_authentik_proxy_1=substring",
      "my_gateway_theme=dark",
      "=nameless",
    ].join("; "),
    "x-authentik-username": "operator",
    "x-authentik-groups": "admins",
    "x-authentik-email": "operator@example.com",
    "x-authentik-name": "Operator",
    "x-authentik-uid": "uid-1",
    "remote-user": "operator",
    "remote-groups": "admins",
    "remote-name": "Operator",
    "remote-email": "operator@example.com",
  };

  function expectGatewayCredentialsStripped(upstreamHeaders: Record<string, string>) {
    expect(upstreamHeaders["cookie"]).toBe(
      "app_session=keep-me; x_authentik_proxy_1=substring; my_gateway_theme=dark; =nameless",
    );
    expect(Object.keys(upstreamHeaders).filter((k) => /^(x-authentik|remote)-/.test(k))).toEqual(
      [],
    );
  }

  async function withStripCookies<T>(run: () => Promise<T>): Promise<T> {
    process.env.PREVIEW_STRIP_COOKIES = "authentik_proxy_*, my_gateway,";
    try {
      return await run();
    } finally {
      delete process.env.PREVIEW_STRIP_COOKIES;
    }
  }

  it("never forwards gateway credentials to an external preview", async () => {
    const app = await withStripCookies(() => buildApp());
    const preview = createExternalPreview(app, `http://127.0.0.1:${stubPort}`);
    vi.mocked(pinned.assertAllowedUrl).mockImplementationOnce(() => {});
    vi.mocked(pinned.getPinnedDispatcher).mockReturnValueOnce(
      pinned.getPinnedDispatcher({ allowLoopback: true, allowPrivate: true }),
    );

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { host: `preview-${preview.slug}.${PREVIEW_BASE_HOST}`, ...gatewayRequestHeaders },
    });

    expect(res.statusCode).toBe(200);
    expectGatewayCredentialsStripped(res.json().headers);
    await app.close();
  });

  it("strips the Authentik proxy cookie with PREVIEW_STRIP_COOKIES unset", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: {
        host: `preview-${slug}.${PREVIEW_BASE_HOST}`,
        cookie: "authentik_proxy_1a2b3c4d=gateway; mullion_session=s; app_session=keep-me",
      },
    });

    expect(res.json().headers.cookie).toBe("app_session=keep-me");
    await app.close();
  });

  // The spy stands in for the owning agent: it sends what the primary handed
  // to the channel on to the real stub. The agent forwards these headers as
  // they are (see test/integration/multi-host-preview.test.ts).
  it.each(["project", "target"] as const)(
    "never forwards gateway credentials on a remote %s preview",
    async (kind) => {
      const app = await withStripCookies(() => buildApp());
      const host = await seedHost(app, {
        name: `remote-credentials-${kind}`,
        baseUrl: "http://127.0.0.1:1",
      });
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "remote-credentials", cwd: "/x", hostId: host.id },
      });
      const projectId = created.json().id as number;
      await app.inject({
        method: "PUT",
        url: `/api/projects/${projectId}/preview-targets`,
        payload: {
          devServerUrl: String(stubPort),
          targets: [
            {
              id: `web-${kind}`,
              name: "Web",
              destination: `http://127.0.0.1:${stubPort}/`,
              connectionOrigin: "project",
            },
          ],
        },
      });
      const registered = await app.inject({
        method: "POST",
        url: "/api/previews",
        payload:
          kind === "project" ? { kind, projectId } : { kind, projectId, targetId: `web-${kind}` },
      });
      const previews = getRemoteHostClient(app, host.id).previews;
      const forward = (url: string, init: PreviewHttpInit) => fetch(url, { headers: init.headers });
      const spy =
        kind === "project"
          ? vi
              .spyOn(previews, "http")
              .mockImplementation((port, path, init) =>
                forward(`http://127.0.0.1:${port}${path}`, init),
              )
          : vi.spyOn(previews, "configuredHttp").mockImplementation(forward);

      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: {
          host: `preview-${registered.json().slug}.${PREVIEW_BASE_HOST}`,
          ...gatewayRequestHeaders,
        },
      });

      expect(spy).toHaveBeenCalledOnce();
      expect(res.statusCode).toBe(200);
      expectGatewayCredentialsStripped(res.json().headers);
      spy.mockRestore();
      await app.close();
    },
  );

  // Finding AS5 — preview-host traffic is exempt from securityPlugin's
  // app-wide rate limiter (see that plugin's own comment on why), and the
  // only compensating counter (previewAuthFailures) was only ever reachable
  // inside the PREVIEW_AUTH_REQUIRED branch, which defaults off. This test
  // runs with PREVIEW_AUTH_REQUIRED unset (this describe block's default
  // env), proving the new isPreviewRequestRateLimited meter now bounds
  // preview-host request volume regardless.
  it("caps preview-host request volume per-IP even with PREVIEW_AUTH_REQUIRED unset", async () => {
    // A low, test-only ceiling (app.config.PREVIEW_RATE_LIMIT_MAX, env.ts) —
    // the real default (2000/min) exists to survive a legitimate dev
    // server's cold-load fan-out and would make this loop impractically
    // slow; the mechanism under test (isPreviewRequestRateLimited) doesn't
    // care what the number is, only that it's enforced.
    process.env.PREVIEW_RATE_LIMIT_MAX = "5";
    try {
      const app = await buildApp();
      const projectId = await createProjectWithDevServer(app, String(stubPort));
      const slug = await createProjectPreview(app, projectId);
      // TEST-NET-3 (RFC 5737) — unique to this test so its counter can't
      // collide with any other test's default injected remoteAddress.
      const REMOTE = "203.0.113.20";

      let lastStatus = 0;
      for (let i = 0; i < 6; i++) {
        const res = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
          remoteAddress: REMOTE,
        });
        lastStatus = res.statusCode;
      }
      expect(lastStatus).toBe(429);

      // A different client (distinct remoteAddress) is unaffected — the
      // bound is per-IP, not global.
      const otherClient = await app.inject({
        method: "GET",
        url: "/",
        headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
        remoteAddress: "203.0.113.21",
      });
      expect(otherClient.statusCode).toBe(200);
      await app.close();
    } finally {
      delete process.env.PREVIEW_RATE_LIMIT_MAX;
    }
  });

  it("relativizes an absolute same-origin redirect Location", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: `/emit-location?status=307&kind=same-origin`,
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.statusCode).toBe(307);
    expect(res.headers.location).toBe("/en?a=1#f");
    await app.close();
  });

  it("leaves an external redirect Location untouched", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: `/emit-location?status=302&kind=external`,
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.headers.location).toBe("https://example.com/x");
    await app.close();
  });

  it("relativizes an absolute same-origin Location within a devServerUrl base path", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, `http://127.0.0.1:${stubPort}/sub`);
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: `/emit-location?status=307&kind=same-origin-subpath`,
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.headers.location).toBe("/other");
    await app.close();
  });

  it("relativizes a same-origin Location even on a non-3xx status", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: `/emit-location?status=201&kind=same-origin-created`,
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.statusCode).toBe(201);
    expect(res.headers.location).toBe("/created");
    await app.close();
  });

  it("leaves a malformed Location header untouched", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "GET",
      url: `/emit-location?status=302&kind=malformed`,
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.headers.location).toBe("not a valid url ::::");
    await app.close();
  });

  it("proxies a POST body through to the dev server without a stale content-length", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "POST",
      url: "/api/whatever",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}`, "content-type": "application/json" },
      payload: JSON.stringify({ hello: "world" }),
    });

    expect(res.statusCode).toBe(200);
    const echoed = res.json();
    expect(echoed.method).toBe("POST");
    expect(echoed.body).toBe(JSON.stringify({ hello: "world" }));
    expect(echoed.headers["content-length"]).toBeUndefined();
    await app.close();
  });

  it("proxies a bodyless DELETE without inventing chunked framing", async () => {
    const app = await buildApp();
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/whatever/1",
      headers: { host: `preview-${slug}.${PREVIEW_BASE_HOST}` },
    });

    expect(res.statusCode).toBe(200);
    const echoed = res.json();
    expect(echoed.method).toBe("DELETE");
    expect(echoed.headers["transfer-encoding"]).toBeUndefined();
    expect(echoed.headers["content-length"]).toBeUndefined();
    await app.close();
  });

  it("404s a POST to an unknown preview host rather than reaching Mullion's own API", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { host: `preview-does-not-exist.${PREVIEW_BASE_HOST}` },
      payload: { createDir: true, name: "should-not-be-created", cwd: "/tmp" },
    });
    expect(res.statusCode).toBe(404);

    const list = await app.inject({ method: "GET", url: "/api/projects" });
    const names = (list.json() as Array<{ name: string }>).map((p) => p.name);
    expect(names).not.toContain("should-not-be-created");
    await app.close();
  });
});
