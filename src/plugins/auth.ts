import { isIP } from "node:net";
import fp from "fastify-plugin";
import type { FastifyInstance, FastifyRequest } from "fastify";
import fastifyCookie from "@fastify/cookie";
import { buildPreviewHostPattern, isPreviewHost } from "../services/preview-host.js";
import { hasValidBearerToken, hasValidSessionCookie, isAuthEnabled } from "../services/auth.js";
import { extractAutomationBearer } from "../services/automation-tokens.js";
import { requestOrigin } from "../services/request-scheme.js";
import { resolvePublicUrl } from "../services/public-addresses.js";

// Only the fallback in gatePath below: the path of a request no /api/ or /ws/
// route matched. The "http://placeholder" base is discarded immediately, the
// same throwaway-base trick routes/internal.ts's resolveLoopbackPreviewUrl uses.
function requestPathname(url: string): string {
  return new URL(url, "http://placeholder").pathname;
}

function isGatedPrefix(path: string): boolean {
  return path.startsWith("/api/") || path.startsWith("/ws/");
}

/** The path both hooks decide from: the pattern of the route the router
 * matched (`/api/projects/:id`). When that is not an /api/ or /ws/ route (nothing matched, or only a wildcard
 * such as the static one), the request's own path, so an unknown /api/ path
 * stays gated. */
function gatePath(request: FastifyRequest): string {
  const route = request.routeOptions.url;
  return route !== undefined && isGatedPrefix(route) ? route : requestPathname(request.url);
}

/** The name in a Host header or MULLION_ALLOWED_HOSTS entry: no port, no IPv6
 * brackets, lower case. "" when there is none. */
function hostName(host: string): string {
  const url = `http://${host.trim()}`;
  return URL.canParse(url) ? new URL(url).hostname.replace(/^\[|\]$/g, "") : "";
}

// True for exactly the surface issue #19 asks to gate: every /api/* route
// (except /api/auth/* itself — the login/me/logout endpoints obviously
// can't require a session to reach them) and the /ws/terminal upgrade.
// Static assets, "/", and "/health"/"/ready" stay reachable unauthenticated:
// the SPA shell (including its own login view) has to load before it can
// even call GET /api/auth/me, and health checks are infrastructure, not
// product surface.
//
// /api/internal/register (issue #245 / roadmap 7.1) is exempted the same
// way: an agent registering itself has no session cookie and can't get
// one — it authenticates via its own bootstrap/session credential, checked
// by routes/enrollment.ts itself, not this hook. Same class of exemption
// as /api/auth/* — a route that's its own auth boundary, not a hole in
// this one. /api/internal/deregister (issue #248 / roadmap 7.3) is the same
// shape: an agent calling it as it shuts down has no session cookie either,
// and it's gated by its own session-credential check in
// routes/enrollment.ts.
//
// /api/webhooks/github (issue #523) is the same class again: GitHub signs
// each delivery with HMAC-SHA256 over the raw body (webhooks.ts's own
// verifySignature) and cannot send a session cookie or a bearer header, so
// gating it here 401'd every delivery before that signature check ever ran.
// Exempting it opens nothing new — the handler's own ladder already 401s on
// a missing secret, a missing signature, and a bad signature
// (webhooks.ts:62-76) — and it never uses session auth as a trust mechanism
// in the first place. Exact-match, not a startsWith prefix: webhook
// *management* lives under the separate /api/integrations/github/webhooks*
// namespace (routes/integrations.ts) and stays session-gated; a prefix here
// would silently exempt any future route dropped into /api/webhooks/*.
//
// The /api/auth/* exemption below (AS8) is the same exact-match set for the
// same reason — the neighboring webhook check above already draws the
// contrast. This used to be a `pathname.startsWith("/api/auth/")` prefix
// match, the identical shape that comment warns against: every route
// registered under routes/auth.ts today is listed explicitly, so a future
// route dropped into /api/auth/* (e.g. a hypothetical /api/auth/sessions)
// is PROTECTED by default and requires a deliberate addition here to open
// it up, rather than being silently unauthenticated the day it's added with
// no reviewer signal. Keep this set in sync with routes/auth.ts.
const UNPROTECTED_AUTH_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/me",
  "/api/auth/oidc/login",
  "/api/auth/oidc/callback",
]);

// Route patterns that are their own auth boundary (see above), each matched
// exactly against the matched route.
const UNPROTECTED_ROUTES = new Set([
  ...UNPROTECTED_AUTH_PATHS,
  // Issue #1316 — exempt from this hook's generic JSON 401: an unauthenticated
  // visitor reaching it (via the preview-auth 401 page's dashboard link,
  // preview-proxy.ts's buildPreviewAuthUnauthorizedHtml) needs to be redirected
  // to PREVIEW_AUTH_DASHBOARD_URL, not stranded on a raw {"statusCode":401}
  // body a plain `<a href>` navigation can't do anything with.
  // routes/previews.ts's own handler performs the equivalent authenticated
  // check (isRequestAuthenticated) itself before minting or forwarding a
  // bootstrap token, so this opens no new capability — it only changes the
  // shape of the failure response for this one route.
  "/api/previews/:slug/open",
  "/api/internal/register",
  "/api/internal/deregister",
  // Issue #2449 — a desktop Helper redeeming a one-time pairing code; the code
  // is its credential, same posture as /register.
  "/api/internal/pair",
  "/api/webhooks/github",
  // Issue #820 — the SSH-agent bridge's helper-facing WS connection
  // (routes/agent-bridge.ts). Same shape as the /api/internal/* exemptions just
  // above: the helper authenticates with its OWN credential (a pairing code or
  // rotating session, carried in the connection's first frame), never this
  // deployment's MULLION_AUTH_TOKEN or an OIDC session cookie — a laptop/PC
  // running the helper has no way to obtain either. POST /api/bridges
  // (generating a NEW pairing code) is deliberately NOT exempted here — that's
  // a Settings-side admin action and stays behind the normal gate, matching
  // POST /api/hosts.
  "/ws/agent-bridge",
  // Issue #2450 — an execution agent's outbound channel
  // (routes/agent-channel.ts). Authenticated by the agent's machine credential
  // in the connection's first frame, never MULLION_AUTH_TOKEN.
  "/ws/agent-channel",
  // Round 3 (session renewal) — same reasoning, for the helper's periodic
  // credential-renewal call: it presents its own current session id as proof of
  // identity (routes/agent-bridge.ts's POST /api/bridges/renew, gated by
  // rotateBridgeSession). POST /api/bridges itself stays protected.
  "/api/bridges/renew",
]);

function isProtectedPath(path: string): boolean {
  return isGatedPrefix(path) && !UNPROTECTED_ROUTES.has(path);
}

/**
 * Optional in-process auth for the primary role (issue #19) — a single
 * shared token, checked via a global onRequest hook that also covers the
 * /ws/terminal upgrade (onRequest fires before that upgrade completes, the
 * same guarantee routes/internal.ts's own token gate and terminal.ts's own
 * preValidation hook rely on). Registered after dbPlugin, before
 * previewProxyPlugin (see src/app.ts's comment at that call site) — that
 * ordering is what lets this hook run, and potentially reject, before
 * previewProxyPlugin's own onRequest hook gets a chance to proxy a
 * preview-host HTTP request.
 *
 * Deliberately does NOT gate the preview-host surface itself (a Host header
 * matching PREVIEW_BASE_HOST): a Lax, host-only session cookie cannot reach
 * a cross-subdomain preview iframe (SameSite=Lax excludes cross-site
 * subresource loads, and a host-only cookie is never sent to a different
 * subdomain regardless of SameSite), and a browser <iframe> can't attach a
 * Bearer header either — gating that surface with this mechanism would
 * silently 401 every browser preview the moment auth is enabled, a
 * regression hiding behind a config flag. Preview hosts stay exactly as
 * protected as they are today: by whatever gateway forwardAuth the operator
 * has in front (deploy/README.md already calls out that the preview router
 * needs the same middleware as the main one — this isn't a new gap, just an
 * unclosed one). A real fix — a short-lived, dashboard-minted preview-access
 * token appended to the iframe URL, validated by preview-proxy.ts itself —
 * is a follow-up, not this PR.
 *
 * The bypass below is host-only — see isPreviewBypass. That is only safe
 * because previewProxyPlugin's own onRequest hook now consumes *every*
 * method for a matching Host, and always terminates the request itself
 * (proxied, or an explicit 404/502/503) rather than ever falling through to
 * Fastify's own routing. `request.headers.host` is attacker-controlled (any
 * client can send an arbitrary Host header), so the invariant this bypass
 * depends on is: isPreviewBypass's own Host predicate must never recognize a
 * request that previewProxyPlugin wouldn't also fully consume — see
 * preview-host.ts's isPreviewHost, which is the exact same predicate both
 * plugins use, so that holds by construction. (Before previewProxyPlugin
 * proxied non-GET/HEAD too, this bypass had to mirror that method gate
 * exactly, or a spoofed `Host: preview-x.<PREVIEW_BASE_HOST>` on a write
 * would have fallen through this hook straight into the real /api/* handler
 * with no credential check at all. See test/plugins/auth.test.ts's non-GET
 * preview-host case for the regression test.)
 *
 * CSRF (security audit finding AS1): the session cookie is `sameSite: "lax"`
 * (routes/auth.ts), and a previewed page shares a registrable domain with
 * the dashboard (preview-proxy.ts), making it a same-site context — Lax
 * still attaches the cookie to a same-site, no-body, credentialed
 * `fetch(..., {method:"POST"})`. That's enough for a previewed untrusted
 * page to drive any cookie-gated write with no header a browser lets
 * script forge. The mitigation below rejects a cookie-authenticated
 * non-GET/HEAD request whenever it carries an Origin header that doesn't
 * match the dashboard's own origin (derived per-request — see
 * requestOrigin above — never hardcoded, since this app deploys under
 * whatever hostname the operator points at it). GET/HEAD are exempt (they
 * shouldn't mutate state, and this keeps navigations/links working — one
 * known, deliberate exception: GET /api/workspaces seeds a single fixed
 * "Default" row when the table is empty (issue #1618, routes/workspaces.ts).
 * A cross-origin GET can only create what the app itself would, so it's
 * left exempt; any NEW GET that writes must be weighed against this gate);
 * Bearer-token requests are exempt entirely (that credential can never be
 * attached by a page the browser didn't run same-origin script in — a
 * cross-origin script can't read or set an Authorization header without a
 * preflight, which a hostile page can't get past for these routes). A
 * request with no Origin header at all (most non-browser clients: curl,
 * server-to-server, and some legitimate same-origin navigations) is left
 * alone — the absence of the header is not itself evidence of an attack,
 * and browsers reliably send Origin on the fetch/XHR/form-POST shapes this
 * finding is actually about.
 *
 * The GET/HEAD exemption does NOT extend to a `/ws/*` upgrade, even though
 * the upgrade request's HTTP method is GET (found in review on this same
 * PR): a WebSocket handshake isn't subject to the Same-Origin Policy or a
 * CORS preflight the way fetch/XHR/navigation are, so a same-site previewed
 * page can open `new WebSocket("wss://<dashboard>/ws/terminal?...")`
 * directly — no forgeable header required — and the Lax session cookie
 * still attaches (same-site, not cross-site). For `/ws/terminal`
 * specifically that hands the page a live, interactive PTY: strictly worse
 * than the POST routes this check already closes. Browsers reliably send
 * Origin on a WS handshake (unlike a bare top-level GET navigation, where
 * it's frequently absent), so gating every `/ws/*` upgrade the same way as
 * a non-GET write — regardless of method — closes this without risking a
 * legitimate same-origin terminal connection.
 *
 * Scope note: this check runs only for isProtectedPath's gated surface, so
 * the same /api/auth/* exemption documented above (login/me/logout, plus
 * /api/internal/* and /api/webhooks/github) applies here too — including
 * POST /api/auth/logout, which AS1's own writeup calls out by name as a
 * CSRF-able no-body POST. That's intentional, not an oversight: this route
 * has no session state to protect yet by the time this hook would need to
 * decide whether to reject it (it's reachable specifically so a request can
 * log itself out even with a stale/foreign session), and AS9 (routes/auth.ts)
 * caps the resulting nuisance — a same-site page repeatedly forcing a
 * logout — with a dedicated rate limit instead. A forced logout has no
 * capability an attacker can extract from it, unlike the state-changing
 * writes (task claim/approve, host actions, ...) this check exists to stop.
 */
export const authPlugin = fp(async (app: FastifyInstance) => {
  // Registered purely for reply.setCookie()/clearCookie() serialization
  // convenience in routes/auth.ts — signing itself is done by hand via
  // services/auth.ts's createSessionCookieValue (@fastify/cookie's own
  // `secret` option / signed:true path is unused, to keep exactly one
  // signing mechanism in play).
  await app.register(fastifyCookie);

  const allowedHosts = new Set(
    app.config.MULLION_ALLOWED_HOSTS.split(",").map(hostName).filter(Boolean),
  );

  if (!isAuthEnabled(app.config)) {
    app.log.warn(
      "no in-app auth configured (MULLION_AUTH_TOKEN unset) — relying entirely on " +
        "the network/reverse-proxy gateway for access control; see issue #19 and " +
        "deploy/README.md" +
        (allowedHosts.size === 0
          ? ". MULLION_ALLOWED_HOSTS is unset, so any Host name is accepted (DNS rebinding)"
          : ""),
    );
  }

  // None of the always-allowed names can be an attacker's rebound one.
  function isAllowedHost(host: string | undefined): boolean {
    const name = hostName(host ?? "");
    if (isIP(name) !== 0 || name === "localhost" || allowedHosts.has(name)) return true;
    const publicUrl = resolvePublicUrl(app).value;
    return publicUrl !== null && name === hostName(new URL(publicUrl).host);
  }

  const previewBaseHost = app.config.PREVIEW_BASE_HOST.trim();
  const previewHostPattern =
    previewBaseHost !== "" ? buildPreviewHostPattern(previewBaseHost) : null;

  // Host-only, deliberately: previewProxyPlugin's own onRequest hook now
  // consumes every method for a matching Host, so nothing this bypass lets
  // through can reach a real /api/* handler uncredentialed — see this
  // plugin's own doc comment above for the full invariant.
  function isPreviewBypass(request: { headers: { host?: string } }): boolean {
    if (!previewHostPattern) return false;
    return isPreviewHost(request.headers.host, previewHostPattern);
  }

  if (!isAuthEnabled(app.config)) {
    // Gateway-only mode (H3): no cookie to protect, but a browser still
    // attaches whatever ambient credentials the gateway session uses, so a
    // foreign page could open /ws/terminal or POST to a mutating route
    // (WebSockets and simple-form POSTs aren't blocked by SOP/CORS). Reject
    // only a PRESENT, MISMATCHED Origin: Node `ws` clients (remote-host
    // upstream) and the control socket's app.inject send none, and a bare
    // browser GET/HEAD can't mutate state (bar GET /api/workspaces' seeded
    // "Default" row — see this plugin's doc comment).
    app.addHook("onRequest", async (request, reply) => {
      if (isPreviewBypass(request)) return;
      const path = gatePath(request);
      // A rebound name makes Origin and Host agree, and can read: GETs too.
      if (allowedHosts.size > 0 && isGatedPrefix(path) && !isAllowedHost(request.headers.host)) {
        return reply.forbidden("host not allowed; see MULLION_ALLOWED_HOSTS");
      }
      const isWebSocketUpgrade = path.startsWith("/ws/");
      if (!isWebSocketUpgrade && (request.method === "GET" || request.method === "HEAD")) return;
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== requestOrigin(request)) {
        return reply.forbidden("cross-origin request rejected");
      }
    });
    return;
  }

  // CodeQL (js/missing-rate-limiting) flags this hook: it performs an
  // authorization check with no rate-limit decorator of its own. Reviewed —
  // not applicable here, and not fixable the way routes/auth.ts's login/me
  // routes were (a literal per-route `config: { rateLimit }`, which CodeQL
  // does recognize): this hook runs for *every* protected request, not one
  // specific "check a shared secret" endpoint, and it's already behind the
  // app-wide limiter securityPlugin registers earlier in src/app.ts (that
  // plugin's own onRequest hook counts and gates every request, including
  // the ones that reach this one, before this hook ever runs). Adding a
  // second, stricter limiter *here* wouldn't add brute-force protection —
  // the actual credential check is POST /api/auth/login, already rate-
  // limited directly — it would just throttle every authenticated user's
  // normal API traffic a second time.
  app.addHook("onRequest", async (request, reply) => {
    if (isPreviewBypass(request)) return;
    const path = gatePath(request);
    if (!isProtectedPath(path)) return;
    // Issue #3440 — POST /api/host-pairings accepts `Authorization: Bearer mat_...`
    // in addition to normal operator auth. Defer ONLY when a `mat_` bearer is
    // presented on POST /api/host-pairings; GET/DELETE and any unauthenticated
    // or non-`mat_` request still go through the normal gate below.
    if (
      path === "/api/host-pairings" &&
      request.method === "POST" &&
      extractAutomationBearer(request.headers.authorization) !== null
    ) {
      return;
    }

    // Checked separately, not via isRequestAuthenticated's single boolean,
    // because the CSRF gate below applies only when the cookie is what
    // authenticated this request — see this plugin's own doc comment
    // (finding AS1) for why a Bearer-token caller is exempt.
    const cookieAuthenticated = hasValidSessionCookie(
      app.config.MULLION_SESSION_SECRET,
      request.headers.cookie,
    );
    const authenticated =
      cookieAuthenticated ||
      hasValidBearerToken(request.headers.authorization, app.config.MULLION_AUTH_TOKEN);
    if (!authenticated) return reply.unauthorized("authentication required");

    // A WS upgrade is a GET on the wire but isn't subject to the GET/HEAD
    // "can't mutate state" reasoning below — see this plugin's own doc
    // comment (finding AS1) for why every /ws/* upgrade is gated here
    // regardless of method, using the same isProtectedPath prefix rather
    // than a one-off route check so any future /ws/* route inherits it too.
    const isWebSocketUpgrade = path.startsWith("/ws/");
    const requiresOriginCheck =
      isWebSocketUpgrade || (request.method !== "GET" && request.method !== "HEAD");
    if (cookieAuthenticated && requiresOriginCheck) {
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== requestOrigin(request)) {
        return reply.forbidden("cross-origin request rejected");
      }
    }
  });
});
