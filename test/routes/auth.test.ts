import { describe, it, expect, vi, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import {
  createOidcTxnCookieValue,
  createSessionCookieValue,
  OIDC_TXN_COOKIE_NAME,
  SESSION_COOKIE_NAME,
} from "../../src/services/auth.js";
import type * as OidcService from "../../src/services/oidc.js";

// src/routes/auth.ts: POST /api/auth/login|logout and GET /api/auth/me
// (issue #19), the native OIDC login's GET /api/auth/oidc/login|callback
// (issue #30), and /me's trusted-gateway account details. The gate in front
// of them is src/plugins/auth.ts's, covered by test/plugins/auth.test.ts;
// the boot checks on the same env vars are test/app-auth-boot.test.ts's.
//
// buildOidcAuthorizationUrl/completeOidcLogin talk to a real OIDC provider
// over the network (via services/oidc.ts's openid-client wiring, itself
// unit-tested with openid-client mocked in test/services/oidc.test.ts) —
// mocked here so these route-level tests exercise routes/auth.ts's own
// cookie/redirect plumbing around them without a live IdP. isOidcEnabled/
// isOidcConfigPartial are left real (spread from importOriginal) since
// isAuthEnabled/getAuthMethods and src/app.ts's boot check depend on their
// real behavior. vi.mock's factory is hoisted above every import/const in
// this file, so the mock functions themselves must be created via
// vi.hoisted().
const { buildOidcAuthorizationUrlMock, completeOidcLoginMock } = vi.hoisted(() => ({
  buildOidcAuthorizationUrlMock: vi.fn(),
  completeOidcLoginMock: vi.fn(),
}));
vi.mock("../../src/services/oidc.js", async (importOriginal) => {
  const actual = await importOriginal<typeof OidcService>();
  return {
    ...actual,
    buildOidcAuthorizationUrl: buildOidcAuthorizationUrlMock,
    completeOidcLogin: completeOidcLoginMock,
  };
});

const TOKEN = "test-auth-token-0123456789";
const SECRET = "test-session-secret-0123456789"; // pragma: allowlist secret
const TOKEN_AUTH = { MULLION_AUTH_TOKEN: TOKEN, MULLION_SESSION_SECRET: SECRET };
const OIDC_AUTH = {
  MULLION_SESSION_SECRET: SECRET,
  MULLION_OIDC_ISSUER: "https://idp.test",
  MULLION_OIDC_CLIENT_ID: "test-oidc-client-id",
  MULLION_OIDC_CLIENT_SECRET: "test-oidc-client-secret", // pragma: allowlist secret
  MULLION_OIDC_REDIRECT_URI: "https://mullion.test/api/auth/oidc/callback",
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

/** Boots the app with `env` applied on top of test/setup.ts's defaults. */
async function boot(env: Record<string, string> = {}) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  app = await buildApp();
  return app;
}

const sessionCookie = (identity?: Parameters<typeof createSessionCookieValue>[1]) => ({
  [SESSION_COOKIE_NAME]: createSessionCookieValue(SECRET, identity),
});
const me = (opts: { cookies?: Record<string, string>; headers?: Record<string, string> } = {}) =>
  app!.inject({ method: "GET", url: "/api/auth/me", ...opts });
const login = (token: string) =>
  app!.inject({ method: "POST", url: "/api/auth/login", payload: { token } });
const logout = () =>
  app!.inject({ method: "POST", url: "/api/auth/logout", cookies: sessionCookie() });

describe("auth disabled (default — MULLION_AUTH_TOKEN unset)", () => {
  it("GET /api/auth/me reports both methods false, authenticated: true", async () => {
    await boot();
    expect((await me()).json()).toEqual({
      methods: { token: false, oidc: false },
      authenticated: true,
      authSource: "gateway",
      logout: { kind: "unavailable" },
    });
  });

  it("404s GET /api/auth/oidc/login when OIDC isn't configured either", async () => {
    await boot();
    const res = await app!.inject({ method: "GET", url: "/api/auth/oidc/login" });
    expect(res.statusCode).toBe(404);
    expect(buildOidcAuthorizationUrlMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/login", () => {
  it("is itself reachable with no credential — a gate can't block the endpoint that satisfies it", async () => {
    await boot(TOKEN_AUTH);
    // 401 for the *wrong token*, not for missing auth on the route itself.
    expect((await login("wrong")).statusCode).toBe(401);
  });

  it("sets a session cookie for a valid token, which then authenticates subsequent requests", async () => {
    await boot(TOKEN_AUTH);
    const loginRes = await login(TOKEN);
    expect(loginRes.statusCode).toBe(204);
    const cookie = loginRes.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
    expect(cookie).toBeDefined();
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("Lax");

    const res = await app!.inject({
      method: "GET",
      url: "/api/projects",
      cookies: { [SESSION_COOKIE_NAME]: cookie!.value },
    });
    expect(res.statusCode).toBe(200);
  });
});

// src/routes/auth.ts's LOGIN_RATE_LIMIT caps login at 10/min regardless of
// the app-wide default, since a request that only ever hits this one route
// could otherwise spend that whole budget guessing tokens. Logout (finding
// AS9) was the one route in that file without a dedicated
// { config: { rateLimit } }; it reuses the same 10/min bound (same "cheap,
// no-body POST" shape), so the 11th call in one minute 429s.
describe.each([
  [
    "POST /api/auth/login",
    "is rate-limited independently of RATE_LIMIT_MAX — a dedicated brute-force bound (CodeQL js/missing-rate-limiting)",
    () => login("wrong"),
    401,
    // The 11th attempt carries the right token: the limit holds even then.
    () => login(TOKEN),
  ],
  [
    "POST /api/auth/logout",
    "is rate-limited, unlike before this fix (finding AS9)",
    logout,
    204,
    logout,
  ],
] as const)("%s", (_route, title, send, allowed, eleventh) => {
  it(title, async () => {
    await boot(TOKEN_AUTH);
    for (let i = 0; i < 10; i++) expect((await send()).statusCode).toBe(allowed);
    expect((await eleventh()).statusCode).toBe(429);
  });
});

describe("POST /api/auth/logout", () => {
  it("clears the session cookie", async () => {
    await boot(TOKEN_AUTH);
    const res = await logout();
    expect(res.statusCode).toBe(204);
    expect(res.cookies.find((c) => c.name === SESSION_COOKIE_NAME)?.value).toBe("");
  });
});

describe("GET /api/auth/me", () => {
  it.each([
    ["reports authenticated: true via a valid session cookie", sessionCookie(), true],
    ["reports authenticated: false with no credential", undefined, false],
    [
      "reports authenticated: false for a tampered session cookie",
      { [SESSION_COOKIE_NAME]: createSessionCookieValue(SECRET) + "x" },
      false,
    ],
  ])("%s", async (_title, cookies, authenticated) => {
    await boot(TOKEN_AUTH);
    expect((await me({ cookies })).json()).toEqual({
      methods: { token: true, oidc: false },
      authenticated,
      authSource: authenticated ? "token" : "gateway",
      logout: { kind: "local" },
    });
  });
});

describe("GET /api/auth/oidc/login (issue #30)", () => {
  it("redirects to the provider's authorization URL and sets a short-lived signed txn cookie", async () => {
    // This also doubles as the "OIDC routes stay reachable with no
    // credential" regression test for the /api/auth/* exemption in
    // src/plugins/auth.ts — OIDC being configured turns the gate ON, so a
    // 401 here (instead of the expected 302) would mean that exemption
    // doesn't cover /api/auth/oidc/* the way it covers /api/auth/login.
    buildOidcAuthorizationUrlMock.mockResolvedValue({
      url: new URL("https://idp.test/authorize?client_id=test-oidc-client-id&state=state-1"),
      codeVerifier: "verifier-1",
      state: "state-1",
      nonce: "nonce-1",
    });
    await boot(OIDC_AUTH);
    const res = await app!.inject({ method: "GET", url: "/api/auth/oidc/login" });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(
      "https://idp.test/authorize?client_id=test-oidc-client-id&state=state-1",
    );

    const txnCookie = res.cookies.find((c) => c.name === OIDC_TXN_COOKIE_NAME);
    expect(txnCookie).toBeDefined();
    expect(txnCookie?.httpOnly).toBe(true);
    expect(txnCookie?.sameSite).toBe("Lax");
  });
});

describe("GET /api/auth/oidc/callback (issue #30)", () => {
  const txnCookie = () => ({
    [OIDC_TXN_COOKIE_NAME]: createOidcTxnCookieValue(SECRET, {
      codeVerifier: "verifier-1",
      state: "state-1",
      nonce: "nonce-1",
    }),
  });
  const callback = (query: string, withTxn = true) =>
    app!.inject({
      method: "GET",
      url: `/api/auth/oidc/callback?${query}`,
      cookies: withTxn ? txnCookie() : undefined,
    });
  const exchangedUrl = () => (completeOidcLoginMock.mock.calls[0][1] as URL).href;
  const mintedSession = (res: Awaited<ReturnType<typeof callback>>) =>
    res.cookies.find((c) => c.name === SESSION_COOKIE_NAME);

  it("mints a session cookie carrying the returned identity and redirects to /", async () => {
    completeOidcLoginMock.mockResolvedValue({
      sub: "user-1",
      email: "user@example.com",
      name: "User One",
    });
    await boot(OIDC_AUTH);
    const res = await callback("code=abc&state=state-1");
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/");
    expect(exchangedUrl()).toBe(
      "https://mullion.test/api/auth/oidc/callback?code=abc&state=state-1",
    );

    const session = mintedSession(res);
    expect(session).toBeDefined();
    const clearedTxn = res.cookies.find((c) => c.name === OIDC_TXN_COOKIE_NAME);
    expect(clearedTxn?.value).toBe("");

    expect((await me({ cookies: { [SESSION_COOKIE_NAME]: session!.value } })).json()).toEqual({
      methods: { token: false, oidc: true },
      authenticated: true,
      authSource: "oidc",
      logout: { kind: "local" },
      user: { sub: "user-1", email: "user@example.com", name: "User One" },
    });
  });

  it("sends the configured MULLION_OIDC_REDIRECT_URI's own path, not request.url's, to the token exchange — regression for a reverse-proxy path-rewrite bug found in review", async () => {
    // A reverse proxy that strips a path prefix (e.g. Traefik mounting
    // this app under /some-prefix and rewriting it away before the
    // request reaches this process) would make Fastify's own
    // request.url disagree with the *externally* registered
    // MULLION_OIDC_REDIRECT_URI path. openid-client derives the
    // redirect_uri it sends to the token endpoint from currentUrl's own
    // path — building currentUrl from request.url's path (instead of
    // the configured URI's) would silently send the wrong redirect_uri
    // and get rejected by the IdP. This route is always registered at
    // the literal "/api/auth/oidc/callback" path regardless of what
    // MULLION_OIDC_REDIRECT_URI is configured to, so setting it to a
    // different path here reproduces exactly that proxy-rewrite
    // scenario without needing an actual proxy in the test.
    completeOidcLoginMock.mockResolvedValue({ sub: "user-1" });
    const prefixed = "https://mullion.test/some-prefix/api/auth/oidc/callback";
    await boot({ ...OIDC_AUTH, MULLION_OIDC_REDIRECT_URI: prefixed });
    expect((await callback("code=abc&state=state-1")).statusCode).toBe(302);
    expect(exchangedUrl()).toBe(`${prefixed}?code=abc&state=state-1`);
  });

  it("redirects to / without minting a session when the txn cookie is missing", async () => {
    await boot(OIDC_AUTH);
    const res = await callback("code=abc&state=state-1", false);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/");
    expect(mintedSession(res)).toBeUndefined();
    expect(completeOidcLoginMock).not.toHaveBeenCalled();
  });

  it("redirects to / without minting a session when the exchange fails (state/nonce mismatch)", async () => {
    completeOidcLoginMock.mockRejectedValue(new Error("state mismatch"));
    await boot(OIDC_AUTH);
    const res = await callback("code=abc&state=wrong");
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/");
    expect(mintedSession(res)).toBeUndefined();
  });

  it("never echoes a client-supplied redirect target — always redirects to the hardcoded /", async () => {
    // Open-redirect regression guard: a query param that looks like a
    // return-to target must never influence the redirect destination.
    completeOidcLoginMock.mockResolvedValue({ sub: "user-1" });
    await boot(OIDC_AUTH);
    const res = await callback("code=abc&state=state-1&returnTo=https://evil.example.com");
    expect(res.headers.location).toBe("/");
  });
});

describe("trusted gateway account details", () => {
  // test/setup.ts already sets MULLION_TRUST_GATEWAY=true; the cases that
  // need it off say so.
  const NO_TRUST = { MULLION_TRUST_GATEWAY: "false", ...TOKEN_AUTH };

  it("surfaces only display-safe Authentik fields when gateway trust is enabled", async () => {
    await boot();
    const res = await me({
      headers: {
        "x-authentik-uid": "uid-1",
        "x-authentik-username": "alice",
        "x-authentik-name": "Alice Example",
        "x-authentik-email": "alice@example.com",
        "x-authentik-groups": "admins|operators",
      },
    });
    expect(res.json()).toEqual({
      methods: { token: false, oidc: false },
      authenticated: true,
      authSource: "authentik",
      logout: { kind: "unavailable" },
      user: { username: "alice", name: "Alice Example", email: "alice@example.com" },
    });
  });

  it("ignores Authentik headers when gateway trust is disabled", async () => {
    await boot(NO_TRUST);
    const res = await me({
      cookies: sessionCookie(),
      headers: { "x-authentik-uid": "forged", "x-authentik-username": "mallory" },
    });
    expect(res.json()).toMatchObject({ authSource: "token", logout: { kind: "local" } });
    expect(res.json()).not.toHaveProperty("user");
  });

  it("prefers a trusted gateway identity over the native OIDC cookie identity", async () => {
    await boot(OIDC_AUTH);
    const res = await me({
      cookies: sessionCookie({ sub: "oidc-user", name: "OIDC Name" }),
      headers: { "x-authentik-uid": "gateway-user", "x-authentik-name": "Gateway Name" },
    });
    expect(res.json()).toMatchObject({ authSource: "authentik", user: { name: "Gateway Name" } });
    expect(res.json().user).not.toHaveProperty("sub");
  });

  it("treats missing or malformed UID as unavailable gateway identity", async () => {
    await boot();
    const res = await me({
      headers: { "x-authentik-uid": " ", "x-authentik-username": "ignored" },
    });
    expect(res.json()).toMatchObject({ authSource: "gateway" });
    expect(res.json()).not.toHaveProperty("user");
  });

  it.each([
    "/outpost.goauthentik.io/sign_out",
    "https://auth.example.com/outpost.goauthentik.io/sign_out",
  ])("accepts gateway logout URL %s and reports a gateway redirect", async (logoutUrl) => {
    await boot({ MULLION_GATEWAY_LOGOUT_URL: logoutUrl });
    expect((await me()).json().logout).toEqual({ kind: "gateway", url: logoutUrl });
  });
});
