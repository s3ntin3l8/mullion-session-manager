# Deployment

The pivotal architecture decision: the app runs **natively on the host**
under `systemd --user`, not in a container — containerizing it would mean
every redeploy kills every live terminal session. There is no Docker image;
the app installs from the CI-built release tarball instead (see "Layout and
updates" below). `traefik-dynamic.yml` and `authentik-middleware-example.yml`
remain
**templates, not live config** — nothing there is installed, enabled, or
applied by anything in this repo or its CI. `install.sh` and
`mullion.service` _are_ meant to be run/installed, via `install.sh` itself
(see "Install" below).

## Files

- `install.sh` — one-shot bootstrap for a fresh host: sets up the
  versioned-release layout below, installs the latest release, installs
  and enables the systemd unit, and links the `mullion` CLI
  ([`docs/cli.md`](../docs/cli.md)) at `~/.local/bin/mullion` (pointed at
  `current`, so later updates need no changes there). Run once per host;
  updates after that go through the in-app "Update now" button instead (see
  below). Accepts `--role primary` (default) or `--role agent`, and `--no-systemd`
  (or `MULLION_SKIP_SYSTEMD`, same truthy rules as the other flags) to skip installing/reloading the systemd unit.
- `mullion.service` — `systemd --user` unit template that `install.sh`
  (`--role primary`) fills in and installs; runs `node dist/server.js` with
  `WorkingDirectory` set to the `current` symlink below.
- `mullion-agent.service` — the agent-role equivalent, installed by
  `install.sh --role agent`; identical binary, `MULLION_ROLE=agent` in its
  `.env` instead.
- `launchd/com.mullion.primary.plist`, `launchd/com.mullion.agent.plist` —
  the macOS counterparts of the two systemd units (issue #1718, roadmap 8.4).
  `install.sh` writes a copy with the `CHANGEME` placeholders substituted
  into `~/Library/LaunchAgents/` and loads it with `launchctl bootstrap`.
- `scripts/run-with-env.sh` — the launcher the plists run: it PARSES the
  install's `.env` and `exec`s node, which is the launchd analogue of the
  systemd unit's `EnvironmentFile=` + `ExecStart=` pair (launchd has no
  `EnvironmentFile`, and inlining the `.env` into the plist would freeze it
  at install time). It parses rather than sources the file, because
  `EnvironmentFile=` never executes it. It lives under `scripts/` because it
  ships inside every
  release tarball, so the installed job points at
  `<install root>/current/scripts/run-with-env.sh` and keeps working across
  updates.
- `windows/register-task.ps1` and `scripts/windows-launcher.mjs` — the
  Windows counterparts of the unit and the launcher (issue #2160): the
  PowerShell script registers (or, with `-Remove`, removes) the per-user
  scheduled task, and the launcher is what the task runs — it parses the
  `.env`, starts `node dist/server.js` from `current`, restarts it if it fails
  and writes its output to `logs/mullion.log`. See
  [Windows](#windows-the-scheduled-task-deployment-issue-2160--1728).
- `traefik-dynamic.yml` — Traefik dynamic (file provider) router + service
  pointing at the app's local port. Also includes a commented-out webhook
  router for GitHub webhook delivery — see
  [`docs/github-integration.md`](../docs/github-integration.md) — a
  commented-out router exempting the SSH-agent bridge's two paths
  from forwardAuth — see "Optional: SSH-agent bridge behind a forwardAuth
  gateway" below — and a commented-out `mullion-agent` router for remote
  execution agents on a dedicated hostname — see "Optional: dedicated agent
  hostname behind a forwardAuth gateway" below.
- `authentik-middleware-example.yml` — reference only; you almost certainly
  already have a forwardAuth middleware defined and just need to reference
  its existing name in `traefik-dynamic.yml`, not create a new one.

## Layout and updates

Production doesn't run from a source checkout you'd also be editing — it
runs from its own versioned install root (`$MULLION_HOME`, e.g.
`~/opt/mullion`), fed by the CI-built release tarball
(`release-please.yml`'s `build-tarball` job) rather than a git checkout:

```
$MULLION_HOME
├── releases/
│   ├── 0.2.10/       ← unpacked release + node_modules (npm ci --omit=dev)
│   └── 0.2.11/
├── current -> releases/0.2.11      ← atomically flipped symlink
├── data/             ← DB + dtach sockets, OUTSIDE any release dir
│   ├── app.db
│   ├── app.db-wal    ← WAL-mode sidecar files (SQLite runs with journal_mode=WAL)
│   ├── app.db-shm
│   ├── sessions/
│   └── browsers/     ← per-project Playwright storage state (#179)
├── browsers/         ← Playwright's downloaded Chromium (PLAYWRIGHT_BROWSERS_PATH)
├── .env
└── .update-status.json            ← updater progress, polled by the UI
```

**Why `data/` lives outside every release dir, and must stay that way:**
`DATABASE_URL` and `SESSIONS_DIR` (`src/plugins/env.ts`) default to
cwd-relative paths (`./data/app.db`, `./data/sessions`). The systemd unit's
`WorkingDirectory` is `current` — deliberately, so `drizzle/` and
`FRONTEND_DIST` (also cwd-relative) always resolve against whichever release
is live. But that means if `.env` left `DATABASE_URL`/`SESSIONS_DIR` at
their defaults too, the database and live terminal sockets would land
_inside_ the versioned release dir and get orphaned the moment `current` is
re-pointed at the next update. `install.sh` writes `.env` with both set to
absolute paths under `$MULLION_HOME/data/` for exactly this reason — if you
ever hand-edit `.env`, keep them absolute.

**The database holds credentials.** The GitHub token and App key, webhook and
pairing secrets and browser cookies are in `app.db`. Mullion keeps the database
and its `-wal`/`-shm` files at mode 0600, and `install.sh` keeps `data/` and
`data/sessions/` at 0700. When it writes a new primary `.env`, it also generates
a `DB_ENCRYPTION_KEY` that encrypts those values. **Back up the key: if it is
lost, the stored credentials cannot be read and have to be entered again.** An
existing `.env` is never given a key.

**Applying an update:** once installed, updates go through
Settings → Server's "Update now" button (`POST /api/updates/apply`,
`src/routes/updates.ts`), not by re-running `install.sh`. That launches
`scripts/self-update.sh` detached (the same `systemd-run --user --scope`
isolation `src/services/pty-manager.ts` uses for terminal sessions, so it
survives the restart it triggers in its own last step): download the new
release, `npm ci --omit=dev`, verify the native modules
(`better-sqlite3`/`node-pty`) actually load, flip the `current` symlink, and
`systemctl --user restart` the unit. Which unit: `src/routes/updates.ts`
resolves it at apply time from this process's own `/proc/self/cgroup` (see
`src/services/systemd-unit.ts`), falling back to `mullion.service` — so a
host that later renames the unit doesn't need any code change to keep
updating correctly. `MULLION_SERVICE_UNIT` (`.env.example`) is an explicit
override for the rare host whose cgroup layout defeats that autodetection.
Live terminal sessions survive the restart (their dtach masters run in
their own scopes, outside the unit's cgroup); the database migrates forward
automatically on the new process's startup. A failed download/install/verify
leaves `current` untouched — the running app keeps serving the old release.
A failed restart is different: `current` already points at the new release.
Retrying that update reuses the installed release — no extract, `npm ci` or
Chromium install — and only verifies it and restarts. If it no longer
verifies, the retry fails and leaves it in place; the updater never removes the
release `current` points at.
Rollback is manual. Migrations are forward-only, so re-pointing `current` at
an older `releases/<version>` and restarting is enough only if no migration ran
in between. If one did, also restore the database copy made before it.

**Database copies.** When a start has a migration to apply and the database
already holds data, Mullion first writes a copy next to it, named
`app.db.pre-migrate-<UTC time>-<last applied migration>.bak`, mode 0600. The
newest three are kept. If the copy can't be written (a full disk, say), nothing
is migrated and the start fails with a message naming the path and the reason.
The copies contain the same credentials as the database itself. To restore one,
which discards everything written since it was made:

```sh
systemctl --user stop mullion.service
cd "$MULLION_HOME/data"
mv app.db app.db.broken
rm -f app.db-wal app.db-shm   # they belong to the database just moved away
cp -p app.db.pre-migrate-<time>-<migration>.bak app.db
ln -sfn "$MULLION_HOME/releases/<old version>" "$MULLION_HOME/current"
systemctl --user start mullion.service
```

Point `current` at the release you ran when the copy was made: a newer one
migrates the restored database again.

A host installed before the `mullion` CLI existed (Phase 4, #134) picks it
up automatically on its next update: `self-update.sh` (re)links
`~/.local/bin/mullion` right alongside the `current` flip, same as
`install.sh` does on a fresh install — no need to re-run `install.sh` by
hand.

**Updating an agent (issue #647 / roadmap 7.8):** an agent runs the exact
same `self-update.sh`, triggered from the primary's Settings → Hosts row
instead of run by hand — see
[`docs/multi-host.md`](../docs/multi-host.md)'s "Agent updates" section for
the full flow, including why it's `/internal/updates/apply` and not the
primary's own `/api/updates/apply` path. One exception: a host still running
a pre-#647 build has no `/internal/updates/*` routes yet, so its first
update still needs a manual re-run of the install steps above (or your own
config-management run); every update after that can go through the button.

## Host prerequisites

Beyond `systemd --user` itself: **Node 26**, **`dtach`**, and — needed only
at install/update time, to compile `node-pty`'s native binding against this
host's exact Node build — a C build toolchain (`python3 make g++`).
(`better-sqlite3` needs none: it loads the N-API prebuild it ships, because
`package.json`'s `allowScripts` denies its install script — #2066.) `install.sh` checks for `node`, `npm`, `dtach`,
`systemd-run`, `systemctl`, `curl`, and `tar` up front and fails fast with a
clear message if any are missing.

Use **Node 26.15.0 or newer**: older 26 releases have an HTTP/2 bug that can
fill memory and hang the process
([nodejs/node#67363](https://github.com/nodejs/node/issues/67363)).

**On macOS** (issue #1718, roadmap 8.4) the systemd requirements do not
apply: the job is a **launchd agent**, so `install.sh` checks for `launchctl`
instead of `systemd-run`/`systemctl`, and `dtach` stays required (the macOS
scope backend runs `dtach -n` — see
[`docs/multi-host.md`](../docs/multi-host.md)). No GNU coreutils are needed
either: the checksum verification, the command timeout, and the release
pruning all use the portable spellings in `scripts/portable.sh` (`shasum -a
256`, a background watchdog, a numeric version sort), so a stock Mac works
without `brew install coreutils`.

**On Windows** (agent hosts only, issue #2160) none of that applies: no
`systemd`, no `dtach` (the detached pty-host replaces it), no C++ build tools
and no elevation. It needs **Node 26** and **Git for Windows**, and
`install.sh` is run from Git Bash. See the
[Windows section](#windows-the-scheduled-task-deployment-issue-2160--1728).

**macOS is a supported PRIMARY** (issue #1720, roadmap 8.6) — the same
`install.sh --role primary` installs a launchd agent from
`launchd/com.mullion.primary.plist`, and a Mac's **local** sessions run
under the same detached-`dtach` scope backend an agent's sessions use. The
enrollment protocol is agent-dials-primary and carries no OS assumption, so
**a macOS primary with Linux agents** is a valid topology. The
[device panel](../docs/device-panel.md) works on macOS for **physical**
devices (an Android phone over adb wireless debugging), **emulators** (tracked
via `MarkerDeviceScopeBackend` under `DEVICE_ENABLED=true`), and **iOS
Simulators** (with `DEVICE_ENABLED=true`, `DEVICE_IOS_ENABLED=true`, and
`DEVICE_IDB_COMPANION_PATH` — see [the Mac setup steps](#preparing-a-mac-to-build-mobile-tasks)).

**`bwrap` (bubblewrap) — OPTIONAL (issue #1081):** not checked as a hard
requirement, unlike the binaries above. When `bwrap` is present AND
actually usable (`src/services/scaffold-generate.ts`'s own runtime smoke
probe decides that at generation time — presence on `PATH` alone isn't
enough, since the real gate is the kernel's `unprivileged_userns_clone`
sysctl or an equivalent policy restriction), `/setup/generate`'s agent
turn runs inside a real process-level sandbox (`bwrap --ro-bind / /
--dev /dev --proc /proc --bind <scratch worktree> <scratch worktree>
[--bind-try <extra> <extra> ...] --die-with-parent`) in addition to the
structural guarantee described in that file's own header comment — there is
no unsandboxed retry once bwrap is usable, only a hard failure for an agent
whose writable-path needs aren't covered. The bracketed `--bind-try` flags
are per-agent: `codex` and `opencode` both write to their own state/log
directories under `$HOME` on every invocation and need an extra writable
bind for each (`agentSandboxWritablePaths`), and a disposable, per-turn fake
`$HOME` (bound writable, `HOME` re-pointed at it via `--setenv`) is what
lets those narrower binds work at all instead of every `$HOME`-relative
write falling through to the operator's own real `$HOME`. **`agy` fails
closed rather than degrading**: it runs with `--dangerously-skip-permissions`
(issue #1130), so bwrap is its _only_ containment, and
`MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED=false` (`.env.example`) — the
opt-out that lets the other three agents run unsandboxed when bwrap is
merely unusable — does not create an escape hatch for agy specifically; it
still refuses to run unsandboxed either way. When `bwrap` is absent, or
present but not usable, generation degrades gracefully (for claude/codex/
opencode) to that structural-only guarantee (the scratch worktree never
feeds the PR pipeline directly), logging a one-time warning naming the gap.
`install.sh` prints a heads-up note (not a failure) when `bwrap` is missing.

**Playwright / Chromium (Phase 3, issue #179):** `install.sh` and
`scripts/self-update.sh` both run `npx playwright install chromium` after
`npm ci --omit=dev`, unconditionally — regardless of whether you ever turn
on the feature (Settings → Browser → "Enable browser", default off, needs a
server restart; `BROWSER_ENABLED` is only its starting value), so
enabling the feature later needs no reinstall. This is a one-time
download (~150–300MB) into `$MULLION_HOME/browsers`
(`PLAYWRIGHT_BROWSERS_PATH`, kept outside any release dir so it survives
updates), not a running-process cost when the feature is off.

Headless Chromium itself needs a handful of shared libraries
(`libnss3`, `libatk-1.0-0`, `libatk-bridge2.0-0`, `libcups2`, `libdrm2`,
`libgbm1`, `libasound2`, `libxkbcommon0`, `libxcomposite1`, `libxdamage1`,
`libxfixes3`, `libxrandr2`) that a minimal container/LXC host commonly
lacks — `install.sh` does **not** check for or install these (unlike the
binaries above, they can't be probed with a plain `command -v`, and
`playwright install-deps` needs root/apt, which conflicts with this
deploy model's unprivileged `systemd --user` posture). If Chromium fails
to launch once the browser is turned on, install these via your
distro's package manager first. Chromium is launched with `--no-sandbox`
(`src/services/browser-manager.ts`) since unprivileged containers commonly
block the user namespaces its sandbox needs — the app's own auth gate is
the isolation boundary in that case, not the browser sandbox.

## Before installing anything

`install.sh` fills in `mullion.service`'s `CHANGEME` paths for you (see
"Install steps" below). `traefik-dynamic.yml` and
`authentik-middleware-example.yml` are still hand-edited — three
placeholders there need real values only you have:

1. **Hostname** this dashboard should answer on (`traefik-dynamic.yml`'s
   `Host()` rule).
2. **Your existing Authentik forwardAuth middleware's reference**
   (`name@provider`, e.g. `authentik@file`) to put in `traefik-dynamic.yml`'s
   `middlewares:` list.
3. **Your Traefik dynamic-config directory path**, so `traefik-dynamic.yml`
   ends up somewhere Traefik's file provider actually watches.

Before you fill in the `services.claude-remote-session.loadBalancer.servers`
URL, read the network-exposure comment at the top of `traefik-dynamic.yml` —
if Traefik runs in Docker and this app runs natively on the host (the normal
shape here), the URL you pick determines whether the app is reachable _only_
from Traefik or from every other container on whatever Docker network
Traefik happens to share with it. Getting this wrong doesn't fail loudly:
the app comes up, forwardAuth works for browser traffic, and the gap is
invisible until something else on that network gets compromised.

## Optional: in-process auth (issues #19, #30)

See [`docs/auth.md`](../docs/auth.md) for the full setup/security writeup;
this section covers how it fits into this deployment specifically.

The forwardAuth middleware above is still the recommended posture — it
rejects unauthenticated requests before they ever reach this process. But
it's no longer the only option: setting `MULLION_AUTH_TOKEN` (and
`MULLION_SESSION_SECRET`, required alongside it) in this app's own `.env`
turns on an in-process shared-token gate — a single token/password screen
in front of the dashboard, checked on every `/api/*` route and the
`/ws/terminal` upgrade, independent of anything Traefik does.

A second, alternative (or additional — both can be on at once) way to mint
that same session is native OIDC login: set `MULLION_OIDC_ISSUER`,
`MULLION_OIDC_CLIENT_ID`, `MULLION_OIDC_CLIENT_SECRET`, and
`MULLION_OIDC_REDIRECT_URI` (all four together — a partial set refuses to
boot) to add a "Sign in with SSO" button that redirects through your OIDC
provider (e.g. an Authentik application) and back to
`/api/auth/oidc/callback`. This process acts as a confidential OIDC
client — it holds the client secret and does the code exchange
server-side, so the SPA and browser never see an OIDC token, only the
resulting session cookie. `MULLION_OIDC_REDIRECT_URI` must exactly match a
redirect URI registered at the provider, e.g.
`https://mullion.example.com/api/auth/oidc/callback`.

Only the `openid`, `email`, and `profile` scopes are requested — every
OIDC-conformant provider recognizes those. A `groups` claim, if your
provider includes one on the ID token, is read and stored on the session
too, but nothing in this app currently requests or acts on it; whether it's
populated at all depends entirely on your provider's own claim-mapping
configuration (e.g. Authentik needs an explicit Scope Mapping added to the
provider before `groups` shows up), not on anything this app can force.

Either credential is off by default, and both **compose with** forwardAuth
rather than replacing it — run any combination for defense in depth, or
in-process auth alone for a bare deployment with no gateway at all. If you
leave both off (relying entirely on the Traefik middleware above), the
process now refuses to boot unless you also set `MULLION_TRUST_GATEWAY=true`
(issue #603) — an explicit acknowledgement that something else is gating
access, replacing what used to be just a boot-time log warning. This
install's own Traefik container already satisfies that; a bare `make dev`
checkout with no gateway at all needs either a real credential above or this
flag.

**Origin check with no in-process auth.** Even with neither credential set,
this app rejects a mutating request (anything but GET/HEAD) or a `/ws/*`
upgrade whose `Origin` header is present and doesn't match the dashboard's own
origin, so another site open in the user's browser can't drive a terminal
through the gateway session. The expected origin is built from the `Host`
header plus `X-Forwarded-Proto` (first hop), with a default `:80`/`:443`
stripped. Your gateway must therefore forward the browser's original `Host`
(Traefik does by default; don't rewrite it) and set `X-Forwarded-Proto: https`
when it terminates TLS, or legitimate writes will 403. A missing `Origin` is
still allowed (Node `ws` clients, the control socket), and preview hosts are
exempt.

**The Authentik identity-header chain, once `MULLION_TRUST_GATEWAY=true`.**
Trusting the gateway isn't just an acknowledgement — this app also reads a
display-only identity off the request when the gateway forwards one, so
`GET /api/auth/me` can report _who_ is signed in even with no in-process
credential at all (see [`docs/auth.md`](../docs/auth.md)). The chain has two
links, both already templated in `authentik-middleware-example.yml`:

1. **Strip, then set.** The middleware chain there first clears any
   client-supplied `X-authentik-*` headers (`CHANGEME_STRIP_AUTHENTIK_HEADERS`)
   before the forwardAuth step runs — otherwise an attacker could just send
   `X-authentik-uid: admin` directly and have this app trust it.
2. **forwardAuth's `authResponseHeaders`** then copies Authentik's own
   trusted `X-authentik-uid`/`-username`/`-name`/`-email` response headers
   onto the forwarded request. `src/routes/auth.ts` reads these
   case-insensitively (`x-authentik-uid` gates the other three; each is
   trimmed and capped at 512 characters) and surfaces them as `/api/auth/me`'s
   `user` object when `MULLION_TRUST_GATEWAY` is set — display-only, never
   used for any authorization decision.

If you already have a shared forwardAuth middleware (the common case — see
"Before installing anything" above) and just reference it by name, confirm
it also runs this strip-then-set chain; a middleware that skips the strip
step lets a client spoof the identity headers, and one that skips
`authResponseHeaders` just means `/api/auth/me`'s `user` stays absent (a
functionality gap, not a security one).

**`MULLION_GATEWAY_LOGOUT_URL`** (also gated on `MULLION_TRUST_GATEWAY=true`)
adds a working "Sign out" from Settings → Account for this posture — without
it, `/api/auth/logout` has nothing to clear (there's no local session under
trust-the-gateway auth), so the button reports `{kind:"unavailable"}` and
sign-out has to happen at the IdP directly. Set it to
`/outpost.goauthentik.io/sign_out` for a single-app Authentik outpost, or an
absolute URL on the authentication host for a domain-level outpost — see
[`docs/auth.md`](../docs/auth.md)'s "Network exposure" section.

Separately, `HOST` (`.env.example`) defaults to `127.0.0.1` — this process
only listens on loopback out of the box, which is exactly what
`traefik-dynamic.yml`'s own `loadBalancer.servers[].url` above targets
(`http://127.0.0.1:<port>`). Set `HOST=0.0.0.0` only if something other than
a co-located reverse proxy needs to dial this process directly.

**Upgrading an existing bare deployment (in-process auth, no gateway at
all)?** Before this change the listener always bound `0.0.0.0`, so an
install relying on `MULLION_AUTH_TOKEN`/OIDC alone (no Traefik in front —
the "in-process auth alone" model called out above) was reachable directly
from the network. `HOST` now defaults to loopback-only on upgrade too, and
because a real credential is already configured, `MULLION_TRUST_GATEWAY`'s
own boot check never fires to warn you — the process boots fine, just
silently unreachable from anywhere but this host. Add `HOST=0.0.0.0` to that
install's `.env` before upgrading if it needs to keep working exactly as it
did.

One gap worth knowing: **neither in-process auth mechanism extends to the
preview subdomain** (`preview-<slug>.<PREVIEW_BASE_HOST>` below) — a
same-origin session cookie can't reach a different subdomain, and a
browser `<iframe>` can't attach a bearer token either, so gating that
surface with this mechanism would just break every preview once auth is
turned on. The preview router still needs its own forwardAuth middleware
(point 4 in that section below) regardless of whether in-process auth is
enabled for the main dashboard — **unless** `PREVIEW_AUTH_REQUIRED=true`
(issue #383) is also set, which closes this gap in-process instead of at
the gateway (see point 4's own tradeoffs before relying on that instead).

## Optional: public URL for pairing links (issue #2597)

The one-time pairing link (Settings → Hosts & SSH bridges → Add host →
_Generate pairing code_) embeds the primary's address. By default the primary
derives it from the request's `Host` header and scheme. A reverse proxy that
rewrites `Host` or terminates TLS without a correct `X-Forwarded-Proto` can
yield a link the desktop app cannot use. Set the address the desktop app should
dial in Settings → Hosts → Advanced → Addresses, or in `.env` before the first
start:

```sh
MULLION_PUBLIC_URL=https://mullion.example.com
```

It must be a bare http(s) origin (`scheme://host[:port]`): no path, query,
fragment or credentials, or the primary refuses to boot. Unset keeps the
request-derived behavior.

**`MULLION_PUBLIC_URL` is copied into the Dashboard URL setting once**, at the
first start, unless that setting already has a value; changing it later does
nothing (see [`configuration.md`](../docs/configuration.md#settings-copied-from-the-environment-once)).
Settings → Hosts → Advanced → Addresses holds two optional values, saved without a restart (same origin rule; clearing a
field removes it):

- **Dashboard URL** is the dashboard link (`publicUrl` below), and the address in
  new pairing links when there is no agent pairing address.
- **Agent pairing address** is the address in new pairing links, and is also used
  in SSH bridge pairing codes (which otherwise use the request's own address,
  never the Dashboard URL).

Set both when people use a public domain behind a forward-auth proxy but hosts
should connect to a direct `ip:port`. Already paired hosts keep their address.

The Dashboard URL setting also controls the dashboard link agents open: an agent host asks its
primary (`GET /api/server-info`, `publicUrl`) and `mullion-host status` reports
that origin as `dashboardUrl` (what the desktop tray's "Open dashboard" opens),
so an agent can reach the primary on a direct `ip:port` while people use the
public domain. The answer is cached for an hour (five minutes after a failure);
an unreachable primary or an unset value keeps the primary's own origin. The
request carries no credential, so a primary with in-app auth
(`MULLION_AUTH_TOKEN` or OIDC) answers 401 and the agent keeps the primary's
own origin too.

## Optional: SSH-agent bridge behind a forwardAuth gateway (issues #820, #1072)

See [`docs/ssh-agent.md`](../docs/ssh-agent.md) for the feature itself; this
section covers only what a Traefik + forwardAuth (Authentik/Authelia/etc.)
deployment needs on top.

**The problem.** The Mullion desktop app's bundled bridge worker has no browser cookie
jar and runs no OIDC flow. It authenticates by presenting its own
credential directly in the first handshake frame of the
`/ws/agent-bridge` connection, or in the body of its periodic
`POST /api/bridges/renew` renewal call — never a browser session cookie or a
`MULLION_AUTH_TOKEN` bearer header, since a laptop/PC running the desktop app has
no way to obtain either. When Mullion sits behind a forwardAuth gateway, the
gateway's SSO middleware intercepts every request before it reaches Mullion
at all and 302s it to the SSO challenge, so the desktop app's handshake and its
renewal call never get a chance to present that credential:

```
$ curl -i https://mullion.example.com/ws/agent-bridge
HTTP/2 302
location: https://authentik.example.com/application/o/authorize/?client_id=...&redirect_uri=...&state=...
```

**The two paths that need a gateway-level exemption** — exactly these, and
only these:

- `/ws/agent-bridge`
- `POST /api/bridges/renew`

These match `isProtectedPath`'s own `/ws/agent-bridge` and
`/api/bridges/renew` exemptions in `src/plugins/auth.ts` exactly — both are
exact-path matches there, not prefix matches — so a router-level exemption
that drifts from that in-app list either reopens a path the app still
expects to gate, or leaves the desktop app unable to reach a path the app
already treats as self-authenticating. Keep the two lists in sync.

**Explicitly NOT exempt, and why the shape matters.** `POST /api/bridges`
(minting a _new_ pairing code) is a Settings-side admin action and stays
behind the normal gate, same as `POST /api/hosts` — see the comment
immediately above `isProtectedPath`'s `/ws/agent-bridge` case in
`src/plugins/auth.ts`. And `/ws/terminal` — a live, interactive PTY — must
never be reachable through this exemption; in fact `isProtectedPath` gates
every `/ws/*` path by prefix, not just `/ws/terminal` (see
[`docs/auth.md`](../docs/auth.md)). That's why the router below matches the
two exact paths above, not a `PathPrefix('/ws/')` bypass: a prefix match on
`/ws/` would be the wrong shape precisely because it would also expose
`/ws/terminal` to the same forwardAuth bypass — the same exact-match-vs-prefix
contrast `isProtectedPath` itself draws in the in-app gate.

**The security implication.** When `MULLION_TRUST_GATEWAY=true` and neither
in-process auth mechanism is configured (`MULLION_AUTH_TOKEN`/OIDC — see
"Optional: in-process auth" above), `isAuthEnabled` returns false and
`authPlugin` registers only its origin check; `isProtectedPath` never runs
and no credential is asked for.
In that configuration — the one this whole section exists for — the router
below **is** the entire security boundary for `/ws/agent-bridge` and
`POST /api/bridges/renew`, not defense-in-depth on top of an in-app check
(contrast `src/app.ts`'s `buildApp`, whose own boot-time `#603` guard is
what forces the `MULLION_TRUST_GATEWAY` acknowledgment in the first place).
Any
IP-allowlisting or rate-limiting you want on these two paths belongs on this
router — there is nothing else in front of them.

**Traefik router.** `deploy/traefik-dynamic.yml` has a commented-out
`mullion-agent-bridge` router, in the same style and commented-out-by-default
posture as its `mullion-webhooks` router — copy it, uncomment it, and fill in
the same `CHANGEME_HOSTNAME`/`CHANGEME_CERTRESOLVER` placeholders as the main
router:

```yaml
mullion-agent-bridge:
  rule: "Host(`CHANGEME_HOSTNAME`) && (Path(`/ws/agent-bridge`) || Path(`/api/bridges/renew`))"
  priority: 100
  entryPoints:
    - websecure
  service: claude-remote-session
  tls:
    certResolver: CHANGEME_CERTRESOLVER
```

It matches only the two exact paths above (`Path()`, not `PathPrefix`, and
method-blind — the rule matches every HTTP method on those paths, same as
`isProtectedPath`'s own check) and carries no auth middleware, since the
desktop app's own credential is the auth check for this surface. Unlike
`mullion-webhooks`, which sidesteps any overlap by using its own
`CHANGEME_WEBHOOK_HOSTNAME`, this router shares `CHANGEME_HOSTNAME` with the
main router, so both match the same two paths. Because this router's rule is
the main router's rule plus the `&& (Path(...) || Path(...))` suffix,
Traefik's default longest-rule-wins tiebreak would already resolve this
correctly on its own — the bridge rule is always the longer string,
regardless of what hostname you fill in. The explicit `priority: 100` is set
anyway so precedence doesn't depend on that implicit character-count
computation; if you ever extend the main router's own `rule` (more `Host()`
alternatives, a long hostname list), keep `priority` comfortably above its
computed length so it doesn't creep past this static ceiling.

**nginx / Caddy / Cloudflare Tunnel:** not covered here — this repo only has
a live Traefik deployment to verify config shape against. See the issue
tracker for a follow-up once one of those is actually verified against a
real deployment, rather than speculatively authoring untested config for a
platform nobody here runs.

## Optional: dedicated agent hostname behind a forwardAuth gateway

For remote execution agents connecting outside a LAN or tailnet (where the
recommended direct primary URL is not available), `deploy/traefik-dynamic.yml`
includes a commented-out `mullion-agent` router (illustrative, using
`CHANGEME_AGENT_HOSTNAME` and `CHANGEME_CERTRESOLVER`) that exposes only
`/api/internal/register`, `/api/internal/pair`, `/api/internal/deregister`, and
`/ws/agent-channel` on a dedicated hostname without `forwardAuth`. See
[`docs/multi-host.md`](../docs/multi-host.md#dedicated-agent-hostname-behind-traefik)
for the full pattern and cautions before uncommenting it.

## Optional: in-dashboard previews (issue #28)

See also [`docs/browser-previews.md`](../docs/browser-previews.md) for the
feature overview (including its worked example for a `mullion.s3ntin3l8.de`-
style deployment); this section covers only the production deploy side.

The browser pane itself (a project's dev server, or an arbitrary external
URL, opening in-dashboard) works with **no deploy changes at all** — with
`PREVIEW_BASE_HOST` unset (the default), it embeds the target directly, no
proxy involved. `PREVIEW_BASE_HOST` (`.env.example`) instead turns on the
**subdomain proxy** on top of that: previews move to
`preview-<slug>.<PREVIEW_BASE_HOST>`, needed once Mullion itself is served
over https (a plain-http dev server can't be embedded directly on an https
dashboard — mixed content) or to frame a site that refuses direct embedding.
Leave it empty (the default) to skip all of this — no preview _routes_
register, `traefik-dynamic.yml`'s preview router never receives traffic, and
the rest of this section doesn't apply — but the browser pane keeps working
in direct-embed mode regardless.

If you do set it, four things need real values/infrastructure, on top of
the three placeholders above:

1. **Wildcard DNS** — `*.<PREVIEW_BASE_HOST>` needs to resolve to the same
   place `CHANGEME_HOSTNAME` does (a single A/AAAA/CNAME wildcard record;
   individual preview slugs are never pre-registered, they're minted at
   runtime).
2. **Wildcard TLS** — a single-name cert (even one already covering
   `CHANGEME_HOSTNAME`) will not match `preview-<slug>.<PREVIEW_BASE_HOST>`.
   `traefik-dynamic.yml`'s preview router requests
   `*.CHANGEME_PREVIEW_BASE_HOST` via its `tls.domains` block, which forces
   a **DNS-01** challenge (HTTP-01 can't prove ownership of a wildcard) —
   make sure your `certResolver` is actually configured with a DNS provider
   plugin/credentials, not just the default HTTP-01 resolver most
   single-host Traefik setups use.
3. **`PREVIEW_BASE_HOST`** in this app's own `.env`, set to the _exact_
   same value as `CHANGEME_PREVIEW_BASE_HOST` in `traefik-dynamic.yml` —
   `src/services/preview-host.ts` matches the incoming `Host` header
   against this string verbatim (case-insensitively), so any mismatch
   (trailing dot, different casing normalized differently, a port included
   in one but not the other) means a preview request falls through to
   Mullion's own normal routing instead of the preview proxy
   (`src/plugins/preview-proxy.ts`'s hook returns early when the `Host`
   doesn't match its compiled pattern) — not a 404 from the preview feature
   itself, so this class of misconfiguration tends to look like "the preview
   panel shows the dashboard" rather than an obvious error.
4. **Preview auth**, one of two options — either is non-negotiable, not a
   "consider tightening later" item, since without either one every preview
   is an unauthenticated open proxy on the internet for every HTTP method,
   not just reads (see
   [`docs/browser-previews.md`](../docs/browser-previews.md)'s Security
   section):
   - **The same forward-auth _provider/session scope_ on the preview router
     as the main one** — already wired into `traefik-dynamic.yml`'s template
     by middleware _reference_, but referencing the same middleware name is
     not sufficient on its own: see that file's own comment and
     [`docs/browser-previews.md`](../docs/browser-previews.md)'s "Verifying
     the preview router" section for the failure mode where an IdP treats
     the preview wildcard as a different provider/session than the
     dashboard, including a known upstream Authentik bug
     ([goauthentik/authentik#26228](https://github.com/goauthentik/authentik/issues/26228))
     that produces this exact symptom on a standalone outpost.
   - **`PREVIEW_AUTH_REQUIRED=true`** (issue #383, see
     [`docs/auth.md`](../docs/auth.md)) instead closes this in-process,
     removing the IdP from the preview path entirely — **the recommended
     option when your gateway is a self-hosted Authentik outpost**, at the
     cost of a long-lived, weakly-revocable preview cookie and a plain-http +
     cross-registrable-domain constraint; see `docs/auth.md`'s Current
     limitations before relying on it.

**Risks worth knowing about, not blockers:**

- **WS-through-forwardAuth (the same Risk 3 M4 already flags below)**
  applies a second time here: a preview's own HMR websocket
  (`preview-<slug>.<PREVIEW_BASE_HOST>` upgrading `/hmr`-ish paths) is an
  independent upgrade from `/ws/terminal`'s, and needs the same
  session-cookie-survives-forwardAuth check verified live against your
  stack before you trust it in production.
- **The primary→agent hop is loopback-only, by construction, not by
  policy** — for a remote-hosted project's preview (issue #28 phase 6), the
  owning agent's `/internal/preview/:port/*` and `/internal/ws/preview`
  routes only ever dial `127.0.0.1:<port>` on themselves; the _host_
  portion of a project's `devServerUrl` is parsed but discarded for a
  remote project (see `src/plugins/preview-proxy.ts`'s and
  `src/routes/internal.ts`'s own comments) — even a fully compromised
  primary or a leaked agent credential can only reach ports on the
  agent's own loopback through this path, not pivot into the agent's LAN.
- **External-URL previews (issue #28 phase 5) accept a real, documented
  SSRF surface** — `src/services/url-guard.ts` blocks IP-literal
  loopback/private/link-local/cloud-IMDS targets at creation time, but
  doesn't resolve hostnames, so a DNS-rebinding attacker (a hostname that
  resolves to a public IP at validation time and a private one at request
  time) isn't defended against today; the guard's own comments call this
  out as an accepted, known gap rather than an oversight.

## Install steps

```sh
# 1. App + systemd --user unit — sets up the layout above, installs the
# latest release, and installs + enables the unit with its CHANGEME
# placeholders filled in for you.
git clone https://github.com/s3ntin3l8/mullion-session-manager.git
cd mullion-session-manager

# src/app.ts's #603 boot guard refuses to start a primary with neither an
# auth mechanism nor MULLION_TRUST_GATEWAY configured — see "Optional:
# in-process auth" above. Set ONE of the two install.sh env vars below
# before running it (issue #1458) so the generated .env boots clean on
# first try, instead of crash-looping under systemd until you notice the
# WARNING install.sh prints and fix it by hand:
MULLION_INSTALL_TRUST_GATEWAY=true ./deploy/install.sh ~/opt/mullion   # if the Traefik+Authentik config below is already in front
# — or, for a bare deployment with no gateway, a real credential pair
# instead (BOTH required together — src/app.ts refuses to boot with only
# one set):
#   MULLION_INSTALL_AUTH_TOKEN="$(openssl rand -hex 32)" \
#   MULLION_INSTALL_SESSION_SECRET="$(openssl rand -hex 32)" \
#   ./deploy/install.sh ~/opt/mullion
systemctl --user status mullion.service

# 2. Traefik dynamic config (still manual — see "Before installing anything")
# edit the CHANGEME placeholders first
cp deploy/traefik-dynamic.yml <your-traefik-dynamic-config-dir>/
# Traefik's file provider picks it up automatically (watch or poll,
# depending on your config) — no Traefik restart should be needed.
```

`MULLION_INSTALL_TRUST_GATEWAY` is read the same way as the agent-side
boolean flags below (`MULLION_AGENT_PAIRING_FORCE`): the value is trimmed and
case-folded, `1`/`true`/`yes`/`on` enable it and `0`/`false`/`no`/`off`
disable it — a YAML boolean templated by Ansible/Jinja arrives as `True`, not
`true`. An unrecognised value is treated as off and warns, so a typo never
looks like it worked.

Ran the plain `./deploy/install.sh ~/opt/mullion` with none of those set
anyway? On a **fresh** `$MULLION_HOME`, install.sh prints a `WARNING:`
naming exactly what's missing instead of silently writing a `.env`
guaranteed to crash-loop — append the lines it suggests to the generated
`.env`, then `systemctl --user restart mullion.service`. That warning only
fires when install.sh actually generates the file: re-running it against an
**already-installed** host (an existing `.env`) leaves that file untouched
with no warning at all, so setting these env vars on a re-run does nothing
— edit `~/opt/mullion/.env` by hand in that case instead.

After this, updates go through the in-app "Update now" button (see "Layout
and updates" above), not by re-running `install.sh` or `git pull`ing this
checkout — the checkout was only ever needed to get `install.sh` and
`mullion.service` onto the host once.

### Skipping systemd unit installation

If you run inside containers, test scratchpads, or manage the systemd service independently (e.g. via Ansible), pass `--no-systemd` or set `MULLION_SKIP_SYSTEMD`:

```sh
./deploy/install.sh --no-systemd ~/opt/mullion
```

`MULLION_SKIP_SYSTEMD` follows the same truthy rules as the other install flags: the value is trimmed and case-folded, and `1`/`true`/`yes`/`on` skip the service (a YAML boolean templated by Ansible/Jinja arrives as `True`, not `true`). An unrecognised value is treated as off and warns, so the unit is still installed. An explicit `0`/`false`/`no`/`off` also still installs, without a warning.

This installs the release package, node_modules, and `.env`, but skips writing `~/.config/systemd/user/` and invoking `systemctl`. On macOS the same flag skips writing `~/Library/LaunchAgents/` and invoking `launchctl`.

### Resource priority and memory limit

Both units (`mullion.service`, `mullion-agent.service`) set three things in
`[Service]`:

- `CPUWeight=1000` and `IOWeight=1000` give the server ten times the share of
  a session scope (default weight 100) when the host is overloaded. They only
  matter under contention, and are harmless where the CPU or IO controller is
  not delegated to the user manager.
- `MemoryMax=8G` kills a runaway server instead of letting it stall the host.
  Sessions run in their own `crs-session-*` scopes, outside the server's
  cgroup, so they survive an OOM kill of the server, and `Restart=on-failure`
  brings the server back.

Override any of them with a drop-in (use `mullion-agent.service` on an agent):

```sh
systemctl --user edit mullion.service
# in the editor:
#   [Service]
#   MemoryMax=16G
```

**An existing install is not updated automatically**: self-update never
rewrites an installed unit. Add the settings by hand:

```sh
mkdir -p ~/.config/systemd/user/mullion.service.d
cat > ~/.config/systemd/user/mullion.service.d/resources.conf <<'EOF'
[Service]
CPUWeight=1000
IOWeight=1000
MemoryMax=8G
EOF
systemctl --user daemon-reload
systemctl --user restart mullion.service
```

Use `mullion-agent.service` (and its `.d` directory) for an agent host.
Re-running `install.sh` also rewrites the unit with these settings.

## Adding a host: the desktop app or a one-liner (issue #2257)

There are two ways to bring a machine up as an agent of an existing primary.
Both start from Settings → Hosts → **Add host**, which mints a one-time
pairing code.

**Graphical (macOS, Windows): the Mullion desktop app.** It installs
and pairs the agent for you. It is needed only for the first install: after
that the tray's own updater keeps it current, and Mullion's self-update keeps
the agent current. Every mullion-helper release from v0.1.21 on carries the
same stable installer names, so these links always serve the newest copy:

- macOS (Apple silicon): [`mullion-arm64.dmg`](https://github.com/s3ntin3l8/mullion-helper/releases/latest/download/mullion-arm64.dmg)
- Windows (x64): [`mullion-setup-x64.exe`](https://github.com/s3ntin3l8/mullion-helper/releases/latest/download/mullion-setup-x64.exe)

They are not code-signed yet, so Gatekeeper (macOS) and SmartScreen (Windows)
warn on first launch. The Add-host card's "Download Mullion for macOS (Apple silicon)" button (or its Windows/generic variant)
links the one for the viewer's OS (the
[releases page](https://github.com/s3ntin3l8/mullion-helper/releases/latest)
on anything else); "Open in Mullion" then hands it the pairing link.

**Scripted (Linux, servers, a headless Mac or PC): the one-liners.** The
Add-host card also prints both bootstrap commands with the code filled in,
passed on stdin (never as an argument). Linux / macOS
([`mullion-install.sh`](https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.sh),
below):

```sh
curl -fsSL -o mullion-install.sh https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.sh &&
MULLION_AGENT_PRIMARY_URL='https://mullion.example.com' MULLION_AGENT_PAIRING_CODE_STDIN=1 MULLION_AGENT_PROJECTS_ROOTS="$HOME/code" \
  sh mullion-install.sh --role agent "$HOME/mullion" <<'MULLION_PAIRING_CODE'
<pairing code>
MULLION_PAIRING_CODE
```

Windows PowerShell
([`mullion-install.ps1`](https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.ps1),
see "Windows" below). The script reads the code from its own process's stdin,
so it is saved and run as a child `powershell` rather than through the
`[scriptblock]::Create` form:

```powershell
irm https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.ps1 -OutFile mullion-install.ps1
'<pairing code>' | powershell -NoProfile -ExecutionPolicy Bypass -File .\mullion-install.ps1 `
  -PrimaryUrl 'https://mullion.example.com' -ProjectsRoots ("$HOME/code" -replace '\\', '/') -PairingCodeFromStdin
```

A re-pair (Settings → Hosts → a host's **Re-pair**) adds
`MULLION_AGENT_PAIRING_FORCE=1` / `-PairingForce`. Each release's notes open
with the same links.

## Installing without a clone (the bootstrap)

The steps above need a checkout only because `install.sh` lives in one. The
release tarball now ships `deploy/` as well, so you can install straight from
a published release — no clone, no build toolchain:

```sh
curl -fsSL -o mullion-install.sh \
  https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.sh
less mullion-install.sh          # it is a shell script — read it before running it
sh mullion-install.sh --role agent ~/opt/mullion
```

`sh`, not `./mullion-install.sh`: a GitHub release asset is a plain file and
loses its executable bit on download.

What the bootstrap does — and, just as importantly, what it does not do:

- It resolves the **latest published release**, downloads the tarball and its
  `.sha256`, and **verifies the checksum before extracting anything**. A
  mismatch aborts the run with nothing installed.
- It extracts the tarball and runs the `deploy/install.sh` that is **inside
  that release**. There is one installer, versioned with the code it
  installs — the bootstrap only decides _which_ release to install.
- It forwards every argument verbatim, so `--role`, the install root and the
  optional `owner/repo` mean exactly what they mean to `install.sh`.
- It installs nothing itself. The layout under the install root, the launchd
  job (macOS) or the systemd unit (Linux), the `.env` and the update path
  are all still `install.sh`'s, unchanged.

Two things worth knowing:

- The URL always serves the **newest** release's copy of the script, and the
  script installs the **newest release at the time it runs**. A copy
  downloaded today and run next month installs next month's release.
- The bootstrap downloads the tarball once to verify it and `install.sh`
  downloads it again into the install root (~9 MB in total). That is the
  price of keeping `install.sh` free of a second code path.

**For a program driving it** (the desktop tray, a provisioning script; issue
#3854): `--json` makes stdout one JSON object per line and nothing else, the
same stream the Windows bootstrap's `-Json` writes —
`{"step":"…","status":"start|ok|skip|log|fail","detail":"…"}` for the steps
`platform`, `node`, `fetch`, `install` (the release installer's output, stdout
and stderr, one `log` line per line) and `done`. The last line is either
`done`/`ok` carrying the contents of the install's `install.json` (or, for a
release that writes none, `{role, version, home}` read from the install) or a
`fail` line with `exitCode`; an unexpected error is a `fail` line whose step is
`unexpected` (exit `1`, or `130`/`143` for a run interrupted by SIGINT/SIGTERM).
The exit status under `--json` is the table below; without it the
output is the human one and the exit status is the installer's own.

| Exit | Meaning                                                                                                                                         |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | installed                                                                                                                                       |
| `1`  | unexpected failure                                                                                                                              |
| `2`  | bad arguments or platform (no install root, a missing `bash`/`curl`/`tar`/checksum tool or Node, `--pairing-code-stdin` without `--role agent`) |
| `3`  | the release could not be resolved, downloaded, verified or unpacked                                                                             |
| `4`  | the release's installer failed                                                                                                                  |
| `6`  | pairing failed — the code was invalid, expired or rate-limited, or the primary refused it; the reason is the `fail` line's `detail`             |

To pair in the same run, give the primary's URL in `MULLION_AGENT_PRIMARY_URL`
and the one-time code on the **first line of stdin**, with
`--pairing-code-stdin` (the same as `MULLION_AGENT_PAIRING_CODE_STDIN=1`;
agent role only). stdin is handed to the release's installer as it is, so the
code never appears in an argument or in the output; `MULLION_AGENT_PAIRING_FORCE=1`
re-pairs a host that is already paired:

```sh
printf '%s\n' "$CODE" | MULLION_AGENT_PRIMARY_URL=https://mullion.example.com \
  sh mullion-install.sh --json --pairing-code-stdin --role agent ~/opt/mullion
```

`install.sh` itself exits `6` behind an `error: pairing failed: <reason>` line
when the redeem fails; both bootstraps key on that line, so a release older
than this reports a pairing failure as `4`.

The clone path stays supported — it is the automation path (Ansible, config
management) and the one the repo's own tests exercise.

## macOS: the launchd deployment (issue #1718 / roadmap 8.4)

On macOS the app runs as a **launchd agent** instead of a `systemd --user`
unit. The install is the same command as on Linux — `install.sh` detects the
platform:

```sh
./deploy/install.sh --role primary ~/opt/mullion      # primary
./deploy/install.sh --role agent   ~/opt/mullion      # agent
```

From a published release, with no clone at all, use the bootstrap above
(`sh mullion-install.sh --role agent ~/opt/mullion`) — it runs this same
`install.sh`, out of the release tarball.

**There is no `.pkg`, and there is not going to be one.** The install model is
user-level on purpose: the job (`~/Library/LaunchAgents/…`, running as the
logged-in user) and the CLI link (`~/.local/bin/mullion`) live under the user's
own home, and the install root and the `.env` follow whatever root the operator
passes (`~/opt/mullion` in the documented commands) — all of it owned by, and
writable by, the logged-in user. A `.pkg` is a **system-wide, root-owned**
install — it would move the job to `/Library/LaunchDaemons` (as root, or with
`UserName=`), move the `.env` into a root-owned directory, and put the
**updater** behind a privilege it does not have today, which is the one thing
that has to keep working unattended. Mullion is deployed on a user-logged-in
system, so the user-level model is the model, and the packaging follows it
rather than the other way round. (Tracked and decided in
[#1867](https://github.com/s3ntin3l8/mullion-session-manager/issues/1867).)

What changes:

- **The job.** `~/Library/LaunchAgents/com.mullion.<role>.plist` is written
  (from `deploy/launchd/*.plist`) and loaded with `launchctl bootstrap
gui/$UID <plist>` + `launchctl enable`. The job is booted out first (that is
  what makes a re-run work: `launchctl bootstrap` refuses an already-loaded
  label), and so is the other role's job — both roles load the same `.env`
  and bind the same port.
  The bootout alone is not quite enough: `launchctl bootout` returns
  **before** launchd has finished unloading the label, and `bootstrap` refuses
  a label that is still registered ("Bootstrap failed: 5: Input/output
  error"). So the installer waits for the label to actually be gone before
  loading it back (`launchd_wait_label_gone` in `scripts/portable.sh`, which
  polls `launchctl print` — its exit status is the answer). Without that
  wait, a re-install is a coin flip, and the losing side leaves the host
  with **no job loaded at all**, because the abort happens after the plist
  was overwritten and the running job booted out ([#1924](https://github.com/s3ntin3l8/mullion-session-manager/issues/1924)).
- **The PATH.** The app spawns `dtach` by bare name, but a launchd job's
  default PATH is only `/usr/bin:/bin:/usr/sbin:/sbin` — where a Homebrew
  dtach is not. The installer resolves `dtach`'s real directory and writes a
  PATH (dtach's, node's, and the system ones) into the job.
  SDK variables exported only in `~/.zshrc` (`ANDROID_HOME`, `ANDROID_SDK_ROOT`,
  `ANDROID_NDK_HOME`, `JAVA_HOME`) are recovered from the user's interactive
  shell for sessions; the list is `SESSION_ENV_RECOVER_KEYS` (empty disables).
  Any other variable must go in `~/.zprofile`/`~/.zshenv`
  ([`docs/configuration.md`](../docs/configuration.md)).
- **The `.env`.** launchd has no `EnvironmentFile`, so the plist runs
  `scripts/run-with-env.sh`, which PARSES the install's `.env` (parsing, not
  sourcing — `EnvironmentFile=` never executes the file) and `exec`s node.
  Your `.env` stays live-editable: edit it and restart the job.
- **Native modules.** Before `exec`, `scripts/run-with-env.sh` loads every native
  addon the release ships, the same way the server does (`require` of the
  package). The list is discovered, not hard-coded: a `.node` file directly in
  `<package>/build/Release`, or one or two levels under `<package>/prebuilds`
  (including `@scope/<package>`). A file nested further (node-pty's
  `prebuilds/win32-x64/conpty/conpty.node`) or kept elsewhere (`lib/*.node`, a
  `lightningcss.*.node` beside the package) is not rebuilt. `better-sqlite3`
  and `node-pty` ship N-API prebuilds,
  which stay valid across Node majors — `brew upgrade node` does not by
  itself make them fail to load. A source build left under `build/Release`, a
  binary for another architecture, or a future addon that is not N-API can
  still fail with `ERR_DLOPEN_FAILED`. On that error (or `NODE_MODULE_VERSION`
  in the message) the launcher runs `npm rebuild` for those packages under
  `$MULLION_NODE_BIN`, with a 5 minute timeout (a non-numeric or zero timeout
  is ignored and the 5 minutes apply). The default install's binary is
  `Mullion Server.app/Contents/MacOS/mullion-server` (the launcher below), and that
  directory has neither `node` nor `npm`, so the rebuild puts a `node` symlink to
  `$MULLION_NODE_BIN` first on PATH; `npm` itself stays the one the job
  already finds, unless one sits beside the binary. If the node `npm` would
  run is still not `$MULLION_NODE_BIN`, the rebuild is skipped rather than
  compiling for a different ABI — run `scripts/macos-app-wrapper.sh build`,
  then delete the marker below to retry. A rebuild that
  does not make the addons load is recorded in
  `<install root>/native-module-rebuild` and not repeated for that release
  directory and Node ABI; delete that file to retry. A rebuild that fixes the
  load is not recorded, so a later regression tries again. A healthy load, any
  other preflight error, and a failed rebuild all still `exec` the server.
  The `.env` is still parsed, never sourced
  ([#4012](https://github.com/s3ntin3l8/mullion-session-manager/issues/4012)).
- **The label.** `com.mullion.primary` / `com.mullion.agent` is what the
  self-update restarts. It is written into the job's `MULLION_SERVICE_UNIT`,
  so renaming the job does not need a script edit.
- **Logs.** `<install root>/logs/com.mullion.<role>.log` is the server's own
  log — the launchd analogue of the journal (`journalctl --user -u
mullion.service -f`). The server rotates it itself at 10 MiB, keeping one
  previous generation (`com.mullion.<role>.log.1`), so it is bounded at about
  20 MiB. launchd never rotates its `StandardOutPath`/`StandardErrorPath`
  files, and the job `exec`s node (so launchd keeps tracking node) leaving no
  parent to do it; that is why the server does. `com.mullion.<role>.{out,err}.log`
  now hold what is written before the server starts, crashes, and the occasional runtime `console.*` warning. An
  `out.log` that grew large under an earlier release is left untouched: launchd
  holds it open, so renaming it would only redirect launchd's writes into the
  renamed file. It no longer grows from request logging; delete it by hand when
  you no longer need it. Set `MULLION_LOG_FILE` in the `.env` to log elsewhere,
  or empty to log to stdout (launchd's `out.log`) again.
- **Updates.** The in-app "Update now" button works the same way: the updater
  runs as its own **one-shot launchd job** (the app's own job is killed by
  the restart the update triggers, so the updater cannot be a child of it),
  and finishes with `launchctl kickstart -k gui/$UID/<label>` (or, after
  moving an old-layout app wrapper to the launcher and so rewriting the plist,
  `bootout` then `bootstrap`).

**The one property to know about:** the plists set `AbandonProcessGroup`.
launchd otherwise SIGTERMs "all child processes of the job" when the job
stops, which would take every live `dtach` master — and with it every live
session — down on each restart. With the key set, the session masters survive
their parent, exactly as they do on Linux (where they live in their own
transient systemd scopes).

**Sleep.** While the server has live sessions it runs `caffeinate`, unless
`MULLION_KEEP_AWAKE=false`. `caffeinate` stops **idle** sleep, not the sleep
that comes from closing the lid: a closed laptop still suspends its sessions,
and they make no progress until it wakes. `mullion-host status` reports the
current state (`macosKeepAwake`, below).

`scripts/macos-launchd-check.sh` validates the parts of this a Mac can check
without an install: that the plists are valid property lists, that they carry
the keys above, that the installer refuses cleanly without `launchctl`, and —
the load-bearing one — that a `dtach` master really does survive its launchd
job being stopped. Pointed at an install (`--home ~/opt/mullion`), it also
reports that install's app wrapper (below); `--wrapper-only` runs just that.

### Privacy permissions (Full Disk Access) on macOS

macOS grants privacy permissions (Full Disk Access, and the rest of System
Settings → Privacy & Security) per **responsible process**. For the launchd job
that is the executable the job runs, and every process Mullion spawns —
`dtach`, shells, the agent CLIs, so **every session** — inherits it. A session
that reads a protected location (`~/Pictures/Photos Library.photoslibrary`,
`~/Library/Mail`, …) fails with `EPERM` until that executable holds the
permission, and macOS shows **no** prompt for direct file access.

So the installer does not run the job with Homebrew's `node` (which the
settings list would show as "node", whose grant would cover every node script
on the machine, and which `brew upgrade node` silently drops). It runs a fixed,
prebuilt app whose executable is a tiny launcher that starts your node as a
child
([#3784](https://github.com/s3ntin3l8/mullion-session-manager/issues/3784),
[#4013](https://github.com/s3ntin3l8/mullion-session-manager/issues/4013)):

- **Where:** `<install root>/Mullion Server.app`, e.g.
  `~/opt/mullion/Mullion Server.app`, outside `releases/` and `current`, so an
  update leaves it, and its grant, alone. The job's `MULLION_NODE_BIN` points
  at `Mullion Server.app/Contents/MacOS/mullion-server`, and its
  `MULLION_REAL_NODE` holds the node the installer found (e.g.
  `/opt/homebrew/bin/node`, **not** resolved); its `PATH` still holds that
  node's directory, so sessions find your `node` and `npm` as before.
- **The launcher:** `deploy/macos/launcher.c`, compiled as a universal
  (arm64 + x86_64) binary and committed, signed, under `deploy/macos/`; the
  release tarball ships it as it is, and the installer **copies** it into
  place (never builds, signs or writes into it). It runs `node` with its own
  arguments: `$MULLION_REAL_NODE`, else `/opt/homebrew/bin/node`, else
  `/usr/local/bin/node` (the first that is an executable file; symlinks are not
  resolved, so a Homebrew upgrade is picked up on the next start), forwards
  `SIGTERM`/`SIGINT`/`SIGHUP`/`SIGQUIT`, and exits with node's status. It also
  exports the path it chose as `MULLION_TOOL_NODE`, which the hooks and the MCP
  servers Mullion writes into sessions use instead of node's own versioned
  Cellar path, so they keep working after `brew upgrade` and `brew cleanup`.
- **Requirements:** `codesign` and `ditto` (both ship with macOS). No Command
  Line Tools, no `otool`, no `sips`: nothing is built on your machine.
- **Signing:** ad hoc, identifier `com.mullion.server`, done once when the
  launcher was built. There is no Developer ID signature, so a grant is tied to
  the launcher's code hash (`deploy/macos/launcher.cdhash`). That hash is the
  same for everyone and **never changes with node, Homebrew or Mullion
  updates**: the grant is lost only when the launcher itself changes, which
  needs a new `launcher.c` and `scripts/macos-build-launcher.sh`.
- **Granting it:** System Settings → Privacy & Security → Full Disk Access →
  **+**, press Cmd+Shift+G, enter the install root (e.g. `~/opt/mullion`) and
  pick `Mullion Server.app`. It is listed as **Mullion Server**. Then restart the
  job so the server runs under the grant:
  `launchctl kickstart -k gui/$(id -u)/com.mullion.<role>`.
  `mullion-host status` then says whether it took effect
  (`Full Disk Access: granted`); a grant added while the server runs usually
  needs that restart to show.
- **The icon:** the bundle carries the Mullion logo, so its entry can be told
  apart in that list and in Login Items. It is part of the signed bundle, made
  once when the launcher was built.
- **What the grant reaches:** every session Mullion spawns inherits it. That is
  how macOS attributes permissions, not something Mullion can narrow; grant it
  only if your sessions need it.
- **After a node or Homebrew upgrade, or a Mullion update:** nothing to do. The
  launcher starts whichever node is at `MULLION_REAL_NODE` on the next start,
  and the grant stays.
- **An install that still has the old layout** (a copy of node inside the
  bundle, `Contents/MacOS/mullion-node`) is moved to the launcher by the in-app
  update, `mullion-host wrapper refresh` or the installer: **grant Full Disk
  Access again** that one time. The first two run `macos-app-wrapper.sh
migrate`, which replaces the bundle and rewrites the job's plist together (or
  neither) and then reloads the job; `build` on its own refuses such a bundle
  while the plist still points at it.
- **A Mac on 0.3.82 or later that still has the old bundle must run the
  installer once by hand** (`deploy/install.sh --role <role> <install root>`,
  then grant Full Disk Access again). This applies up to and including the last
  release without the fix for
  [#4355](https://github.com/s3ntin3l8/mullion-session-manager/issues/4355):
  the updater that runs is the installed release's own, and there it refuses
  the old bundle as "missing", so no fix can reach those Macs through the
  button.
- **When the launcher itself changes:** a release that ships a different
  launcher (`deploy/macos/launcher.cdhash` differs from the installed bundle's
  cdhash; `check` reports `stale: true`) is installed by `mullion-host wrapper
refresh` (the wrapper `build`, then `launchctl kickstart -k
gui/$(id -u)/com.mullion.<role>`; see "Machine-level commands
  (`mullion-host`)") or by re-running the installer. The new bundle is staged,
  verified, checked against that cdhash and smoke-tested (`MULLION_REAL_NODE=<node>
…/mullion-server --version` must print node's version) before it replaces the
  old one, and **grant Full Disk Access again** (remove the old "Mullion
  Server" entry and add the bundle anew). The in-app update only refuses to run
  when the bundle is missing or no longer passes `codesign --verify` (the
  restart would leave no running server), and says to re-run the installer; a
  node change, an outdated launcher or an intact old-layout bundle does not
  stop it. A re-install with the shipped launcher
  already in place leaves it untouched (no copy, no re-sign), and the grant with
  it; a damaged one is replaced by the same `build`.
- **Checking it:** `scripts/macos-app-wrapper.sh check` (the tray reads the
  same object from `mullion-host status --json`'s `macosAppWrapper`) reports whether the bundle exists, its
  signature verifies, the job runs it, which node the launcher will start
  (`nodeSource`), whether the launcher is outdated (`stale`) and whether the
  bundle is an intact old-layout one (`oldLayout`). `install.json` records the install's choice under `macosAppWrapper`
  (`state`: `active`, `opt-out` or `fallback`).
- **Fallback:** when the launcher cannot be installed or verified, the installer warns
  and the job runs node directly, as before; a host is never left without a
  running server. A launcher that does not start your node (or reports another
  version) is refused the same way: the job keeps the user's node and
  `install.json` records why. Re-running
  the installer tries again.
- **Opting out:** `MULLION_MACOS_APP_WRAPPER=0 ./deploy/install.sh …` keeps the
  job on node directly (and any permission is then granted to that node).

### Preparing a Mac to build mobile tasks

The launchd agent only makes the Mac a **host**. A Task Master task placed on it
with `Platform: darwin` can build iOS or Android only if the Mac's toolchain is
also finished. Mullion's `xcode` capability checks that full Xcode is selected
(`xcrun --find simctl`), first-launch setup is complete and the licence accepted
(`xcodebuild -checkFirstLaunchStatus`), and at least one simulator runtime is
available (`xcrun simctl list runtimes available -j`) — see
[multi-host](../docs/multi-host.md#host-capabilities). It does **not** check
Homebrew tools or the Android SDK, or whether Homebrew is on a session's `PATH`.
An incomplete setup does not fail fast: a build can hang or loop until the
task's time budget runs out. If a Mac lacks `xcode`, the agent logs the failing
step once per state change at `info` in
`<install root>/logs/com.mullion.<role>.log` (`tail -f` it)
(`[host-capabilities] xcode unavailable: simctl missing` /
`first launch incomplete` / `no simulator runtime`); the host's **Settings → Details**
in Settings → Hosts list `Xcode` once present (and **Session environment** shows the
resolved `PATH`, any fallback reason, and `recoveredKeys`). Work through this
list once per Mac, in this order, as the user the agent runs as.

1. **Xcode selected.** Full Xcode, not just the Command Line Tools.
   `xcode-select -p` should print a path inside `/Applications/Xcode.app`
   (fix: `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`).
2. **Licence accepted.** `sudo xcodebuild -license accept`.
3. **First-launch components installed.** `xcodebuild -runFirstLaunch`; verify
   with `xcodebuild -checkFirstLaunchStatus` — exit status 0 means done.
   Do this **before** anything that touches the simulator: on an incomplete
   install, `xcrun simctl list` starts the first-launch installer itself, which
   can sit for a long time inside a task's session.
4. **At least one simulator runtime.** `xcodebuild -downloadPlatform iOS`;
   verify with `xcrun simctl list runtimes` (at least one `iOS` line that is
   not `unavailable`).
5. **`idb_companion` (only for the iOS Simulator device panel).** Install
   Facebook's `idb_companion` via Homebrew (`brew install facebook/fb/idb-companion`;
   verify with `which idb_companion` — `/opt/homebrew/bin/idb_companion` on
   Apple Silicon, `/usr/local/bin/idb_companion` on Intel). In the install's
   `.env`, set `DEVICE_ENABLED=true`, `DEVICE_IOS_ENABLED=true`, and
   `DEVICE_IDB_COMPANION_PATH` to that absolute path (no `PATH` fallback), then
   restart the Mac's launchd job (`launchctl kickstart -k gui/$UID/com.mullion.<role>`).
   See [`docs/device-panel.md`](../docs/device-panel.md#ios-simulator).
6. **Homebrew tools on the session PATH.** The launchd agent has a minimal
   `PATH` (see "The PATH" above), and sessions get theirs by running
   `$SHELL -lc` and merging in the `PATH` resolved from your interactive shell
   (`~/.zprofile` / `~/.zshrc`; see
   [Where a session's `PATH` comes from](../docs/configuration.md#where-a-sessions-path-comes-from)).
   `/opt/homebrew/bin` (Apple Silicon; `/usr/local/bin` on Intel) must come out
   of that, or `brew`-installed tools — swiftlint, xcbeautify, fastlane,
   CocoaPods — are "command not found" in a session even though they work in
   your own terminal. The usual fix is `eval "$(/opt/homebrew/bin/brew shellenv)"`
   in `~/.zprofile`.
7. **Android (only if tasks build Android).** Install the SDK and NDK, then:
   - `ANDROID_HOME` (the SDK root) and `ANDROID_NDK_HOME` — along with
     `ANDROID_SDK_ROOT` and `JAVA_HOME`, the default `SESSION_ENV_RECOVER_KEYS`
     list (`ANDROID_HOME,ANDROID_SDK_ROOT,ANDROID_NDK_HOME,JAVA_HOME`) — are
     recovered automatically from your interactive shell (`~/.zshrc`), provided
     they are `export`ed (setting `SESSION_ENV_RECOVER_KEYS=""` disables this).
     Restart the Mac's launchd job (`launchctl kickstart -k gui/$UID/com.mullion.<role>`,
     where `<role>` is `agent` or `primary`),
     or run `GET /api/agents?refresh=1` on the Mac against that host's own API
     (the primary's **Settings → Agents → Refresh** only re-resolves the
     primary's own shell), after editing your rc file so the once-per-process
     shell resolve re-runs. Any **other**
     variable you need in sessions still has to be exported in `~/.zprofile` or
     `~/.zshenv` (or added to `SESSION_ENV_RECOVER_KEYS`; see
     [`docs/configuration.md`](../docs/configuration.md)).
   - `emulator` (`$ANDROID_HOME/emulator`) and `adb`
     (`$ANDROID_HOME/platform-tools`) on `PATH`; verify with `which emulator adb`.
   - For the `android-emulator` capability, set `DEVICE_EMULATOR_PATH` in the
     install's `.env` to the absolute path of the `emulator` binary (see
     [`docs/device-panel.md`](../docs/device-panel.md)).

**Self-check.** Open a Mullion session on the Mac (so it sees the environment a
task would) and run:

```sh
xcode-select -p; xcrun --find simctl && xcodebuild -checkFirstLaunchStatus && { xcrun simctl list runtimes available || echo 'simctl list failed'; } || echo 'simctl missing or first launch incomplete'; which -a xcodebuild swift brew; echo $PATH
```

You want a `/Applications/Xcode.app/...` path, `simctl` resolving inside
`/Applications/Xcode.app`, at least one simulator runtime listed (the `&&` chain
short-circuits so `simctl list` does not run and trigger the first-launch
installer if `-checkFirstLaunchStatus` fails, printing
`simctl missing or first launch incomplete` instead), one
`xcodebuild`/`swift` under `/usr/bin` (the shims) and `brew` under
`/opt/homebrew/bin`, and a `PATH` that contains `/opt/homebrew/bin`. For
Android also check `echo $ANDROID_HOME $ANDROID_NDK_HOME`.

**Troubleshooting.**

- After an Xcode update, `xcodebuild` / `xcrun simctl` can fail with
  `"CoreSimulator is out of date. Current version (…) is older than build version (…)"`
  because a stale `CoreSimulator` user service is still running; observed on
  the `macbook` host, where running `xcrun simctl list` replaced the stale
  service and fixed it.
- Observed once after such an update: `xcodebuild -showdestinations` listed
  only placeholder simulators for a few minutes before resolving the real
  devices (cause not established).

## Windows: the scheduled-task deployment (issue #2160 / #1728)

A Windows machine can be a Mullion **agent host** (a primary still runs on
Linux or macOS; `install.sh --role primary` refuses on Windows). Sessions run
in Git Bash, and survive the agent restarting the same way they do elsewhere —
through a detached pty-host master per session instead of `dtach`.

**You need:** Windows 10 or 11 on x64. Nothing else installed beforehand: the
bootstrap below uses the [Node 26](https://nodejs.org/) and [Git for
Windows](https://gitforwindows.org/) it finds, and otherwise downloads its own
copies for you. No C++ build tools, no Developer Mode, and no elevation (no
"Run as administrator", no UAC prompt).

**Which accounts that was checked with.** Registering the task was run, for
real, from a **non-elevated Administrators-group account** — the default on a
personal Windows machine, whose token carries the `Administrators` SID as
deny-only. That is the account type on which `schtasks /Create` is refused
("Access is denied", #871); the installer uses the `ScheduledTasks` cmdlets
for the user's own task instead, which that account may do. CI cannot vouch
for this (its runner is an elevated administrator), and a **standard,
non-administrator account has not been tried**. If a policy forbids creating
tasks, the installer says so after the install is already in place and prints
the command that runs the agent by hand.

**Install, in one command**, from PowerShell (read the script first — it is
linked below; it is the same file the release carries):

```powershell
& ([scriptblock]::Create((irm https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.ps1))) `
  -PrimaryUrl https://mullion.example.com -ProjectsRoots "C:/Users/me/code"
```

or save [`windows/mullion-install.ps1`](windows/mullion-install.ps1) and run
`powershell -ExecutionPolicy Bypass -File mullion-install.ps1 …`. It makes sure
Git Bash and Node 26 exist, then runs `mullion-install.sh` (below) with them,
so the release's own `install.sh` stays the one installer. Nothing is installed
system-wide:

- a Git Bash and Node that are already installed are **used as they are**
  (Node must be 26 or newer; an older one is ignored, not changed);
- otherwise a **pinned, checksummed** copy is downloaded into
  `<install root>\runtime` — Node from nodejs.org, a portable Git for Windows
  from GitHub, about 90 MB together — and a download whose SHA-256 differs from
  the pin is deleted and the install stops (there is no switch to skip that).
  The pins are refreshed by `scripts/update-windows-prereqs.mjs`, which a weekly
  workflow runs and proposes as a pull request
  ([`docs/ci-cd.md`](../docs/ci-cd.md), "Windows installer pins"). A private Git
  Bash is recorded as `CLAUDE_CODE_GIT_BASH_PATH` in the `.env`, and the private
  Node's folder is put on the server's `PATH`, so sessions find both;
- one more small download, [rcedit](https://github.com/electron/rcedit) (1.3 MB,
  pinned and checksummed the same way, into `<install root>\runtime\rcedit.exe`),
  puts the Mullion name and icon on the agent's program (below). It is cosmetic,
  so unlike the two above a download that fails or does not match its pin is
  skipped with a note, not an error;
- re-running it is safe: it reuses what is there and re-runs the installer.

| Parameter                                                                                       | Meaning                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-InstallRoot`                                                                                  | where it goes (default `%LOCALAPPDATA%\Mullion`)                                                                                                                                                                            |
| `-PrimaryUrl`, `-AgentName`                                                                     | the primary this agent registers with, and the name it registers under                                                                                                                                                      |
| `-ProjectsRoots`                                                                                | comma-separated folders to look for projects in (forward slashes)                                                                                                                                                           |
| `-AdvertiseUrl`                                                                                 | the URL the primary should use to reach this agent (see below)                                                                                                                                                              |
| `-BindHost`, `-Port`                                                                            | the address and port the agent listens on (written to the `.env` as `HOST` and `PORT`; default `127.0.0.1:3000`, see below)                                                                                                 |
| `-Version`                                                                                      | install this release instead of the latest (`0.3.51`)                                                                                                                                                                       |
| `-PairingCodeFromStdin`                                                                         | pair in the same run: read the one-time pairing code from the first line of stdin and hand it to the installer through its stdin (never a command line or the output); requires `-PrimaryUrl` (exit `2` otherwise)          |
| `-PairingForce`                                                                                 | re-pair a host that is already paired (`MULLION_AGENT_PAIRING_FORCE=1`)                                                                                                                                                     |
| `MULLION_AGENT_ENROLLMENT_TOKEN` / `MULLION_AGENT_ENROLLMENT_TOKEN_STDIN=1` / `-TokenFromStdin` | **removed** (issue #3577): accepted only so an old caller does not break, prints one notice, and is otherwise ignored. Enroll with a one-time pairing code instead (`MULLION_AGENT_PAIRING_CODE_STDIN=1` for the installer) |
| `-Uninstall` `[-Purge]` `[-Force]`                                                              | see below                                                                                                                                                                                                                   |
| `-Json`                                                                                         | machine-readable output (below)                                                                                                                                                                                             |

**For a program driving it** (a tray app's install button, a provisioning
script): there is no prompt, ever, and with `-Json` stdout is one JSON object
per line and nothing else —
`{"step":"…","status":"start|ok|skip|log|fail","detail":"…"}`, for the steps
`platform`, `git-bash`, `node`, `rcedit`, `fetch`, `install` (its output arrives as `log`
lines) and `done` (an uninstall reports `uninstall` and `done`). The last line is
either `done`/`ok` carrying the contents of `install.json` (plus `gitBash`) or a `fail` line with `exitCode`; an unexpected error is a `fail` line whose step is
`unexpected`. Exit status:
`0` done; `1` unexpected failure; `2` unsupported platform or arguments; `3` a
download or its checksum failed; `4` the release's installer failed; `5` an
uninstall was refused because sessions are still running; `6` pairing failed —
the code was invalid, expired or rate-limited, or the primary refused it, with
the reason in the `fail` line's `detail` (issue #3854). `mullion-install.sh
--json` (above) has the same stream and the same table.

**Registering the agent on the primary.** Generate a one-time pairing code
(Settings → Hosts → Add host, or an automation token that mints one), give the
installer the primary's `-PrimaryUrl` and pipe the code in with
`-PairingCodeFromStdin` (it reads the first line of stdin itself and passes it
on through the installer's stdin, never in an argument); it redeems the code once into
`agent-identity.json` and the agent registers itself each time it starts
([docs/multi-host.md](../docs/multi-host.md)). An agent that is not paired
has no credential and does not boot: the primary reaches an agent only over the
channel the agent opens, so there is no static agent token to register by hand
(issue #3618).

**Reaching the agent.** The agent listens on `127.0.0.1` by default, so the
primary cannot dial it from another machine as it is. To let it connect, bind a
LAN address (`-BindHost`, and `-Port` if not 3000, 1 to 65535; they are
written to the `.env` as `HOST` and `PORT`, and replace those lines in an
existing `.env` when you re-run) and give the primary a URL for that address with
`-AdvertiseUrl`. The installer warns when `-AdvertiseUrl` is set without
`-BindHost`. The first time the agent listens on a non-loopback
address, Windows shows a **Windows Defender Firewall prompt** for the agent's
program, `<install root>\runtime\mullion-agent.exe`, named "Mullion agent" (it
says "Node.js JavaScript Runtime" if rcedit was not available); it has to be
allowed for the network type you are on. That is a click for you
to make — the installer, which runs without administrator rights, cannot add
the rule itself.

**Install with Git Bash instead** (what the bootstrap runs underneath; use it
if you already have Node 26 and Git for Windows and prefer a shell):

```bash
curl -fsSL -o mullion-install.sh \
  https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.sh
MULLION_AGENT_PROJECTS_ROOTS="C:/Users/me/code" \
MULLION_AGENT_PRIMARY_URL="https://mullion.example.com" \
MULLION_AGENT_PAIRING_CODE_STDIN=1 \
  sh mullion-install.sh --role agent ~/AppData/Local/Mullion <<'MULLION_PAIRING_CODE'
<one-time pairing code from Settings → Hosts → Add host>
MULLION_PAIRING_CODE
```

The variables are the same as for any agent ([Automating agent
deploys](#automating-agent-deploys-issue-245--roadmap-71--77)); leave them off
and edit `<install root>/.env` by hand instead. Re-running the installer
re-registers the task and moves `current` to the newest release.

**What you get**, under the install root you gave:

- the usual layout — `releases/<version>/`, `data/`, the `.env` — where
  `current` is a **directory junction** (a real symlink needs Developer Mode
  or administrator rights; Git Bash's `ln -s` would silently make a copy);
- `logs/mullion.log`, rotated at 10 MiB to `mullion.log.1`: a scheduled task
  has no console, so this is where the server's output goes;
- `install.json`, which says which role, version, task (`taskName`, and
  `service` as on every platform), `.env` and log this is, and how to run
  `mullion-host` (`hostCli`) — for a program (a tray app, a script) that needs
  to find the install without knowing the layout. It points at the `.env`; it
  carries none of it. macOS and Linux installs get the same file (issue
  #2194; see "Machine-level commands (`mullion-host`)");
- a `mullion` launcher script in `~/bin`, which Git Bash's login shell puts on
  `PATH` — so a session finds it (`~/.local/bin`, where the other platforms
  link the CLI, is not on Git Bash's `PATH`);
- a **per-user scheduled task**, `Mullion-agent`, that runs at logon;
- `runtime\mullion-agent.exe`, the program that task runs: a copy of the Node
  in use, made by `register-task.ps1` and marked as a Windows (GUI) program, so
  Task Scheduler opens **no console window** (running `node.exe` itself shows
  one, and closing it stops the agent). With rcedit present its file
  description, product name and icon say Mullion, which is what the Firewall
  prompt and Task Manager show. `mullion-agent.exe.json` beside it records the
  Node it came from; the copy is rebuilt when that Node changes, and left as it
  is (with a note) while a session started by the previous agent still holds it.
  If a copy cannot be made the task runs the plain `node.exe`, and `-NoBrand`
  on `register-task.ps1` asks for that. The copy is **not signed** (editing it
  voids `node.exe`'s Authenticode signature), so a machine whose policy only
  allows signed programs (AppLocker or WDAC publisher rules, some EDR) will
  block it at run time with no automatic fallback: re-register with `-NoBrand`,
  which is remembered in `runtime\no-brand` (updates re-run the registration
  without the flag; delete that file to brand again, and note that `-Uninstall`
  keeps it with the rest of `runtime`, so a reinstall into the same root stays plain). Sessions still find `node`, `npm` and
  `npx` from the original Node's folder;
- an entry in **Settings → Apps → Installed apps** ("Mullion agent"), whose
  uninstall runs the bootstrap's `-Uninstall` from a copy of the script kept in
  the install root (`mullion-install.ps1`). A script that was piped into
  `iex` has nothing to keep a copy of, so it gets no entry; save it, or run it as
  a script block as in the command above.

**Why a scheduled task and not a Windows service.** The agent CLIs, their
logins, your git credentials and Git Bash are all per user, so the agent has
to run as you, in your session — a service under another account would have
to recreate all of that, needs administrator rights and a service wrapper,
and has no desktop for `claude login` or a headed browser. Running as you also
keeps the named pipes' access list (you and SYSTEM) correct as it is. The
trade-off is that the agent starts **when you log on**, not at boot; a headless
machine would want a service, which is a separate issue
([#2162](https://github.com/s3ntin3l8/mullion-session-manager/issues/2162)).

The task runs `scripts/windows-launcher.mjs`, which does what a systemd unit's
`EnvironmentFile=` and `Restart=on-failure` do: it reads the `.env` on every
start, runs the server from `current`, and restarts it two seconds after it
fails (backing off to thirty while it keeps failing).

**Operating it** (from PowerShell, or Git Bash with `//` before each switch):

```powershell
schtasks /Query /TN Mullion-agent /FO LIST     # is it registered, running?
Get-Content -Wait "$env:LOCALAPPDATA\Mullion\logs\mullion.log"
Stop-ScheduledTask Mullion-agent               # stop the agent …
Start-ScheduledTask Mullion-agent              # … and start it again
```

Stopping the task ends the launcher and the server **abruptly** (there is no
graceful shutdown on Windows), but not the sessions: each runs in a detached
pty-host master, which keeps going and is reattached when the agent is back.
Editing the `.env` takes effect on the next start. **Logging off** ends your
processes, sessions included — as it does for anything you start.

**Remove it:**

```powershell
powershell -ExecutionPolicy Bypass -File mullion-install.ps1 -Uninstall      # add -Purge to remove everything
```

This removes the scheduled task (only if it runs something from the install
root you gave: a task of another install, which the name alone would match, is
left alone), the `mullion` launcher, the `current`
junction (as a link: it never follows it) and the releases and logs. It
**keeps `data\`, the `.env` and `runtime\`** — your sessions' data, your
settings and the downloaded Node/Git — unless you add `-Purge`. It refuses
while a session is still running from the install root (sessions survive a
stop by design, and each holds files of its release open); end them from
Mullion, or add `-Force` to end them. To do it by hand: remove the task with
`register-task.ps1 -TaskName Mullion-agent -Remove` (in
`current/deploy/windows/`) and delete the install root.

**Updating** works as it does elsewhere: the primary's "Update now" for this
host (or `POST /internal/updates/apply`) runs `scripts/self-update.sh`, which
downloads the release, verifies its checksum, installs it into
`releases/<version>`, checks that the native modules load, moves `current` to
it and restarts the agent. On Windows:

- the updater runs in **Git Bash**, started detached, so it outlives the task
  it restarts; its output is `logs/update-<version>.log`, and the phase is in
  `.update-status.json`, with `startedAt` (Unix seconds, the start of the run).
  While a phase runs, the update status the API answers also has
  `elapsedSeconds`, worked out on this host, which Settings shows beside the
  step ("Installing… 3 min"). `npm ci` may take 30 minutes and the Chromium
  install 10;
- the restart **re-registers the task** (`register-task.ps1 -Start`, the new
  release's copy), which stops the old run, replaces the definition and starts
  it on the new `current`. It only restarts a task that is registered: an
  agent you run by hand is updated, and the update then says there is nothing
  to restart, rather than starting a second agent on the same port;
- **sessions keep running**, as on a plain restart: each is in a detached
  pty-host master that stays in the release it was started in. An old release
  that a running process still uses is **not pruned** (so more than the usual
  three can stay while old sessions live), and one that cannot be fully deleted
  is left for the next update;
- `current` is briefly absent between removing the old junction and moving the
  new one in, because Windows has no atomic replace; the running server uses
  its own release's files and does not notice.

A release that predates the Windows install (no `scripts/windows-launcher.mjs`)
is refused before `current` moves, so an update can never leave a task that
cannot start.

**Not yet:** a Windows primary, and running before logon
([#2162](https://github.com/s3ntin3l8/mullion-session-manager/issues/2162)).

## Automating agent deploys (issue #245 / roadmap 7.1 + 7.7)

An **agent** host (see [`docs/multi-host.md`](../docs/multi-host.md)) is the
identical build, just installed with `--role agent` instead of the default
`primary`:

```sh
git clone https://github.com/s3ntin3l8/mullion-session-manager.git
cd mullion-session-manager
./deploy/install.sh --role agent ~/opt/mullion
systemctl --user status mullion-agent.service
```

This installs `mullion-agent.service` (not `mullion.service`) and writes an
agent-shaped `.env` — no `DATABASE_URL`/`DB_ENCRYPTION_KEY`/`FRONTEND_DIST`
(an agent is DB-less and serves no frontend). What makes this genuinely
zero-touch for a fleet is that the credential variables below are read from
`install.sh`'s own environment if already exported — an Ansible task (or any
other config-management run) that sets them before invoking `install.sh`
never needs to hand-edit the resulting `.env` at all.

**Env contract** — set these on the agent before running `install.sh`
(exported into its environment, or templated directly into `.env` if you'd
rather manage the whole file yourself and skip `install.sh`'s generation
step by pre-creating it):

| Variable                           | Required?                         | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MULLION_AGENT_PROJECTS_ROOTS`     | recommended (warn-only)           | comma-separated dirs on this host to scan for project discovery — written to `.env`'s `PROJECTS_ROOTS`. Not fail-closed like the credential paths below: an agent boots fine with this empty, it just has nothing to discover — `install.sh` prints a warning, doesn't refuse to install                                                                                                                                                                                                                                                                                              |
| `MULLION_AGENT_PRIMARY_URL`        | yes, for pairing                  | the primary's base URL — written to `.env`'s `MULLION_PRIMARY_URL`. Use `https://` outside a trusted network: the outbound channel carries the machine credential, and the agent warns at startup on a non-loopback `http://`                                                                                                                                                                                                                                                                                                                                                         |
| `MULLION_AGENT_PAIRING_CODE`       | recommended for a single new host | one-time 64-hex pairing code from `POST /api/host-pairings` (or Settings → Hosts & SSH bridges → Add host → _Generate pairing code_). `install.sh` redeems it once into `$SESSIONS_DIR/agent-identity.json` (`0600`); the code is never written to `.env`. A rerun never redeems it for an already-paired host: when a valid identity exists the code is **ignored** (see `MULLION_AGENT_PAIRING_FORCE`). Prefer `MULLION_AGENT_PAIRING_CODE_STDIN=1` to keep it out of the environment                                                                                               |
| `MULLION_AGENT_PAIRING_CODE_STDIN` | optional (`1`)                    | reads the first line of stdin and pipes it straight to the redeem step, so the code never appears in an environment block, in `.env` or in a process argument. The flag is read like `MULLION_AGENT_PAIRING_FORCE` below: trimmed and case-insensitive, `1`, `true`, `yes` and `on` all enable it — a YAML boolean templated by Ansible/Jinja arrives as `True`, not `true`, and an unrecognised value is treated as off but warns                                                                                                                                                    |
| `MULLION_AGENT_PAIRING_FORCE`      | optional (`1`)                    | re-pairs on purpose: `install.sh` redeems a supplied pairing code **even when** `$SESSIONS_DIR/agent-identity.json` already holds a valid identity, replacing it (issue #3498). Off by default, so a rerun of the role below cannot spend the code or swap the agent's host row. The value is case-insensitive and trimmed, and `1`, `true`, `yes` and `on` all enable it — a YAML boolean templated by Ansible/Jinja arrives as `True`, not `true`. `0`, `false`, `no` and `off` are recognised as off; any other value is treated as off too, but warns instead of failing silently |
| `MULLION_AGENT_ENROLLMENT_TOKEN`   | **removed** (issue #3577)         | no longer read, never written to `.env`. Still accepted (like `MULLION_AGENT_ENROLLMENT_TOKEN_STDIN`) so an old Ansible variable does not break a converge: the install exits 0 and prints one notice that it is ignored. Use a pairing code                                                                                                                                                                                                                                                                                                                                          |
| `MULLION_AGENT_ADVERTISE_URL`      | optional                          | this agent's own reachable base URL, only for a primary that must dial it. Not needed (and not written) for an outbound-capable agent: it dials the primary and needs no inbound port; see docs/multi-host.md's "Outbound-only agents"                                                                                                                                                                                                                                                                                                                                                |
| `MULLION_AGENT_HOST`               | optional                          | the address the agent listens on — written to `.env`'s `HOST`. Unset keeps the server default (`127.0.0.1`), which the primary cannot reach from another machine                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `MULLION_AGENT_PORT`               | optional                          | the port the agent listens on — written to `.env`'s `PORT`. Unset keeps the server default (3000)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `MULLION_AGENT_NAME`               | optional                          | human label in the primary's Hosts list; defaults to hostname                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

`src/app.ts` refuses to boot an agent without `MULLION_PRIMARY_URL` and a
paired `$SESSIONS_DIR/agent-identity.json` — an
incomplete `.env` fails loudly on first start, not silently. If you template
`.env` yourself instead of letting `install.sh` generate it, also set
`SESSIONS_DIR` to an absolute path outside `current` (e.g.
`~/opt/mullion/data/sessions`, which `install.sh` writes) so
`agent-identity.json` survives release upgrades.

**Example Ansible role** (recommended for a single new host: one-time pairing
code via stdin — no bootstrap secret in `.env`; for a fleet, mint one code per
host with a loop from `POST /api/host-pairings` or a host-pairing automation
token):

```yaml
# roles/mullion_agent/tasks/main.yml
- name: Allow this user's systemd --user instance to outlive our SSH session
  # Without this, systemd tears down the user manager instance (and
  # everything running under it, including mullion-agent.service) as soon
  # as Ansible's SSH connection to this host closes at the end of the play
  # — and it also won't come back on the next reboot. This is the same
  # requirement any `systemd --user` deploy has (see "Host prerequisites"
  # above); it's just newly load-bearing here because this is the first
  # fully non-interactive, disconnect-immediately deploy path in this repo
  # (independent review, deploy PR #529).
  become: true
  ansible.builtin.command:
    cmd: "loginctl enable-linger {{ ansible_user }}"
  changed_when: true

- name: Clone Mullion
  ansible.builtin.git:
    repo: https://github.com/s3ntin3l8/mullion-session-manager.git
    dest: /home/{{ ansible_user }}/mullion-src
    version: main

- name: Install as a self-registering agent
  # No `creates:` guard: install.sh reuses an already-downloaded release,
  # leaves an existing .env untouched, always re-installs/re-enables the
  # systemd unit, and — since issue #3498 — leaves an already-paired
  # agent's identity alone (a supplied pairing code is IGNORED when
  # $SESSIONS_DIR/agent-identity.json already holds a valid identity, so a
  # reconverge cannot spend the one-time code or swap this host's identity
  # for a new one). Gating the whole task on .env alone would skip the
  # systemd-unit step entirely on a re-run after a prior attempt died
  # between writing .env and installing the unit (Hermes review, deploy PR
  # #529). install.sh also already runs
  # `systemctl --user enable --now` itself — no separate task needed for
  # that. There's deliberately no version pinning here either: install.sh
  # always installs whatever GitHub currently reports as "latest," so a
  # periodic/reconverge run of this role DOES pick up new releases (an
  # agent has no in-app "Update now" button of its own — it has no
  # frontend to render one in — but as of issue #647/roadmap 7.8 it does
  # have its own self-update surface, triggered from the primary's
  # Settings → Hosts row; see "Updating an agent" below). It is NOT a
  # general config-drift fixer, though: install.sh
  # leaves an existing .env completely untouched (see above), so changing
  # mullion_primary_url/MULLION_AGENT_PROJECTS_ROOTS in your role vars and
  # re-running this play silently does nothing. To actually change this
  # agent's config, remove its existing .env first (or have this role
  # template .env directly, in which case skip install.sh's own .env
  # generation by pre-creating the file). The enrolled credential lives in
  # $SESSIONS_DIR/agent-identity.json, not in .env: re-pair with
  # MULLION_AGENT_PAIRING_FORCE=1 (below) when it must be replaced.
  ansible.builtin.command:
    cmd: ./deploy/install.sh --role agent /home/{{ ansible_user }}/opt/mullion
    chdir: /home/{{ ansible_user }}/mullion-src
  environment:
    # PATH must resolve `node`/`npm` non-interactively — Ansible's
    # ansible.builtin.command execs install.sh directly, with no login
    # shell in between, so a purely nvm-managed Node (nvm.sh is sourced
    # only by interactive/login shells) won't be on PATH here even though
    # it would be if you ran install.sh by hand over SSH. Point this at
    # wherever `node`/`npm` actually resolve non-interactively on your
    # image — a system package (recommended for an automated fleet) or the
    # specific nvm-managed version's bin dir.
    PATH: "/usr/bin:/usr/local/bin:{{ ansible_env.PATH }}"
    MULLION_AGENT_PROJECTS_ROOTS: "/home/{{ ansible_user }}/projects"
    MULLION_AGENT_PRIMARY_URL: "{{ mullion_primary_url }}"
    MULLION_AGENT_PAIRING_CODE_STDIN: "1"
    # For a fleet, mint one pairing code per host (POST /api/host-pairings,
    # or a host-pairing automation token) and pass it the same way; the
    # removed MULLION_AGENT_ENROLLMENT_TOKEN no longer enrolls anything.
    #
    # MULLION_AGENT_PAIRING_FORCE: "1" re-pairs on purpose — it makes
    # install.sh redeem the code even when this host is already paired,
    # replacing its identity (issue #3498). Leave it unset for the normal
    # role: a reconverge then ignores the code instead of spending it.
    # The value is case-insensitive: a YAML boolean
    # (mullion_pairing_force: true) reaches the shell as "True" and
    # enables the flag just like "1" does. The same holds for
    # MULLION_AGENT_PAIRING_CODE_STDIN above.
    #
    # No MULLION_AGENT_ADVERTISE_URL, MULLION_AGENT_HOST or MULLION_AGENT_PORT
    # needed: the agent dials the primary, so no inbound port or URL. Set them
    # only for a primary that must reach the agent (existing inputs still work).
  stdin: "{{ mullion_pairing_code }}"
  no_log: true # this task carries a real secret
```

**Automation-token Ansible role (recommended for fleets without a shared enrollment secret, issue #3440):**
Create a scoped automation token (`mat_...`) in Settings → Hosts → Advanced → _Automation tokens_ (or `POST /api/automation-tokens`), store it in `ansible-vault` as `mullion_automation_token`, and mint a one-off pairing code from the controller (`delegate_to: localhost`) before running `install.sh` on the target host:

```yaml
# roles/mullion_agent/tasks/main.yml (automation token -> one-off pairing code)
- name: Mint a one-off pairing code on the primary (controller-side)
  delegate_to: localhost
  become: false
  ansible.builtin.uri:
    url: "{{ mullion_primary_api_url }}/api/host-pairings"
    method: POST
    headers:
      Authorization: "Bearer {{ mullion_automation_token }}"
    body_format: json
    # Omit hostId to enroll a new host (requires `enroll` scope);
    # pass hostId: "{{ mullion_host_id }}" to re-pair a rebuilt host (requires `repair` scope).
    body: "{{ ({'label': inventory_hostname} | combine({'hostId': mullion_host_id} if mullion_host_id is defined else {})) }}"
    status_code: 200
  register: minted_pairing
  no_log: true

- name: Install and pair the agent with the minted one-time code
  ansible.builtin.command:
    cmd: ./deploy/install.sh --role agent /home/{{ ansible_user }}/opt/mullion
    chdir: /home/{{ ansible_user }}/mullion-src
  environment:
    PATH: "/usr/bin:/usr/local/bin:{{ ansible_env.PATH }}"
    MULLION_AGENT_PROJECTS_ROOTS: "/home/{{ ansible_user }}/projects"
    MULLION_AGENT_PRIMARY_URL: "{{ mullion_primary_url }}"
    MULLION_AGENT_PAIRING_CODE_STDIN: "1"
    # When rebuilding / re-pairing an existing host (with hostId above), also set:
    # MULLION_AGENT_PAIRING_FORCE: "1"
  stdin: "{{ minted_pairing.json.code }}"
  no_log: true
```

Note that `mullion_primary_api_url` must reach the primary directly (or via a dedicated non-SSO agent hostname), not through a browser-SSO gateway (`forwardAuth`), which would redirect the controller's `POST /api/host-pairings` call instead of passing the `Authorization: Bearer mat_...` header.

### Reruns, upgrades and changing credentials (issue #2452)

The role above is safe to run on every converge. What a rerun does and does
not touch:

| Thing                                         | On a rerun / upgrade                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.env`                                        | Never rewritten. Only `HOST`/`PORT` (when `MULLION_AGENT_HOST`/`PORT` are passed) are filled in; its mode is tightened to `600`. Changed `MULLION_AGENT_*` role variables are ignored once it exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `$SESSIONS_DIR/agent-identity.json`           | Written only when `MULLION_AGENT_PAIRING_CODE` / `MULLION_AGENT_PAIRING_CODE_STDIN=1` is supplied **and** the host is not paired yet: a valid identity that already exists makes `install.sh` ignore the supplied code and leave the file byte- and mtime-identical (issue #3498 — a pairing code is one-time, so a rerun must neither spend it nor replace the identity). Set `MULLION_AGENT_PAIRING_FORCE=1` to redeem it anyway (the value is case-insensitive — `1`, `true`, `yes` and `on` all force it, and an unrecognised value warns instead of silently ignoring the re-pair). A malformed file counts as no identity, so it is replaced. When `SESSIONS_DIR` is an absolute path outside `current` (such as `{{ mullion_home }}/data/sessions`, which `install.sh`'s generated `.env` uses), the enrolled host id and machine credential survive reruns, release upgrades and daemon restarts, so the primary keeps one host row; a relative `SESSIONS_DIR` lives inside the release directory and is orphaned on upgrade. |
| Release, `current` symlink, unit/plist/task   | Replaced/refreshed (this is the upgrade).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Secrets in process arguments and install logs | None: every credential travels in the environment, in the `.env` (mode `600`) or through the installer's stdin pipe (the pairing code), never in a command line, and `install.sh` does not print them. Keep `no_log: true` on the task.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Once an agent has enrolled it authenticates with its **machine credential**,
which it rotates on every renewal. So a changed role variable does not move an
enrolled agent, and is not a way to take over another host: the primary matches
a rerun by host id, never by advertised URL. A **per-host** token was
different: it never expires and is never cleared, so a leaked one could still
claim the host it belonged to. Since issue #3439 a host that holds a live
machine identity refuses such a claim: the registration is answered with the
same `401` as an unknown token, the row is left exactly as it was, and the
primary logs one warning per host. Replace an agent with a **re-pair** (a
host-bound pairing code), not with a token. The agent-side enrollment-token
bootstrap is gone (issue #3577): a pairing code redeemed into
`agent-identity.json` is the only way an agent gets an identity.

A **pairing code** is one-time, so a rerun must not redeem it a second time:
`install.sh` ignores a supplied code when `$SESSIONS_DIR/agent-identity.json`
already holds a valid identity (issue #3498), prints one line saying so, and
leaves the file untouched. Re-pairing on purpose — bringing a revoked agent
back — needs `MULLION_AGENT_PAIRING_FORCE=1`.

To change something on purpose, from Ansible:

| Goal                                                 | Do this                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change `.env` settings (primary URL, roots, name)    | Delete `{{ mullion_home }}/.env` in a task before `install.sh` (or template the whole file). Leave `agent-identity.json` alone to keep the same host row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Cut off a lost or compromised agent                  | `POST /api/hosts/:id/revoke` on the primary. Final: the agent gets `401`, does not fall back to any other credential, and cannot re-claim that row without re-pairing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Bring a revoked agent back                           | Settings → Hosts → row menu → _Re-pair_ (or `POST /api/host-pairings` with `{"hostId": "<id>"}`), then run the agent-side redeem with the code (e.g. `install.sh` with `MULLION_AGENT_PAIRING_CODE_STDIN=1` **and `MULLION_AGENT_PAIRING_FORCE=1`** — the force flag is required, because a host that still holds an identity ignores the supplied code (issue #3498)). The redeem overwrites `$SESSIONS_DIR/agent-identity.json` and restarts an active unit, so no manual restart is needed. Redeeming a host-bound code keeps the same host row and disconnects any displaced agent immediately (no grace period). The legacy per-host-token enrollment path is gone (issue #3577), so there is no token to rotate into the `.env`. |
| Re-register an agent that lost `agent-identity.json` | Pair the host again with a one-time pairing code (Settings → Hosts → **Add host** → _Generate pairing code_, or mint one from an automation token; use a host-bound code via _Re-pair_ / `{"hostId": "<id>"}` to keep the existing row, or an unbound code and remove the old offline row with _Delete host_). Fleet-secret enrollment (`MULLION_ENROLLMENT_SECRET`) and `MULLION_ALLOW_LEGACY_HOSTS` have been removed (issue #3535).                                                                                                                                                                                                                                                                                                 |

A per-host token claims no row (issue #3617): replacing an agent always needs
the re-pair above.

There is deliberately no operator "rotate machine credential" endpoint:
renewal rotates it already (the previous credential stays valid for 24 h so a
lost response cannot lock the agent out), and revoke is the response to a
suspected leak. Never put the machine credential or `agent-identity.json` in
inventory, a playbook or a log; the file is owner-only (`0600`) and written by
the agent alone.

The revoked-agent recipe as Ansible tasks (run the "Install as a
self-registering agent" task above with a NEW host-bound pairing code and
`MULLION_AGENT_PAIRING_FORCE=1`; the code arrives through
`MULLION_AGENT_PAIRING_CODE_STDIN`):

```yaml
- name: Forget the revoked machine identity and the stale .env
  ansible.builtin.file:
    path: "{{ item }}"
    state: absent
  loop:
    # install.sh writes SESSIONS_DIR={{ mullion_home }}/data/sessions;
    # substitute your configured absolute SESSIONS_DIR if different.
    - "{{ mullion_home }}/data/sessions/agent-identity.json"
    - "{{ mullion_home }}/.env"
# Then run the "Install as a self-registering agent" task above with the NEW
# pairing code. It writes a fresh .env and restarts the unit it finds running.
```

This recipe forgets the identity first, so the run enrolls from scratch. A
re-pair without deleting it works too, as long as it sets
`MULLION_AGENT_PAIRING_FORCE=1`: `install.sh` ignores a supplied code for an
already-paired host (issue #3498).

To keep the code out of the task's `environment:` entirely, pipe it in on
stdin instead: set `MULLION_AGENT_PAIRING_CODE_STDIN=1` and give the task
`stdin: "{{ mullion_pairing_code }}"` (with `stdin_add_newline: true`).
`install.sh` reads the first line, never a command-line argument.

`mullion_primary_url` and `mullion_pairing_code` are ordinary role/group
variables — keep the code in your vault (`ansible-vault`), not committed
alongside the playbook. Fleet-secret self-registration
(`MULLION_ENROLLMENT_SECRET`, `MULLION_ENROLLMENT_AUTO_APPROVE_CIDRS`,
`MULLION_ALLOW_LEGACY_HOSTS`) has been removed (issue #3535):
`POST /api/internal/register` answers **401** for a fleet secret and creates no
host row. A one-time pairing code per agent is the enrollment path (from
Settings → Hosts → **Add host** or an automation token; automation tokens with
`requireApproval` leave new hosts in **Awaiting approval** until an operator
approves them).

**Updating an agent:** as of issue #647 / roadmap 7.8, an agent has its own
self-update surface — see "Layout and updates" above and
[`docs/multi-host.md`](../docs/multi-host.md)'s "Agent updates" section.
Only a host still running a pre-#647 build needs the manual re-run described
there.

### Persistent `SESSIONS_DIR` for container and image-based agents

An agent keeps its machine identity in `agent-identity.json` under
`SESSIONS_DIR`. If that directory does not survive a restart (an ephemeral
container, a re-imaged VM), the agent has no identity at boot and cannot
re-enroll with a fleet secret (fleet-secret enrollment is removed, so any such
registration is **refused** with 401). Put `SESSIONS_DIR` on
persistent storage (a mounted volume). Symptom: Settings → Hosts fills with
offline rows for the same machine, the newer ones marked "Possible duplicate
of …", and the agent log says "no stored identity found at the state path" on
every start. Cleanup: use _Remove stale host_ on the offline rows (nothing is
merged or removed automatically). See
[`docs/multi-host.md`](../docs/multi-host.md#machine-identity-and-machine-credentials).

## Upgrading: hosts that need re-pair

A host joins the fleet one way: pairing gives it a machine identity, and the
agent uses it to open its outbound channel to the primary. The primary stores
no address and no static token for a host (issue #3619). Upgrading keeps every
host row; a row with no machine identity (an old manual-token or legacy-agent
row) cannot connect and shows **needs re-pair** in Settings → Hosts, and the
primary logs once at startup how many such hosts there are. Use **Re-pair** in
the host row menu and redeem the host-bound code on the agent (`install.sh`
with `MULLION_AGENT_PAIRING_CODE_STDIN=1`). See
[`docs/multi-host.md`](../docs/multi-host.md#upgrading-hosts-that-need-re-pair).

## Machine-level commands (`mullion-host`)

`mullion-host` (issue #2194) is the command a program on the machine itself
(the desktop tray, a script) runs to see and act on the local install. It
needs no session: it is not the `mullion` CLI, which talks to a running
server on behalf of a hosted session. It finds the install from its own
location (`<home>/releases/<v>/dist/cli/host.mjs`), or from `--home DIR`.
`install.json` names the exact command as `hostCli`, an argv array: the
install's own node, then `<home>/current/dist/cli/host.mjs`.

| Command                                                                                                                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mullion-host status [--json]`                                                                                          | Reports the install: role, version, service, whether it runs (`GET /ready` on the configured `HOST`/`PORT`, loopback for a wildcard), sessions, pairing, the agent's channel, the dashboard URL and any available update. Exits 0 even when nothing is running: state is data, not an error.                                                                                                                                                                                                                                                                                                                                                                                               |
| `mullion-host pair <primary-url> [--name N] [--advertise-url URL] [--force] [--no-restart] [--json]`                    | Pairs this agent with the primary at `<primary-url>`: an http(s) base URL with no credentials, query or fragment (a path prefix is kept, as `install.sh`'s `MULLION_AGENT_PRIMARY_URL` allows). It reads the code from the **first line of stdin** only, and refuses a code given as an argument without echoing it. It redeems the code (reusing `pairing-request.json`, so a retry converges on the same host), points `MULLION_PRIMARY_URL` in the `.env` at the primary if it named another one, then restarts the service. An already-paired agent is refused unless `--force` is given.                                                                                              |
| `mullion-host update [--json]`                                                                                          | Starts updating to `status`'s `update.targetVersion`. It uses the same self-update path, lock and phases as the dashboard's **Update**. An agent follows its primary's version; a primary follows GitHub's latest release. It refuses when there is no target, or the target is the installed version.                                                                                                                                                                                                                                                                                                                                                                                     |
| `mullion-host agent configure [--primary-url URL] [--name N] [--projects-roots DIRS] [--force] [--no-restart] [--json]` | Agent only. The one writer of the agent's connection settings (`MULLION_PRIMARY_URL`, `MULLION_AGENT_NAME`, `PROJECTS_ROOTS`): it validates every value first, writes only what changed in one atomic replace of the `.env` (every other line kept), then restarts the service the way `pair` does. With no option, or nothing changed, it only prints the effective values. `--projects-roots` takes the `.env`'s comma-separated list (repeatable; `""` clears it, as `--name ""` does). Changing the primary URL of a paired agent is refused (exit 15) unless `--force`: the identity belongs to the old primary, so pair with the new one instead.                                    |
| `mullion-host wrapper refresh [--json]`                                                                                 | macOS only (exit 2 elsewhere). An old-layout install is moved with `macos-app-wrapper.sh migrate` and the job reloaded (`bootout`, `bootstrap`), reporting `rebuilt: true`. Otherwise it runs `scripts/macos-app-wrapper.sh build` for the install's own node (a no-op for an intact bundle with the shipped launcher's cdhash, whatever node), then restarts the job (`launchctl kickstart -k`), even when nothing was rebuilt, so a bundle rebuilt out of band is picked up too. `rebuilt: true` means a new launcher was installed: grant "Mullion Server" Full Disk Access again. Refused (exit 16) unless the job runs the wrapper (`state` `active`); re-run the installer for that. |

`deploy/install.sh`'s pairing step runs `mullion-host pair … --force
--no-restart`. It decides "already paired" itself, with
`MULLION_AGENT_PAIRING_FORCE`, and starts the service later. A failed pair
still ends the installer with exit 6 behind
`error: pairing failed: <reason>`, where `<reason>` is `mullion-host`'s own
last stderr line (issue #3854).

**`MULLION_AGENT_PRIMARY_URL` is stricter than before.** Through
`mullion-host pair`, a URL with a query string (`?…`) or a fragment (`#…`) is
refused (exit 6 from `install.sh`), as is one carrying credentials
(`user:pass@`). A path prefix and a trailing `/` are still fine.

**Forks: set `MULLION_UPDATE_REPO` on agents too.** An agent updates to its
primary's version, but it looks that release up in its **own**
`MULLION_UPDATE_REPO`, from its own `.env`. On an install that publishes
releases from a fork, set the same `MULLION_UPDATE_REPO` on every agent, or
`mullion-host update` resolves the version in the upstream repository.

**`status --json`** prints one object:

```json
{
  "schemaVersion": 1,
  "installed": true,
  "role": "agent",
  "version": "1.2.3",
  "home": "/Users/me/opt/mullion",
  "service": "com.mullion.agent",
  "running": true,
  "sessions": { "alive": 2, "tracked": 3 },
  "paired": true,
  "channel": {
    "state": "ready",
    "primaryOrigin": "https://mullion.example.com",
    "connectedAt": 1767225600000,
    "lastError": null,
    "updatedAt": 1767225600000
  },
  "dashboardUrl": "https://mullion.example.com",
  "update": { "available": true, "targetVersion": "1.3.0" },
  "updatePhase": "done",
  "macosAppWrapper": null,
  "updateStatus": { "phase": "done", "updatedAt": 1767225600, "stale": false },
  "macosFullDiskAccess": null,
  "macosKeepAwake": null
}
```

- `sessions` is null unless `/ready` answered 200.
- `paired` means the identity file is present and well-formed. It is always
  `false` on a primary, and its content is never printed.
- `channel` (agent only) comes from `agent-status.json`, which the daemon
  writes next to its identity in `SESSIONS_DIR`. It holds the channel state,
  the primary's origin and the primary's version, never a credential. It is
  null when the service is not running, because a stopped daemon leaves its
  last state behind. `channel.state` is one of `idle`, `connecting`, `ready`,
  `backoff`, `rejected` or `superseded`.
- `dashboardUrl` is, on an agent, the public URL its primary reports (the Dashboard URL setting), else the primary's origin.
  On a primary, `status` asks its own running server for the same value
  (`GET /api/server-info` on the configured `HOST`/`PORT`, loopback for a
  wildcard, with a one-minute session cookie when in-app auth is on and that
  address is loopback), falling back to `MULLION_PUBLIC_URL` in the env
  file, then `http://localhost:<PORT>`. So with in-app auth on and a non-loopback
  `HOST`, `status` does not see the Dashboard URL setting, and the env file's
  address can be out of date.
- `update` is null when no target is known. On an agent, the target is the
  primary's version from its handshake; a primary from before #2194 does not
  send one. On a primary, the latest release is cached in
  `data/update-check.json` for an hour (a failure for five minutes), and
  `status` never waits more than about 2 s for GitHub.
- `updatePhase` is the phase in `.update-status.json` (`idle` when no update
  has run).
- `macosAppWrapper` (macOS only; null elsewhere, when the install opted out,
  or when the check cannot answer) is `scripts/macos-app-wrapper.sh check
--json`'s object, run for the install's own node, plus the bundle's `path`:
  `{"path": "/Users/me/opt/mullion/Mullion Server.app", "exists": true,
"signatureValid": true, "plistPointsAtWrapper": true, "state": "active",
"nodeSource": "/opt/homebrew/bin/node", "currentNode":
"/opt/homebrew/bin/node", "stale": true, "oldLayout": false}`. `state` is
  `active` or `fallback` (the job runs node directly); a `fallback` the
  installer recorded also carries a `reason` string saying why. `nodeSource` is the node the launcher will
  start (the plist's `MULLION_REAL_NODE`, or the launcher's fallback); `stale: true`
  means the installed launcher is outdated, its cdhash not the one in
  `deploy/macos/launcher.cdhash`: run `wrapper refresh`, then grant Full
  Disk Access again. So do `exists: false` or `signatureValid: false` on an
  `active` wrapper. `oldLayout: true` is an intact bundle from before the
  launcher (`exists` is false for it): `wrapper refresh` migrates it.
- `updateStatus` is that same file with its age: `phase`, `updatedAt` (Unix
  **seconds**, as `self-update.sh` writes it, or null when the file has none)
  and `stale`. It is null when the file is missing, unreadable or has no
  `phase`. `stale` is true when an in-flight phase (`downloading`,
  `installing`, `verifying`, `restarting`) has not been rewritten for 60
  minutes (`STALE_STATUS_SECONDS`, the same check the update routes use), or
  carries no usable `updatedAt` at all: the update died mid-phase (a reboot
  or a kill), and `mullion-host update` will start a new one. A finished or
  failed phase is never stale. The human-readable output says the update looks
  interrupted. The field is additive, so `schemaVersion` stays 1.
- `macosFullDiskAccess` is `"granted"`, `"denied"`, `"unknown"` or null:
  whether the **running server** has macOS Full Disk Access. The server checks
  by opening (never reading) the system privacy database, and keeps the answer
  for 30 seconds. `status` copies it from `GET /ready`, which includes it only
  for a request made directly from the same machine (a loopback socket and
  `Host`, no proxy headers, and not forwarded by Mullion's preview proxy). It
  is null off macOS, when the server is not
  running or predates the field, and when `HOST` is a non-loopback address.
  A grant added while the server runs usually needs a restart of the job to
  show as `granted`. Additive, so `schemaVersion` stays 1. The human-readable
  output prints it as `Full Disk Access: granted | not granted | unknown`, and
  omits the line when it is null.
- `macosKeepAwake` is `"armed"`, `"idle"`, `"disabled"`, `"unavailable"` or
  null: whether the **running server** holds the machine awake with
  `caffeinate`. `armed`: `caffeinate` is running. `idle`: no live session, as
  of the server's last check (every 10 seconds). `disabled`:
  `MULLION_KEEP_AWAKE=false`. `unavailable`: `caffeinate` could not be
  started. It comes from `GET /ready` under the same direct-loopback rule as
  `macosFullDiskAccess`, and is null off macOS, when the server is not running
  or predates the field, and when `HOST` is a non-loopback address. Additive,
  so `schemaVersion` stays 1. The human-readable output has a `Keep awake:`
  line, omitted when the value is null. No value covers a closed lid:
  `caffeinate` stops idle sleep only.

**`pair --json` and `update --json`.** Every line carries `schemaVersion`.
`pair` prints one object per step, in the installers' shape
(`{"schemaVersion":1,"step":"pair|env|restart","status":"start|ok|skip|log|fail","detail":"…"}`),
and ends with `{"step":"done","status":"ok|fail","exitCode":N}`, plus
`hostId` once pairing has succeeded. `update` prints one object:
`{"status":"started","exitCode":0,"version":"1.3.0","phase":"downloading"}`,
or `{"status":"fail","exitCode":N,"error":"…"}`.

**`agent configure --json` and `wrapper refresh --json`** each print one
object. `agent configure`:
`{"schemaVersion":1,"status":"ok","exitCode":0,"changed":["MULLION_AGENT_NAME"],"restarted":true,"effective":{"primaryUrl":"https://mullion.example.com","name":"Studio Mac","projectsRoots":["~/projects"],"projectsRootsSource":"env"}}`.
`effective` is what the agent runs with once restarted; `projectsRootsSource`
is `override` when roots saved from the primary's **Settings → Hosts** win over
`PROJECTS_ROOTS` (they do unless `PROJECTS_ROOTS_LOCKED` is set). Once the host
has been connected, the roots stored on the primary count, not `--projects-roots`.
A failure is
`{"status":"fail","exitCode":N,"error":"…"}`; a failed restart (exit 9) still
carries `changed` and `effective`, because the `.env` was written. Values are
refused, not quoted, when one of the `.env`'s readers would read them
differently: a line break, `#`, a quote at either end, surrounding whitespace,
or a backslash outside Windows. No field takes a secret; one that ever does is
read from stdin, like `pair`'s code. `wrapper refresh`:
`{"schemaVersion":1,"status":"ok","exitCode":0,"path":"…/Mullion Server.app","rebuilt":true,"nodeSource":"…","restarted":true}`.

**Exit codes:**

| Code | Meaning                                                                                                                                                                            |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | OK (for `status`, also "installed but not running" and "not installed")                                                                                                            |
| 1    | Unexpected error                                                                                                                                                                   |
| 2    | Bad arguments (including a pairing code on the command line, or a bad primary URL)                                                                                                 |
| 3    | Not installed (`pair`, `update`, `agent configure`, `wrapper refresh`)                                                                                                             |
| 4    | `pair`: already paired, and `--force` was not given                                                                                                                                |
| 5    | `pair`: the code is invalid, expired or already used (HTTP 400/401)                                                                                                                |
| 6    | `pair`: rate-limited (HTTP 429); retry later                                                                                                                                       |
| 7    | `pair`: the primary is unreachable, timed out or failed (5xx)                                                                                                                      |
| 8    | `pair`: a login gateway answered (3xx); use the primary's direct address                                                                                                           |
| 9    | `pair`: paired, but the service restart failed — do not retry `pair` (the code is spent); restart the service. `agent configure` / `wrapper refresh`: done, but the restart failed |
| 10   | `pair`, `agent configure`: this install is a primary                                                                                                                               |
| 11   | `update`: no update target, or already on it                                                                                                                                       |
| 12   | `update`: an update is already in progress (the routes' 409)                                                                                                                       |
| 13   | `update`: the target release could not be resolved, or has no asset                                                                                                                |
| 14   | `update`: the update could not be started                                                                                                                                          |
| 15   | `agent configure`: a new primary URL on a paired agent without `--force`; pair with the new primary instead                                                                        |
| 16   | `wrapper refresh`: the job does not run the wrapper (opted out or fallback); re-run the installer                                                                                  |
| 17   | `wrapper refresh`: the wrapper could not be installed or verified                                                                                                                  |

**`schemaVersion` policy.** An added field does not bump it, so a reader
ignores fields it does not know. Removing or renaming a field, or changing
what one means, bumps it. The tray treats a version it does not know as
"update Mullion to use this".

## What still needs a real, live check

Milestones 1–3 were each verified end-to-end against the real running app.
M4 can't be fully verified from this repo alone — the actual GO/no-go for it
is a joint step after installing these for real:

- `curl`/a browser **without** an Authentik session gets rejected at
  Traefik, before ever reaching the app.
- With a session, the WS upgrade for `/ws/terminal` succeeds and streams
  data both ways (not just the initial HTTP upgrade handshake — actually
  type into a terminal through the proxy).
- `systemctl --user restart mullion.service` — sessions
  survive (same guarantee M1 already verified against a bare `systemd-run
--user --scope`, now through the real unit).

**Risk 3 — whether a WS upgrade survives Authentik's forwardAuth
redirect/cookie dance through Traefik — is now answered**, from a real
production deployment: yes for the initial upgrade (`/ws/terminal` opens and
stays open through forwardAuth correctly), but **no for a reconnect after
the gateway session has expired**. A WebSocket handshake cannot follow the
3xx a forward-auth gateway issues for an expired session, so `/ws/events`,
`/ws/tasks` and `/ws/github` go silently dark on reconnect and never recover
on their own — `/ws/terminal` is spared mainly because it tends to just stay
open rather than reconnecting. Two related, and separately confirmed,
consequences worth checking for on your own stack:

- The app's frontend precaches its own shell as a PWA (`vite.config.ts`).
  Before this fix, that meant a plain browser refresh after a gateway
  session expired never even reached Traefik — it was served straight from
  the browser's Cache Storage — so the only thing that looked like it
  "fixed" the stuck app was any navigation that happened to bypass the
  cache. That's now excluded from the precache manifest; verify after
  deploying by checking a built `dist/sw.js` has no `index.html` entry.
- Ordinary `/api/*` requests now detect a forward-auth redirect (a
  same-origin-vs-cross-origin distinction — see `frontend/src/api/client.ts`)
  and recover with a top-level reload, which re-runs the forward-auth dance
  for every WS channel too, not just the one that made the failing request.
  Verify by deleting your forward-auth gateway's session cookie (not your
  IdP's core session cookie — see the distinction above) in DevTools and
  reloading: the app should recover on its own within moments, with no
  visible "unreachable" state and no manual visit to your IdP needed.
