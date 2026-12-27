# Authentication

Mullion has no application-layer auth by default — the standard deployment
model is a gateway in front of it (Traefik + Authentik forwardAuth, see
`deploy/README.md`). On top of that, two independent, **composable**
in-process auth mechanisms exist, both off by default: a shared-token gate
(issue #19) and native OIDC login (issue #30, e.g. against Authentik). Either
can be enabled alone, or both at once — they mint the same signed session
cookie, and `GET /api/auth/me` reports which are configured so the frontend
can offer whichever apply.

Neither mechanism replaces the gateway model; they compose with it for
defense in depth, or stand alone for a bare deployment with no gateway at
all. If you configure neither, `src/app.ts`'s boot-time invariant now
requires you to say so explicitly via `MULLION_TRUST_GATEWAY=true` (issue
#603) — see "Network exposure" below — rather than silently booting reachable
on every interface with no credential at all.

## Shared token (issue #19)

The simplest option: one shared secret gates every `/api/*` route and every
`/ws/*` upgrade (`isProtectedPath`'s prefix match, `src/plugins/auth.ts`, so
any future `/ws/*` route inherits it too), not just `/ws/terminal`. The gate
follows the matched route; a request that matches no `/api/` or `/ws/` route is
judged by its path, so an unknown `/api/...` path answers 401. The
two narrow exceptions are `/ws/agent-bridge` and the SSH-agent bridge's own
`POST /api/bridges/renew` (see `deploy/README.md`'s "Optional: SSH-agent
bridge" section), which authenticate with the helper's own credential
instead.

```bash
MULLION_AUTH_TOKEN=$(openssl rand -hex 32)
MULLION_SESSION_SECRET=$(openssl rand -hex 32)   # required alongside it
```

- `POST /api/auth/login` with `{ "token": "..." }` sets a signed, httpOnly
  session cookie on success; the SPA's login screen (`AuthGate.tsx`) does
  this for you.
- A `Bearer <token>` `Authorization` header also authenticates directly, no
  cookie needed — this is what keeps `curl`/scripts working without a
  browser session, and is the only option for a caller that can't hold
  cookies (a WebSocket upgrade can't send custom headers from a browser, so
  `/ws/terminal` only ever authenticates via the cookie, minted by the login
  step above).
- Treat this as a real secret (real entropy, not a
  memorable password) — a leaked token is full dashboard access, including
  spawning/attaching to any terminal.

## Native OIDC login (issue #30)

A second, alternative way to mint the same session cookie: sign in through
an external OIDC provider instead of (or alongside) a shared token.

```bash
MULLION_OIDC_ISSUER=https://authentik.example.com/application/o/mullion/
MULLION_OIDC_CLIENT_ID=<client id>
MULLION_OIDC_CLIENT_SECRET=<client secret>
MULLION_OIDC_REDIRECT_URI=https://mullion.example.com/api/auth/oidc/callback
MULLION_SESSION_SECRET=$(openssl rand -hex 32)   # required alongside it
```

All four `MULLION_OIDC_*` keys must be set together, or all left empty — the
process refuses to boot on a partial set (a half-configured OIDC client
can't complete discovery or the code exchange, so this fails at startup
rather than confusingly on the first login attempt).

This app acts as a **confidential OIDC client**: it holds the client secret
and does the authorization-code exchange server-side, so the browser and SPA
never see an OIDC token, only the resulting session cookie. Only the
`openid`, `email`, and `profile` scopes are requested — every
OIDC-conformant provider recognizes those, unlike scope names such as
`groups`, which OIDC never standardized and which vary by provider (or don't
exist at all). If your provider includes a `groups` claim on the ID token
anyway (e.g. via a default claim mapping), it's read and stored on the
session, but nothing in this app currently requests or acts on it — whether
it's populated depends entirely on your provider's own claim-mapping
configuration, not on anything this app can force.

### Worked example: Authentik

1. In Authentik, create an **OAuth2/OpenID Provider**:
   - **Redirect URIs**: exactly `https://mullion.example.com/api/auth/oidc/callback`
     (must match `MULLION_OIDC_REDIRECT_URI` exactly).
   - **Client type**: Confidential.
   - Note the generated **Client ID** and **Client Secret**.
2. Create an **Application** using that provider, and note the provider's
   **OpenID Configuration Issuer** URL (Authentik shows this under the
   provider's overview, typically
   `https://authentik.example.com/application/o/<slug>/`) — this is
   `MULLION_OIDC_ISSUER`.
3. Set the four `MULLION_OIDC_*` variables above plus
   `MULLION_SESSION_SECRET`, and restart Mullion.
4. Open the dashboard — the login screen now shows a "Sign in with SSO"
   button alongside (or instead of) the token field, depending on what else
   is configured.

## How the session works

Both mechanisms above mint the same cookie (`mullion_session`, `httpOnly`,
`SameSite=Lax`, 30-day max age), signed (HMAC via `MULLION_SESSION_SECRET`)
but **not encrypted** — the payload is base64, not encrypted, so treat it as
client-readable. A token-only login's payload is
`{ authenticated: true, issuedAt: <ms epoch> }`; an OIDC login's payload adds
the derived identity claims under `identity`
(`sub`/`email`/`name`/`groups`) — never the raw `id_token`/`access_token`
from the provider, which are discarded the moment the identity claims are
extracted from them. `issuedAt` (not just a max-age check) is what lets
`signed-payload.ts`'s `verifySignedPayload` also reject a payload whose
timestamp is implausibly far in the future (clock-skew tolerance, finding
AS11) — see that module's own comment.

`GET /api/auth/me` (`src/routes/auth.ts`) is how the frontend decides what
to render, reachable without a credential (a request can't authenticate
itself against a gate that also blocks the one endpoint that authenticates
it). Its shape is richer than just `methods`/`authenticated`/`user` — it
also reports where the identity came from and how to log out, since a
trusted-gateway user (see "Network exposure" below) is neither a token nor
an OIDC login:

A trusted-gateway example, with no other in-process credential configured
(the case the fields below exist to distinguish from plain OIDC/token):

```jsonc
{
  "methods": { "token": false, "oidc": false }, // neither in-process mechanism is configured
  "authenticated": true, // true whenever in-process auth is off entirely, not just on a valid credential — true here regardless of the gateway header below
  "authSource": "authentik", // "authentik" | "oidc" | "token" | "gateway" | "none" — see below
  "logout": { "kind": "gateway", "url": "/outpost.goauthentik.io/sign_out" }, // or {"kind":"local"} or {"kind":"unavailable"}
  "user": { "username": "...", "name": "...", "email": "..." }, // trusted-gateway identity; present only when MULLION_TRUST_GATEWAY is set and the provider sent `x-authentik-uid`
}
```

`authSource` picks the first of: a trusted-gateway `x-authentik-uid` header
(`"authentik"`), a session cookie carrying OIDC identity claims
(`"oidc"`), an otherwise-valid token/cookie session (`"token"`),
`MULLION_TRUST_GATEWAY` alone with no per-request identity header
(`"gateway"`), or `"none"`. `logout` is `{kind:"gateway",url}` when
`MULLION_TRUST_GATEWAY` and `MULLION_GATEWAY_LOGOUT_URL` are both set,
`{kind:"local"}` when in-process auth is enabled (clears the local session
cookie via `POST /api/auth/logout`), or `{kind:"unavailable"}` otherwise. A
gateway `user` (`username`/`name`/`email`, each optional) is read from the
`x-authentik-username`/`x-authentik-name`/`x-authentik-email` request
headers — trimmed and capped at 512 characters, display-only, never used
for authorization — and is populated only when `MULLION_TRUST_GATEWAY` is
`true` **and** the reverse proxy actually forwards a trusted `x-authentik-uid`
(see the identity-header chain in `deploy/README.md`'s "Optional: in-process
auth" section). An OIDC `user` (`sub`/`email`/`name`/`groups`) is reported
instead when the session cookie itself carries OIDC identity claims.

## API surface

All under `/api/auth/`, exempt from the auth gate itself (see Security
below):

| Route                     | Method | Does                                                                                                                |
| ------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------- |
| `/api/auth/login`         | POST   | Body `{ token }`; sets the session cookie on a valid token.                                                         |
| `/api/auth/logout`        | POST   | Clears the session cookie.                                                                                          |
| `/api/auth/me`            | GET    | Reports `methods`/`authenticated`/`authSource`/`logout`/`user` (see above).                                         |
| `/api/auth/oidc/login`    | GET    | Redirects to the provider; sets a short-lived PKCE/state/nonce transaction cookie. Browser navigation, not a fetch. |
| `/api/auth/oidc/callback` | GET    | Exchanges the code, verifies the ID token, mints the session cookie, redirects to `/`.                              |

## Network exposure (issue #603)

Two settings, checked at boot, close the gap between "no in-process auth
configured" and "reachable by anyone who can route to this host":

- **`HOST`** (`.env.example`, default `127.0.0.1`) — the interface
  `src/server.ts`'s `app.listen()` binds to. A fresh install is loopback-only
  out of the box; a same-host reverse proxy (Traefik) is unaffected, since it
  dials `127.0.0.1:<port>` directly (`deploy/traefik-dynamic.yml`). Set
  `HOST=0.0.0.0` (or a specific interface) only when something other than a
  co-located gateway needs to reach this process directly.
- **`MULLION_TRUST_GATEWAY`** (default `false`) — required to boot with
  neither `MULLION_AUTH_TOKEN` nor `MULLION_OIDC_*` configured. Setting it
  doesn't add any authorization check of its own; it's an explicit
  acknowledgement that something else (normally a reverse-proxy forwardAuth)
  already authenticates every request before it reaches this process. Before
  this flag existed, that combination just logged a boot-time warning and
  ran wide open — every `/api/*` route and every `/ws/*` upgrade reachable
  with no credential at all. In that case `authPlugin`
  (`src/plugins/auth.ts`) authenticates nothing: its one `onRequest` hook is an
  origin check, which refuses a write or a `/ws/*` upgrade carrying an `Origin`
  other than the dashboard's own (see "Preview-host auth token" below for the
  one other place this mode matters).
- **`MULLION_GATEWAY_LOGOUT_URL`** (default empty) — enables gateway logout
  from Settings → Account and requires `MULLION_TRUST_GATEWAY=true`. Use
  `/outpost.goauthentik.io/sign_out` for single-app Authentik forward auth,
  or an absolute URL on the authentication host for domain-level mode.
  Authentik logout ends all application sessions handled by that outpost.
  Mullion accepts only a root-relative path or absolute HTTP(S) URL.

**DNS rebinding.** The origin check compares `Origin` with the request's own
`Host`. A web page whose domain name is re-pointed at this process's address
sends the same foreign name in both, so it can read the API and open terminals.
This applies when the operator's browser can reach the process without a
gateway that routes by host name (a loopback install used from the same
machine, or `HOST=0.0.0.0` on a LAN): any web page the operator visits may then
reach it. Set `MULLION_ALLOWED_HOSTS` (comma-separated host names) to refuse
`/api/` and `/ws/` requests for any other name with a 403. IP literals,
`localhost` and the public URL's host (Settings → Hosts, else
`MULLION_PUBLIC_URL`) are always allowed. List every other name in use,
including those that agents, bridge helpers and webhooks connect to.
`X-Forwarded-Host` is not consulted. The setting is off by default and ignored
when in-process auth is enabled.

Neither setting is a substitute for the other: `HOST=127.0.0.1` with
`MULLION_TRUST_GATEWAY=true` and no gateway at all still means anything on
this host (any local user, any other process) can reach the dashboard
uncredentialed — the flag only asks the operator to confirm that's the
intended posture, it can't verify a gateway is actually there.

**Upgrading a bare deployment (in-process auth, no gateway) from before this
flag existed?** `HOST` defaulting to loopback is a behavior change for you
specifically — the listener used to bind `0.0.0.0` unconditionally.
`MULLION_TRUST_GATEWAY`'s boot check won't warn you (a real credential is
already configured, so it never fires); the process just boots reachable
only from this host. Add `HOST=0.0.0.0` to `.env` before upgrading if this
install needs to stay reachable from the network — see `deploy/README.md`'s
own "Upgrading an existing bare deployment" callout.

## Security

- **Fail-closed boot checks** (`src/app.ts`): either credential configured
  without `MULLION_SESSION_SECRET` refuses to boot (an unsigned cookie is
  forgeable); a partial `MULLION_OIDC_*` set refuses to boot too; neither
  credential configured and no `MULLION_TRUST_GATEWAY` acknowledgement
  refuses to boot as well (see "Network exposure" above).
- **ID token signature verification is explicitly enabled.**
  [openid-client](https://github.com/panva/openid-client) does **not**
  verify the ID token's JWS signature by default for the authorization-code
  flow — per OIDC Core 3.1.3.7, TLS to the token endpoint is spec-permitted
  to stand in for it, since the token arrives over an already-authenticated
  channel, not the browser front-channel. This app enables
  `client.enableNonRepudiationChecks()` anyway (`src/services/oidc.ts`) for
  real defense-in-depth, verified by a dedicated integration test
  (`test/services/oidc.integration.test.ts`) that drives the real
  `openid-client` API against a mocked-transport IdP.
- **`redirect_uri` is always the configured value, never derived from the
  incoming request's path** — openid-client sends whatever path `currentUrl`
  resolves to as the token-exchange `redirect_uri`; building it from the
  configured `MULLION_OIDC_REDIRECT_URI` (plus only the callback's query
  string) keeps this correct even behind a reverse proxy that
  rewrites/strips a path prefix.
- **Open-redirect guard**: the OIDC callback always redirects to a hardcoded
  `/`, never a client-supplied `returnTo`/redirect parameter.
- **CSRF**: the `Bearer` header path is CSRF-immune by construction; the
  cookie path relies on `SameSite=Lax` (not `Strict` — the OIDC callback is
  a cross-site top-level navigation _back from the provider_, which
  `Strict` would silently drop the cookie on). A dedicated CSRF-token layer
  was deliberately left out as over-engineering for this threat model (a
  same-origin SPA with no cross-origin form posts).
- **Neither mechanism extends to the preview subdomain by default** — this
  is now _conditionally_ true, closed when `PREVIEW_AUTH_REQUIRED=true`
  (issue #383), still the pre-existing gap otherwise. With the flag off (the
  default), a same-origin session cookie can't reach a different subdomain
  (`preview-<slug>.<PREVIEW_BASE_HOST>`, see
  [`docs/browser-previews.md`](browser-previews.md)), and a browser
  `<iframe>` can't attach a bearer token either, so the preview proxy still
  needs its own forwardAuth middleware regardless of whether in-process auth
  is enabled for the main dashboard. `src/plugins/auth.ts`'s own bypass for
  this surface (skipping its onRequest check for a matching preview `Host`)
  is **host-only**, not method-scoped: that's only safe because
  `previewProxyPlugin`'s own onRequest hook now consumes _every_ HTTP method
  for a matching Host and always terminates the request itself (proxied, or
  an explicit 401/404/502/503) rather than ever falling through to a real
  `/api/*` handler — see both plugins' own doc comments for the exact
  invariant.

  **Gateway forwardAuth on a preview wildcard has a failure mode the
  dashboard host doesn't.** The dashboard is one host behind one
  forwardAuth session; the preview router is a wildcard
  (`preview-<slug>.<PREVIEW_BASE_HOST>`) that an IdP typically has to treat
  as a _different_ application/provider than the dashboard — which means a
  _different_ session, and the callback for that session lands on the IdP's
  configured callback host, not on the specific `preview-<slug>` host that
  started the flow. If the two don't share a cookie correctly, the flow
  breaks in a way the dashboard's own single-host forwardAuth setup never
  exercises. See
  [`docs/browser-previews.md`](browser-previews.md)'s "Verifying the preview
  router" section for how to recognize this, including a known upstream
  Authentik bug that produces exactly this symptom on a standalone outpost
  serving multiple providers
  ([goauthentik/authentik#26228](https://github.com/goauthentik/authentik/issues/26228)).
  `PREVIEW_AUTH_REQUIRED=true` sidesteps the whole class of problem by
  removing the IdP from the preview path entirely.

## Preview-host auth token (issue #383)

Setting `PREVIEW_AUTH_REQUIRED=true` closes the preview-subdomain gap above
in-process, **as long as one of the shared-token or OIDC mechanisms above is
also configured** — see the boot-time invariant below for why this isn't
optional. The literal design (a same-origin session cookie or bearer header
can't reach a cross-subdomain `<iframe>`) doesn't change; instead this is a
two-lifetime bootstrap scheme built on the same signed-payload primitive
(`src/services/signed-payload.ts`) the dashboard session and OIDC
transaction cookies already use:

1. An authenticated dashboard session calls
   `POST /api/previews/:slug/token` to mint a 60-second bootstrap token,
   which the frontend appends to the preview iframe's URL as a query
   parameter (`__mullion_preview`).
2. `previewProxyPlugin` (`src/plugins/preview-proxy.ts`) sees that token on
   the iframe's initial GET/HEAD navigation, verifies it against the
   requested slug, mints a long-lived, host-only preview cookie
   (`mullion_preview`), and 302-redirects to the same URL with the token
   stripped (so it never lands in browser history, a `Referer` header, or
   the previewed dev server's own access log).
3. Every subsequent request to that preview subdomain — including
   subresources the previewed app itself loads and the HMR WebSocket
   upgrade, neither of which can carry a query string — rides the cookie
   automatically. The WS upgrade path checks the cookie only, since there's
   no query string available on an upgrade request.

The bootstrap token and the cookie are not interchangeable: each signed
payload records its purpose, and each check accepts only its own. A token
taken from a URL is therefore useless as a cookie. A payload with no purpose
is refused, so a preview opened before an upgrade that introduced the field
needs one reload from the dashboard.

A request with neither a valid token nor a valid cookie gets a static 401
HTML response (no Host-derived content interpolated into it, since the Host
header is attacker-controllable) explaining that the preview needs to be
opened from the dashboard, with a link back to it when
`PREVIEW_AUTH_DASHBOARD_URL` is configured (issue #1310 — see
[`configuration.md`](configuration.md)). The dashboard's own session cookie
lives on a different origin than the preview subdomain — the whole reason
the bootstrap-token scheme above exists rather than the preview proxy just
trusting that cookie directly — so this page can't read it directly either.
Instead (issue #1316), an inline script on the 401 page itself rewrites that
plain dashboard link, client-side, to point at
`GET /api/previews/:slug/open` on the dashboard's own origin instead of at
`PREVIEW_AUTH_DASHBOARD_URL` directly. That script only runs in a real
browser because the 401 response carries a per-response
`content-security-policy` header naming that one inline script's nonce —
overriding the strict, no-inline-script-anywhere-else policy
`src/plugins/security.ts` sets app-wide (`src/plugins/preview-proxy.ts`'s
`buildPreviewAuthUnauthorizedHtml`/`generateCspNonce`); `app.inject()`-based
tests can't see this distinction (they don't enforce CSP at all), which is
why this was initially missed and had to be added in review.

1. The script reads the preview slug from `location.hostname` in the
   visitor's own browser — never server-templated into the 401 response
   itself, preserving the same "nothing Host-derived in this body" property
   the plain static page already had.
2. Clicking the (now-rewritten) link is a same-site, top-level GET
   navigation to the dashboard's own origin, which is what makes the
   dashboard's session cookie available at all (a `fetch()` from this page
   couldn't carry it — see above). `GET /api/previews/:slug/open`
   (`src/routes/previews.ts`) is exempted from `src/plugins/auth.ts`'s
   generic `/api/*` gate and instead checks the same credential
   (`isRequestAuthenticated`) itself, so it can respond differently on
   failure than that gate's plain JSON body — see point 4.
3. If that request is authenticated, the route mints a bootstrap token
   exactly like `POST /api/previews/:slug/token` does and 302-redirects
   straight back to this same preview with the token attached — completing
   the exchange without the visitor ever having to manually re-find this
   preview in the dashboard's own UI.
4. If it isn't, the route redirects to `PREVIEW_AUTH_DASHBOARD_URL` itself
   (the same URL the 401 page's own link already points at) rather than
   returning the generic gate's raw JSON 401 — a `<a href>` navigation has no
   script running to interpret a JSON body, so that would otherwise be a
   dead end indistinguishable from a broken link. Only when
   `PREVIEW_AUTH_DASHBOARD_URL` itself is unset (so there's truly nowhere
   else to send the visitor — and per point 1's rewrite, the link couldn't
   have pointed here in the first place without it configured) does the
   route fall back to that same plain-JSON 401.

This is deliberately click-driven, not automatic: the 401 page's default
content and behavior are unchanged for a visitor with no dashboard session
(or with JavaScript disabled) — clicking the link either way lands them on
the dashboard, now just via a route that also completes the token exchange
if it can. The open-redirect surface here is narrow by construction: the
post-authentication redirect target's host is always
`preview-<slug>.<PREVIEW_BASE_HOST>`, built from `PREVIEW_BASE_HOST` (fixed
server config) and the resolved preview row's own `slug` column — never
from the request's `:slug` param directly — so an unauthenticated caller
can't steer it anywhere else, and an authenticated one already had
equivalent reach via the pre-existing `POST /token` route. The
unauthenticated-fallback redirect target is `PREVIEW_AUTH_DASHBOARD_URL`
itself — operator-set, boot-time-validated config, never request-derived.

**Opt-in, default off**: turning this on breaks direct/bookmarked navigation
straight to a preview URL, since there's no bootstrap token in that case —
existing deployments relying on a gateway forwardAuth in front of the preview
router are unaffected until this is explicitly enabled.

**Requires in-process auth to already be configured.** The bootstrap-token
mint route (`POST /api/previews/:slug/token`) sits behind the same
`src/plugins/auth.ts` gate as every other `/api/*` route — but that gate
authenticates nothing when neither `MULLION_AUTH_TOKEN` nor
`MULLION_OIDC_*` is set (see "Shared token"/"Native OIDC login" above). So
`src/app.ts`'s boot-time invariant refuses to start with
`PREVIEW_AUTH_REQUIRED=true` unless one of those is also configured —
without it, anyone who can reach the dashboard origin could mint their own
bootstrap token and walk straight through the gate this flag exists to add,
a strictly worse posture than leaving the flag off. The same invariant also
requires `MULLION_SESSION_SECRET` to be set (mirroring
`MULLION_AUTH_TOKEN`'s own check — there'd be nothing to sign the bootstrap
token/preview cookie with otherwise).

Preview hosts are exempt from the app-wide rate limiter (`src/plugins/security.ts`), so this
credential check couldn't rely on that limiter the way `auth.ts`'s own onRequest hook does — it
carries its own dedicated fixed-window counter instead (`src/plugins/preview-proxy.ts`,
30 failed attempts/minute per client IP, shared across the HTTP and WebSocket paths), counting only
failed attempts so a legitimately cookie-authenticated preview session's own traffic never
throttles itself.

## Current limitations

- No RP-initiated (provider-side) logout — that needs the `id_token` as an
  `id_token_hint`, which this app deliberately never retains once identity
  claims are extracted from it. Logout only clears the local session cookie.
- No per-user accounts, roles, or authorization decisions based on
  `groups`/identity — this is a binary "is this request allowed at all"
  gate (optionally with an identity badge), not multi-tenant RBAC. If a
  future feature needs `groups` for authorization, revisit the
  signed-but-not-encrypted cookie choice above first.
- The session cookie's identity payload is client-readable (signed, not
  encrypted) — fine for today's claims, but a constraint worth keeping in
  mind before adding anything more sensitive to it.
- **Preview cookie revocation is bounded, not instant** (issue #383,
  hardened by finding AS12): the preview cookie now uses a _sliding_ idle
  timeout rather than a flat 30-day TTL — `PREVIEW_COOKIE_MAX_AGE_SECONDS`
  is 24h, and a still-valid cookie older than half that is silently
  re-minted (fresh `issuedAt`, fresh full 24h window) on its next HTTP
  request, so a preview that's genuinely still being used never actually
  hits the cap. This still works within the same frontend constraint as
  before — no keepalive/401-retry for an already-open iframe (`AuthGate.tsx`
  checks `GET /api/auth/me` once on mount only, and a cross-origin iframe's
  parent can't observe a 401 happening inside it) — the refresh is
  transparent, not a forced re-auth round trip. The trade-off: killing the
  dashboard session or rotating `MULLION_AUTH_TOKEN` still doesn't
  invalidate an already-issued preview cookie outright, but a genuinely idle
  one (tab left open but untouched, or truly abandoned) now expires within
  ~24h instead of up to 30 days — that's the actual revocation-lag bound
  now, down from 30 days. Note this bound is specifically for an _idle_
  cookie: an attacker who captured one and keeps making requests with it
  rides the same sliding refresh a legitimate idle-but-open tab does, so
  continuous (mis)use isn't bounded by the 24h TTL at all — unlike the old
  flat 30-day cap, which did eventually expire even under continuous abuse.
  Revoking that case still requires killing the dashboard session or
  rotating `MULLION_AUTH_TOKEN` (which doesn't retroactively invalidate the
  preview cookie either, per above) — there's no per-cookie revocation
  list today.
- **The login rate limiter (and every other IP-keyed limiter) is effectively
  global behind a reverse proxy** (B5, audit remediation plan): `trustProxy`
  stays off app-wide (see Security above and `docs/multi-host.md`), so every
  request's `request.ip` is the raw TCP peer address. Behind Traefik, that
  peer is Traefik itself for every real client, so `LOGIN_RATE_LIMIT`'s
  10/minute ceiling (`src/routes/auth.ts`) is shared by the whole
  deployment rather than per attacker — one misbehaving or malicious client
  can 429 everyone else's login attempts. This is a deliberate accepted
  trade-off, not an oversight: the alternative (a `keyGenerator` reading a
  gateway-set header like `X-Real-Ip`) would be **worse**, not better,
  without Traefik-side hardening this repo doesn't set up today (its
  `deploy/traefik-dynamic.yml` template doesn't configure the entrypoint's
  `forwardedHeaders.trustedIPs`, so Traefik doesn't reliably overwrite a
  client-supplied `X-Real-Ip`/`X-Forwarded-For`) — and this app also
  explicitly supports a bare, gateway-less deployment (see the top of this
  doc), where trusting any inbound header as a client-IP signal is unsafe
  by construction. Revisit only if this app ever requires a mandatory,
  pre-verified gateway hop; see `src/plugins/security.ts`'s own comment on
  the rate-limit registration for the full reasoning and
  `test/plugins/security.test.ts` for the regression test pinning today's
  behavior.

  The same global-bucketing extends to the **app-wide** `RATE_LIMIT_MAX`
  (default **300/minute**, see `src/plugins/env.ts` and
  `src/plugins/security.ts:86-119`) which gates every `/api` and `/ws`
  request that doesn't have its own per-route limit: behind Traefik, every
  real client on the deployment shares that one bucket. A reload fan-out
  (App.tsx's mount effects, the live 4s session poll) plus concurrent
  activity from every other browser and PWA tab in the deployment is what
  the ceiling is actually protecting — not "this one user did too much."
  The frontend's own 429-aware backoff (issue #959, see
  `frontend/src/api/client.ts`'s `RateLimitedError` + per-endpoint
  breaker and `frontend/src/store/slices/sessions.ts`'s
  `sessionRefreshBlockedUntil`) is the part that turns a 429 from
  "blank white page" into "Try again in N seconds" — without it, a
  reload that lands on a still-blocked bucket can cascade into a
  4s-cadence 429 storm that itself keeps the bucket blocked. Bumping
  `RATE_LIMIT_MAX` alone is **not** the fix; the client-side backoff is.

  The static app shell (`/`, hashed JS/CSS/font assets, the service worker,
  icons, manifest) is exempt from this bucket entirely (issue #1005) —
  before that fix, a cold page load's ~17 static requests shared the same
  bucket as every `/api` call, so exceeding the ceiling made `/` itself
  429, which is what turns a transient throttle into an unrecoverable
  reload loop (a reload can't "back off" past a 429 on the page it's
  trying to reload). See `src/plugins/security.ts`'s `STATIC_SHELL_PATTERN`
  comment for why this is an explicit allowlist rather than a negation of
  `/api` + `/ws`.

- **A queued request racing a gateway session's own expiry can clobber the
  gateway's state cookie mid-redirect** (issue #1273) — validated in
  production behind Traefik + Authentik forwardAuth: the 4-second live
  session-refresh timer's `window.location.reload()` and any already
  in-flight `fetch()` calls could both still be unloading/firing when
  Authentik's outpost minted a fresh proxy-session cookie for the reload's
  own top-level navigation, so a trailing request's `Set-Cookie` sometimes
  won the race and clobbered it, breaking the callback with `invalid state`.
  `frontend/src/api/client.ts`'s `authExpiryInProgress` in-memory circuit
  breaker now fast-fails every subsequent request the instant a forward-auth
  redirect/expiry is detected, so nothing else can dispatch HTTP traffic
  while the top-level reload is in flight — see `deploy/README.md`'s "What
  still needs a real, live check" section for the fuller narrative on why a
  WS upgrade can't itself recover from an expired gateway session the same
  way.
- **Plain-HTTP + cross-registrable-domain deployments aren't supported** by
  `PREVIEW_AUTH_REQUIRED`: the preview cookie is `Secure`/`SameSite=None`/
  `Partitioned` when the request arrived over https, but falls back to
  `SameSite=Lax` over plain http (`None` without `Secure` is rejected by
  every modern browser outright) — Lax only actually reaches the preview
  subdomain's own subsequent requests when the dashboard and
  `PREVIEW_BASE_HOST` share a registrable domain. A plain-http deployment
  with a cross-registrable-domain dashboard isn't covered.
