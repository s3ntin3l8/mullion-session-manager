import { describe, it, expect, vi, afterEach } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { buildApp } from "../../src/app.js";
import { settings } from "../../src/db/schema.js";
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
  // So the next app copies its own MULLION_PUBLIC_URL.
  app?.db?.delete(settings).run();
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

describe("auth disabled: MULLION_ALLOWED_HOSTS (DNS rebinding)", () => {
  const allow = { MULLION_ALLOWED_HOSTS: "Mullion.lan, other.lan:8080" };
  /** What a rebound page sends: its own name in both Host and Origin. */
  const rebound = { host: "attacker.example:3000", origin: "http://attacker.example:3000" };
  const refused: InjectOptions[] = [
    { method: "GET", url: "/api/projects", headers: rebound },
    { method: "POST", url: "/api/projects", headers: rebound, payload: {} },
    { method: "GET", url: "/ws/terminal?sessionId=1", headers: rebound },
    { method: "GET", url: "/%61pi/projects", headers: rebound },
    {
      method: "GET",
      url: "/api/projects",
      headers: { ...rebound, "x-forwarded-host": "localhost" },
    },
  ];

  it.each(refused)("403s $method $url for an unlisted Host", async (request) => {
    await boot(allow);
    expect((await inject(request)).statusCode).toBe(403);
  });

  it.each([
    "mullion.lan:3000",
    "other.lan",
    "192.168.1.5:3000",
    "[::1]:3000",
    "localhost:3000",
    "dash.example.com",
  ])("accepts Host %s", async (host) => {
    await boot({ ...allow, MULLION_PUBLIC_URL: "https://dash.example.com" });
    expect((await get("/api/projects", { host })).statusCode).toBe(200);
  });

  it("leaves /health, /ready, preview hosts and injected requests alone", async () => {
    await boot({ ...allow, PREVIEW_BASE_HOST: "preview.example.com" });
    expect((await get("/health", rebound)).statusCode).toBe(200);
    expect((await get("/ready", rebound)).statusCode).toBe(200);
    const preview = await get("/api/projects", { host: "preview-abc.preview.example.com" });
    expect(preview.statusCode).not.toBe(403);
    // No Host given, as from the control socket.
    expect((await get("/api/projects")).statusCode).toBe(200);
  });

  it("accepts any Host without the setting", async () => {
    await boot();
    expect((await get("/api/projects", rebound)).statusCode).toBe(200);
  });

  it("does not apply when in-process auth is enabled", async () => {
    await boot({ ...allow, ...TOKEN_AUTH });
    expect((await get("/api/projects", { ...rebound, ...BEARER })).statusCode).toBe(200);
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

  // Every neighbour of an exemption — and any traversal path that walks off one
  // — must get this plugin's own rejection. The exempt routes themselves are
  // covered by "exempt routes and public files need no session" below.
  describe.each<{
    name: string;
    gated: [string, InjectOptions][];
  }>([
    {
      name: "POST /api/webhooks/github exemption (issue #523)",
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
  ])("$name", ({ gated }) => {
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
  });
});

/** Upgrades over a real loopback listener: "open", or the HTTP status the upgrade was answered with. */
async function upgrade(url: string, headers: Record<string, string> = {}) {
  if (!app!.server.listening) await app!.listen({ port: 0, host: "127.0.0.1" });
  const address = app!.server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound port");
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}${url}`, { headers });
  return new Promise<"open" | number>((resolve, reject) => {
    ws.once("open", () => {
      ws.close();
      resolve("open");
    });
    ws.once("unexpected-response", (req, res) => {
      req.destroy();
      resolve(res.statusCode ?? 0);
    });
    ws.once("error", reject);
  });
}

describe("the gate applies to every spelling of a protected route", () => {
  it.each(["/%61pi/projects", "/ap%69/projects"])("GET %s", async (url) => {
    await boot(TOKEN_AUTH);
    expect((await get(url)).json().message).toBe(GATE_401);
    expect((await get(url, BEARER)).statusCode).toBe(200);
    expect((await get(url, COOKIE())).statusCode).toBe(200);
  });

  it("a write needs a credential, and works with one", async () => {
    await boot(TOKEN_AUTH);
    const write = (headers: Record<string, string>) =>
      inject({
        method: "POST",
        url: "/%61pi/projects",
        headers,
        payload: { createDir: true, name: "p", cwd: "/tmp", allowDuplicate: true },
      });
    expect((await write({})).statusCode).toBe(401);
    expect(await projects()).toEqual([]);
    expect((await write({ ...COOKIE(), origin: FOREIGN })).statusCode).toBe(403);
    const created = await write(BEARER);
    expect(created.statusCode).toBe(201);
    await inject({ method: "DELETE", url: `/api/projects/${created.json().id}`, headers: BEARER });
  });

  it.each(["/api/does-not-exist", "/ws/does-not-exist"])(
    "an unmatched path under a protected prefix (%s) still answers 401",
    async (url) => {
      await boot(TOKEN_AUTH);
      expect((await get(url)).statusCode).toBe(401);
    },
  );

  it.each<[string, Record<string, string>, () => Record<string, string>, string, number | "open"]>([
    ["no credential, terminal", TOKEN_AUTH, () => ({}), "terminal", 401],
    ["no credential, task feed", TOKEN_AUTH, () => ({}), "tasks", 401],
    ["a bearer token", TOKEN_AUTH, () => BEARER, "tasks", "open"],
    ["a session cookie", TOKEN_AUTH, COOKIE, "tasks", "open"],
    ["a foreign Origin", TOKEN_AUTH, () => ({ ...COOKIE(), origin: FOREIGN }), "terminal", 403],
    ["gateway-only, a foreign Origin", {}, () => ({ origin: FOREIGN }), "terminal", 403],
    ["gateway-only, no Origin", {}, () => ({}), "tasks", "open"],
  ])("WebSocket upgrade: %s", async (_name, env, headers, route, outcome) => {
    await boot(env);
    expect(await upgrade(`/%77s/${route}?sessionId=1`, headers())).toBe(outcome);
  });
});

describe("exempt routes and public files need no session", () => {
  // Each reply below is the route's own, never this plugin's.
  it.each<[string, InjectOptions, number]>([
    ["login", { method: "POST", url: "/api/auth/login", payload: { token: "wrong" } }, 401],
    ["logout", { method: "POST", url: "/api/auth/logout" }, 204],
    ["me", { method: "GET", url: "/api/auth/me" }, 200],
    ["OIDC login", { method: "GET", url: "/api/auth/oidc/login" }, 404],
    ["OIDC callback", { method: "GET", url: "/api/auth/oidc/callback" }, 404],
    ["preview open", { method: "GET", url: "/api/previews/nope/open" }, 302],
    ["register", { method: "POST", url: "/api/internal/register", payload: {} }, 400],
    ["deregister", { method: "POST", url: "/api/internal/deregister", payload: {} }, 400],
    ["pair", { method: "POST", url: "/api/internal/pair", payload: {} }, 400],
    ["webhook", { method: "POST", url: "/api/webhooks/github", payload: {} }, 401],
    ["bridge renewal", { method: "POST", url: "/api/bridges/renew", payload: {} }, 400],
  ])("%s reaches its own handler", async (_name, request, status) => {
    await boot({
      ...TOKEN_AUTH,
      PREVIEW_BASE_HOST: "preview.test",
      PREVIEW_AUTH_DASHBOARD_URL: TRAEFIK_ORIGIN,
    });
    const res = await inject(request);
    expect(res.statusCode).toBe(status);
    expect(res.body).not.toContain(GATE_401);
  });

  it.each(["/ws/agent-bridge", "/ws/agent-channel"])("%s upgrades", async (url) => {
    await boot(TOKEN_AUTH);
    expect(await upgrade(url)).toBe("open");
  });

  it("an automation token opens creating a host pairing, and nothing else there", async () => {
    await boot(TOKEN_AUTH);
    const minted = await inject({
      method: "POST",
      url: "/api/automation-tokens",
      headers: BEARER,
      payload: { label: "t", scopes: ["enroll"] },
    });
    const headers = { authorization: `Bearer ${minted.json().token}` };
    const create = { method: "POST", url: "/api/host-pairings", headers, payload: {} } as const;
    expect((await inject(create)).body).not.toContain(GATE_401);
    expect((await get("/api/host-pairings", headers)).json().message).toBe(GATE_401);
  });

  it("serves the built app shell and its assets, and the health checks", async () => {
    const dist = mkdtempSync(path.join(tmpdir(), "mullion-auth-shell-"));
    try {
      mkdirSync(path.join(dist, "assets"));
      writeFileSync(path.join(dist, "index.html"), "<title>shell</title>");
      writeFileSync(path.join(dist, "assets", "app.js"), "export {};");
      await boot({ ...TOKEN_AUTH, FRONTEND_DIST: dist });
      expect((await get("/")).body).toContain("shell");
      for (const url of ["/index.html", "/assets/app.js", "/health", "/ready"]) {
        expect((await get(url)).statusCode).toBe(200);
      }
      // Only the static wildcard matches this one, so the prefix still decides.
      expect((await get("/api/does-not-exist")).statusCode).toBe(401);
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });
});
