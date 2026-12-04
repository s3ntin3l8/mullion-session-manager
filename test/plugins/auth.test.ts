import { describe, it, expect, vi, afterEach } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp } from "../../src/app.js";
import { createSessionCookieValue, SESSION_COOKIE_NAME } from "../../src/services/auth.js";

// Issue #19's optional in-process auth: a single shared token, checked via
// src/plugins/auth.ts's global onRequest hook — what it gates, what it
// exempts, and its Origin (CSRF) checks. The routes behind the gate
// (POST /api/auth/login|logout, GET /api/auth/me, the OIDC routes) are
// covered by test/routes/auth.test.ts, and buildApp's boot checks on the
// same env vars by test/app-auth-boot.test.ts. The /ws/terminal upgrade's
// own real-socket coverage lives alongside test/routes/terminal.test.ts's
// existing PTY-mocking infrastructure instead of here (see that file's own
// "in-process auth gate" describe block) — this file covers everything
// reachable via app.inject().

const TOKEN = "test-auth-token-0123456789";
const SECRET = "test-session-secret-0123456789";
const TOKEN_AUTH = { MULLION_AUTH_TOKEN: TOKEN, MULLION_SESSION_SECRET: SECRET };
const FOREIGN = "https://attacker.example.com";
const BEARER = { authorization: `Bearer ${TOKEN}` };
const COOKIE = () => ({ cookie: `${SESSION_COOKIE_NAME}=${createSessionCookieValue(SECRET)}` });
/** The realistic production shape: Traefik terminates TLS and forwards plain HTTP. */
const TRAEFIK = { host: "mullion.example.com", "x-forwarded-proto": "https" };
const TRAEFIK_ORIGIN = "https://mullion.example.com";
/** This plugin's own rejection — every exemption below is told apart from it. */
const GATE_401 = "authentication required";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllEnvs();
});

/** Boots the app with `env` applied on top of test/setup.ts's defaults. */
async function boot(env: Record<string, string> = {}) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  app = await buildApp();
  return app;
}

const inject = (opts: InjectOptions) => app!.inject(opts);
const get = (url: string, headers: Record<string, string> = {}) =>
  inject({ method: "GET", url, headers });
const postProjects = (headers: Record<string, string>, payload: object = {}) =>
  inject({ method: "POST", url: "/api/projects", headers, payload });
/** The project list, read with the bearer token — `[]` proves no write landed. */
const projects = async () => (await get("/api/projects", BEARER)).json();

describe("auth disabled (default — MULLION_AUTH_TOKEN unset)", () => {
  it("leaves every route reachable with no credential, unchanged from before this feature existed", async () => {
    await boot();
    expect((await get("/api/projects")).statusCode).toBe(200);
  });
});

describe("auth disabled: Origin check without in-app auth (finding H3)", () => {
  // Gateway-only mode has no session cookie, but a foreign page can still
  // fire a cross-site WebSocket or POST at the dashboard from the user's
  // browser. A present, mismatched Origin must 403; a missing one stays
  // allowed (Node ws clients and the control socket's app.inject send none).
  const preview = { PREVIEW_BASE_HOST: "preview.example.com" };
  it.each([
    ["403s a write carrying a foreign Origin", {}, () => postProjects({ origin: FOREIGN }), 403],
    [
      "403s a /ws/* upgrade carrying a foreign Origin",
      {},
      () => get("/ws/terminal?sessionId=1", { origin: FOREIGN }),
      403,
    ],
    [
      "does not gate a GET with a foreign Origin",
      {},
      () => get("/api/projects", { origin: FOREIGN }),
      200,
    ],
    [
      "lets a write with no Origin header through",
      {},
      () => postProjects({}, { allowDuplicate: true }),
      "not 403",
    ],
    [
      "lets a same-origin write through",
      {},
      () => postProjects({ host: "localhost:3450", origin: "http://localhost:3450" }),
      "not 403",
    ],
    [
      "does not 403 gateway-proxied traffic: Host without port, X-Forwarded-Proto: https, matching Origin",
      {},
      () =>
        postProjects({ ...TRAEFIK, "x-forwarded-proto": "https, http", origin: TRAEFIK_ORIGIN }),
      "not 403",
    ],
    [
      "does not 403 when Host carries an explicit default port the Origin omits",
      {},
      () => postProjects({ ...TRAEFIK, host: "mullion.example.com:443", origin: TRAEFIK_ORIGIN }),
      "not 403",
    ],
    [
      "skips preview hosts",
      preview,
      () => postProjects({ host: "preview-abc.preview.example.com", origin: FOREIGN }),
      "not 403",
    ],
  ] as const)("%s", async (_title, env, send, expected) => {
    await boot(env);
    const { statusCode } = await send();
    if (expected === "not 403") expect(statusCode).not.toBe(403);
    else expect(statusCode).toBe(expected);
  });
});

describe("auth enabled (MULLION_AUTH_TOKEN set)", () => {
  it.each([
    ["401s a protected API route with no credential", "/api/projects", {}, 401],
    [
      "401s the /ws/terminal path itself (pre-upgrade) with no credential",
      "/ws/terminal?sessionId=1",
      {},
      401,
    ],
    [
      "allows /health without a credential — infrastructure, not product surface",
      "/health",
      {},
      200,
    ],
    [
      "allows GET / without a credential — the SPA shell has to load before it can call /api/auth/me",
      "/",
      {},
      200,
    ],
    ["200s a protected route with a valid bearer token", "/api/projects", BEARER, 200],
    [
      "401s a protected route with a wrong bearer token",
      "/api/projects",
      { authorization: "Bearer wrong-token" },
      401,
    ],
  ])("%s", async (_title, url, headers, status) => {
    await boot(TOKEN_AUTH);
    expect((await get(url, headers)).statusCode).toBe(status);
  });

  describe("CSRF: Origin check on cookie-authenticated writes (finding AS1)", () => {
    // POST /api/projects is a real, non-webhook, non-GET write route: a 201
    // here means the request got all the way through to routes/projects.ts,
    // a 403 means this plugin's own Origin check rejected it first. The DB
    // is shared across every test in this file (test/setup.ts — one temp
    // SQLite DB per file, not per test), so any project this creates is
    // deleted again at once, keeping these writes invisible to the "spoofed
    // preview Host" tests below that assert an empty project list.
    async function postProject(headers: Record<string, string>) {
      const res = await postProjects(headers, { createDir: true, name: "p", cwd: "/tmp" });
      if (res.statusCode === 201) {
        const { id } = JSON.parse(res.body);
        await inject({ method: "DELETE", url: `/api/projects/${id}`, headers: BEARER });
      }
      return res;
    }

    it("403s a cookie-authenticated write carrying a foreign Origin — the CSRF scenario AS1 describes", async () => {
      await boot(TOKEN_AUTH);
      expect((await postProject({ ...COOKIE(), origin: FOREIGN })).statusCode).toBe(403);
      // Prove the request never reached the handler at all, not just that
      // it got some 4xx — same discipline as this file's other "never
      // reached the handler" assertions.
      expect(await projects()).toEqual([]);
    });

    // Each of these writes must get through (201). Notes on the shapes:
    // - app.inject() with no explicit Host defaults to "localhost:80" over
    //   plain http, but a real browser's Origin never includes a scheme's
    //   default port — requestOrigin normalizes the request-derived origin
    //   the same way before comparing.
    // - Traefik terminates TLS and forwards plain HTTP with Host set to the
    //   public hostname (no port) and X-Forwarded-Proto: https; requestOrigin
    //   must reconstruct "https://mullion.example.com" from exactly these.
    // - A CDN/LB in front of Traefik that also sets X-Forwarded-Proto makes
    //   Node join duplicate headers into "https, http" — only the first
    //   (outermost) hop's value counts. Before that comma-splitting, this
    //   shape fell back to request.protocol's "http" and 403'd every
    //   cookie-authenticated write behind such a deployment.
    // - A Host header can carry the default port explicitly (found in Hermes
    //   review): "host:443" under https equals "host".
    // - A non-default port like `make dev`'s :3000 must survive untouched on
    //   both sides — a stripDefaultPort that strips *any* port would 403
    //   every local-dev write.
    it.each([
      ["succeeds for a cookie-authenticated write with no Origin header", () => COOKIE()],
      [
        "succeeds for a cookie-authenticated write whose Origin matches the dashboard's own origin",
        () => ({ ...COOKIE(), origin: "http://localhost" }),
      ],
      [
        "leaves a bearer-token-authenticated write unaffected regardless of Origin",
        () => ({ ...BEARER, origin: FOREIGN }),
      ],
      [
        "succeeds behind a Traefik-shaped hop — Host without a port, X-Forwarded-Proto: https, Origin matching both",
        () => ({ ...COOKIE(), ...TRAEFIK, origin: TRAEFIK_ORIGIN }),
      ],
      [
        "succeeds with a comma-joined X-Forwarded-Proto from a second proxy hop in front of Traefik",
        () => ({
          ...COOKIE(),
          ...TRAEFIK,
          "x-forwarded-proto": "https, http",
          origin: TRAEFIK_ORIGIN,
        }),
      ],
      [
        "succeeds when Host carries an explicit default port that Origin (correctly) omits",
        () => ({
          ...COOKIE(),
          ...TRAEFIK,
          host: "mullion.example.com:443",
          origin: TRAEFIK_ORIGIN,
        }),
      ],
      [
        "succeeds with a non-default port present on both Host and Origin — the make dev shape",
        () => ({ ...COOKIE(), host: "localhost:3000", origin: "http://localhost:3000" }),
      ],
    ])("%s", async (_title, headers) => {
      await boot(TOKEN_AUTH);
      expect((await postProject(headers())).statusCode).toBe(201);
    });

    // Unlike every write above, /ws/terminal's upgrade is a GET on the wire —
    // but a WS handshake isn't subject to the Same-Origin Policy or a CORS
    // preflight the way fetch/XHR/navigation are, so the GET exemption must
    // NOT extend to it (found in review): a same-site previewed page could
    // otherwise open `new WebSocket(...)` directly and get a live,
    // interactive PTY. app.inject() doesn't perform a real WS handshake, but
    // it does run this hook's onRequest logic exactly as a real request
    // would before the upgrade is attempted. Every real browser client
    // derives the WS URL from location.host/location.protocol, so behind
    // Traefik its Origin is always the TRAEFIK shape — an off-by-one there
    // would 403 every production terminal connection. For that case, session
    // "1" doesn't exist in this test's DB, so a request that got past the
    // Origin check 404s in routes/terminal.ts's own preValidation hook (which
    // runs strictly after this plugin's): a 404 is proof the check passed.
    it.each([
      ["does not apply the Origin check to a cookie-authenticated GET", "/api/projects", {}, 200],
      [
        "403s a cookie-authenticated /ws/terminal upgrade attempt carrying a foreign Origin (finding AS1, WS upgrade)",
        "/ws/terminal?sessionId=1",
        {},
        403,
      ],
      [
        "does not 403 a cookie-authenticated /ws/terminal upgrade behind a Traefik-shaped hop with a matching Origin",
        "/ws/terminal?sessionId=1",
        { ...TRAEFIK, origin: TRAEFIK_ORIGIN },
        404,
      ],
    ])("%s", async (_title, url, headers, status) => {
      await boot(TOKEN_AUTH);
      expect((await get(url, { ...COOKIE(), origin: FOREIGN, ...headers })).statusCode).toBe(
        status,
      );
    });
  });

  describe("preview-host exemption (see src/plugins/auth.ts's own doc comment on why)", () => {
    const PREVIEW = { ...TOKEN_AUTH, PREVIEW_BASE_HOST: "preview.test" };
    const previewHost = { host: "preview-nonexistent.preview.test" };

    it("does not gate a GET preview-host request, even against an /api/ path, with no credential", async () => {
      // No preview is registered for this slug — previewProxyPlugin's own
      // onRequest hook resolves it and 404s (a generic, detail-free body as
      // of finding AS15). A 401 here would mean the auth gate (registered
      // earlier) intercepted first; a 404 proves it recognized the preview
      // Host header and got out of the way, even though the path would
      // otherwise be gated.
      await boot(PREVIEW);
      expect((await get("/api/whatever", previewHost)).statusCode).toBe(404);
    });

    // Regression tests for a real auth-bypass found in review: this plugin's
    // preview bypass is host-only, which is safe only because
    // previewProxyPlugin consumes every method for a matching Host and always
    // terminates the request itself — a forged `Host: preview-x.<base>` on a
    // write must never fall through into the real /api/* handler. Asserted
    // as the *stronger* claim than a status code: no project was created.
    // With PREVIEW_AUTH_REQUIRED also on (issue #383's own gate — a bug in
    // either gate's ordering could let a spoofed Host bypass BOTH at once),
    // previewProxyPlugin's auth check runs before resolvePreviewTarget and
    // 401s instead of 404ing.
    it("a spoofed preview Host on a write never reaches the real /api/* handler, with or without auth", async () => {
      await boot(PREVIEW);
      const writes: InjectOptions[] = [
        {
          method: "POST",
          url: "/api/projects",
          payload: { createDir: true, name: "p", cwd: "/tmp" },
        },
        { method: "PATCH", url: "/api/settings", payload: {} },
        { method: "DELETE", url: "/api/projects/1" },
      ];
      for (const write of writes) {
        expect((await inject({ ...write, headers: previewHost })).statusCode).toBe(404);
      }
      expect(await projects()).toEqual([]);
    });

    it("with PREVIEW_AUTH_REQUIRED also on, a spoofed preview Host on a write still never reaches the real /api/* handler (both gates active at once)", async () => {
      await boot({ ...PREVIEW, PREVIEW_AUTH_REQUIRED: "true" });
      const payload = { createDir: true, name: "p", cwd: "/tmp" };
      expect((await postProjects(previewHost, payload)).statusCode).toBe(401);
      expect(await projects()).toEqual([]);
    });

    it("still gates a normal (non-preview) request to the same path", async () => {
      await boot(PREVIEW);
      expect((await get("/api/whatever")).statusCode).toBe(401);
    });
  });

  // Each exemption is proven by the route's OWN rejection reaching the
  // caller, told apart from this plugin's fixed GATE_401 message (or, for
  // the webhook, its body shape: webhooks.ts sends `{ error }` directly, not
  // a sensible `{ message }`). Every neighbour of an exemption — and any
  // traversal path that walks off one (requestPathname's URL-based
  // normalization collapses ".." before the exact-match comparison runs) —
  // must get GATE_401.
  describe.each<{
    name: string;
    exempt: InjectOptions;
    ownRejection: Record<string, string>;
    gated: [string, InjectOptions][];
  }>([
    {
      name: "POST /api/webhooks/github exemption (issue #523)",
      // No integrations row is seeded, so webhooks.ts's own ladder 401s with
      // "webhook not configured" (checked before the signature).
      exempt: { method: "POST", url: "/api/webhooks/github", payload: {} },
      ownRejection: { error: "webhook not configured" },
      gated: [
        [
          "a normal /api/* path right next to it is still gated, with this plugin's own rejection",
          { method: "GET", url: "/api/projects" },
        ],
        [
          "does not exempt webhook management under a neighboring path — still session-gated",
          { method: "GET", url: "/api/integrations/github/webhooks/status" },
        ],
        [
          "a traversal path that resolves off the exemption stays gated with this plugin's own rejection",
          {
            method: "POST",
            url: "/api/webhooks/github/../projects",
            payload: { name: "p", cwd: "/tmp" },
          },
        ],
      ],
    },
    {
      name: "POST /api/bridges/renew exemption (round 3, SSH-agent bridge session renewal)",
      // agent-bridge.ts also replies via reply.unauthorized(), so only the
      // message text — its own, for a bridge id that doesn't exist — tells it
      // apart from this plugin's.
      exempt: {
        method: "POST",
        url: "/api/bridges/renew",
        payload: { bridge_id: "does-not-exist", session_id: "x" },
      },
      ownRejection: { message: "invalid or expired session credential" },
      gated: [
        [
          "POST /api/bridges itself (generating a pairing code) stays session-gated — only the renewal route is exempt",
          { method: "POST", url: "/api/bridges" },
        ],
        [
          "a traversal path that resolves off the exemption stays gated with this plugin's own rejection",
          {
            method: "POST",
            url: "/api/bridges/renew/../../projects",
            payload: { name: "p", cwd: "/tmp" },
          },
        ],
      ],
    },
  ])("$name", ({ exempt, ownRejection, gated }) => {
    it("gets past this hook with no credential — reaches the handler's own rejection, not this plugin's", async () => {
      await boot(TOKEN_AUTH);
      const res = await inject(exempt);
      expect(res.statusCode).toBe(401);
      // The webhook's whole body is its own; the bridge route's is sensible's.
      if ("error" in ownRejection) expect(res.json()).toEqual(ownRejection);
      else expect(res.json()).toMatchObject(ownRejection);
    });

    it.each(gated)("%s", async (_title, request) => {
      await boot(TOKEN_AUTH);
      const res = await inject(request);
      expect(res.statusCode).toBe(401);
      expect(res.json().message).toBe(GATE_401);
    });
  });

  describe("/api/auth/* exact-match exemption, not a prefix (finding AS8)", () => {
    it("a hypothetical future route under /api/auth/* is PROTECTED by default, unlike the old startsWith prefix", async () => {
      // With the old `pathname.startsWith("/api/auth/")` check, any route
      // later dropped under this prefix would have been silently exempted.
      // isProtectedPath now only exempts the five routes routes/auth.ts
      // actually registers.
      await boot(TOKEN_AUTH);
      const res = await get("/api/auth/sessions");
      expect(res.statusCode).toBe(401);
      expect(res.json().message).toBe(GATE_401);
    });

    it("still exempts all five real routes/auth.ts routes", async () => {
      await boot(TOKEN_AUTH);
      // 401 for the wrong token (the route's own rejection), not this
      // plugin's — no GATE_401 message.
      const login = await inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { token: "wrong" },
      });
      expect(login.json()).not.toHaveProperty("message", GATE_401);
      expect((await inject({ method: "POST", url: "/api/auth/logout" })).statusCode).toBe(204);
      expect((await get("/api/auth/me")).statusCode).toBe(200);
      // 404 (OIDC not configured in this test's env) — the routes' own
      // rejection, proving this plugin's hook got out of the way.
      expect((await get("/api/auth/oidc/login")).statusCode).toBe(404);
      expect((await get("/api/auth/oidc/callback")).statusCode).toBe(404);
    });
  });
});
