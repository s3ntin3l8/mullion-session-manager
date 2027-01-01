# Multi-host sessions

Mullion can run AI CLI sessions on more than one machine from a single
dashboard. One instance is the **primary** (the one you open in your
browser); every other machine runs the **same Mullion codebase**, just
started in a different role, as an **agent**.

## Is an agent different software?

No — it's the identical `mullion` build, just booted with `MULLION_ROLE=agent`
instead of the default `primary`. There's no separate agent package or
binary to install. The role flag changes what the process does at startup
(`src/app.ts`):

- **`primary`** (default) — today's full app: owns the SQLite DB, serves the
  frontend, and runs every product route (`projects`, `sessions`,
  `workspaces`, ...).
- **`agent`** — a stripped-down, DB-less process. No `dbPlugin`, no
  `staticPlugin` (there's no frontend to serve), none of the DB-backed
  routes. It registers only `PtyManager` (so it can spawn/attach terminal
  sessions on that host) and an internal API (`src/routes/internal.ts`) that
  the primary calls to control it — only over the outbound channel the agent
  opens, whose replayed requests carry a process-local token (issue #3618).
  An agent refuses to boot at all unless it has `MULLION_PRIMARY_URL` with a
  paired `agent-identity.json` (redeemed once from a one-time pairing code,
  see below) — see `src/app.ts`'s fail-closed check. There is no static agent
  token (issue #3618) and no bootstrap token (issue #3577); a leftover
  `MULLION_AGENT_TOKEN=` line in an agent's `.env` is ignored, with one
  startup notice.

The primary never parses or trusts anything about a remote host beyond that
internal API; from the primary's point of view, a session either runs on its
own `app.pty` (the `local` host) or gets proxied to a `RemoteHostClient`
talking to an agent's `/internal/*` routes over HTTP + WebSocket
(`src/services/session-backend.ts`, `src/services/remote-host-client.ts`).

## Setting up an agent host

For a **single new headless host**, the recommended path is a **one-time
pairing code**. In **Settings → Hosts & SSH bridges**, open **Add host**,
select **Generate pairing code**, and run the install command on the agent. The installer reads the code from
stdin and redeems it for an identity in `$SESSIONS_DIR/agent-identity.json`
(`0600`). It keeps the code out of `.env`, process arguments and logs.

For **zero-touch fleet deploys** (e.g. an Ansible playbook provisioning many
hosts without manual per-host UI steps), mint one-off pairing codes via
**automation tokens** (Settings → Hosts → Advanced → _Automation tokens_). See
[`deploy/README.md`](../deploy/README.md)'s "Automating agent deploys"
section for the full deploy-tooling contract (`install.sh --role agent`,
the systemd unit, an example Ansible role); the protocol itself is
documented here. (Legacy fleet-secret enrollment via `MULLION_ENROLLMENT_SECRET`
and manual registration via `POST /api/hosts` were removed in issue #3535, and
the agent-side `MULLION_ENROLLMENT_TOKEN` bootstrap in issue #3577.)

### What the paired agent boots with

A pairing code is the only way an agent obtains an identity. `install.sh`
redeems it once into `$SESSIONS_DIR/agent-identity.json`; the agent's `.env`
then needs only the primary's address (and the usual role settings), with
no token of any kind:

```bash
MULLION_ROLE=agent
MULLION_PRIMARY_URL=https://primary.example.com
MULLION_AGENT_NAME=home-server   # optional; defaults to the hostname
```

An agent needs **no advertised URL and no inbound port**: it dials the primary
(see [Outbound-only agents](#outbound-only-agents-no-advertised-url-or-inbound-port)).
The primary never dials an agent, so `MULLION_AGENT_ADVERTISE_URL` changes
nothing it does (an agent still reports it at registration, and it is ignored).

> **Use `https://` for `MULLION_PRIMARY_URL` outside a trusted network.** The
> outbound agent channel (`/ws/agent-channel`) sends the machine credential in
> its first frame, so over a plain `http://` primary (`ws://`) it crosses the
> network in cleartext. The agent logs a warning once at startup when the URL
> is `http://` and not loopback; it does not refuse to run (a trusted LAN is a
> legitimate setup), so terminate TLS in front of the primary for anything else.

On boot the agent presents `{hostId, machineCredential}` from
`agent-identity.json` to the primary's register endpoint. The primary issues a
short-lived session (`session_id`, 24 h TTL, expiry enforced on renewal too —
not just advisory). Since issue #3618 the session authenticates nothing
inbound: it paces the agent's renewals (which rotate the machine credential)
and authenticates its best-effort deregistration on shutdown. (The
`session_secret` that used to come with it is gone, with its column, since
issue #3619.)
The agent renews its session at ~50% of its TTL. If a renewal fails
transiently (a 5xx, a network blip) it re-runs the full registration call with
retry/backoff, so a briefly-down primary never blocks the agent's own boot; a
`401` means the identity itself was rejected, and the agent stops and asks to be
re-paired rather than retrying forever. With no identity at all the agent
refuses to boot rather than running uncredentialed.

Newly-enrolled hosts are distinguishable from manually-registered ones via
the API's `origin: "enrolled" | "manual"` field on `GET /api/hosts` —
a Settings → Hosts & SSH bridges UI badge surfacing this (so an unexpected
enrolled host is easy to spot at a glance, not just via the API) hasn't
shipped yet; the data is there for a follow-up to render it.

#### Machine identity and machine credentials

An agent that has registered once keeps a **persistent machine identity**
that does not depend on its URL. Redeeming a pairing code issues a **machine
credential** bound to the host's id: a long-lived, renewable secret, stored
encrypted and kept apart from the 24 h registration session. It is
returned **exactly once** in `machine_credential`.

- **State file.** The agent writes `{hostId, machineCredential}` to
  `agent-identity.json` in its data dir (`SESSIONS_DIR`). The file is mode
  `0600` (on Windows, an ACL granting only the current user), written
  atomically (temp file + rename), and never logged or passed as a process
  argument.
- **Re-registration by identity.** On every boot the agent presents
  `{hostId, machineCredential}` and the primary matches the host by id.
  Repeated registration therefore keeps one row, and each pairing creates its
  own row. The hostname and platform follow the agent if it moves. The primary
  stores no address for a host (issue #3619); a `baseUrl` an agent still sends
  is accepted and ignored.
- **Renewal and the grace credential.** The agent renews at ~50% of the
  session TTL, and each identity-authenticated renewal **rotates** the
  credential. The previous credential stays valid for 24 h after it was
  replaced or last presented, so a renewal response that is lost in
  transit does not lock the agent out: it retries with the credential
  it still holds and is handed the already-issued current one. A credential also expires after 90 days
  without use (the expiry slides on every use).
- **A per-host token claims nothing** (issues #3439, #3617). A registration
  that presents a host row's static per-host token is refused with `401` and a
  message to pair the host (_Add host_, or _Re-pair_ for an existing host);
  nothing about any host row is read or changed. Pairing is the only way a host
  gets a credential. An identity that expires (90 days unused) does not reopen
  the row to its token either; the recovery is _Re-pair_.
- **Revocation is final.** `POST /api/hosts/:id/revoke` (Settings → Hosts & SSH bridges →
  the row's menu → _Revoke identity_) drops the credential, its grace copy
  and the live session. The agent's next registration gets `401`, and it
  does **not** fall back to its bootstrap token to regain the identity: it
  logs the rejection and stops. To bring a revoked host back onto the **same**
  host row, use Settings → Hosts & SSH bridges → row menu → _Re-pair_ (or `POST
/api/host-pairings` with `{"hostId": "<id>"}`) and run the agent-side redeem
  with the code (through `deploy/install.sh` that means
  `MULLION_AGENT_PAIRING_CODE_STDIN=1` **and `MULLION_AGENT_PAIRING_FORCE=1`** —
  a host that still holds an identity ignores a supplied pairing code, issue
  #3498); redeeming a host-bound code issues a fresh session and machine
  credential in place and rejects any displaced credential immediately (no
  grace period). The redeemed identity can be re-paired even when a stored
  one is still present, with `MULLION_AGENT_PAIRING_FORCE=1`. There is no
  token in the `.env` to rotate instead: the agent-side enrollment-token
  bootstrap is gone (issue #3577). A credential unused for 90 days is
  rejected the same way as a revoked one, so the agent log's "revoked or
  unknown" can also mean expiry.
  **Accepted disclosure:** on the unauthenticated channel handshake
  (`/ws/agent-channel`) a revoked host id is answered `revoked` before any
  credential is compared, so a caller who guesses an id can tell a revoked host
  from an unknown one. The agent needs the distinction to retry slowly instead
  of hammering a dead identity. Host ids are server-issued random UUIDs and the
  route is rate-limited, so the leak is only existence-and-revoked-state of an
  already-unguessable id; it is documented, not redesigned.
  Because the grace credential slides on use, a replaced credential (the
  agent whose renewal response was lost, or a leaked copy of the state file)
  stays valid while its holder keeps presenting it, and each acceptance hands
  it the live current credential; revocation (or re-pairing the host with a
  host-bound pairing code, which drops the displaced credential without a grace
  period) ends its life.
- **`SESSIONS_DIR` must be persistent.** The identity lives in
  `agent-identity.json` under the agent's `SESSIONS_DIR`. A container or
  image-based agent whose data dir does not survive a restart (an ephemeral
  container, a re-imaged VM) has no identity at boot: because fleet-secret
  enrollment has been removed, any registration attempt with a fleet secret is
  **refused** (401), so the agent goes dark on recreate until it is paired
  again with a one-time pairing code (or an automation-token code). (Before
  issue #3535, when `MULLION_ALLOW_LEGACY_HOSTS=true` was set, it created a
  new duplicate host row on each restart.)
  Mount `SESSIONS_DIR` on a volume or other persistent storage. The agent
  logs once at info level when it registers without a stored identity ("no
  stored identity found at the state path"); seeing that on every restart
  means the state path is not persistent.
  The primary never merges these rows on its own (that is the hijack risk the
  identity removed). Instead `GET /api/hosts` marks the newer row with
  `possibleDuplicateOf`, and `duplicateReasons` (parallel to it; `duplicateReason`
  is the strongest of them) says which rule flagged each older row. Both rules
  need the older row to be offline with no active session:
  - `hostname`: an enrolled row **without** a machine identity that shares the
    self-reported hostname. A row that carries an identity is never offered on
    hostname alone, so two agents that share a hostname are not flagged.
  - `machine` (issue #3181): the same `machineFingerprint` (a salted sha256 of
    the OS machine id, reported at register/pair time; the raw id never leaves
    the machine) and the same platform, **with or without** a machine identity,
    because a re-paired machine always has a new identity and its old row holds
    the old one. A fingerprint reported by more than one **online** host (a
    cloned VM image) flags nothing. A fingerprint is not a secret, so a match
    is only a hint.

  `POST /api/hosts/:newId/adopt/:oldId` is the operator's confirmation: it is
  refused (409) unless `oldId` is currently flagged for `newId`; then, in one
  transaction, it moves `oldId`'s `host_cwds`/`host_cwds_meta` entries and
  `projects.host_id` to `newId` (an existing path for `newId` wins) and deletes
  the old row. Settings → Hosts offers it as _Replace old host_ (click again to
  confirm) next to each flagged row. An agent that lost its state can still be
  offered for cleanup after a long absence, as described below. Settings → Hosts shows "Possible
  duplicate of <name>" on the newer row and offers _Remove stale host_ on the
  stale ones, which is the normal delete (with its confirmation, and its
  refusal while projects still reference the host). Nothing is deleted
  automatically.

- **Hosts offline for a long time.** Settings → Hosts also shows a "Not seen for
  N days" badge when a remote host is offline, has no active session, and its
  persisted last successful contact is older than `hosts.staleAfterDays` (30
  days by default; 0 never flags hosts). This works for outbound-only hosts
  without matching a replacement identity. The setting is in Settings → Hosts →
  Advanced. Successful heartbeats save last-seen time at most once
  per host per hour, and the API falls back to that saved time after a primary
  restart. Existing remote rows start their age at upgrade time, so upgrading
  does not immediately flag them all. "Remove stale hosts" lists these hosts
  with unchecked selection boxes: only hosts the operator selects are removed,
  using the normal delete flow. A host that owns projects still shows the
  existing confirmation to delete the host and its projects. Nothing is deleted,
  parked or hidden automatically; the local host is never offered for removal.
- **Agents without an identity.** An agent without the state file cannot
  register: a registration presenting a token is refused with `401` and the
  pairing message. Pair it from Settings → Hosts (_Add host_, or _Re-pair_ to
  keep its row).
- **Known limit.** A _first_ enrollment whose response is lost leaves an
  unused extra row, because the agent has no identity yet to dedupe on; delete
  it from the Hosts list.

A host's per-host token can no longer be set or rotated (issue #3617):
`PATCH /api/hosts/:id` answers `400` to a `token` field, and the response to a
suspected leak is **Revoke identity** followed by **Re-pair**. A host stores no
address either (issue #3619): a stale `baseUrl` field is ignored, and a body
that carries nothing else is answered `400`.

#### Identity events

Every host identity lifecycle transition records an entry in `host_identity_events`
(with timestamp and raw TCP peer address when request-driven, never storing any
credential, token, or code):

- `enrolled` — historical only: a host enrolled via the removed `MULLION_ENROLLMENT_SECRET`; no code path writes this kind any more (pairing records `paired`).
- `claimed` — historical only: an existing manual host row was claimed with its per-host token; the claim was removed in issue #3617.
- `paired` — a host was paired (or had its pairing response reissued on retry) via a one-time pairing code.
- `replaced` — a re-pair replaced an already-live machine identity in place (no grace period, recorded alongside `paired`). Since issue #3439, claims on a row with a live identity are refused, so re-pairing via a host-bound pairing code is the only path that produces a `replaced` event (any rows written before #3439 came from a token claim).
- `revoked` — an operator revoked the host's machine identity (`POST /api/hosts/:id/revoke`).
- `token_rotated` — historical only: an operator rotated the host's per-host token; the endpoint was removed in issue #3617, so no code path writes this kind any more.
- `code_minted` — an automation token minted a one-off pairing code on `POST /api/host-pairings` (`hostId` is `null` for `enroll` mints and set for `repair` mints; records the token label and raw TCP peer, never the token or code).

Normal machine-credential renewals write no event. `host_identity_events` retains at
most the newest 100 rows per host (older rows are deleted as new events arrive, except
unacknowledged `replaced` events which are preserved until acknowledged), while
null-host `code_minted` rows are retained in SQLite up to the newest 1,000 rows
globally as an audit log (not exposed by `GET /api/hosts/:id/identity-events`), and
`GET /api/hosts/:id/identity-events` caps its response at the newest 100 events. When a
host has an unacknowledged `replaced` event within the last 30 days (queried via the
`(acknowledged_at, kind, at)` index), `GET /api/hosts` includes
`recentIdentityReplacement` and Settings → Hosts shows an **Identity replaced
\<relative time\>** badge with the peer address and an **Acknowledge** action
(`POST /api/hosts/:id/identity-events/acknowledge`).

### Add host with a one-time pairing code

In **Settings → Hosts & SSH bridges**, select **Add host**, then
**Generate pairing code**. For a Mac or Windows machine, open the pairing link on that machine in the
Mullion desktop app. For a headless Linux or macOS host, copy and run the install
command there. Pairing grants permission to run sessions. Configure SSH key
sharing separately with an SSH-agent bridge.

```text
Settings → Hosts & SSH bridges
  Add host → Generate pairing code
             ├─ Pairing link · server address · pairing code
             └─ Install command (Linux / macOS)
```

**The link.** `mullion://pair?url=<primary url>&code=<code>`, both
URL-encoded. It carries the primary's URL and the bootstrap code and nothing
else — never a durable credential or the enrollment secret, and the code is
never logged. A link with another scheme or action, a non-http(s) `url`, a
`url` carrying userinfo (`user:pass@`), a code that is not 64 lowercase hex
characters, or any extra parameter is invalid and the desktop app must refuse it;
a valid `url` is reduced to its origin. A primary served under a path prefix
therefore keeps it only where the agent already knows it: `mullion-host pair`
given the bare origin, while the `.env`'s `MULLION_PRIMARY_URL` names that
origin with a prefix, redeems against that prefixed base URL and leaves the
`.env` as it is; a fresh install takes the full base URL as
`MULLION_AGENT_PRIMARY_URL`. `parsePairingLink`
(`src/shared/pairing-link.ts`) is the reference for the desktop app's own parser
(the dashboard only builds, displays and copies the link). The `url` is the
Agent pairing address from Settings → Hosts when set, else the Dashboard URL
set there (see `deploy/README.md`), otherwise derived from the
request's `Host` and scheme. The dashboard also shows the server
address and code separately, so a desktop app that cannot receive the deep link
(the OS did not route it) can be given them by hand. The panel offers
**Download Mullion for macOS (Apple silicon)** (or **Download Mullion for Windows** / **Download the Mullion desktop app**, depending on the viewer's OS) and **Open in Mullion**.

**The code.** 10 minutes, single use. Generating another does not invalidate
earlier ones. **Cancel** in **Pairing activity** withdraws a pending code.
Pairing activity shows whether the agent has redeemed the code and connected:

- **pending** — issued, not yet redeemed.
- **paired** — redeemed: the host row, identity and credential exist.
- **unclaimed** — paired, but the retry window has passed with no credential
  renewal and no outbound channel ever connected. The agent never took
  delivery of its identity (for example the redeem response was lost and the
  retry came too late). `GET /api/hosts` reports `unclaimed: true` and the
  Hosts UI shows "Paired, never connected" with the usual _Revoke identity_
  and _Delete host_ actions. A healthy outbound-only host is not flagged: its
  channel connects.
- **connected** — paired _and_ its outbound channel is up, so the primary's
  heartbeat reaches it. Until the channel connects a paired host stays
  `paired`, not `connected`; pairing success is deliberately separate from
  transport reachability.
- **revoked** — the host's machine identity was revoked by an operator. The
  agent can no longer connect; **Re-pair** restores it. Cancelled codes also
  have a revoked state, but are hidden from Pairing activity.

**Redeeming** (`POST /api/internal/pair`, unauthenticated — the code is the
credential). Only _failed_ attempts (`400`/`401`) count toward its limit of 20
per minute per peer address, answered with `429` and `Retry-After`; successful
redeems and unrelated traffic do not. Behind a reverse proxy the peer is the
proxy, so that is one shared failure bucket. Once an address has used up the
budget, a request whose code still matches an unredeemed, unexpired, unrevoked
pairing (or a same-`requestId` retry of a redeemed one inside its retry window)
is processed anyway and never counts as a failure; only non-matching requests
get the `429`, so other clients' junk cannot deny a legitimate pairing. Issuing a code
(`POST /api/host-pairings`) has its own separate limit. Codes are stored only
as a SHA-256 hash and looked up by it. `name` ≤ 120, `hostname` ≤ 255,
`platform` ≤ 64 characters; `capabilities` is at most 64 strings of ≤ 64
characters:

```json
{
  "code": "<64 hex>",
  "requestId": "<desktop-app-generated, persisted before the first call>",
  "hostname": "mac-mini",
  "name": "optional display name",
  "platform": "darwin",
  "capabilities": ["xcode"]
}
```

A `baseUrl` an older desktop app still sends is accepted and ignored: a host
stores no address (issue #3619).

`200` returns `host_id`, `session_id`, `expires_at` and
`machine_credential`, exactly as `/api/internal/register` does. Whoever
redeems the code is the agent daemon's own install, never the desktop app: it
hands the code on stdin to `mullion-host pair` (or to the installer),
which persists `{hostId, machineCredential}` in the daemon's
`agent-identity.json`. The daemon owns that credential from then on — it
registers with it and rotates it — and the desktop app never holds it (issue
#2194; see deploy/README.md, "Machine-level commands (`mullion-host`)"). Every failure —
unknown, malformed, expired, cancelled or replayed code — is the same `401`,
so the response does not say which. `400` is a malformed body.

**Replay, retry and recovery.** The code is consumed in the same transaction
that creates the host, so concurrent redemptions yield exactly one host. A
second redeem is refused — except a retry carrying the **same `requestId`**
within 10 minutes of the first, _before_ the desktop app has renewed its
credential: that converges onto the same host and issues a fresh credential
(discarding the one the desktop app never received), so an interrupted setup
creates no duplicate identity. A new `requestId`, a renewed or revoked host,
or a later retry needs a new code. Revoking a host
(`POST /api/hosts/:id/revoke`) is final for its pairing too.

### Hosts row and its settings

A row in Settings → Hosts shows the host's role, load and task worker limit, and
below that only what needs attention. Its **Settings** button opens everything
that is set or looked up for one host: name, role, task limits, project roots,
versions, session environment and **Test connection** (disabled while the
identity is revoked).

The row menu of a remote host has **Park host** (or **Unpark host**), **Re-pair**
and **Delete host**, and **Unbind channel** while its channel is bound but not
connected. **Revoke identity** is available unless the identity is already
revoked. This machine's menu has **Park host** only. A host's credential comes from pairing only: there is no per-host
token to rotate (issue #3617).

| Host kind                                     | Credential actions                         |
| --------------------------------------------- | ------------------------------------------ |
| Host with a machine identity                  | Re-pair · Revoke identity                  |
| Host that needs re-pair (no machine identity) | Re-pair · Revoke identity                  |
| Host with a revoked identity                  | Re-pair · Delete host (no Revoke identity) |

Choose **Re-pair**, then confirm by selecting **Generate pairing code**. The
panel shows the link, server address, code and install command. Redeeming this
host-bound code disconnects the running agent immediately and connects the
replacement to the same host row.

### Dedicated agent hostname behind Traefik

The default and recommended setup is for agents to connect directly over the
primary's LAN or tailnet address (`MULLION_PRIMARY_URL=http://<direct-host>:<port>`).
A login gateway (such as Authentik `forwardAuth`) in front of the primary's
dashboard hostname answers `POST /api/internal/register` with a `302` redirect
to a browser login, which blocks an agent from registering and from opening
`/ws/agent-channel`.

When agents must connect over the public internet or outside a LAN/tailnet and
need TLS, expose a **second Traefik router on a dedicated agent hostname**
without the `forwardAuth` middleware. Restrict its rule to these exact four
paths and nothing else:

- `/api/internal/register` (`src/routes/enrollment.ts`)
- `/api/internal/pair` (`src/routes/host-pairing.ts` — pairing-code redeem
  endpoint used by the desktop app and by `deploy/install.sh` via
  `dist/agent-pair.js`; an already-enrolled or paired agent only calls
  register, deregister, and `/ws/agent-channel`)
- `/api/internal/deregister` (`src/routes/enrollment.ts`)
- `/ws/agent-channel` (`src/routes/agent-channel.ts`)

Then set `MULLION_PRIMARY_URL=https://<that-hostname>` on the agent.
[`deploy/traefik-dynamic.yml`](../deploy/traefik-dynamic.yml) ships a
commented-out `mullion-agent` router template matching the example below, which
follows [`deploy/README.md`](../deploy/README.md)'s Traefik conventions and is
**illustrative** (not run against a live Traefik instance):

```yaml
mullion-agent:
  rule: "Host(`CHANGEME_AGENT_HOSTNAME`) && (Path(`/api/internal/register`) || Path(`/api/internal/pair`) || Path(`/api/internal/deregister`) || Path(`/ws/agent-channel`))"
  entryPoints:
    - websecure
  service: claude-remote-session
  tls:
    certResolver: CHANGEME_CERTRESOLVER
```

**Only the listed paths may be reachable on that hostname.** Use exact `Path()`
matchers rather than a broad `Host()`-only or prefix rule: a wrong rule exposes
the whole API without SSO (which still has its own bearer auth when in-process
auth is configured, or no auth at all when `MULLION_TRUST_GATEWAY=true`).
`/api/internal/register`, `/api/internal/pair`, `/api/internal/deregister`,
and `/ws/agent-channel` all carry their own credentials.

**Shared rate-limit bucket behind a proxy.** As noted in
[`docs/auth.md`](auth.md#current-limitations), `trustProxy` is off app-wide.
Behind Traefik, every IP-keyed rate limiter (the app-wide bucket, register and
deregister at 20/min, and `/api/internal/pair`'s failure bucket) sees the
proxy's raw TCP peer address rather than the connecting agent's.

### Host approval (hosts nobody explicitly created)

Hosts paired from an operator-minted code, paired from an automation token
without `requireApproval` are approved at creation (`hosts.approved_at`). Hosts created from an
automation-token pairing code with `requireApproval` set start with
`approved_at` unset (`approvalPending: true`). While awaiting approval, the host
may still register, renew its credential, and keep its outbound channel
connected so it shows online in Settings → Hosts, but it is excluded from
placement and `list_spawn_targets`, and direct operations or spawns targeting
it fail with `409 host is awaiting approval`. An operator approves the host in
Settings → Hosts (**Approve**) or removes it (**Reject**, which asks for a
second click to confirm).

**Do not put the user-facing hostname's SSO bypass on `/api/internal/*`.** Keep
the unauthenticated agent endpoints isolated on their own dedicated hostname
instead of adding a `/api/internal/*` bypass to the dashboard's `forwardAuth`
configuration or main Traefik router.

### Automation tokens (minting pairing codes from Ansible or CI)

For automated fleets (replacing the removed fleet-wide `MULLION_ENROLLMENT_SECRET`), operators can mint **automation tokens** (`mat_<64 hex>`) in Settings → Hosts → Advanced → _Automation tokens_ (or `POST /api/automation-tokens`):

- **Single capability:** an automation token is accepted **only** on `POST /api/host-pairings` to mint one-off pairing codes (`POST /api/internal/pair` still redeems every code). It is rejected with `401` on every other route, including `GET /api/hosts` and `/api/automation-tokens`.
- **Scopes:** `enroll` allows minting a code without `hostId` (new hosts); `repair` allows minting a host-bound code with `hostId` (rebuilding/re-pairing an existing host). Calling with the wrong scope returns `403`.
- **Lifecycle & narrowing:** tokens default to 90 days (max 365), can be revoked (`DELETE /api/automation-tokens/:id`), optionally restrict caller source IP via `allowedCidrs` (evaluated against the raw TCP peer `request.raw.socket.remoteAddress`, never `X-Forwarded-For`), can set `requireApproval`, and are rate-limited per token ID. Each mint updates `lastUsedAt` and records a `code_minted` row in `host_identity_events` with the token label and peer address (never the secret).
- **Controller reachability:** the automation controller (e.g. an Ansible `delegate_to: localhost` task) must reach the primary directly (for example over a private/VPN address) or through the dedicated agent hostname if `/api/host-pairings` is routed there — **never** through a browser-SSO gateway (`forwardAuth`), which would intercept `POST /api/host-pairings` with a login redirect. See [`deploy/README.md`](../deploy/README.md) for the full Ansible task example.

## Upgrading: hosts that need re-pair

There is one way a host joins the fleet: **pairing** (a one-time code from
_Add host_, _Re-pair_ or an automation token) gives it a **machine identity**,
and the agent uses that identity to open its **outbound channel** to the
primary, which is how the primary reaches it. The primary stores no address
and no static token for a host (issue #3619, decision
[#3579](https://github.com/s3ntin3l8/mullion-session-manager/issues/3579));
adding a host by token, fleet-secret enrollment (`MULLION_ENROLLMENT_SECRET`)
and inbound dialling are gone (issues #3535, #3616, #3617, #3618).

Upgrading keeps every existing host row. A row with no machine identity (one
added by hand with a static token, or one an old agent enrolled before
identities existed) stays listed, but it cannot connect: `GET /api/hosts`
reports it as `needsRepair: true`, its status chip (on the Settings → Hosts
row, and beside the host's name in a session row or a pane tab) reads
**needs re-pair**, and the primary logs once at startup how many such hosts
there are. Use **Re-pair** in the host row menu (Settings → Hosts), redeem the
host-bound code on the agent (`install.sh` with
`MULLION_AGENT_PAIRING_CODE_STDIN=1`), and the same row gets a machine identity
and the chip clears by itself. A host whose identity was **revoked** is not
reported as `needsRepair`; it shows "Identity revoked" and is brought back the
same way.

## Automatic placement

A project's host is picked **by hand, once**, when the project is created or
moved. Automatic placement ([#1723](https://github.com/s3ntin3l8/mullion-session-manager/issues/1723)
/ roadmap 8.9) lets the primary choose per session instead — but it is
**opt-in, per project**, and it never changes a project's own host.

- **`pinned` (the default).** Every session under the project runs on the
  project's host, exactly as before. Nothing changes until you ask for it.
- **`auto`.** Each session is placed on an eligible host of its own, and the
  choice is recorded on the session row (`sessions.hostId`), so where a
  session ended up is visible afterwards rather than being re-derived.

  **This mode is in effect** (roadmap 8.10,
  [#1724](https://github.com/s3ntin3l8/mullion-session-manager/issues/1724)):
  every session created for an `auto` project is placed when it is created,
  and the decision and its reason are recorded on the session row
  (`sessions.hostId`, `sessions.placementReason`), so where a session ended
  up — and why — can be read back afterwards.

Set it with the project API — `placement: "auto"` on `POST /api/projects`, or
on `PATCH /api/projects/:id` to switch a project in or out.

**Launching on a host from the launcher.** For a project that reaches more than
one host (its own plus the `hostCwds` hosts), the New session launcher shows a
**Host** choice in its Where row, next to the project (the command palette shows
the same choice as an **On** chip). Its options are the project's own host (the
default, "this server" when it is local — a launch you do not touch behaves as
before), each `hostCwds` host by name, then **Auto**. A host that is offline or
parked is listed but disabled.

The launcher (not the palette) also knows which host has which agent CLI
(#4885). It offers a CLI that only another host the project can run on has
(its `hostCwds` hosts; for an `auto` git project also a host Auto may use),
marked "on <host>", as the bare command: that host's own project launchers are
not offered. A host **known** to lack the chosen CLI, the project's own
included, is disabled as "(no <cli>)" and a launch on it does not start; a host
whose list is unknown stays selectable. The launcher says which hosts have it
and offers **Check again**, which calls
`POST /api/hosts/:id/agents/refresh` and repeats the same launch once if the CLI
is there. Choosing a host sends `targetHostId`; choosing
Auto sends `placement: "auto"` on `POST /api/sessions`, which applies Auto to
that one launch without changing the project's stored mode (it is exclusive
with `targetHostId`/`targetPlatform`, `400` otherwise). For Auto the chip shows
the placement preview: the chosen host, why, and the hosts not considered. The
choice is remembered per project. Auto stays opt-in: a remembered Auto is only
replayed while the project itself is `auto`; on a pinned project, picking Auto
applies to that open launcher only and is never persisted, so the next launch is
back on the configured host (#2250). With the worktree toggle on, a launch aimed
at another host or at Auto sends `isolate: true` instead of a base ref — a
branch picked from this server's list is not valid on another host — and the
server cuts the worktree from the placed host's default branch. Auto only moves an interactive launch off a local-owned project when the local host is not eligible (it is
preferred for interactive sessions), so for those projects the preview will usually name the project's own host. A launcher's
own sub-directory (`cwd`) is likewise dropped for such a launch, since it is a
path on the project's own host.

**What makes a host eligible.** It has to be _online_ per the heartbeat, not
_drained_, it has to have _reported a capacity_ (the load, cores and
memory the fleet reads in `GET /api/hosts`), and it has to have **the
project** — see below. A host that has never reported a capacity is not a
failure — it is simply not a candidate. And it must not be a **burst** host
(see _Host roles_ below), unless the caller named it.

Every host that is not eligible is listed, with the first rule it failed — the
role is checked first, so a sleeping laptop reads as a burst host, not as
offline (`burst host (only an explicit target uses it)`, `offline`, `parked`,
`no capacity reported`, `the project has no path on this host`), as `excluded` in the
placement preview (`GET /api/projects/:id/placement-preview`,
`POST /api/projects/placement-preview`) and in the server log. The project
dialog's Auto preview shows it as "Not considered: …". It is never put in a
refusal a session-scoped caller can read. Such a refusal names a host only when
the caller named it (`targetHostId`): then by its name and, for a missing CLI,
with when its list was last read; the `409` also carries
`code: "agent_cli_missing"`, `hostId` and `cli`. A platform target reads "a
matching host" and carries neither.

**The agent CLI.** A session needs its own CLI (`claude`, `codex`, …) on the
host it runs on. The primary reads each remote host's installed CLIs and Mullion
version when the host comes online and again every `HOST_AGENTS_TTL_SECONDS`
(its own list is read on demand, so the very first launch on the primary can
read `agent list unknown`)
(`agents`, `agentVersions` and `mullionVersion` in `GET /api/hosts`; `clis` there
is the whole detection result they are derived from). A host
**known** to lack
the launch command's CLI is excluded with `this host has no <cli> CLI`; the
preview takes the command as `?command=`. Task Master requires both the
worker's and the reviewer's CLI on the host. A host whose list is **unknown**
(an agent too old to answer, or not read yet) is never excluded — the
placement reason says `agent list unknown`. A chosen agent running an older
Mullion than the primary is flagged `(agent vX, older than the primary)`.

The list is also re-read when a host's agent channel becomes ready, so an agent
that restarted too quickly to be seen offline is not judged on its old list.
`POST /api/hosts/:id/agents/refresh` (rate-limited; `local` works too) detects
the CLIs again right now, resolving the interactive `PATH` afresh, and answers
`{ clis, agentsCheckedAt }`. An agent without the `agent-refresh` operation is
refused with "update this host" (501), an unreachable one with 503; both keep
the last known list. `agentsCheckedAt` in `GET /api/hosts` is when the list was
last read (null while unknown), and keeps that time while the host is offline.

Each CLI's own version is carried beside the binary list: `agentVersions` in
`GET /api/hosts` is keyed like `agents`, and is recorded by the same detection
pass (`/internal/agents`) that finds the binary. **Settings → Agents** lists
every agent Mullion knows with its worst state over all hosts ("Update on 1
host"). An agent's page lists every registered host with the version, the path,
when it was checked and a **Check** button, and one of: `Can't launch`,
`Couldn't check`, `Not signed in`, `Update available`, `Up to date`, `Latest version unknown`,
`Not checked yet` (the host's list is unknown), `Not reported` (its list lacks
the CLI, which is never shown as not installed) or `Not installed`. A failed
install or update ranks above `Not signed in`, which ranks above an update; a
host that needs both says both. On a phone the path is in the host's ⋯ menu. An offline
host reads `Offline` with the answer of its last check. **Check all hosts** re-checks every reachable
host and the published versions; the refresh route's limit counts per host.
The primary reads the latest version of each CLI about once a day, sending
nothing about the install: from registry.npmjs.org for a CLI with an npm package
(`src/shared/agent-clis.ts`), from the vendor's own version file for Grok Build
and Antigravity. The version and its release time are kept in the database; a
vendor that gives no date (Antigravity) gets the time the version was first
seen. `GET /api/hosts` answers with what is
cached as `latestCliVersions`, and `POST /api/agents/latest/refresh` reads again.
The host row, "This machine" included, says which CLIs have an update. A CLI
with no known published version (a failed read with nothing stored) is compared with the newest version on any host instead. None of this
gates placement, a missing or unparseable version is **unknown**, not older, and
a host (or a primary) that predates it still reads normally.

A detected CLI also carries `signIn`, `signed-in` or `signed-out`, read and
cached with its version. Absent means unknown, which MiniMax Code and Pi always
are (neither has a command that tells). The account is never read out.

**Installing and updating a CLI.** `POST /api/hosts/:id/agents/:cli/install` (or
`/update`) starts a job on that host (`local` works too) and answers it at once;
`GET /api/hosts/:id/agents/jobs` has, per CLI, the last job (`queued`, `running`,
`done`, or `failed` with a `reason`) and `blocked`, why the CLI can't be changed
now. A request names a CLI and nothing else: the command comes from the table in
`src/shared/agent-clis.ts` on the host that runs it, in its login shell, never
with sudo, for at most 10 minutes. Asking again joins the open job, also when that one is
the other action; jobs on one
host run one after another, different hosts at the same time. A job is done only
when the CLI is then found with a newer version, or already has the newest one.
An agent without the `agent-change` operation is refused with "update this host"
(501), an unreachable one with 503. Jobs are in memory: a restart of the primary
forgets them, though a command already running on a host may still finish. A new
session of a CLI that is being changed on its host waits for the job, also when
it fails; open sessions are not stopped. `blocked` is asked again right before the
command runs, so a turn that began while the job waited ends it as `failed`, with
that reason.

**Buttons, sign-in and automatic updates** (Settings → Agents). Sign in opens a
terminal session on that host with the CLI's own sign-in command and checks the
host again when it ends; it needs a project on that host, since a session belongs
to one. "Update automatically" is set per host and CLI, off by default. It runs
only for a release at least 24 hours old, while no session of that CLI is in a
turn on that host, and under the same refusals as the button. It never installs a
missing CLI, and tries a release twice; a try that a new turn stopped does not
count. The count is in memory, so a restart of the primary allows two more tries.

A CLI whose open sessions may not survive an update is refused (409) while one is
open on that host. This was tested on Linux in an isolated home with a fake model
server, without signing in (January 2027; opencode with the sessions Mullion
starts, `--standalone`, which have a private server each):

| CLI          | Versions          | An open session after the update                                                                                                   | While a session is open               |
| ------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Claude Code  | 2.1.351 → 2.1.358 | Keeps working, also during a tool call; npm and native install                                                                     | Allowed                               |
| Grok Build   | 2.0.30 → 2.0.31   | Keeps working, also during a tool call                                                                                             | Allowed                               |
| Codex        | 0.177.0 → 0.180.0 | Kept working, but the update may restart its background server                                                                     | Refused during a turn                 |
| opencode     | 2.6.0 → 2.7.0     | Keeps working, also during a reply or a tool call, and after a new session has changed the shared database; npm and native install | Allowed, but not on the shared server |
| Pi           | 1.8.0 → 1.12.0    | Fails until restarted when it had not had a turn yet                                                                               | Refused                               |
| MiniMax Code | 0.9.0 → 0.9.4     | The next turn fails until restarted                                                                                                | Refused                               |
| Antigravity  | not testable      | Only the newest version can be installed, so there was no update to test                                                           | Refused                               |

A Codex session whose state is not known (its host does not answer, or it was
not attached again after a restart) counts as in a turn, and an open sign-in
session of Codex refuses the update too. An opencode command that names a server
(`--server`) or a subcommand (`opencode run`, the sign-in) gets no `--standalone`
and may use the user's shared server, which the next launch after an update
replaces, interrupting a running turn: it still refuses the update.

macOS and Windows are untested (Windows also locks files in use), so there every
CLI is refused while one of its sessions is open. `mcode update` needs a terminal,
so MiniMax Code is updated with npm, and only where npm installed it.

**Host roles.** Each host has a role, set in the host's settings (**Settings → Hosts**) or with
`PATCH /api/hosts/:id` `{"role": "worker" | "burst"}`:

- `main` — the primary (`local`). Fixed; it cannot be set on a remote host or
  changed on `local`.
- `worker` — the default for a remote host. Eligible for automatic placement.
- `burst` — a host that is not always on (a laptop that sleeps). It stays out
  of Auto and out of unattended Task Master placement, so a long run does not
  land on a machine that may vanish. An explicit target still reaches it:
  `targetHostId`, `--host`/`--platform` on a child spawn, and a `Host:` /
  `Platform:` directive on a task.

**Placement flags (#2241).** A project can bound where Auto may place its work,
in **Edit project → Placement flags** or `placementConstraints` on
`POST`/`PATCH /api/projects` (stored in `projects.placement_constraints`; `null`
clears it; the object replaces the stored one, so send every field):

```json
{ "platform": ["darwin"], "allowBurst": false, "capabilities": ["xcode"], "hosts": ["local"] }
```

- `platform` — an allow-list of `darwin`, `linux` and `win32`. Empty or absent
  means any platform. An iOS project that sets `["darwin"]` is only ever placed
  on a Mac. A host that does not report one of those platforms is excluded in
  the preview as `project allows only darwin hosts` (a host that has not
  reported a platform yet says so).
- `allowBurst` — `false` by default. Burst hosts are out of Auto and unattended
  Task Master unless the project sets this to `true`.
- `capabilities` (#2306) — host capabilities the project **requires**: `xcode`
  (the iOS Simulator) and `android-emulator`. Empty or absent means none. A host
  KNOWN to lack one (see "Host capabilities") is excluded as
  `host lacks capability: xcode`; a host that has not reported its capabilities
  is still tried, and the preview notes `capabilities unknown`.
- `hosts` (#4209) — an allow-list of host ids, `local` being the primary (the
  dialog's "Allowed hosts" boxes, "This machine"). Empty or absent means any
  host. At most 64 ids; an id that is not a registered host answers 400, except
  one already stored for the project. A host outside the list is excluded as
  `project does not allow this host`. A **burst** host named in the list is
  eligible without `allowBurst`. The other flags still apply: a host must be in
  the list and match `platform` and `capabilities`. A removed host's id stays in
  the list and matches nothing, so the list never widens (the dialog shows it as
  "Removed host"). Pre-provisioning skips hosts outside the list too.

The flags steer what Mullion and its agents decide: an Auto launch (including a
per-launch Auto on a pinned project), unattended Task Master and an agent's child
sessions. A `pinned` project still runs on its own host. Where they meet an
explicit request:

- **A host a person names is not checked against the flags.** That is the
  launcher's Host choice, a handoff to another host, the host picked in the Dock, and
  `targetHostId` / `targetPlatform` on a session without a parent. The host must
  still be online, not parked, have the project and have the agent CLI. The
  launcher, the Dock and the handoff dialog mark a host that `platform`, `hosts` or
  `capabilities` excludes with "(outside placement flags)".
- **A dock launch that names no host stays on the project's own host**, on an
  `auto` project too: its checkout and containers are there.
- **An agent's target (a child session's, or `mullion dock start --host`) is
  checked** against `platform`, `hosts` and
  `capabilities`, on a pinned project too, so an agent cannot step around them
  with `--host`. Naming a burst host stays the opt-in to burst hosts, so
  `allowBurst` does not apply to an explicit target.
- **A task's `Platform:` / `Host:` directive, or its Task Details host choice,
  overrides `platform`, `hosts` and `allowBurst`, but not `capabilities`.** (A
  `Capability:` line alone names no host, so the `hosts` list still applies.) A
  task runs unattended, so `Platform: darwin` on an `xcode` project is refused on
  a Mac without Xcode.
- **No host satisfies the flags.** An Auto launch is refused with `409` and the
  reason; it never falls back to the project's own host (which may not satisfy
  the flag). Task Master follows the same rule as for directives: it **holds**
  the task while a host that could satisfy the flag is registered but not
  eligible right now (offline, parked, no capacity reading yet, or its platform
  not reported yet) and **fails** it when none could; a host known to lack a
  required capability never counts as one that could (waiting does not install
  Xcode). If the hosts cannot be read at all, a capability flag refuses
  (transiently) rather than falling back. The refusal names the flags, never
  other hosts.

When two projects are merged (**Settings → Projects**), the survivor takes the
duplicate's flags only if it has none of its own; the whole column moves as one,
so a survivor that already has flags does not gain the duplicate's capabilities.

**A host has to have the project.** A session runs in a directory, so a host
that does not have the project cannot host a session for it until a checkout
exists there (a Git project is cloned on first use, see below). So
each project records where it lives on the hosts it may be placed on:

```json
{ "mgmt": "/srv/checkouts/my-project" }
```

That map is `hostCwds` on the project. Set it in the **Edit project** dialog
(the **Also lives on** rows, one per other host — leave a host's path empty if
there is no checkout there yet) or over the API (`POST`/`PATCH /api/projects`; PATCH
replaces the whole map). The checkout has to exist on that host: either you
made it, or Mullion cloned it (below). The
project's **own** host is not in it — `projects.cwd` _is_ its path there, and
`projects.hostId` is its host. A host with no entry in the map has no checkout
yet. For a Git project it can still be picked, and Mullion clones there first
(see _Lazy materialization_ below). For a project that is not a Git repository
it is never a candidate. An empty path does not keep a Git project off a host;
use the project's placement flags for that.

**Cloning a checkout (`POST /internal/git-clone`).** Mullion can create the
checkout itself on a host. There is **no separate checkout root**: the roots
validator refuses anything that overlaps Mullion's own data, and a directory
outside `PROJECTS_ROOTS` would be unreachable by the git and file routes. A clone
goes into the host's **first `PROJECTS_ROOTS` entry** as `<root>/<repo-name>`.

- The agent takes `{url, name, token?}`. `url` must be **https** (ssh remotes only
  work where the user's keys are registered with the forge); `name` is a single
  path segment. It answers `{ok: true, cwd, defaultBranch, reused}` or
  `{ok: false, reason, detail}` with `reason` one of `auth`, `no-roots` (the host
  has no roots), `unreachable` or `failed` (including a target that resolves
  outside the roots).
- **Idempotent.** If `<root>/<name>` is already a git repo whose normalised
  `origin` matches, it is reused (`reused: true`). A different repo, a non-empty
  non-git directory or a file moves on to `<name>-2`, `-3`, …; Mullion never
  writes into a non-empty directory.
- **All or nothing.** git clones into `<root>/.mullion-clone-<pid>-<id>`, which is
  renamed to the final name only when the clone succeeded and removed when it
  failed or timed out. A later clone removes the ones a crash left behind. A
  matching repo whose `HEAD` has no commit (an unfinished clone, unless it is a
  finished clone of an empty upstream) is not reused: the request fails and names
  the directory, which you delete by hand.
- **Auth.** The primary resolves a **read** token for a github.com URL and sends it
  in the signed request body (the channel `/internal/git-push` uses). The agent
  hands it to git as `-c http.extraHeader=…` for that one command, strips it from
  all output, and it is never written to `.git/config`.
- An agent too old to have the route answers 404, which the primary reports as
  "unsupported" (update the agent).

The `managed` list on `hostCwdsMeta` records the hosts whose `hostCwds` entry is a
Mullion-created clone (an operator re-mapping or clearing that host removes it).

**Lazy materialization (#2243).** A git project (it has a normalised `origin`) does not
need a `hostCwds` entry on every host any more. In automatic placement and for a
targeted launch, an online host with no path for the project is a candidate marked
`needsCheckout` instead of being excluded with "the project has no path on this host":

- It is still excluded when the host **reports no projects roots** (nothing to clone
  into), when its role, platform, capability or agent-CLI steering excludes it, and
  for a **non-git project** (no origin) — those are never cloned. A host whose roots
  are not known yet (an agent too old to report them) fails open; the clone then
  reports `no-roots` itself.
- A host that already has a checkout **wins a tie** on load; a lightly loaded host
  that needs a clone still beats a busy one that has the repo.
- A targeted launch or task requirement that matches a `needsCheckout` host waits
  (transient) rather than failing.
- The clone is an **in-memory background job** keyed `(project, host)`
  (`services/checkout-materialize.ts`), never held inside an HTTP request or a Task
  Master tick. A second request for the same pair joins the running job. States:
  `cloning`, `done`, `failed{reason, detail}`. On success the path is written to
  `hostCwds` and the host added to `hostCwdsMeta.managed`; a path the operator mapped
  while the clone ran wins. The job map is not persisted: after a restart the next
  placement simply starts the clone again (the clone endpoint reuses a finished repo).
  The clone URL is the project's `origin` rewritten to https.
- **Sessions.** `POST /api/sessions` answers **202** `{preparingCheckout: {projectId,
hostId}}` when placement picked such a host: no session row is created. The web
  launcher shows "Preparing checkout on <host>…", polls
  `GET /api/projects/:id/host-checkouts/:hostId/materialize` (`idle | cloning | done |
failed`, with `cwd` or `reason`/`detail`) and re-submits the same create, which now
  finds the path; a failure is shown with its detail. `POST` on the same URL starts
  (or joins) a job explicitly. Every other caller of `createSessionRecord` (control
  socket child spawns, branch previews, Task Master's reconciler and reseed) gets a
  `preparing-checkout` refusal ("preparing checkout on <host>") instead of a 202.
- **Task Master.** A claim whose placement needs a checkout starts or joins the job and is
  **held** with the reason "preparing checkout on <host>"; the next sweep tick
  continues once the path exists. A failed job is reported once as a failed attempt
  (the usual dispatch backoff), and the next attempt starts a fresh job.
- **Pre-provision.** A project's `preProvision` (`none` by default, `all`, or a list of
  host ids; Edit project → Placement) clones the checkout ahead of time. The primary
  sweeps every 10 minutes and when a host comes online, starting jobs for the online,
  un-parked hosts it selects that match the project's platform and capability flags and
  report projects roots. A burst host is skipped unless the project allows burst hosts
  or names it in its allowed hosts, whatever `preProvision` says; Edit project shows
  which selected hosts are skipped and why.
- Managed clones never come back as a **suggestion** (below): detection skips any path
  that is already some project's `hostCwds` entry.
- After a successful clone, `runJob` starts the project's setup recipe (#2245) on that host,
  fire-and-forget, with the log keyed `checkout-<projectId>`.

**Setting up a new tree (`POST /internal/run-setup`).** A project's [setup recipe](configuration.md#setup-recipe-for-new-worktrees-and-clones)
runs on the host that owns the new worktree or clone, not on the primary. The
primary posts `{cwd, recipe, logKey}`; `cwd` is checked against the
agent's `PROJECTS_ROOTS`, `logKey` is a filename stem (never a path), and the agent
runs `sh -c <recipe>` (on Windows, Git Bash's `bash -c`) in `cwd`, writing `<sessionsDir>/<logKey>.setup.log` on that
agent. It always answers 200 with `{outcome, exitCode, logPath, detail?}`, where
`outcome` is `ok`, `failed`, `timeout` or `busy` (a run is already in flight in that
directory, so nothing started); a recipe failure is an outcome, not an HTTP error. The
primary never waits on it for an agent session: the session starts at once and its
`setup_status` flips when the call returns. A **dock** session (a dev server) is the
exception (#3588): the primary waits for the call before it spawns the session, with
the log keyed `dock-<n>`, and a non-`ok` outcome fails the start; on `busy` it asks
again every 2 s until the other run is done. An agent older than #3588 rejects the
`dock-<n>` key, which fails such a start until the agent is updated. `GET /internal/setup-log?logKey=` returns the log's tail for
`GET /api/sessions/:id/setup-log`. An agent too old to have either route answers 404,
reported on the session as a failed setup.

This only adds the endpoint and the `managed` list on `hostCwdsMeta` (the hosts
whose `hostCwds` entry is a Mullion-created clone; an operator re-mapping or
clearing that host removes it). When a clone happens is a separate feature.

**Detecting the checkout (#2090).** You do not have to find and type those paths.
`GET /api/projects/:id/host-suggestions` asks every other host that is online and not
parked (and that the project has no entry for) which of its clones look like this
project, and the answer is only ever a **suggestion**; nothing is written:

- A clone is an **`origin` match** when its `origin` remote and the project's are the
  same repository once normalised: `git@github.com:o/r.git`, `https://github.com/o/r`
  and `ssh://git@github.com:22/o/r/` all compare equal, on any forge, and the host and
  path are compared case-insensitively. A fork or an unrelated repo that merely shares
  the directory name is **not** suggested.
- A clone with no `origin` (or from an agent too old to report one) whose directory
  name equals the project's is a weaker **name match**: suggested, never auto-filled.
- A linked worktree or submodule (`.git` is a file) is never offered, and two clones
  with the project's origin on one host are flagged **ambiguous**.

The project's own origin is read from its checkout (or, for a project on a remote host,
from that host's discovery), so a project whose path is outside its host's project
roots has no origin to match and gets name matches only.

**In the UI.** Open **Edit project**: a host row with no path shows "Detected on `<host>`:
`<path>`" as a one-click button (or several, when more than one clone matches; a
name-only match is labelled "same name only"). Clicking it fills the field; nothing is saved
until you save the dialog. A path Mullion filled in on its own carries an **auto-detected**
badge until you save the dialog, which keeps it. Settings → Projects & discovery has the
**Auto-detect checkouts on other hosts** switch and a **Detect** button that runs the sweep
on every host now, one host at a time. If the server rate-limits it (that route allows 10 calls a
minute), it stops, says how many hosts it did not ask and how long to wait, and does not count
them as unreachable.

**Adding a second host's checkout does not create a second project (#2231).** Adding a
repository that already has a project attaches it instead:

- `GET /api/projects/discover?hostId=…` marks a candidate `isRegistered` when its path is
  a project's `cwd` on that host **or an entry in any project's `hostCwds`**, and adds
  `matchedProject: { id, name, hostId, reason }` when its path (`"path"`) or `origin`
  (`"origin"`, any forge) belongs to an existing project (`hostId` is that project's own
  host). Sidebar → Discover projects then offers **Add as checkout of `<project>`** (not for
  a second clone on the project's own host), with **Create a separate project anyway** as the
  secondary action. The origin lookup is best-effort: projects are read in parallel, each
  host gets a few seconds to answer, and a host that cannot be reached is matched by path
  only, never an error.
- **What counts as "the same origin"** for this check is stricter than the suggestions above:
  host, path **and a non-default port**, with host and path compared case-insensitively (`gitea.local:2222/team/app` and
  `gitea.local:2223/team/app` are different repos). A scheme's default port (ssh 22, https 443) is ignored, and so is the transport: `git@host:o/r` and `https://host/o/r` match. A
  repo cloned over two transports on a custom port is therefore not caught — it just
  gets no 409.
- `POST /api/projects/:id/host-checkouts { hostId, cwd }` is what the first action calls: it
  writes the path into that project's `hostCwds` (marked as set by the operator, not
  auto-detected). It answers:
  - **400** for an unregistered host, a path that is not absolute (or has a `..`), the
    project's **own** host (a second checkout on the same host is a deliberate separate
    project), or a project that already maps `MAX_HOST_CWDS` hosts;
  - **409** `HOST_PATH_ALREADY_MAPPED` when the project already has a **different** path on that
    host (it is never replaced here; edit it in Edit project);
  - **409** `DUPLICATE_PROJECT` when the path already belongs to **another** project.
- `POST /api/projects` answers **409** `{ code: "DUPLICATE_PROJECT", existingProjectId,
existingName, existingHostId }` when the new `cwd` (or a `hostCwds` entry) is already a
  project's, or has its origin, and does so **before** any directory is created. The Add
  project dialog then offers the same two choices (attach is hidden when `existingHostId` is
  the host you are adding to). Send `allowDuplicate: true` to create the project anyway.
  `PATCH /api/projects/:id` runs the same check when `cwd` or `hostCwds` changes (the project
  itself is excluded); `allowDuplicate` is not by itself a field to update. Saving never
  waits on another host: this check compares only with projects on **this** machine's
  origins, and a path match works for every host.

**Merging a duplicate that already exists** (issue #2232). A project created before the gate above
(a macbook-pinned project next to the original) is folded into the older one:

- `GET /api/projects/duplicates` groups projects by the same origin key the create gate uses;
  the **survivor** is the oldest (by `createdAt`, then id). Each duplicate carries what would
  move (`counts`) and, if it cannot be merged right now, a `refusal`. Settings → Projects shows
  them as a banner with a confirm that counts the tasks, running sessions and previews.
- `POST /api/projects/:id/merge { into }` merges `:id` into `into`, in one transaction, and
  returns the survivor. The survivor gains the duplicate's `hostId` → `cwd` in `hostCwds` (set
  by the operator; a different path already mapped for that host is never replaced). Its null
  settings (`autoApprove`, `mergeOnApprove`, the default agents, `maxAutoReturnRounds`,
  `conventionalCommitTitles`, `autoTagRelease`, the inject flags, `devServerUrl`, `autoFetch`)
  are filled from the duplicate; a value the survivor already has wins, and `placement` stays
  the survivor's.
- Sessions move **including running ones** (the live local sessions are re-keyed in memory too): a session is identified by its host and dtach
  socket, and the survivor now maps the duplicate's path, so its cwd keeps resolving. Browser
  panes, devices, saved URLs, preview targets and previews move too (a preview whose branch the
  survivor already has is dropped); on a browser-cookie label or project-tooling clash the
  survivor wins. The duplicate's webhook row is dropped **without** unregistering the hook, which
  the survivor shares. Tasks: see [`tasks.md`](tasks.md#merging-two-projects).
- **409 refusals**, nothing changed: `NOT_SAME_REPO` (origins differ or are unreadable),
  `MERGE_SAME_HOST` (two checkouts on one host stay two projects), `MERGE_HOST_PATH_CONFLICT` (the
  survivor maps that host to a different path), `MERGE_HOST_CWDS_LIMIT`, and
  `MERGE_STACK_IDENTITY_CONFLICT` (both have an active docker-stack session),
  `MERGE_LIVE_TASK_CONFLICT` (a live task for the same issue in both projects) and
  `MERGE_SAME_PROJECT`.
- Browser-local state may still name the deleted project (dock pins, the active project, the
  collapsed flags) and a saved layout may hold its `file-editor-<id>` panels (or a retired `project-hub-<id>` one).
  The backend never parses a layout, so the dock ignores unknown ids and the app closes such
  panels once the project list has loaded.

**Auto-fill (opt-in).** `settings.autoDetectHostCheckouts` (off by default; Settings →
Projects & discovery) lets Mullion fill the map in for you: when a host comes online
(first contact or after being unreachable — an enrolled agent is picked up by the next
heartbeat sweep) and on `POST /api/hosts/:id/detect-checkouts` ("Detect now"), each
project with **exactly one** origin-matching clone there gets that path. It is off by
default because `hostCwds` is also where session-scoped children may be sent. Rules:

- It **never overwrites** an entry, re-reading the row in the same transaction that
  writes it, and adds at most 20 mappings per run.
- It never fills an ambiguous host, a name-only match, a path that is not an absolute
  POSIX path, or a host the **operator declined**: removing a host's path in Edit
  project (or clearing the map over the API) records the host as declined, and a later
  save that sets it again un-declines it. A declined host is still shown as a
  suggestion.
- It trusts what an agent reports about its own clones (including `origin`), and that
  is not free: a `hostCwds` entry is what makes a host a **placement and spawn
  candidate** for the project, so a host that lies about its `origin` can get that
  project's sessions, and the code they check out, sent to it. The host is one you
  registered, and turning the setting on is your only gate; the single-match rule, the
  per-run cap, the validation below and the badge and log line bound and expose it.
  Replies are validated (a list of well-formed entries, bounded in number and length),
  and a path is only suggested or stored when it is absolute POSIX with no control
  characters or `..`.
- A project's declined hosts are forgotten when the host is deleted and capped at 64.
- Saving replaces the whole map. The Edit project dialog therefore re-reads the project
  when you save and keeps a host the sweep added while it was open; a script that PATCHes
  `hostCwds` should read the project first and send the map back whole, or an entry
  added in between reads as a removal and that host is declined.
- Each addition is logged (`[host-checkout-detect] auto-filled hostCwds`) and recorded
  in the project's `hostCwdsMeta.auto` (the API returns `hostCwdsMeta` with `auto` and
  `declined` lists), until an operator saves the map, which acknowledges it.
- `POST /api/hosts/:id/detect-checkouts` answers `{ enabled, added }`, plus
  `skipped: "offline" | "drained"` when the host could not be asked, so "Detect now" can say
  that instead of "nothing found".

The worktree follows the session: it is cut from the project root **on the
host the session runs on**, so the agent's working directory always exists
where the agent is. So is the base ref the branch is cut from: it is resolved
**on that same host**, against that host's own clone (which is fetched first),
so a worktree is never cut from a SHA its clone has never seen. If that host
cannot answer — it is unreachable, or its agent is too old to resolve a base
ref at all ("upgrade it") — a Task Master claim is not cut from a guessed
`HEAD`: the task waits in the queue with the reason recorded, and is retried
until the host can.

**Background fetch of Mullion-managed checkouts.** The auto-fetch sweep
(`gitAutoFetchIntervalSeconds`, per-project `autoFetch`, honored exactly as for
the project's own host) also runs `git fetch` on each `hostCwds` entry whose
host is listed in `hostCwdsMeta.managed` — a clone Mullion created itself — so
those checkouts do not go stale between worktree cuts. A user-mapped or
auto-detected entry is never fetched or pulled by the sweep; nothing is ever
fast-forwarded. A host whose heartbeat is not `online` is skipped quietly
(debug log) and retried on the next tick; other failures warn as usual. The
primary resolves the project's repo read token and sends it in an
`x-mullion-git-token` header on `GET /internal/git-fetch` (never the query
string); the agent passes it to git as `http.extraHeader` and redacts it from
any output. An agent too old to know the header ignores it and does a plain
fetch. The agent's clone-busy guard applies, as for every other git route.

A task's sessions share one host. The worker decides it (the placement
decides), and the reviewer and the rebase worker join it, because they read
the worker's worktree.

**Promoting a session to a worktree** (`promote_to_worktree`) is not re-placed.
The worktree is cut on the host the source session runs on, from the
project's path on that host (or from the session's own directory when that is
a different repository), and the replacement session is pinned there
even on an `auto` project — its `cwd` only exists on that machine. If the
project has no path on that host (`hostCwds`) and the session has no directory
of its own to cut from, the promote is refused (409).

A Task Master issue can also _require_ a platform or host (`Platform: darwin`,
`Host: <id>` in its body; [tasks.md](tasks.md#where-a-task-runs-platform-and-host),
#1954). That uses the same filter as `--host` / `--platform` on a child spawn,
so the same prerequisite applies: the target host must have the project (an
entry in `hostCwds`, **Edit project → Also lives on**) or, for a Git project,
be able to clone it, and be online and not parked. A burst host qualifies,
because the task named it. When no host exists that could ever match (no such
host or platform, or none has the project or can clone it) the
task is failed with the reason; when one exists but is not eligible right now
(offline, parked, no capacity reading yet) the task is **held** and starts once
it is (#2006). It is never run on a host where it would break.

**How the choice is made.**

- _Unattended_ sessions (a Task Master worker or reviewer) get **no local
  bonus**: the goal is to move that work off the primary onto the least
  loaded eligible machine.
- _Interactive_ sessions are **local-preferred** — terminal latency matters
  to a human at a keyboard — and spill to another host only when the local
  one is not eligible. The preference applies when the project's own host is
  the local one, i.e. when the checkout is already here; a project that
  lives on a remote host follows the same least-loaded rule as an unattended
  one, because "local" is not where its code is.
- Hosts are compared by **load per core**, not by raw load: load 4 on a
  16-core machine is a quarter of its capacity, load 4 on a 4-core machine
  is all of it.
- A **Windows** host has no load average, and a **Linux container**'s can be
  the whole physical server's, so both report the average number of busy
  logical cores over about the last minute, from 0 to the core count: a fully
  busy one is about 1.0 load per core, an idle one about 0. See
  [Capacity reporting](#capacity-reporting).

**Placement never fails a spawn.** If no host is eligible, the project's own
host is used and the session starts anyway — a placement is an optimization,
never a gate. Every decision records why it was made (_"least loaded:
mac-mini at 1.2 load on 12 cores (0.10 per core)"_), on the session row
and in the server log, so it can be explained rather than guessed at.

**Parking a host.** A host can be _parked_: it takes no new work, so the
placement policy stops choosing it. Parking is a **flag, not an action** —
no session is killed, no worktree removed, no agent contacted, and a parked
host stays perfectly usable for **manual** placement (a project still pinned
to it, or a session you start there yourself). It is a column, so the
decision survives a primary restart.

Park one from **Settings → Hosts** (the row's kebab menu), or over the
API: `PATCH /api/hosts/:id` with `{"drained": true}`.

### Overloaded hosts

The task limit per host (**Max task workers**) is a fixed number. On top of it,
each host decides for itself whether it can take **one more task**, from what it
measures, with or without background sessions on it. It is overloaded when one
of these has held for 60 s:

- **Too little processor time.** The cores left for tasks (the host's cores,
  less what everything else uses, less the 10% reserve, and at most the
  guaranteed ones), divided by the working sessions plus one, are below 2. On a
  host with fewer than 4 guaranteed cores this applies only while a session is
  working, so that it can always clear. High processor use alone is not
  overload: one busy test run on an otherwise idle host is what the cores are
  for. Where the server may use fewer CPUs than the machine shows (CPU affinity
  or a quota), what everything else uses is not known and the guaranteed cores
  are what is left.
- **Too little memory.** Less than 10% of the host's memory is free, or the
  background sessions use over 90% of their memory limit. On macOS the free
  memory includes what the system can reclaim, read from `vm_stat` at most every
  10 s.
- **Slow to respond.** Starting `git --version` took longer than 2 s in two
  checks in a row. A host checks once a minute, only while a background session
  is alive and never two at a time; a check stopped after 10 s counts as slow.
  The two checks already span the 60 s. `git` and `vm_stat` are never started on
  the server's own thread, and a shutdown waits until a running one is gone.

It ends once none of them has held for 60 s. The reason is the one the overload
began with. The thresholds are in `RESOURCE_THRESHOLDS`
(`src/services/resource-manager.ts`), and the host reports the result as
`resources.overloaded: { reason, since }` (see
[Capacity reporting](#capacity-reporting)).

An overloaded host takes no new **task worker**, after every other placement
rule: `host desktop is overloaded: starting a program takes 4 s`. That covers
`auto` projects, `pinned` ones, a task's `Host:`/`Platform:` choice and a
queued retry. Sessions you or a coordinator start are not affected, and nothing
running is stopped or moved. When every otherwise eligible host is full or
overloaded, the task waits as for a free worker slot (see
[tasks.md](tasks.md#a-queued-task-that-cannot-dispatch)).

A host counts as **not** overloaded when nothing says it is: an older agent that
does not send the field, or a report older than 2 minutes (or three heartbeats, if
that is longer). When the last
background session ends, the check of program starts stops and its results are
dropped; an overload that had begun still lasts until no rule has held for 60 s.

### Dispatching a child session to another host

Automatic placement chooses a host for you. A coordinating session can also
**name** one: `spawn_child_session` (MCP) / `mullion session spawn-child`
(CLI) take `host` (a host id) or `platform` (`darwin`, `linux`, `win32`) —
for example, a Linux session handing Xcode or iOS-Simulator work to a Mac
agent:

```bash
mullion session spawn-child --command claude --platform darwin --isolate \
  --initial-prompt "run the iOS build and fix what breaks"
```

Unlike automatic placement, **a target is a hard requirement**: if no host
matches, the spawn is refused with a **409** (`no eligible host matches
platform darwin`) instead of falling back to the project's host, because a
Mac-only job on the Linux fallback would just fail later. The message names
only the target you asked for, never other hosts. A host is eligible when it
is online, not parked, has reported capacity, and **has the project**: its
checkout is in the project's `hostCwds` map (`PATCH /api/projects/:id`), or the
project is a Git repository and Mullion clones it there first
([Lazy materialization](#automatic-placement)). A target works for a `pinned` project too — it
does not depend on the placement mode — and the usual load-per-core rule
chooses among the hosts that match.

`--isolate` (`isolate: true`) gives the child its own fresh worktree on the
host it runs on: a new `mullion/child-…` branch cut from the default base
ref, **resolved on that host**. The remote child commits and pushes that
branch; the coordinator fetches and reviews it. `--isolate` cannot be
combined with `--cwd`. When the child ends, Mullion removes the worktree
directory **on that host** itself — once its branch is pushed (`git push -u
origin <branch>`, so it has an upstream) or merged, and its tree is clean; the
branch is always kept. A worktree that is not ready yet (unpushed commits,
uncommitted changes, another session inside it) is left in place with the
reason on the session row (`worktreeKeptReason`) and retried every half hour,
so telling the child to commit and push `-u` before it finishes is all it takes.
See [Isolated session worktrees](disk-cleanup.md#isolated-session-worktrees).

**Across projects** (#2110). A coordinator project's sessions can aim the child at a
_different project_ with `--project <id|name>` (**Edit project → This project coordinates**,
off by default; it can be limited to a list of projects, and each project can refuse
coordinators under **Accepts children from other projects**, #2123/#2124).
`--host`/`--platform`, `--isolate` and the worktree then follow the
**target** project: its `hostCwds` (or a clone of it, for a Git project) decides which
hosts are candidates, and the worktree is cut from _its_ checkout on the chosen host. So a
coordinator in one project can hand macOS-only work in another project to the Mac, provided
that project has a path there or can be cloned there.

In the sidebar (and the phone/tablet session picker) the child stays in the _target_
project's group, at the top level: each project's tree is self-contained, so nothing nests
across projects. A **"spawned by <coordinator> · <project>"** marker on the child's row
links back (#3456): a click opens the coordinator as clicking its own row would, and expands
its project if that is collapsed. An ended coordinator is still a link, dimmed with "ended";
a killed or deleted one is plain text, "spawned by a removed session". The coordinator's own
row carries a count-only **"+N in other projects"** badge (live children elsewhere; the
tooltip names the projects). Same-project children keep their nesting and get no marker.

While the coordinator is open in the workspace, the desktop sidebar keeps the target project in
its tree even when that project is neither tiled nor pinned, for example after the child's pane
is closed. A project that is there only for this reason lists the coordinator's live children,
not its other sessions. It goes back to "Other projects" once those children end or the
coordinator's pane closes. The Dock's columns are unaffected: they stay tiled + pinned.

**No folder-trust stop for an unattended Claude child** (#2091). Claude Code
asks "Do you trust this folder?" the first time it opens a directory, and
`--dangerously-skip-permissions` does not cover that question, so a fresh
worktree on a host that has never trusted the project would otherwise sit at
it until someone answered in the dashboard. When a Claude Code session is
launched with permissions skipped (which a child spawned by an unattended
coordinator is), the agent on the child's host records the trust for it first:
in that host's own `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`),
under the project's **main checkout** — the entry Claude itself writes for a
worktree, spelled as Claude spells it (on macOS the on-disk casing, in Unicode
NFC) — so it covers every worktree cut from that checkout and the next
spawn finds it already trusted. The write takes the same lock Claude holds on
that file and keeps every other entry as it was (the file is re-saved with
2-space indentation). A launch **without**
skipped permissions still gets the dialog, and a host where Claude Code has
never run (no `~/.claude.json` yet) is left alone: its first-run onboarding
comes first. If the file is locked by a running Claude at that instant, or is
not valid JSON, nothing is written and the dialog appears, as before. Codex
and agy children are pre-trusted the same way, each in its own settings.

Claude Code's trust is recorded on the **checkout** and **persists**: it is not scoped to the
unattended session that triggered it. It is the same decision as answering "Yes, I trust
this folder" once, so afterwards an interactive launch in the checkout, any of its
worktrees or any subdirectory also skips the dialog, and the repository's own
`.claude/settings.json`, hooks and MCP servers are trusted for them. A branch a child
checks out can change those files, so only enable unattended Claude children on
projects whose repository you would trust that far. Entries are one per checkout (not
one per worktree) and are never pruned; as of Claude Code 2.1.x it does not prune its
`projects` entries either.

Supervising a remote child from the coordinator works with `session wait`,
`session children` (each row carries its `hostId` and `placementReason`),
`session logs`, `session interrupt` and `session kill`. `session prompt` and `session wait-output`
work too and run on the child's host. `session prompt --wait` ("type it and
tell me when the turn ends") works as it does for a local child (#1962): the
child's host reports its own event counter and whether a prompted turn is in
flight, so a `--wait` is refused with `agent_busy` while the child is
mid-turn, and a stale "finished" from the previous turn cannot satisfy it.
Each check of a remote wait is one request to the child's host per second.
Alternatively send the prompt without `--wait` and wait on its output with the
reply's `outputOffset` as `--after-offset`. See [Current
limitations](#current-limitations) for what is still missing.

### Seeing it in the UI

**The fleet's capacity — Settings → Hosts.** Every host row carries its
platform, how many things it can do at once, its 1-minute load average and
how much memory is free. Two rules the display keeps:

- **A host that reports no capacity shows _unknown_, never zero.** An older
  agent build (or one that has not been polled yet) simply has no reading —
  and a zero load would read as "this machine is idle", which is the one
  thing a missing reading must never say.
- **A reading is a reading, not a fact.** Capacity is cached on the
  heartbeat sweep, so a host that stopped reporting keeps its last numbers
  — shown, but marked with their age (_"reading from 3 min ago"_).

**Paths on other hosts — Edit project.** Under the placement control, **Also
lives on** lists every other registered host with its platform and a path
field: the project's checkout on that host, or empty for "not there". Only
hosts with a path are ever candidates — for automatic placement and for a
session that asks for a host or platform (see [Dispatching a child session to
another host](#dispatching-a-child-session-to-another-host)). The dialog
refuses a relative path and sends nothing when you did not touch the rows.

**The placement control — Add/Edit project.** A project's mode is chosen in
the same dialog as its name and path: _On a chosen host_ (today's
behaviour, the default) or _Automatic_. Choosing _Automatic_ shows a **live
preview** of where a new session would land and why:

> Right now a new session would land on **mac-mini** — least loaded: 1.20
> load on 12 cores (0.10 per core).

The preview is the server's own decision, run by the same function the spawn
path uses — so it cannot promise something the placement would not do. It
is a **now** reading (load moves between the preview and the spawn), and it
is answered without placing anything: a preview announces no decision and
writes nothing. Two shapes, one decision: an existing project is asked
about by its id (with the mode it is being asked _about_, not the mode it
is stored as — turning the mode on is the point of the control), and the
create-project dialog asks with the host and mode it would save, before
the project exists.

The reason for a session that was _already_ placed is a different thing —
that decision is made at spawn time, so it is recorded with the row
(`sessions.placementReason`, issue
[#1724](https://github.com/s3ntin3l8/mullion-session-manager/issues/1724)).
**The session's host badge carries it in its tooltip** — the same place that
answers _which_ host, so _why_ is one hover away rather than a log file:

> least loaded: mac-mini at 1.20 load on 12 cores (0.10 per core)

A session with no recorded reason — a row written before placement existed —
keeps the older tooltip, _"Runs on host: mac-mini"_. A **pinned** session
does have one: the pinned path short-circuits the policy but does not skip
the record, so its reason reads _"pinned to the project's host mac-mini"_.

The reason is the placement decision's own words, so it says what was
actually decided rather than a summary of it. It names the host by its
**id** — the policy knows ids, not names, and a remote host's id is a
UUID — so the badge's friendly name replaces it in the tooltip: the
operator knows _"mac-mini"_, not _"3f2a9c1e-…"_.

## Treat agent credentials like credentials

An agent accepts `/internal/*` requests — including `/internal/ws/attach`,
which runs `${SHELL} -lc "<command>"` — only from its own outbound channel
(issue #3618): the channel is authenticated by the agent's machine credential,
and its replayed requests carry a token that never leaves the agent process.
A leaked machine credential still lets someone impersonate the agent to the
primary, so guard it. A pairing code is one-time and is never an inbound bearer
credential; the `agent-identity.json` it is redeemed into is long-lived and
renews itself, so treat it as the durable secret it is — real entropy, an
owner-only file, and re-pair rather than copy it to another host.

Task Master's promotion path (`#484`) sends a **GitHub credential** (the
shared PAT/OAuth token, or a short-lived App installation token when one is
configured) to a task's own host, once per push, over this same signed,
IP-pinned channel — `POST /internal/git-push`, never logged. This is not a
new trust boundary: an agent host already runs the task's own CLI/coding
agent inside that checkout with full filesystem access, so it already has
the means to read `.git/config` or exfiltrate any credential it's handed by
other means. It is, however, a widening of _what_ actually crosses the
wire to that host on a routine push, not just at claim/worktree time —
worth knowing if you're reasoning about what a compromised agent host could
observe.

## What this does and doesn't protect against

Managing hosts (`PATCH`/`DELETE /api/hosts/:id`, minting pairing codes) is an
admin-only, authenticated config action — the same trust level as editing
`PROJECTS_ROOTS` — not user input crossing a privilege boundary. The primary
never dials an agent: it stores no address for one (issue #3619), and reaches
it only over the outbound channel the agent opens with its machine
credential. So there is no stored host URL that could be pointed at a
credential-leak target (link-local, cloud instance metadata) and nothing to
validate on register or pair; a `baseUrl` an older agent still sends is
ignored. Treat pairing codes and automation tokens as trusted-admin-only
secrets, because redeeming one is what lets a machine into the fleet.

## Failure behavior

An unreachable agent's sessions are reported as unknown, never treated as
exited — a network blip must never look like every session on that host
died. Deleting a host with existing projects requires either moving/deleting
those projects first, or `?cascade=true`, which best-effort terminates
sessions before removing the rows (best-effort because an already-unreachable
agent can't be told to terminate anything, and that can't block removing an
otherwise-useless host row).

A session can run on a different host than its project, so each terminate goes
to the session's own host. Deleting a project terminates its sessions wherever
they run. A cascade host delete terminates the sessions of that host's projects
wherever they run, and the sessions placed on the deleted host from projects
that live elsewhere (those rows stay, as `killed`). In both cases only sessions
that may still be running are sent one: `active` ones first, then `killed` ones
whose host has not confirmed the stop. At most three run at once per host, and
no further one is started on a host after 90 s. A terminate that fails or is not
sent is logged with the host and session id and is not retried.

### Graceful deregistration on shutdown

A self-registered agent traps `SIGTERM`/`SIGINT` (the same signals a
`systemctl --user stop`/`restart` sends) and, before exiting, calls
`POST /api/internal/deregister` on the primary with its current session
credential — a request bounded to ~2 seconds and entirely best-effort: an
unreachable primary never blocks or delays the agent's own shutdown, and the
heartbeat sweep below ("Health monitoring") is still the fallback for an
ungraceful exit (a crash, `kill -9`, or a network partition). The effect is
purely a faster status update — a clean shutdown reflects as offline in
Settings within the
request's own round-trip, instead of waiting on the heartbeat's 3-missed-ping
window.

This is deliberately **status-only**: unlike `DELETE /api/hosts/:id
?cascade=true` above, it never terminates the host's live sessions. Every
dtach session an agent hosts is bootstrapped into its own detached scope
specifically so it survives an agent process restart — a `systemd-run` scope
on Linux, a detached `dtach` master on macOS (see `deploy/mullion-agent.service`
and the macOS scope backend) — and this shutdown hook fires on _every_
graceful `SIGTERM`, including a routine restart during a redeploy, not only
a permanent decommission. Cascade-terminating sessions there would kill
them on every routine restart, defeating that guarantee; an admin who
actually wants a host's sessions terminated already has the cascade-delete
path.

The session credential itself is revoked, though — the primary clears it
outright rather than just marking the host offline in the live tracker, so
a session that just said "I'm going away" doesn't remain a valid inbound
credential until its 24h TTL naturally expires. This costs nothing: a
self-registered agent is stateless and always re-establishes a brand-new
session from its bootstrap credential on its very next boot, so nothing
depends on the outgoing one staying valid.

A manually-registered, static-token-only host has no session credential and
therefore no deregistration call to make at all — it degrades silently to
heartbeat-only detection, exactly as it did before self-registration
existed.

### macOS agents: sleep and wake

macOS **suspends** a laptop's processes when it sleeps; it does not kill
them. A Mullion agent on a sleeping Mac therefore comes back with its
processes intact — the live sessions are still there, in their detached
`dtach` scopes — but with its network severed and every timer it had pending
overdue. Three consequences follow, and they are worth separating because
they are often confused.

**1. A sleeping agent makes no progress.** Its sessions are alive but
_stalled_: the agent's process is not running, so nothing it drives is
either. So "offload work to an idle machine" realistically means "offload to
a machine that is **open**". A sleeping host is not spare capacity, and the
fleet UI will show it as such.

**2. The primary notices, and reconnects.** The heartbeat ("Health
monitoring" above) misses three pings — about 90 seconds at the 30s default —
and the host reads **offline**. That is health only: it is in-memory state,
and it never touches a session row. A sleeping host's sessions read
**unknown**, never `dead` and never `exited` — the same rule as any other
unreachable agent, and the reason a network blip never looks like every
session on that host died.

Because a sleep severs the network **without a FIN**, the primary's sockets
to that host are _half-open_: they report as open and never emit `close`,
which is the only event the reconnect loops re-arm on. So when the heartbeat
sees the host come back, it forces those connections closed and reopened
(the same `forceReconnect` path a rotated credential uses). Without that, the
host would show as online while the primary's connection to it stayed wedged
on a dead socket.

**3. The agent revalidates its credential.** An agent's session credential
can be revoked or rotated while it sleeps. On waking, it revalidates
immediately rather than waiting for its next renewal tick — a credential TTL
is measured in hours, and a host that slept for a night would otherwise come
back holding a credential that had already expired.

If the credential was rotated on the primary, the agent re-reads its own
`.env` (the file `scripts/run-with-env.sh` sources) and picks up the new
value, so it recovers **without a redeploy**. Rotate the secret on the
primary and update the agent's `.env`; the agent notices on its next wake.
An agent whose `.env` still holds the old value simply keeps retrying with
it, exactly as it would have before.

#### Keeping an open Mac awake

macOS idles an idle laptop into sleep, and a sleeping machine runs nothing.
While it has live sessions, Mullion holds a `caffeinate` power assertion so
an **open** Mac does not idle-sleep mid-work:

```
caffeinate -dimsu -w <pid>
```

The assertion is held **only while there are live sessions** — an idle but
installed agent still lets the laptop sleep. Set `MULLION_KEEP_AWAKE=false` in
the agent's `.env` to turn it off entirely (useful on a battery-powered
laptop on a long train ride).

Note what this does **not** do: `caffeinate` cannot keep a machine awake
with its **lid closed**. macOS suspends a closed lid regardless of any power
assertion (unless the machine is in clamshell mode — closed, plugged in, and
running an external display). For a closed-lid host, configure the machine
itself:

```
sudo pmset -a sleep 0     # never sleep on idle
sudo pmset -a womp 1      # wake on network access
```

Both change the _user's_ power settings and need `sudo`, so Mullion
documents them rather than running them. `pmset -a sleep 0` is the one that
matters for an unattended agent: it stops the idle-sleep that would
otherwise suspend the host between tasks.

#### What to check on real hardware

None of the above can be established on Linux CI — a lid-close suspend, a
`caffeinate` power assertion and `pmset`'s sleep policy only exist on a Mac.
`scripts/macos-sleep-wake-check.sh` checks what it can without an install
(does `caffeinate` hold an assertion, does it release it when terminated,
what is the host's sleep policy, do the launchd templates still carry the
keys the deployment depends on, does a `dtach` master survive a
suspend/resume proxy), and measures whether the monotonic clock advances
across a real suspend — the one question the code deliberately refuses to
assume. The rest is the checklist in the validation issue.

### macOS as a primary

A Mac can be the **primary** of a mixed fleet, not just an agent — issue
[#1720](https://github.com/s3ntin3l8/mullion-session-manager/issues/1720),
roadmap 8.6.

**What is the same as on Linux.** The primary's extra surface is small:
SQLite, `@fastify/static`, the product routes (which shell out to `git` or go
through the `SessionBackend` seam), the GitHub integration, Playwright, and
Docker detection are all cross-platform. The macOS **launchd** deployment —
`deploy/launchd/com.mullion.primary.plist` — is the counterpart of the
systemd unit, and `deploy/install.sh` picks it from `uname -s` and skips the
systemd prerequisite checks on darwin.

**Installing a Mac needs no clone.** The release tarball ships `deploy/`, so
a Mac (like any host) can be installed straight from a published release:

```sh
curl -fsSL -o mullion-install.sh \
  https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.sh
sh mullion-install.sh --role primary ~/opt/mullion
```

The bootstrap fetches the release, verifies its checksum, and runs the
`deploy/install.sh` inside it — the same installer the clone path runs. See
[`deploy/README.md`](../deploy/README.md)'s "Installing without a clone".

**What is different.** A macOS primary's **local** sessions run under the
darwin scope backend — the same detached `dtach` backend an agent's sessions
use — so every local session on a Mac dogfoods the macOS scope path. The
backend is chosen from the **host's own** platform, never negotiated between
hosts, so a primary and its agents never have to agree on anything.

**The topology is OS-agnostic.** The enrollment protocol is
agent-dials-primary (`MULLION_PRIMARY_URL` plus the paired
`agent-identity.json`) and carries no OS assumption. So **macOS-primary + Linux-agents** is a valid
topology: the `hosts` table's `local` row simply becomes the Mac, and
`resolveSessionHostId` keeps working unchanged. A session an agent runs shows
up in the primary's list under the **agent's** host id, and the terminal
attach proxies to whichever host the session actually lives on.

#### The device panel on macOS

The device panel ([`device-panel.md`](device-panel.md)) works on macOS with
`DEVICE_ENABLED=true`, for physical Android phones, Android emulators, and iOS
Simulators:

- **Physical** devices — an Android phone over adb wireless debugging — need no
  scope (`adb` is the only binary used), including the mDNS scanner that finds
  pairable phones.
- **Emulators** run as a detached, launchd-reparented process tracked by pid and
  start time in the device's marker file, so they survive a Mullion restart the
  way a session's dtach master does and are recovered on the next start. The
  scope is chosen on the host that owns the emulator, from its own platform
  (`getDeviceScopeBackend`), like the session scope.
- **iOS Simulators** require a macOS host with `DEVICE_IOS_ENABLED=true`, the
  `xcode` capability, and an executable `DEVICE_IDB_COMPANION_PATH` — see
  [`device-panel.md`](device-panel.md#ios-simulator).

The Linux scope is a `systemd --user` unit; macOS has no equivalent, which is why
the macOS one is process-based. See
[`device-panel.md`](device-panel.md) for the identity and teardown rules, and
[#1854](https://github.com/s3ntin3l8/mullion-session-manager/issues/1854) for
the history.

#### Devices on agent hosts

A device (Android emulator, physical Android phone, or iOS Simulator) can run
on an agent host, which is where a Mac's Xcode/iOS Simulator or Android tooling
lives. Every route on the primary resolves the device's host through a
`DeviceHost` (`src/services/device-host.ts`):

- **Placement and `hostId`.** `POST /api/devices` takes an optional `hostId`
  (defaults to the project's host, else `"local"`). The `devices` row records
  it, and the REST routes, the panel's WebSocket, and `mullion device` all
  resolve the owning host and forward there. `GET /api/devices/hosts` queries
  the primary and every registered agent in parallel (5 s timeout, 10 s cache)
  and returns `{hostId, name, status, deviceKinds, platforms, unavailable?}`
  (`status` is `ok`, `unsupported`, or `unreachable`; `unavailable.ios` is a
  macOS host's reason for offering no iOS Simulator, #3510;
  `unavailable.android`, `androidShort` and `androidEmulator` say why a host
  offers no Android device, or no emulator — see `docs/device-panel.md`, "Why a
  host offers no Android devices". Each is passed through from the agent, only
  as a non-empty string, and omitted when there is none).
- **`platforms` on `GET /internal/devices/kinds`.** The agent serves
  `/internal/devices*` behind the same auth as every other `/internal/*` route
  and reports `{deviceKinds, platforms, unavailable?}` at `GET /internal/devices/kinds`
  (evaluated from the agent's own `DEVICE_*` config and `xcode` capability).
  An agent that omits `platforms` is treated as Android-only (`["android"]`
  when `deviceKinds` is non-empty, `[]` otherwise), and an agent that predates
  `GET /internal/simulators` (404) is refused for iOS with `"Host <hostId>
does not report simulator support — update its agent."`. For `platform: "ios"`,
  `POST /api/devices` requires `"ios"` in `platforms` and verifies the `udid`
  against `GET /internal/simulators`.
- **The WebSocket proxy.** The primary's `/ws/device/:deviceId` proxies to the
  agent's `/internal/ws/device/:id` (`proxyToRemoteDevice` in
  `src/routes/device.ts`), passing `kind`, `avdName`, `serial`, `label`,
  `port`, `platform`, and `udid` as query parameters. It first ensures the
  device is live via `POST /internal/devices`, then relays binary H.264 video
  frames down and JSON control messages up. When the browser socket backs up
  (`bufferedAmount`), the proxy drops delta data frames, waits for a keyframe,
  and sends `{"type":"requestKeyframe"}` upstream (retrying on a stall timer).
  The socket rides the host's outbound agent channel as the `device` stream
  (#3273); it is the only path, since the primary never dials an agent.
- **No relay step hangs silently (#3526).** Each step is bounded and ends in an
  `{"type":"error","message":…}` to the panel and a warning in the primary's
  log naming `hostId` and `deviceId`: the get-or-create (10 s), the upstream's
  open (15 s from the panel's socket arriving) and its first keyframe (6 s from
  the open). When no keyframe comes, the proxy asks the agent for the device's
  live status (bounded at 5 s). A `streaming` or `error` device gets one more
  chance (a keyframe request and a second check 4 s later, since a stream that
  is reopening reports `error` until its next keyframe), then the error names
  the state ("reports device 3 streaming but sent this panel no video",
  "failed: …", "is not running …"), within 20 s of the open. A device the agent
  reports as `starting` or `booting` keeps the panel waiting, rechecked every
  6 s, for up to 3 minutes from the panel's socket arriving. An upstream the agent closes before any
  video is reported too. The panel shows the reason and stops reconnecting,
  so the reason stays on screen until Retry.
- **When the host is offline.** `GET /api/devices` still succeeds when an agent
  is down and marks its rows `hostUnreachable: true` with `live: null` (the UI
  shows `"unavailable — host unreachable"` and disables Start/Stop). Mutating
  calls (`start`, `stop`, `delete`, `action`, `pair`, `pair-and-connect`) answer
  `503` (or `502` when the request may have been delivered), and the reads that
  have to reach the host (`GET /api/simulators?hostId=…` and
  `GET /api/devices/discovered?hostId=…`) fail the same way.

See [`device-panel.md`](device-panel.md#devices-on-agent-hosts-issue-3200) for
the internal request shapes, port reservation, and what is not covered yet.

### Windows agents (preview)

Windows agent hosts are in progress under
[#1728](https://github.com/s3ntin3l8/mullion-session-manager/issues/1728).
What is specific to them:

- **Sessions run in Git Bash.** Every session's command line is composed for
  a POSIX shell (the hook adapters' quoting, `command -v` agent detection),
  so on Windows the session shell is Git for Windows' `bash.exe` — which
  Claude Code on Windows requires anyway. It is found through
  `CLAUDE_CODE_GIT_BASH_PATH` (Claude Code's own setting), then a `SHELL`
  that is a real Windows path, then the standard install locations, then
  next to the `git` on `PATH`. A host with none refuses to launch sessions
  and says so.
- **The initial prompt is read from a file.** Git Bash truncates its `-c`
  argument at about 8,190 characters, so a Windows host writes a session's
  initial prompt to `<sessionsDir>/<id>.prompt.txt` and the launch command reads
  it with `"$(cat …)"`. A prompt starting with `/` also gets an
  `MSYS2_ARG_CONV_EXCL` for its first word, so Git Bash does not rewrite it into
  a Windows path. The file is removed with the session's other files. A
  launch that still cannot fit (the command over 8,189 characters, or the
  agent's command line over Windows' 32,767) fails with the length in the error.
- **Sessions inherit the Windows `PATH`.** Git for Windows' login profile
  (`/etc/profile`) would otherwise rebuild `PATH` from Git Bash's own
  directories only, so `claude`, `node` and `powershell.exe` would not be
  found. Mullion sets `MSYS2_PATH_TYPE=inherit` in the environment of every
  session shell and of the `command -v` agent-detection probes (both come from
  `buildSessionEnv()`), so the agent's own Windows `PATH` is kept, appended
  after Git Bash's directories (its `find`/`sort` still win). No
  `~/.bash_profile` workaround is needed. A session's own `env` can still
  override the variable.
- **A CLI that ships only a `.cmd`, `.bat` or `.ps1` file can't be launched.** Git Bash
  finds `mcode.exe` or a script named `mcode` by the name `mcode`, but not
  `mcode.cmd`, so a CLI installed like that (MiniMax Code 0.9.4) works in
  PowerShell and not in a session. Settings → Agents shows it as "Can't launch"
  with the file's path, and placement passes the host over. To fix it, save an
  `sh` script with no extension, named after the CLI, beside that file:

  ```sh
  #!/bin/sh
  exec "$(dirname "$0")/mcode.cmd" "$@"
  ```

  Use Unix (LF) line endings, then press **Check**. `"$@"` hands every argument
  on as it was given, and `exec` keeps the exit code. The `.cmd` file itself
  still runs through `cmd.exe`, which can garble quotes, `%` and newlines in a
  prompt. If that happens, have the script `exec` what the `.cmd` file runs
  (open it to see, for example `node` with a `.js` file) instead of the `.cmd`.
  Mullion does not create this script.

- **Folder trust for unattended Claude sessions**
  ([above](#dispatching-a-child-session-to-another-host); checked with Claude
  Code 2.1.358). Claude keys a folder by the path the session was started with:
  `/` separators, the directory casing as given (not the on-disk one), no
  Unicode normalisation. It records that key with both `C:` and `c:`, and so
  does Mullion. From a worktree it keys the main checkout in git's spelling,
  unless the worktree was reached by a casing that differs from the disk's: then
  it keys the worktree itself, so Mullion records both. The config is under
  `%USERPROFILE%` (Git Bash's `$HOME` plays no part). Windows refuses to
  replace a file that any process has open, so the write retries for 150 ms and
  then gives up: the file is left as it was, the server log names the reason and
  the dialog appears. Not checked: network shares and mapped or `subst` drives,
  and a subdirectory of a wrongly-cased worktree, which may still ask.
- **Session persistence** comes from a detached pty-host master per session
  — the Windows stand-in for `dtach`, added by
  [#2077](https://github.com/s3ntin3l8/mullion-session-manager/pull/2077)
  (`src/pty-host/`) — so sessions survive the agent process restarting, as
  on Linux and macOS.
- **Local endpoints are named pipes**, each narrowed to the user Mullion
  runs as and SYSTEM once it is listening
  ([#2065](https://github.com/s3ntin3l8/mullion-session-manager/issues/2065))
  — the counterpart of the `0600` unix sockets elsewhere. A Mullion running
  under a different (service) account is
  [#2132](https://github.com/s3ntin3l8/mullion-session-manager/issues/2132).
- **The ssh-agent bridge socket** is an MSYS-emulated unix socket rather
  than a pipe, because Git Bash's `ssh` cannot open a pipe
  ([#2131](https://github.com/s3ntin3l8/mullion-session-manager/issues/2131);
  see [`ssh-agent.md`](ssh-agent.md#on-a-windows-agent-host)).
- **Install and autostart** (`install.sh --role agent`, run from Git Bash —
  [`deploy/README.md`](../deploy/README.md#windows-the-scheduled-task-deployment-issue-2160--1728),
  [#2160](https://github.com/s3ntin3l8/mullion-session-manager/issues/2160)):
  the agent runs as a **per-user scheduled task** started at logon, not as a
  Windows service, because the agent CLIs, their logins and Git Bash are per
  user. It needs no elevation, no Developer Mode and no C++ build tools
  (checked from a non-elevated Administrators-group account; a standard
  account has not been tried — see the deploy README). The task runs `scripts/windows-launcher.mjs`, which reads the
  install's `.env`, restarts the server if it fails and logs to
  `logs/mullion.log`. Stopping the task ends the server but not the sessions.
- **Install** needs nothing installed beforehand: `mullion-install.ps1` (a
  release asset, also `deploy/windows/`) uses the Node 26 and Git Bash it
  finds, downloads pinned, checksummed per-user copies of whichever is missing,
  then runs the usual `install.sh`. It can be driven by a program (`-Json`
  output, exit codes) and has an `-Uninstall`; see the deploy README.
- **Self-update** (the primary's "Update now" for a Windows agent, or
  `POST /internal/updates/apply`, [#2161](https://github.com/s3ntin3l8/mullion-session-manager/issues/2161)):
  the same `scripts/self-update.sh`, run in Git Bash and started detached so it
  outlives the task it restarts. The restart re-registers the task; sessions
  keep running, and a release a live session still uses is not pruned. See the
  [deploy README](../deploy/README.md#windows-the-scheduled-task-deployment-issue-2160--1728).
- **Not yet:** running before logon or as a service
  ([#2162](https://github.com/s3ntin3l8/mullion-session-manager/issues/2162)),
  a Windows primary, and the Android device panel.
  Project setup's symlinks need Windows' **Developer Mode** (or an
  administrator); without it, applying a setup that writes a symlink fails
  with an error saying so.

## Inbound requests to an agent

An agent accepts `/internal/*` requests — HTTP routes and WebSocket upgrades
alike — only from its own outbound channel (issue #3618). The channel is
authenticated by the agent's machine credential; each request the primary
sends over it is replayed inside the agent process with a random token that
process minted at boot and never sends anywhere. The internal API's gate
accepts that token and nothing else: a static agent token, the registered
session id, or an HMAC-signed request (the request signing of issue #249) are
all rejected.

## Health monitoring

The primary polls every registered remote host's `/health` route (the same
unauthenticated liveness check `ping()`/**Test connection** already used) on a
background timer — every 30 seconds. Settings → Hosts & SSH
bridges shows a continuously-updated status dot: green (online), amber
(degraded — up to 2 consecutive missed pings), or a
hollow dim ring with a red text label (offline — 3 or more). This is live,
in-memory state only, never written to the `hosts` table — an unreachable
primary restart resets every host back to "pending" until the next sweep,
same as a fresh boot.

A host bound to its outbound channel (an outbound-only agent has no address at
all) is not probed at `/health`: one small request through the channel
(`GET /internal/protocol`) is its ping. A channel whose every slot is held reads
as _busy_, which keeps the previous verdict for a few sweeps and then turns the
host degraded with the reason "channel saturated"; a busy answer never brings a
host back from offline.

**Each host's turn is bounded on its own** (#3515). The sweep pings every host
at once, and a host whose previous turn has not finished is skipped by the next
tick rather than pinged twice. A turn whose probe does not settle within the
request timeout plus the channel's slot wait plus a margin (about 15 s by
default) counts as one missed ping and is abandoned: whatever it answers later
is ignored. The capacity read after a successful ping has the same kind of
bound, and a late one keeps the last known numbers. So one host that stops
answering mid-request costs only its own verdict, never the other hosts'. (The
guard used to be one flag for the whole sweep, and a single request that never
settled froze every host's health until the primary restarted: an
outbound-only Mac stayed "offline" for hours after it had reconnected.)

**Test agrees with placement** (#3515). **Test connection** in a host's settings
(`POST /api/hosts/:id/ping`) runs the same probe as the sweep, under the same
deadline (a probe that never answers is reported offline, not left hanging), and
records its result in the same place. A success marks the host online and, after a
deregister or two missed pings, runs the same recovery as the sweep (forced
reconnects, the agent list re-read). A failure takes an online or pending host
to degraded, but repeated failing clicks never count further misses: escalating
to offline stays the sweep's job, so three quick clicks cannot mark a host
offline. A busy channel records nothing. The answer is the verdict the
recording leaves behind, so Test can no longer say online while automatic
placement, which reads the same verdict, says offline. A sweep answer that
arrives after a newer verdict was recorded (a Test click or a deregister while
its probe was out) is dropped rather than overwriting it. The Hosts list
refreshes after a Test, so the row's badge and subtitle follow at once.

When automatic placement or a targeted spawn finds no eligible host, the
refusal names each matching host's actual state and its last successful
contact: "a matching host is offline (last seen 2026-11-25T12:16:35Z)",
"degraded (channel saturated, last seen …)", "offline (never reached)", or
"pending (not reached yet)". After a primary restart, when the in-memory verdict
has no contact yet, the persisted `hosts.last_seen_at` (written at most hourly)
is named instead. The time is absolute so a held task's reason does not change
from one dispatch tick to the next while nothing else does.

## Host capabilities

Issue [#2306](https://github.com/s3ntin3l8/mullion-session-manager/issues/2306)
— a host reports what it can do beyond running agent CLIs: `xcode` (the iOS
Simulator toolchain; also one of the conditions for the device panel's iOS
Simulator, together with `DEVICE_IOS_ENABLED` and `DEVICE_IDB_COMPANION_PATH`) and `android-emulator` (an emulator Mullion can start).
`GET /internal/capabilities` on the agent answers `{ "capabilities": [...] }`,
and the primary keeps it beside the agent list (same TTL, same invalidation).
`GET /api/hosts` exposes it as `capabilities`; the host's settings dialog lists them.

- `xcode`: darwin only, and all of these hold, checked in order and stopping
  at the first failure: `xcrun --find simctl` exits 0 (Command Line Tools alone
  do not have it); `xcodebuild -checkFirstLaunchStatus` exits 0 (Xcode's
  first-launch setup is done and the licence accepted); and
  `xcrun simctl list runtimes available -j` exits 0 and lists at least one
  runtime. The last step only runs after the second passed, because
  `simctl list` on an incomplete install starts the first-launch installer.
  Each step has a 30 s budget (a loaded Mac takes over 10 s, #3511). A timeout
  or spawn error is inconclusive, not "lacks": the probe is retried once, and
  if that is inconclusive too the previous reading is kept (and one warning
  logged), while a clean non-zero exit is a real "lacks". So a cold probe on a
  wedged Mac can take up to ~3 minutes (2 attempts × 3 steps × 30 s) before it
  falls back. Every host, the primary included, starts the first probe at
  startup rather than on the first request, so the 60 s cache is usually warm
  by the first ask; a request that arrives during that first probe still waits
  for it, and a stale answer is served while a later refresh runs. The
  primary's `/internal/capabilities` request is sized to that worst case and
  runs beside the agent-list read rather than ahead of it: a slow answer is
  patched in when it lands, and the agent list and protocol are recorded
  without waiting for it. The agent logs at info, once per change,
  which step failed (`simctl missing`, `first launch incomplete`,
  `no simulator runtime`); the host's settings list `Xcode` when present
  (and does not show the failing-step reason). It does **not** promise
  swiftlint, xcbeautify, fastlane, CocoaPods or an Android SDK, or that
  Homebrew tools are on a session's `PATH`, so a task on an `xcode` host can
  still fail in a build.
  Nothing is spawned on any other platform. The checklist is in
  [Preparing a Mac to build mobile tasks](../deploy/README.md#preparing-a-mac-to-build-mobile-tasks).
- `android-emulator`: the device panel's emulator support is enabled and
  `DEVICE_EMULATOR_PATH` is set to an executable file. That is exactly what
  the device manager launches, so there is no `PATH` or SDK-root fallback.
- `null` means unknown (an older agent whose route answers 404, or nothing
  read yet), which is not the same as `[]` (known to have none). A failed
  read keeps the previous reading.

### Session environment

Issue [#3156](https://github.com/s3ntin3l8/mullion-session-manager/issues/3156)
— why a worker says "build tools not available" is decided on the agent: the
service PATH plus whatever `resolveUserShellEnv()` recovers from the user's
interactive shell. `GET /internal/session-env` on the agent (same auth and rate
limit as its siblings) reports it from the resolver's cached state, never
re-running the shell, and never with a variable's value:

```json
{
  "shell": "/bin/zsh",
  "interactiveResolve": "fallback",
  "reason": "timeout",
  "path": ["/usr/bin", "/bin"],
  "recoveredKeys": []
}
```

`interactiveResolve` is `ok`, `fallback` or `not-applicable`. A Windows host
always reports `not-applicable` (with `reason: null`): it never resolves an
interactive PATH, by design (#1728), so the panel shows no warning for it. The
`reason` for a fallback is one of
`disabled` (`MULLION_RESOLVE_INTERACTIVE_ENV=0`), `unsupported-shell`, `timeout`,
`spawn-failed`, `unparseable` or `pending` (not resolved yet). `timeout`,
`spawn-failed` and `unparseable` are transient: the agent retries them on its next
agent-detection refresh once a backoff has passed (1 min, doubling to 15 min), and
`retryAt` (ms epoch, else `null`; absent from older agents) says when. `path` is the PATH
a new session gets, already split on the host's own delimiter (`;` on Windows). `recoveredKeys` lists the recovered variable names (never
their values) configured by `SESSION_ENV_RECOVER_KEYS`.

The primary reads it beside the capabilities (same TTL) and `GET /api/hosts`
returns it as `sessionEnv`. As with capabilities, a 404 (an older agent) means
unknown (`null`, shown as "not reported"), and any other failure keeps the
previous reading. The host's settings dialog shows it under "Session environment", and
the host's row warns with the reason on a fallback. A task
that fails while placed on an agent host also records this reading in its
failure diagnostics (skipped when unknown).

Enrollment's `capabilities` / `hosts.agentMetadata` is a static snapshot that
goes stale, so it is intentionally **not** read.

### Protocol and operation support

Issue [#2248](https://github.com/s3ntin3l8/mullion-session-manager/issues/2248)
— the release version says nothing reliable about what an agent can do, and an
old agent's `additionalProperties: false` schemas silently strip spawn fields
they do not know. So the agent also answers a handshake,
`GET /internal/protocol` (same auth as the rest of `/internal/*`):
`{ "protocolVersion": 1, "operations": [...], "launchOptions": [...] }`.

- **One registry.** `src/shared/agent-protocol.ts` names the operations (route
  families) and launch options (optional spawn-body fields). The agent's route
  and the primary's checks both read it; a test pins `launchOptions` to the
  spawn schema's optional fields so they cannot drift.
- **Compatible differing releases.** Compatibility is `protocolVersion` inside
  the primary's supported range (`SUPPORTED_PROTOCOL_RANGE`), never identical
  versions. Whatever the agent lists is supported; anything not listed is not.
- **Legacy hosts.** A `404` means an agent that predates the handshake and is
  recorded as `LEGACY_BASELINE` (`legacy: true`, no version): the operations
  and launch options known to exist before it. Everything else is unsupported.
  The baseline is frozen; new registry entries never join it.
- **Caching.** Stored as `HostAgentEntry.protocol`, next to the agent list
  (same TTL, same heartbeat refresh). It is also re-read when an agent
  registers or renews, and after a per-host update is applied (the entry is
  made stale at once). A URL/credential change discards it through the
  existing epoch guard. A failed read keeps the previous reading; `null` means
  not read yet.
- **Helpers.** `hostSupports(app, hostId, op)` and `hostLaunchOptions(app,
hostId)` (`src/services/host-agents.ts`) read the cache; the local host is this
  build. **A protocol that has not been read reads as the legacy baseline**
  (`LEGACY_BASELINE`), never as "everything supported", in these helpers and in
  `requireOperation` and `requireLaunchOptions`. Placement is the exception
  (issue #2931): a candidate whose protocol was never read stays `null` — unknown,
  not a known lack — so an offline host is held rather than refused. A protocol
  that was read, including a recorded legacy baseline, is still judged. Launches and
  operations go through `gateOperation` / `gateLaunchOptions`, which first make
  one bounded read (`ensureHostProtocol`: `refreshRemoteHostAgents`, 3 s;
  concurrent gates for a host share it). If the read times out or fails with a
  non-404 error, that decision uses the baseline and nothing is cached, but the
  failure is remembered for 60 seconds so subsequent Auto placements do not wait
  on it again (cleared on any successful read, re-registration/renewal, or
  heartbeat seeing the host online); the explicit-host gate still makes its
  bounded read for the host it is launching on, and a placement with a target
  (a `hostId` or a `platform`) reads every host that could satisfy it despite the
  memory (a host that has not reported its platform yet counts). A re-registration, renewal or
  applied update keeps the last known protocol (flagged `protocolStale`) and
  refreshes in the background, so a routine renewal never opens an ungated
  window.
- **Hosts API / UI.** `GET /api/hosts` adds `protocol: { protocolVersion,
incompatible, missingOperations, legacy } | null`; Settings → Hosts warns
  about "incompatible" and missing operations on the row; the version is in the
  host's settings dialog. The remedy is the row's
  existing **Update** action.

### Gating launches and operations on negotiated support

Issue [#2569](https://github.com/s3ntin3l8/mullion-session-manager/issues/2569)
— version skew is no longer handled by scattered 404 checks.

- **`requireOperation(app, hostId, op)`** returns `{ok: true}` or `{ok: false,
code: "unsupported", missing, updateHint, message}`. The three former ad-hoc 404
  mappings use it: `viaRemote` in `host-git.ts` (git → `reason:
"unsupported"`, now also carrying `updateHint` and a `detail`), the remote
  session control relay in `session-backend.ts` (still HTTP 501), and the
  update probe in `routes/hosts.ts` (still `updatable: false`). A 404 from a
  host whose protocol was never read maps to the same refusal, so existing
  status codes are unchanged. An incompatible protocol fails every operation
  except `updates`, which is the remedy.
- **Launch options.** Before any worktree or process exists,
  `createSessionRecord` refuses a launch whose chosen host does not list a
  field the launch needs (`409`, reason `host-unsupported`; the text names the
  host and the option and points at the host's **Update** action). Required
  means a field that would change behaviour: `model`, `smallModel`,
  `skipPermissions: true`, `initialPrompt`/`seedPrompt`, `env`, `taskId`,
  `gitIdentity`, `githubAuth`, an injection flag set to `false`, and the
  injected briefing/skill/conventions text (`launch-requirements.ts`). Settings
  and caller-set fields are checked before the worktree is cut; the
  DB-held briefing/skill and the minted GitHub credential are only known later
  and are checked on the full spawn body, unwinding like a spawn failure.
- **Auto and targeted placement** skip a host known to lack a required launch
  option or operation, and name the skipped host in the recorded placement
  reason (`skipped <host>: host does not support the model launch option`).
  Before Auto placement, `ensureRemoteHostProtocols` reads unknown protocols
  (bounded), but skips hosts already reported offline by the heartbeat, drained
  or parked hosts, and hosts whose bounded read failed within the last 60
  seconds. A host skipped that way keeps an unread protocol, and placement
  treats that as unknown — the task is held, not refused for lacking an option
  the host never had a chance to advertise (issue #2931). The interactive gates
  still fall back to the legacy baseline when they decide without a reading. A host the
  launch names (a task requirement or a spawn `target` with a `hostId` or a `platform`;
  a host that has not reported its platform counts) is read regardless of that
  memory, so its own launch is never judged on a guess. The
  memory is cleared by every successful heartbeat ping, so it mainly helps with
  hosts that are offline, drained or not answering pings.
- **Old agents refuse newer launches.** A host whose agent lacks `taskId`,
  `gitIdentity`, `githubAuth` or the other newer launch options refuses Task
  Master worker launches and any launch that uses them; the remedy is the
  host's **Update** action.
- **UI.** Settings → Hosts shows each host's missing operations and launch
  options; the remedy is the row's existing **Update** action.

## Capacity reporting

Issue [#1721](https://github.com/s3ntin3l8/mullion-session-manager/issues/1721)
/ roadmap 8.7 — the fleet has a _health_ signal, but no _capacity_ signal, so
"put the work on the idle machine" is still a manual decision. An agent now
reports its capacity, and the primary keeps it next to the health signal.

**The route.** `GET /internal/capacity` on the agent, behind the same gate as
every other `/internal/*` route (reached only over the agent's outbound
channel):

```json
{
  "platform": "darwin",
  "logicalCores": 16,
  "loadAverage1m": 2.1,
  "busyCores1m": 1.8,
  "loadSource": "loadavg",
  "memory": { "totalBytes": 34359738368, "freeBytes": 21474836480 },
  "sessions": { "tracked": 3, "alive": 3 },
  "sampledAt": "2026-10-24T10:00:00.000Z"
}
```

`logicalCores` is `os.availableParallelism()` — how much the box can actually
run in parallel, which accounts for a cgroup CPU limit. It is deliberately
**not** the System Resources page's `logicalCores` (that one counts
`os.cpus().length`, what the box advertises). The session counts are this
host's own in-memory session tracking: how many it knows about, and how many
are alive.

**One measurement, two callers.** The agent measures itself with
`measureHostCapacity()` (`src/services/host-capacity.ts`) and so does the
primary — so a local host's numbers and an agent's numbers are comparable by
construction, not by two implementations that happen to agree today.

**No second timer.** The capacity poll rides the health sweep above: one
`/health` ping and one `/internal/capacity` call per tick, on the same
interval, in the same fan-out. The capacity call has its **own, shorter
budget** (2 s, against the ping's 5 s): capacity is advisory input to a
placement policy, while the ping decides a verdict, so a hung capacity
route must not add its timeout to the sweep and push the next tick — and
with it every host's health update — out of schedule.

**Capacity never decides health.** The health verdict comes from the `/health`
ping alone. An agent build that predates the capacity route answers `404`,
which means _"this build does not report capacity"_ — never _"this host is
broken"_, and the health dot does not flap. Any other failure (timeout,
unreachable, 5xx) leaves the last known numbers in place, stale, and is
logged.

**In memory only.** Like the health state, capacity is never written to the
`hosts` table: it is a live reading, not an intent, and a persisted number
would look durable long after the machine filled up. A primary restart starts
with no capacity knowledge; the first sweep repopulates it. A host that stops
reporting keeps its last known numbers together with their `sampledAt`, so
the UI can show them as stale (that UI is issue
[#1726](https://github.com/s3ntin3l8/mullion-session-manager/issues/1726)).

**What a host is.** The agent also self-reports its platform
(`process.platform`) at enrollment and at every renewal, and the primary
records it in `hosts.platform` — free-form, like `bridges.platform`. A host
added by hand never enrolls, so for a row with no platform (null or empty) the
heartbeat sweep fills it from the capacity report it already receives
(`fillHostPlatformIfUnset`, issue
[#2953](https://github.com/s3ntin3l8/mullion-session-manager/issues/2953)):
only an empty row is written, only for a short lowercase token (the report is
remote input), and an enrolled agent's own value is never overwritten. An
agent build that predates the field and has no capacity route leaves it null,
which is a legitimate state, not a defect. It is not purely informational:
`resolveExecutionContext` picks the host's path rules (`win32` or POSIX) from
it, so a Windows host with no platform would resolve a `D:\` checkout with
POSIX rules.

`GET /api/hosts` carries both: `platform` per host, and `capacity` per host
(`null` when the host does not report any). The local host's capacity is
measured on demand on every request — it has no remote poll to ride, and the
primitives are cheap — and its `platform` is this process's own, so the
response never contradicts itself (`platform: "linux"` beside
`capacity.platform: "linux"`, never `null` beside `"linux"`).

**Load and busy cores.** Every host, primary and agent, samples the change in
`os.cpus()[].times` every 5 seconds over a 60-second window
(`src/services/host-load.ts`) and reports the average number of busy logical
cores as `busyCores1m`, never above `logicalCores`, and `null` until a reading
covers enough time. `loadSource` says what `loadAverage1m` was read from:

- `"loadavg"`: Linux outside a container, and macOS. The Unix load average,
  which also counts work waiting for the CPU or the disk.
- `"busy-cores"`: Windows, where `os.loadavg()` is always zero, and a Linux
  container (recognised once at start by `/run/systemd/container` or
  `/.dockerenv`), where `/proc/loadavg` can count the whole physical server.
  It runs from 0 to the core count, so a fully busy host scores about 1.0 load
  per core. Just after boot it covers the shorter span available, or the time
  since the machine started.

A container's reading is only as limited as its `/proc/stat`: LXC with lxcfs
shows the container's own, while a plain Docker container sees the whole
machine's counters.

The field stays `loadAverage1m`, so an older primary benefits too. An older
agent sends neither new field and is treated as before (an older Windows one
still reports 0).

## Which host and directory a session's tools use

Everything opened for a session (the Files editor, per-session git status)
resolves its `(host, cwd)` through one function,
`resolveExecutionContext` in `src/services/execution-context.ts`, instead of
each caller deriving its own. The rules:

- **Host.** A session's own `sessions.hostId`; NULL (every pre-placement row)
  means "inherit the project's host". The project's host is never substituted
  when a session can't be resolved: the request fails instead.
- **Project.** A session of another project is refused (`invalid_context`).
- **Root.** The project's checkout on that host: `projects.cwd` on the
  project's own host, `projects.hostCwds[<host>]` on any other. A project with
  no checkout there is refused, so an Auto-placed session at its `hostCwds`
  path is served by its own host even when the paths on two hosts are equal.
- **Path flavour.** Windows (`path.win32`) or POSIX rules come from the owning
  host's reported `platform`; the local host uses the primary's own platform.
- **Valid session cwd.** Inside that root, or a registered git worktree of the
  checkout. Local hosts also get the realpath/symlink check. For a remote host
  the primary accepts a cwd lexically inside the root as is (the agent
  re-checks it against `PROJECTS_ROOTS`) and asks the agent to list worktrees
  for a cwd outside it.
- **With a `hostId`** (and no `sessionId`) a request uses the project's checkout
  on that host: `projects.cwd` on its own host, else the `hostCwds` entry.
- **With neither** a request uses the explicit project default: the project's
  host and `projects.cwd`.

The agent's worktree list is cached for **10 seconds** per (host, checkout),
so a file tree or editor asking about the same session on every request does
not ask the agent every request. The cache never answers a miss: a cwd the
cached list does not mention is re-checked against the agent before it is
refused, so a worktree created seconds ago is still accepted. The listing is
dropped when Mullion itself changes a worktree on that host, and when the
host's credentials change (a listing fetched under the old ones may come from
a different agent). Failures are not cached.

Errors map to HTTP as `invalid_context` (including an agent 4xx about the
session's directory, e.g. outside its `PROJECTS_ROOTS`) → 400,
`host_unavailable` (host unknown or without a machine identity, unreachable,
rejecting the request with 401/403, or the directory can't be verified) → 503,
`unsupported` (agent too old to list worktrees, a 404) → 501. The per-session git
status targets read the recorded cwd as is (`trustSessionCwd`) because they
validate it themselves; the host is still the session's own.

### Session-scoped git routes

The Source Control routes under `/api/projects/:id/` accept an optional
`?sessionId=<id>` query parameter: `git-status`, `git-branches`, `git-branch`,
`git-log`, `git-commit/:sha`, `git-commit/:sha/file`, `git-health`, and the
mutating `git-repair`, `git-fetch`, `git-pull`, `git-branch-delete`,
`git-branch-prune`, `git-checkout`, `git-branch-create`, `git-rebase` and
`git-branch-pull`. With it
the route resolves host and directory through `resolveExecutionContext` and
operates on **that session's checkout** (its host, and its cwd: the main
checkout or a sibling worktree). Without it the explicit project default
applies: the project's host and `projects.cwd`. The batch routes
(`git-statuses?sessionIds=`, `git-diff-stats`) and `git-file-diff?sessionId=`
use the same resolver, so they agree with the single-session routes.

Every one of these routes, `git-worktree-prune`, `git-worktree-remove`,
`git-file-diff` and the project file routes (`files`, `file`, `file/stat`,
`files/search`, `files/download`, `files/upload`, `files/mkdir`,
`files/rename`) also accept `hostId`, for the project's checkout on a
particular host without selecting a session. It is a query parameter, except in
the JSON body for the file write, mkdir and rename.

- The host must be the project's own or have a checkout recorded in
  `hostCwds`. An unknown host or one without a checkout is a 400, a host that
  cannot be reached is a 503, and no route falls back to another checkout.
- `hostId` together with `sessionId` is a 400.
- Naming the project's own host is the same as leaving `hostId` out.
- `git-branch` and `git-branch-prune` answer 204 for any remote checkout, and
  `/external-file` takes no `hostId`.
- The safety checks of the writing routes (busy clone, sessions in the
  checkout, worktree in use) look at the named host and its path.

The left sidebar's Source Control section offers per-host Pull controls for
extra checkouts and shows the host's result or refusal; the right sidebar's Git
and Files views have the checkout picker instead (below). The project menus have one
**Git pull** that sends one such request per reachable checkout (see
[`sessions.md`](sessions.md), "The launcher"). The result carries the checked
out `branch`; an agent too old to send it leaves it out.

The batch routes ask a remote agent **once per `(host, cwd[, base])`**, not once
per id: ten sessions on one checkout cost one `git-status` and one `git-diff`
round trip, and a host that is not `offline` but does not answer is tried once per batch (every id still
comes back omitted, so the dashboard keeps its last-known-good). On top of that,
`RemoteHostClient.git.status` / `git.diffStats` share concurrent
identical reads and reuse a successful one for 3 s, so several open tabs do not
multiply the load (#2991). A `fresh` read (the dirty-tree and workflow gates)
never reads the cache or joins another request, so it always reaches the agent;
its result then refreshes the cache for the next ordinary read.

Related, though not session-scoped: a host the heartbeat has marked **offline** is
not asked at all by these batch routes (`git-statuses`, `git-diff-stats` and
`git-refs`) or by `GET /api/projects`' per-project `currentBranch` / `ruleFiles`
lookups: its ids are omitted (the dashboard keeps last-known-good) and it is
polled again as soon as the heartbeat sees it. Only `offline` skips; `degraded`
(slow or saturated) and `pending` (not yet checked) hosts are still polled, so a
host that is merely slow never looks unreachable. The `fresh` gate paths do not
consult the heartbeat.

A session context that cannot be resolved is never replaced by the project's
host or cwd:

| Resolver error     | HTTP | Body `error`       |
| ------------------ | ---- | ------------------ |
| `invalid_context`  | 400  | `invalid_context`  |
| `host_unavailable` | 503  | `host_unavailable` |
| `unsupported`      | 501  | `unsupported`      |

A mutation on a session's remote checkout whose agent predates the route
(a 404 from the agent) also answers 501 `unsupported`; it is never run
anywhere else. The checkout/create/rebase guard that refuses to move `HEAD`
under an active session ignores the requesting session itself.

`git-branch` and `git-branch-prune` are local-only today: for a session on a
remote host they answer 204 (nothing done), as for a remote project.

### Files and Source Control follow the focused session

The right sidebar's **Files** and **Source Control** views are bound to an
execution context: the project, the session, and the host that session runs on.
Focusing a session's panel selects its checkout when that checkout is not the
project's default one — a git worktree (inside `.mullion-worktrees/` or a
sibling directory) **or any session on another host, including one at exactly
the project's path** (the same path on two hosts is two checkouts). A session in
the project's own checkout, or a panel that belongs to no session, selects the
project default.

- **Source Control** has a checkout picker under its header: the focused
  session's checkout (when it has its own), the project's default checkout, and
  one entry per other host in `hostCwds`, each labelled with host and branch,
  plus how far behind it is and how many files are changed. Those statuses are
  read when the view opens and after a fetch or pull, never on a timer. An
  offline or drained host is listed with that word and nothing is read from it.
  With only one entry the picker is not shown. The whole view (header, changes
  and diff, branches, worktrees, fetch, pull, prune, clone health) works on the
  chosen checkout; on another host than the project's own, session and task
  chips show only that host's, a session opened from it starts there, and the
  branch preview and History links are left out. Auto-fetch stays the setting of
  the project's own checkout.
- **Files** has the same picker, with the same entries. Listing, search, new
  file and folder, rename, move, delete, upload, download and the tree's git
  marks all work on the chosen checkout. An offline or drained host shows "This
  checkout isn't available" and is not asked for anything.
- A file opened from the tree stays on the checkout it came from: a named host's
  editor panel stores its `hostId`, one panel per path per host, with the host
  in the title when the project is on several. A panel without one opens in the
  project's default checkout, or its session's.
- A file dragged onto a terminal on another host is refused: its path would be
  wrong there.
- The choice is shared by both views and resets when a different session is
  focused or the project changes.
- Both views send `?sessionId=` or `?hostId=` with every read and write.
- A checkout that cannot be reached (its directory is gone, its host is down, its
  agent is too old) is shown as **unavailable** with the server's reason. The view
  never falls back to the project's files or git state: showing another checkout's
  tree under this checkout's label would be worse than an error.
- Request, cache and in-flight keys include the project, the session and the
  host. A listing, status or diff that resolves after another checkout was
  focused is dropped.
- Work stays bound to where it started. An open editor keeps its own
  `sessionId` or `hostId` (and is never re-targeted over unsaved edits); a save, rename,
  delete, fetch or pull runs against the checkout it was issued from and writes
  its result and error back to that checkout only. Focus moving on never
  redirects it: its outcome is shown again when that checkout is focused.

The filesystem authorization of the file routes and the external-file viewer's
boundaries are unchanged.

## Where a session lives

A session records the host it was spawned on — `sessions.hostId`, written
**once** at creation and never changed (issue
[#1722](https://github.com/s3ntin3l8/mullion-session-manager/issues/1722)
/ roadmap 8.8). Every **session-scoped** operation follows that row: its
terminal attach, its live status, its scrollback, its process list, its file
uploads (written under the project's checkout **on that host**, via
`hostCwds`; a host the project has no path on is refused with a 409), its
scope's liveness, the review gate, promote or attention
acknowledgement waiting on it, the worktree it owns, and the events it
reports.

The browser is bound to the session's **execution target** (host and checkout),
not the project: the primary resolves it and sends it to the agent with the
spawn, and the agent's browser serves exactly that target (see
[Browser automation → Execution targets](browser-automation.md#execution-targets)).

The column is **nullable, and `NULL` means "inherit the project's host"** —
which is every session created before this change, and every session created
before the placement policy lands. Those rows behave exactly as they always
did: a project's host is where its sessions live.

**Project-scoped work still follows the project.** A project's git
operations, its files, its worktree and its webhooks run on the project's own
host, whatever host any one of its sessions happens to sit on. A session
placed on a remote machine does not drag the project's git operations there.
A _task's_ worktree and branch belong to the task's project, and follow it
too — until the placement policy (#1724) decides otherwise for the task's
session as well.

The reason the distinction matters is destructive, not cosmetic: the
reconciler asks a host for the liveness of the sessions it owns, and "dead"
is the one verdict it is allowed to act on (it terminates the scope and
flips the session's row to `"exited"`). Deriving that host from the project
would ask the wrong machine about a session that lives elsewhere — and the
wrong machine's honest answer ("I have no such session") would read as
"dead".

A session's host is fixed at creation; moving a running session between
hosts is not attempted.

### Seeing where a session lives

A session's **effective** host travels with it: the API answers with
`resolvedHostId` — the session's own host, or its project's when the column
is `NULL` — resolved on the server, where the rule already lives. The raw
column stays as it is, so both facts are visible and neither is ambiguous.

In the UI, a session on a **remote** host carries a small, quiet host badge
next to its status (its sidebar row and its pane tab): a dim host icon and
the host's name. A **local** session carries nothing — the sidebar already
shows a per-_project_ host badge, and the per-session badge is for the case
that matters once automatic placement lands: one project's sessions on
_different_ hosts.

### A sleeping host is not a dead session

When a host does not answer, the sessions on it are reported as
**suspended** — not _exited_, and not _idle_:

- **Not exited.** The work may still be running on that machine. The backend
  cannot tell a sleeping host from an unreachable one, so it says what it
  knows: the host did not answer.
- **Not idle.** The idle fallback would be indistinguishable from a session
  that is genuinely idle and alive — the silence of a sleeping laptop and
  the silence of a finished turn look the same otherwise.
- **Down is not the same as refusing.** A host that _answered_ with an error —
  its rate limit (`HTTP 429`), a stale or revoked agent token (`401`/`403`) —
  is up, so the detail reads "host rejected the request (HTTP 429)" instead of
  "host unreachable". The status is still `suspended` (nothing about the
  session could be read), and it clears on the first refresh after the host
  answers again.
- **Not an alert.** A suspended session is `dormant`, so it does not ring
  the tab, badge the favicon, or fire a desktop notification. A laptop that
  fell asleep is not an event.

The state is honest about its own limits: the host's health dot says
**unreachable** rather than _offline_, and a sleeping machine should not
look like a broken one. It returns to the live state on its own — the
session list is refreshed every few seconds, so the first refresh after the
host wakes brings the real status back.

## Settings the primary stores for a host

Three settings differ per host: the browser switch, the emulator graphics mode
and the project roots. The primary stores them with the host (`hosts.settings`),
also for this machine.

- **Taken over once.** An agent host starts on its own `BROWSER_ENABLED`,
  `DEVICE_EMULATOR_GPU` and `PROJECTS_ROOTS`. When it connects, the primary
  stores the value the host uses for each setting it has nothing stored for. A
  roots list saved from the dialog earlier is taken over as it is. From then on
  the stored value counts, and changing the variable on the host has no effect.
- **Sent on connect and on change**, in one request (`PUT
/internal/host-settings`), and only what the host does not have yet. A change
  for an offline host is stored and sent when it connects; until then the host
  is listed with `hostSettings.pending`. The agent keeps the values in
  `~/.mullion/agent-projects-roots.json`, so it uses them after a restart
  without the primary too.
- **When it applies:** roots on the next request, the graphics mode at the next
  emulator start, the browser switch when the host's Mullion restarts
  (`restartNeeded`). Mullion does not restart the host for it.
- **The host decides.** It checks each value itself and answers for each one. A
  value it refuses is not used: the host keeps what it had.
- A host that waits for approval, or whose identity was revoked, is neither read
  nor sent anything.
- **An older agent** keeps its own values (`needsUpdate`) until it is updated,
  and an older primary still changes the roots of a newer agent through `PUT
/internal/projects-roots`.

`GET /api/hosts` lists the values and these states per host as `hostSettings`.
`PUT /api/hosts/:id/settings` changes them; it takes a signed-in person, not a
session's token.

## Changing an agent's project roots

An agent's **project roots** (`PROJECTS_ROOTS`) are the folders it scans for
projects **and the containment barrier for its file and git routes**: a path
outside them is refused (`… must be within this agent's PROJECTS_ROOTS`). They
start as the agent's own `.env` value, and can be changed from the primary without
logging in to the host: **Settings → Hosts → the host's Settings → Details → Projects
roots → Edit roots** (add/remove directories, **Save roots**; **Reset to
default** goes back to the value in the host's `.env` now).

- It takes effect on the **next request** — the agent re-reads its roots every
  time — with no restart. Projects that fall outside the new roots stop being
  reachable on that host until they are inside one again.
- The agent **validates** the list: absolute paths (or `~/…`) to **existing
  directories**, no `..`, no commas, nothing too broad (the filesystem root, the
  home directory itself or a folder that contains it such as `/Users`), and
  nothing inside a credentials directory under home (`~/.ssh`, `~/.gnupg`,
  `~/.aws`, `~/.kube`, `~/.docker`, `~/.config/gcloud`), and nothing that
  **overlaps Mullion's own install or data** on that host — `~/.mullion`,
  `MULLION_HOME`, the sessions directory and the database file are refused as a
  root whether the root contains them or sits inside them. At most 16, never
  empty.
  The list in the host's own `.env` is the operator's and is not checked; sending
  exactly that list back means "use your own value" and saves nothing.
- It is stored as a small override file on the agent
  (`~/.mullion/agent-projects-roots.json`), **not** by rewriting its `.env`
  (which holds the agent token). A missing or unreadable file means "no
  override" — the `.env` value applies. What is **read back** is validated again
  too, so a hand-edited file naming something unsafe is ignored rather than
  trusted; and a saved list that no longer validates (say a root on a share
  that is not mounted right now) falls back to the `.env` roots and applies
  again by itself once the path is back.
- **The host's operator can forbid it:** set `PROJECTS_ROOTS_LOCKED=true` in
  the agent's environment and the primary cannot set the roots at all, nor does
  it take them over (the
  dialog says so, and a previously saved override is ignored). A stale override
  saved before the pin is reported by the dialog, which offers **Reset to
  default** to clear it — clearing is allowed because it only moves toward the
  pinned value. The agent enforces this, not the UI.
- Trust, plainly: the primary can already start arbitrary sessions on an agent
  (a session's directory is deliberately not confined to the roots), so an
  editable roots list removes only defence in depth against a buggy primary or a
  leaked credential for the file and git routes. Every change is logged on the
  agent, and the edit endpoint is rate-limited (5 per minute).
- This machine's own roots are **Settings → Projects & discovery**, not this
  dialog. A host whose Mullion predates this feature shows "too old to change
  its roots from here — upgrade it".

## Agent updates

Issue [#647](https://github.com/s3ntin3l8/mullion-session-manager/issues/647)
/ roadmap 7.8 — an agent updates the same way the primary does
(`scripts/self-update.sh`, unchanged), just triggered remotely instead of
from its own dashboard. When a registered agent's version differs from
the primary's own, its row in Settings → Hosts shows both and an "Update"
button. There is deliberately no "update all
hosts": applying is
always a per-host, manually-triggered action, since a concurrent fleet-wide
apply is how every host goes down at once.

An agent is always updated **to the primary's own currently running
version**, never to "whatever is newest on GitHub" — the goal is keeping the
fleet in sync with the primary's release, not each host chasing its own
latest. If the primary's own release has no downloadable tarball yet (a dev
build with no matching tag, or a release whose `build-tarball` CI job hasn't
finished), the row shows no Update button, only why, so nothing is attempted.

A behind agent that cannot be updated shows a short reason in its row; opening
it (tap, click or keyboard) shows the full text. `GET /api/hosts` reports each
agent host's update state as `update`, from what the primary already knows (an
offline host keeps its last known version), with the reason as `unavailableCode`
and `unavailableReason`:

| `unavailableCode`     | The row shows                  | Meaning                                                     |
| --------------------- | ------------------------------ | ----------------------------------------------------------- |
| `agent-too-old`       | update by hand once            | The agent's build predates auto-update.                     |
| `no-asset`            | release still building         | The release has no tarball, or no checksum for it, yet.     |
| `github-rate-limited` | GitHub limit, retry at HH:MM   | GitHub rate limit; `unavailableRetryAt` (epoch ms) ends it. |
| `lookup-failed`       | GitHub lookup failed, retrying | The release lookup failed for any other reason.             |

The time is in the viewer's local time zone. A rate limit with no known end
reads "GitHub limit, retrying soon". The row changes to the Update button by
itself once the host list reports `updatable: true`.

When an update to the version on offer fails, a line under the host's row reads
"Update failed: <reason>" (or "unknown error" when the agent gave none) and the
button reads "Try again". A Mac still on the old Mullion Server app is the
exception to showing the agent's own text: the row instead says to run
`~/opt/mullion/current/deploy/install.sh --role agent ~/opt/mullion` in Terminal
on that Mac (adjust the path if Mullion is installed elsewhere), then grant Full
Disk Access again.

The request path is the same authenticated outbound channel every other
primary→agent call in this doc already uses:
`POST /internal/updates/apply` and `GET /internal/updates/status` sit behind
the agent's channel-only internal API gate —
**not** the primary's unauthenticated-by-default `/api/updates/*` path,
which relies entirely on `MULLION_AUTH_TOKEN`/OIDC or a reverse-proxy
gateway being configured. Mounting the literal `/api/updates/*` routes on an
agent would mean anyone who could reach the agent's port at all could
trigger a `systemd-run`'d download-and-`npm ci` with no credential
whatsoever — the one thing this feature does differently from a naive read
of the routes it reuses.

During an apply, the agent's own `systemctl --user restart` step (the same
last step `self-update.sh` always takes) briefly makes the agent
unreachable — the update-status proxy call fails at the transport layer for
that window, and the heartbeat sweep above will flap the host's dot to
degraded/offline. Both are expected parts of a normal update, not a failure;
the Settings row keeps showing its last known update phase rather than an
error, and the dot recovers on its own once the process comes back up.
`.update-status.json` lives outside the versioned release directory the
restart flips, so the final phase (`done`/`failed`) is still readable
immediately after the restart completes.

Every phase in that file carries `startedAt` (Unix seconds, set once per run).
While an update runs, the agent's status also carries `elapsedSeconds`, worked
out by the agent's own clock, and Settings shows it beside the step
("Installing… 3 min"; from 2 minutes of installing, a note that this can take
several minutes). An agent from before this sends neither, and the step shows
without a time. `npm ci` may take 30 minutes and the Chromium install 10; an
in-flight status counts as interrupted only after 60 minutes without a new
phase.

### Updating a host with work running on it

Sessions run detached from the agent and survive its restart. What a restart
breaks is a step the primary is running on the host at that moment (creating a
worktree, starting or stopping a session, pushing, rebasing, cloning).
`POST /api/hosts/:id/update/apply` therefore answers `202` and starts a run:

1. **Hold.** No new changing step starts on the host.
2. **Wait** up to 2 minutes for the changing steps already running there.
3. **Update**, then wait until the agent is connected again on the new version.
4. **Check** every session, task and interactive, that was alive before.
5. **Release** the hold.

A launch (worktree plus spawn) counts as one step. Read-only requests go on, as
do requests that carry no risk when lost: the terminal palette, the background
resource share, GitHub token refresh and acknowledged attention marks
(`RISK_FREE_REQUEST_PATHS` in `src/services/host-holds.ts`). Terminal input is
a stream, not a request, and is not affected. Any other changing request to a
held host is not sent and fails with `host <name> is being updated`.

While a host is held, placement passes it over for that reason; a task that
could only run there waits as for a free worker slot, without counting towards
the 6-hour dispatch give-up. The task and session reconcilers leave its tasks
and sessions alone until the release, and a session started by hand on it is
refused. The hold never changes or clears the `drained` setting.

The host's `update` carries the run as `run`: its `phase` (`waiting`,
`updating`, `checking`, `done`, `failed`), the steps it waits for, and the
sessions that are `lost` (alive before, dead afterwards) or `unchecked`
(liveness still unknown after 2 minutes; never counted as lost). The Settings
row shows the same, until dismissed (`DELETE /api/hosts/:id/update/run`). While
an update runs and the page is visible, the row reads the host list every 2
seconds.

If the 2 minutes pass, nothing is updated, and the row lists what is still
running and offers "Update anyway". `?force=true` skips the wait but still
holds, checks and releases. A second request during a run answers `409`.

The hold ends after the check, when the update fails, when the primary restarts
(runs are kept in memory only), and when the agent does not come back on the new
version in time. That time is 10 minutes, counted from the update request or from
the last time the agent reported a running update, and never more than 60 minutes
from the request.

**Bootstrapping:** an agent host running a build older than #647 has no
`/internal/updates/*` routes at all, so the first update attempt against it
404s. That one update has to happen by hand (re-run `deploy/install.sh
--role agent`, or your own config-management run) — every update after that
can go through the button.

## SSH agent access across hosts

If a session on an agent host needs to authenticate with a key that lives on
your laptop (1Password, `ssh-agent`, ...), pair the SSH agent bridge once
from the primary's Settings → Hosts → Advanced → SSH agent bridges — that
single pairing serves every enrolled agent host, with no per-host tunnel or
laptop-side change needed when you enroll another one later. See
[`ssh-agent.md`](ssh-agent.md) for setup, the manual per-host `ssh -R`
alternative, and how the two compose.

## Control from a session on an agent host

A session on an agent host can use the same `mullion session …` CLI and MCP tools as a
local one (#1656). Its `MULLION_SOCKET_PATH` points at the agent's own `relay.sock`, and the
agent carries each connection to the primary:

1. The **primary dials** `/internal/ws/control-relay` on every enrolled agent host (an agent never
   dials out), the same way it dials the SSH-agent bridge, and keeps the connection up with the
   same reconnect backoff. An agent without the route (404) is probed again only every ten
   minutes. For an agent that negotiated `channel-streams` the "dial" is a stream on its outbound
   channel instead (see [Outbound agent channel](#outbound-agent-channel)); nothing else about the relay changes.
2. A session connects to `relay.sock` and sends the usual `{"token": …}` handshake. **The agent
   validates the token itself** (only it can resolve its sessions' tokens), opens a mux channel
   and writes one header line naming the session. The agent refuses a handshake with no live
   session token; a relayed connection is never full scope, whatever the primary's own auth
   settings are.
3. The primary pins the connection to that session id as a **session-scope** connection and runs
   it through the control socket's own connection handler, so framing limits and overload handling
   are the local ones. Before the first op and before **every request** it checks that the
   session's row is still active and that it is **hosted by the relaying host**. A token or
   session id in a later frame is ignored.
4. If the connection drops, every relayed client gets a `relay-disconnected` error and is closed
   (a pending `sessions.wait` fails loudly). If the primary has not connected within five seconds
   of a request, the client gets `relay-unavailable`.

What it covers: every session-scope request/response op, for the session itself and its children
(including children placed on another host), with the same permissions as on the primary. That
includes the streaming ops (`sessions.attach`, `events.subscribe` / `events tail`, #2125): each is a stream on its own relayed connection, with the mux's per-channel window
as flow control, so a client that stops reading stalls only its own connection. A relayed stream
re-checks its session every 30 seconds and ends, with a `closed` frame carrying the reason, once
the session is gone or hosted elsewhere; a relay drop ends it with the usual `relay-disconnected`.
`attach` to a session on the agent host goes agent → primary → agent (the primary proxies it back),
which is fine for a status peek, not for a latency-sensitive terminal. An event stream replays
what the primary persisted for the session and its children (up to 100 events each; the history
query is empty unless `sessions.eventPersistence` is on), then follows the live feed the primary
receives from the hosts. Those event connections stay open even when persistence is off, so a
remote worker's `stop_failure` is still stored (a rate-limit park reads it); every other kind is
not. Events the primary received a moment before the
stream opened but has not yet written to its store (up to about 30 seconds) are in neither the
replay nor the live feed. A remote host's event is only passed on if the session it names really
lives on that host, the same rule that guards persisting it. The relay works on Linux, macOS and Windows agents (on Windows the agent serves it as a named pipe,
restricted to the current user and SYSTEM like the hook and control endpoints). Each host is capped at
64 relayed connections and each connection at 16 open streams.

**Trust boundary.** A compromised agent can already impersonate the sessions it hosts (it mints
their tokens). The relay adds no authority beyond that: the host binding limits it to sessions
that the primary itself placed on that host, and none of it reaches full scope.

## Outbound agent channel

An enrolled agent also dials the primary and holds an authenticated outbound
WebSocket. It carries the primary's request/response operations (#2451), which
include file uploads and downloads, the HTTP preview forward and the health ping
(#2620), and the streams (#2571: terminal attach, events, the control relay and
ssh-agent; #2620: the two preview WebSockets); see [agent-channel.md](agent-channel.md) for the contract.
`GET /api/hosts` reports it as `channel`, separate from the credential state.
Streams are counted apart from requests in the channel's mux (the stream cap
applies to open streams only, and every stream opener, including each ssh-agent
session channel, passes `stream: true`). A busy channel is not a failed ping
and not a success either: the heartbeat tolerates up to two consecutive busy
sweeps, then marks the host degraded with the reason "channel saturated"
(`healthReason`), so hung transfers cannot hold a dead host looking alive.
A bound host whose channel is down is skipped by the event, relay and ssh-agent
fan-outs (debug log, no warning), and they reconnect immediately when the
channel comes up.

**Transfer ceiling (#2674).** Over the channel a file upload or download, and a
preview response, is capped at **64 MiB** (a local transfer is bounded by
`FILE_TRANSFER_MAX_BYTES` alone). This is a decision, not a gap to be closed later:
the agent replays each operation through its own Fastify instance, and raising
the ceiling would mean a bespoke streaming path for every transfer route. A
transfer over the cap is refused **413** by `RemoteHostClient` with a message
naming the limit (a declared `Content-Length` before any byte is sent, otherwise
as soon as the running count passes it); it is never reported as an unreachable
host. There is no inbound path to fall back to: the primary stores no address
(issue #3619).

**Edge cases of the ceiling (#2690).**

- A response that has no body is never measured: a `HEAD` reply and a `1xx`,
  `204` or `304` carry the `Content-Length` of a representation that does not
  follow, so a `HEAD` of a 100 MiB asset passes. The same head on a `GET` is
  refused 413 (the check applies on the agent and on the primary).
- **Error end marker.** A complete response ends with EOF. When the agent cuts
  a response of undeclared length at the limit it closes the channel _without_
  EOF, which the primary treats as a failed response, never as a short, clean
  one: before the head it is a `502` (host unreachable, outcome of a read
  unknown), after the head the preview response is errored so the browser's
  socket is aborted (an SSE preview is cut at 64 MiB cumulative this way, and
  the dev-server UI sees a dropped connection, not a normal end).
- **Cancellation.** The agent registers the channel's close handler before it
  replays the request and aborts the replay on close, so a primary that timed
  out or disconnected while the dev server was still producing headers drops
  the upstream request at once instead of when the server finally answers.
- **Unknown-length uploads.** A chunked upload (no `Content-Length`) is counted
  as it arrives on the primary, for a remote host too: at `FILE_TRANSFER_MAX_BYTES`
  the route stops forwarding, discards the rest of the body and answers `413`
  with `code: "too_large"` and a message naming the limit. Nothing is written
  on the agent, which only runs an upload once it has the whole body.

**Previews stream.** The agent reads the replayed response as a stream: the head
goes out first and each body chunk is forwarded as the dev server writes it, so
SSE and long-poll previews work, and the idle timeout re-arms on every chunk
rather than running to the end. A preview takes a **stream-class** channel slot
(the same 32-of-64 budget as the stream operations), so held-open previews can
never take the slots ordinary requests need; past that budget a new preview is
refused as busy. Previews also have their own cap (a quarter of the stream slots,
`AGENT_CHANNEL_MAX_PREVIEW_CHANNELS`) so they cannot starve attach, events,
control-relay or ssh-agent streams; the preview proxy answers a busy channel
with `503` + `Retry-After` and an over-limit body with `413`, not a blanket
`502`. A stream open queued behind a full channel keeps its stream flag and counts
against the stream cap while it waits. A busy channel is a `503` with `Retry-After` on the file routes
(never a 500).

### Outbound-only agents (no advertised URL or inbound port)

An agent that persists a machine identity (every current build) registers with
the primary and then operates with **no `MULLION_AGENT_ADVERTISE_URL`, no
`HOST`/`PORT` setting and no inbound firewall rule or port-forward**. Identity
is the host id and machine credential (#2568), never the address.

What the agent still sends as `baseUrl` at registration (the primary has
ignored it since issue #3619: a host row stores no address):

| Agent configuration                                          | `baseUrl` sent                                        |
| ------------------------------------------------------------ | ----------------------------------------------------- |
| `MULLION_AGENT_ADVERTISE_URL` set                            | that value (unchanged)                                |
| unset, `HOST` listens on a routable address (`0.0.0.0`, LAN) | `http://<hostname>:<PORT>`, the old guess (unchanged) |
| unset, `HOST` is loopback (the default)                      | none                                                  |

A primary older than #2572 requires a URL (it answers 400 without one); the
agent then retries once with the old `http://<hostname>:<PORT>` guess, so a new
agent still registers against it.

The Hosts list and `GET /api/hosts` show such a host as `online` once its
channel is up (the heartbeat probes it over the channel), `pending` before the
first connection and `offline` after the channel drops. The installer
(`deploy/install.sh --role agent`) writes neither a URL nor `HOST`/`PORT` unless
you pass `MULLION_AGENT_ADVERTISE_URL` / `MULLION_AGENT_HOST` /
`MULLION_AGENT_PORT`, which are still accepted exactly as before; a rerun never
rewrites an existing `.env`.

If an agent's configured `HOST` address is not on the machine at startup (a
laptop away from its home network, a down interface), the listen fails with
`EADDRNOTAVAIL`. Instead of exiting, and crash-looping under a supervisor, the
agent logs a warning naming the host and listens on `127.0.0.1:<PORT>`; the
outbound channel and local sessions keep working, only inbound LAN dialing is
lost until a restart on a network that has the address. The fallback is
loopback only, and a primary still exits. `HOST=127.0.0.1` remains the right
setting for an outbound-only agent.

Everything rides the outbound channel (terminal attach, live events, the control
relay, ssh-agent fan-out, previews, file transfers, the device panel, the
browser WebSocket, and AVD install/license sockets); the primary never dials a
host's stored address.

What "reachable" means for the subsystems that select remote hosts (#2636,
#3616): a host bound to the outbound channel (connected or bound earlier in this
process; `hasReachablePath`). Live events, the control relay, ssh-agent
forwarding, bundle sync and terminal-palette sync all use that test, so an
outbound-only host gets them over its channel. Each fan-out reconnects when a
host's channel comes up (or is replaced), and a host without a channel is
skipped without error. Project creation, per-host project paths and the project
modal accept an outbound-only host as soon as it has a machine identity, even
between channel connections. The duplicate-row flag never matches two rows that
both hold a machine identity by hostname, so two agents with the same hostname
keep separate rows.

### Mixed fleets: which transport a host uses

| Agent                                                                                    | Transport for request/response calls and streams                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Predates the channel or `channel-requests` (older build, manual/static-token deployment) | None: the primary stores no address and never dials one (#3616, #3619). Such a host shows `needs re-pair`; upgrade and re-pair it.                                                                                                                                                                                                                                                                                                                                                             |
| Negotiated `channel-requests`, channel up                                                | The outbound channel. The advertised URL is not dialed for these calls.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Negotiated `channel-requests`, channel down                                              | Fails as unreachable (the host reads as down). It does **not** fall back to the advertised URL: a mutation whose result is unknown must not be repeated on another transport. The channel redials with 1-60 s backoff. A bound host whose channel is disconnected is shown in the Hosts UI and API as `"bound to the outbound channel, not connected"` with an explicit Unbind action (`POST /api/hosts/:id/unbind`). Automatic periodic recheck on identity revocation also unbinds the host. |

Streams are chosen the same way by their own negotiated operation,
`channel-streams`: an agent that advertises it carries terminal attach, events,
the control relay and ssh-agent forwarding over the channel. A stream whose
channel is down fails as unreachable; there is no address to open it on.

What rides the channel for a host bound to it (#2620):

| Operation                                                         | Over the channel                                                                                                                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File-browser upload / download (`files.upload`, `files.download`) | `channel-requests`. Streamed: the body moves under the mux send window and the idle (not total) timeout, and a download is read at the consumer's pace.             |
| HTTP preview forward (`previews.http`, `previews.configuredHttp`) | `channel-requests`. The browser's headers are replayed to the dev server; its `authorization`, signature and every `x-mullion-*` header are dropped on both ends.   |
| Preview WebSockets (`previews.ws`, `previews.configuredWs`)       | `channel-streams`, as the `preview` and `configured-preview` stream kinds.                                                                                          |
| Health ping                                                       | The channel's state plus one small round trip (`GET /internal/protocol`) over it; `/health` is not probed. A bound host whose channel is down reads as unreachable. |
| Browser WebSocket                                                 | `channel-streams`.                                                                                                                                                  |

A bound host whose channel is down fails each of these as unreachable; none is
ever dialed on an address. The tunnel buffers a transfer on the agent up
to the channel's own limits (64 MiB for an upload, download or preview body;
`FILE_TRANSFER_MAX_BYTES` still applies below that), so a file above 64 MiB is
refused (`413`). A preview response
is held whole on the agent before it is sent, so a long-lived streaming
response (server-sent events) does not stream over the channel; HMR uses the
WebSocket, which does. The wire change is additive under the existing
operations: run the primary and the agent on the same build or newer (an older
agent answers an unknown preview stream `404` and replays only the narrow
header set).

The existing limits are unchanged: 64 relayed control-relay connections per host
and 16 open streams per connection (nested inside one channel stream), 256 ssh-agent channels,
and 64 channels per outbound connection in total. Each attach, events,
control-relay and ssh-agent stream occupies one of the channel's 64 slots, and streams
as a group are capped at 32 of them (see "Concurrency cap" below).
A stream refused by the agent (an invalid attach, say) is a rejection and
reads like the inbound 4xx; a stream the lost link carried is closed, and the
reopened one is flagged `resumed` (logged by the primary), after which the
usual re-attach scrollback replay / events replay snapshot resynchronizes it.

### Channel concurrency, buffering limits, and isolation

- **Concurrency cap, slot waiting and the stream reservation**: Each host's outbound channel is capped at 64 concurrent channels (`AGENT_CHANNEL_MAX_CHANNELS`). Long-lived streams (attach, events, control relay, ssh-agent, preview) may hold at most half of them (`AGENT_CHANNEL_MAX_STREAM_CHANNELS`, 32); the other half (`AGENT_CHANNEL_REQUEST_RESERVED_CHANNELS`) is kept for request/response exchanges, so open streams cannot make a healthy host fail every request as busy. A stream open past its cap is refused at once, because waiting never frees a stream's slot (queued stream opens keep the flag and count against the cap). Previews hold at most a quarter of the stream slots (`AGENT_CHANNEL_MAX_PREVIEW_CHANNELS`, 8), and preview WebSockets (a dev server's HMR socket, held for as long as the tab is open) a separate quarter (`AGENT_CHANNEL_MAX_PREVIEW_WS_CHANNELS`, 8), so open tabs cannot starve preview assets. When all 64 slots are occupied, a request queues up to 5 seconds (`AGENT_CHANNEL_SLOT_WAIT_MS`) before failing with `HostBusyError`. The wait is not charged to the request: its timeout (or idle timeout) starts when the slot is granted, so a mutation that waited 4 s still has its full budget. A timeout after the slot was granted is an ordinary timeout (before-send or after-send), and a peer that refuses the open because it is at its own cap is also reported as `HostBusyError`.
- **Busy is transient, like unreachable**: `HostBusyError` is distinct from `HostUnreachableError` and does not mark a healthy host down, but every caller that retries next tick, skips a host, or logs at a lower level for an unreachable host does the same for busy. They test `isHostTransientError` (unreachable or busy, from `remote-host-errors.ts`) rather than `instanceof HostUnreachableError`; `isHostBusyError` is an `instanceof` check.
- **Unbind**: `POST /api/hosts/:id/unbind` answers 409 while an outbound channel is connected; disconnect it first.
- **Request and response body limits**: To bound worst-case memory buffering across concurrent channels, requests default to a 2 MiB limit (`AGENT_CHANNEL_DEFAULT_MAX_REQUEST_BYTES`) and responses default to 8 MiB (`AGENT_CHANNEL_DEFAULT_MAX_RESPONSE_BYTES`). Operations that legitimately transfer larger files (such as `/internal/uploads` and `/internal/project-files/{upload,write}`) explicitly permit up to 64 MiB (`AGENT_CHANNEL_MAX_RESPONSE_BYTES`). The paged reads were measured against the 8 MiB default and need no override: scrollback is at most about 1.4 MiB (1 MiB ring buffer as base64), a transcript page is cut at 256 KiB, and a git-log page is at most 200 commits. `test/shared/agent-channel-limits.test.ts` fails if one outgrows it.
- **Path decoding and route filtering**: All tunnelled request paths are validated and percent-decoded before routing. Any double-encoded segments, undecodable sequences, websocket endpoints (`/internal/ws/*`), control characters, or dot-segments (`..`) are refused with HTTP 400 before replay.
- **Per-host rate limit buckets**: Tunnelled requests replayed through `app.inject` present `remoteAddress: channel:<peerId>` instead of loopback `127.0.0.1`. This keeps each host's rate-limit bucket isolated from other hosts and preserves the separate loopback bucket for local traffic.

### Outbound transport error classes

- **`HostRequestError` (HTTP 401)**: The channel closed with a terminal reason
  (`expired` credential or `revoked` identity) **before** the request began sending,
  or for an **idempotent** request (`GET`, or read-only `POST` paths like liveness).
  Because nothing mutated, callers know the operation was rejected.
- **`HostOutcomeUnknownError` (`isOutcomeUnknown`)**: Raised when the channel closes
  mid-request (for any terminal reason, including `expired`, or a transport drop)
  **after** a non-idempotent request (a spawn, prompt, git mutation, or upload)
  was sent. Whether the host received and executed the call is unknown. Callers
  **never silently retry** on another transport or repeat the call on the next tick
  without first re-reading the state it would change (session existence, worktree
  existence, HEAD moved); where they cannot, they surface "outcome unknown" to the
  caller or task failure reason.
  A failed spawn with an unknown outcome also **keeps** the session row, worktree
  and branch (no rollback, no promote-route cleanup), so the state the caller is
  told to re-check still exists. The two spawn HTTP routes name it as `sessionId` in
  the 503 body; a Task Master worker (dispatch and retry) and review spawn adopt that
  row instead of releasing the task, so the next dispatch never removes the kept
  worktree or branch under a live agent.
  Every other caller of the spawn adopts the kept row the same way: a Task Master
  re-seed (reject / review-feedback) binds the task to it and does not re-seed while
  it is alive; the auto-rebase worker records its rebase CAS and attempt count; a branch
  preview binds it; a Docker stack action returns it as `reused: true`.
  A Task Master re-seed adopted this way is not re-checked: a worker that
  started without its prompt is flagged `worker-not-started` and fails at the
  budget. An auto-rebase worker whose rebase CAS is lost is killed, whether its
  spawn was clean or adopted after an unknown outcome.
  A **prompt** (`sessions.prompt`, and message delivery) lost mid-request replies
  with an explicit "may have been delivered (outcome unknown)" error, never "the
  host is unreachable", and is not retried: the calling agent should read the
  session's output before sending it again. The same applies to **every** other
  mutating call a `RemoteBackend` makes: spawn, terminate, image and file uploads,
  review-gate decision, attention acknowledge, promote decision, seed stash, worktree
  create/checkout/remove/resume/prune/sync and the branch mutators. Each raises one
  typed `MutationOutcomeUnknownError` (a `HostOutcomeUnknownError`, never a returned
  value, so a truthiness check on a boolean result cannot read it as success), which
  the routes answer with 502 and that wording ("MAY HAVE BEEN DELIVERED"), never
  "failed to reach host". The wording comes from ONE helper
  (`unknownOutcomeText`, `remote-host-errors.ts`) and is the same on every
  surface: spawn (503, with the kept `sessionId`), git writes (503, including
  git fetch and the worktree prune), uploads, promote decision/accept, the
  scaffold commit and the task push. The agent-rules, dock-config, skill-toggle,
  project-roots, update-apply and project-file write routes answer 502 with the
  same sentence (`replyHostUnreachable`, `host-error-reply.ts`), where a host
  that never got the request is still a plain 503 "unreachable". The sentence
  carries the transport error as its detail (`unknownOutcomeDetail`), never the
  error's own message, so "MAY HAVE BEEN DELIVERED" appears once. Task Master's
  branch clean-up reports it too: `clear-done` answers `reason: "outcome-unknown"`
  with a `detail`, and a dispatch whose orphaned-worktree clear is lost fails
  with the same text instead of "unclean worktree". A test enumerates every
  `RemoteBackend` method and requires it to be classified mutating or read-only,
  so a new method cannot be added unclassified. A **read** (`wait-output`, the transcript read) has nothing to
  repeat, so a lost connection there is a plain "host is unreachable".
  The read-only (idempotent) POST list is pinned against the agent's registered
  `/internal` routes by a test (an unclassified route, or a stale entry, fails it);
  it includes `wait-output`, `read-files`, `worktrees/compare-paths` and
  `project-files/download`, and `git-repair` only for its `confirm: false` plan.
  **There is no retry layer.** "Idempotent" only changes what a mid-request close
  is reported as: a plain `HostUnreachableError` ("reported as unreachable, not
  unknown outcome"), so the caller may re-issue the read itself.
- **`HostUnreachableError`**: A network failure before sending, a dropped link on an
  idempotent request, or a 5xx HTTP response. The transport does not retry; callers
  that poll (probes, reconcilers) try again on their next tick.

### A host that is slow, not gone

A request that runs out of time on a channel that is still open says so, and is
otherwise handled exactly like any other failure above (same error classes, status
codes, no retry). Both errors carry `timedOut`.

- A read, or a request that never got sent: `Host <id> is connected but did not
answer within <n> s`.
- A change: `Host <id> was slow to answer: <operation> may still have completed;
check the state on the host before retrying`.

A channel that really closed keeps the "lost mid-request" / "is unreachable"
wording. The limit is per operation: plain reads and health checks keep 5 s,
while a change (and a read whose own git limit is 5 s or more) is given the sum of
the limits the agent applies to it, plus headroom. So a terminate on a loaded
Windows host may take up to 75 s before it is reported, but a host whose channel
is down still fails at once.

The Task Master sweeps visit tasks one after another, so a terminate still
unanswered after 1 s lets the sweep move on. The task is then marked busy, and
every sweep and dispatch skips it until the work that asked for the kill
finishes. That work still awaits the terminate under its own limit: an
auto-rebase leaves the worktree alone until the kill is confirmed, then carries
on in the same step.

The primary logs one line, `slow host channel request`, for each channel request
that takes longer than 3 s: `hostId`, `method`, `path` (without its query
string), `durationMs`, `limitMs` and `outcome` (`ok`, `timed out`, `closed` or
`failed`). It is `info` when the request succeeded and `warn` when it did not.
Streams (and the file and worktree transfers) are not logged. Search for it to see
since when a host has been slow.

**Troubleshooting.** A host that never leaves `pending`: its channel
has not connected; check the agent's log for `[agent-channel]` lines and that
`MULLION_PRIMARY_URL` is reachable from the agent (outbound `https`/`wss` is
the only network requirement). Host shows offline but
the agent runs: check `channel.ready`
on `GET /api/hosts` and the agent's `agentChannelStatus` (`rejected` = identity
or protocol refused, `superseded` = another daemon shares the credential,
`backoff` = redialing). A channel that keeps closing with code 4004 means the
credential expired: the agent must have renewed (check its renewal against the
primary); 4002 means revoked or deleted. A calls-fail-but-agent-is-reachable
host that was just upgraded: its channel must reach `ready` with
`carriedOperations: ["channel-requests"]`; an agent without it keeps the inbound
URL. A request that fails with 400 "path not carried by the channel" was not an
`/internal/*` API path.

A newer connection for the same host replaces the older one (close code 4001).
The superseded agent does not fight back: it keeps its backoff curve, reports
state `superseded` ("superseded by a newer connection") and waits about five
minutes before redialing. A normal drop after `ready` still restarts the 1 s
curve, and a revoked identity (4002) still retries every five minutes. When one
host is superseded twice within 60 s the primary logs a warning naming only the
host id: two daemons appear to share one machine credential (a cloned VM, a
restored backup, a duplicated state dir). Give each machine its own enrollment.

## Browser on the session's host and checkout

A session's browser (pane and agent automation) runs on the session's own host and is keyed by its checkout, so two sessions on different hosts or worktrees never share cookies, navigation or downloads, and `localhost` means that host's loopback. A host whose Mullion lacks the `browser-targets` operation is refused with an update hint rather than served a project-wide browser. Details: [browser-automation.md](browser-automation.md#execution-targets).

## Dev servers on an agent host

A dock control runs on the host it is started on, so a project's dev server can
run on a Mac agent while the project stays on the primary: choose the host when
you start the control (the Dock's **Next start on** dropdown, `mullion dock start --host`,
MCP `host`). A running control shows its host beside its name, and the dropdown
is locked to that host until the control stops. The project needs a checkout there (`hostCwds`), and the Browser pane
reaches the server through the preview proxy, so `PREVIEW_BASE_HOST` must be set.
The agent dials the dev server on its own loopback, `127.0.0.1` then `::1`. A
simulator on that host reaches the same server at the host's localhost. The
checkout there is its own clone, so untracked files such as `.env` have to be
created in it. A launch that fails there, or a server that exits right after
starting, is reported in the Dock with the host's reason and its last output. Details
and what is not yet supported remotely:
[dock.md](dock.md#running-a-control-on-another-host).

## Current limitations

- Self-registration has no admin-approval queue — any holder of
  `MULLION_ENROLLMENT_SECRET` can enroll a new host (optionally narrowed with
  `MULLION_ENROLLMENT_ALLOWED_CIDRS`). This is deliberate (see the design
  notes in `.claude/plans/`), not an oversight — it's what makes zero-touch
  deploys possible; treat the enrollment secret as fleet-wide-admin-grade.
- The agent's internal API is reachable only over its outbound channel
  ("Inbound requests to an agent" above); its machine credential is still the
  durable secret, so keep the host behind the same network/VPN boundary you'd
  use for anything else with shell access.
- Task Master now works end-to-end against a remote-hosted project (`#484`)
  — issue ingest, claim, work, review with a real diff-stat, promotion to a
  PR, and Retry — given an agent build new enough to serve the routes it
  needs; an older build degrades per-path rather than breaking (see
  [`tasks.md`](tasks.md)'s Known limitations).
- **SSH agent bridge**: the Mullion desktop app owns and supervises the
  laptop-side worker; Mullion owns the primary and agent-host relay.
  An inherited ambient `SSH_AUTH_SOCK` on an agent host or the primary
  deliberately outranks the bridge in precedence (upgrade-safety
  trade-off, see [`ssh-agent.md`](ssh-agent.md#precedence)) — this applies
  regardless of whether a laptop has ever actually paired, since the
  bridge socket is materialized on every host. The host
  logs a shadow warning at boot whenever this shadowing happens, so it's
  visible in logs even though Settings' own `connected` status doesn't
  distinguish it from a session actually using the bridge.
- **A sleeping macOS agent is not spare capacity.** macOS suspends a
  closed-lid laptop regardless of Mullion's `caffeinate` assertion, and the
  suspended agent makes no progress at all — its sessions are alive but
  stalled. Mullion holds the assertion only while there are live sessions
  (so an _open_ Mac does not idle-sleep mid-work) and reconnects the
  primary's connections when the host wakes, but only the operator's own
  `pmset` settings can keep a **closed-lid** host running. See "macOS agents:
  sleep and wake" above.

## GitHub auth for sessions on a remote host

A session's own `git fetch` and `gh` need GitHub credentials, and a remote host
has none unless someone set it up by hand (a local session works because it runs
as your Unix user and finds your `gh` login). Mullion supplies them, and
**GitHub identity follows who is acting**:

| Session                | Token Mullion holds                                                         | Order                                             |
| ---------------------- | --------------------------------------------------------------------------- | ------------------------------------------------- |
| One you drive (manual) | Your connected account's token — activity shows as you                      | The host's own credentials first, Mullion's last  |
| Task Master worker     | The main GitHub App, scoped to the repo: issues write, contents/PRs/CI read | Mullion's first; the host's helper chain is reset |
| Task Master reviewer   | The reviewer App, read-only; the main App's read token otherwise            | Mullion's first                                   |

The worker's CI read is Actions, Checks and Commit statuses (read). An
installation that has not granted all three still gets an App token, without CI
access.

A child session gets its parent's row of this table
([GitHub credentials of a session](sessions.md#github-credentials-of-a-session)).

Task Master's own writes (push, PR, merge, review) stay server-side and never
use these tokens, and a task session's `git push` stays blocked
(`GIT_CONFIG_TASK_PUSH_BLOCK_ENV`) — which is why the worker token cannot write
contents. The reviewer App is never used for a write from a session.

How it works:

- **Delivery.** The primary resolves the token at launch and sends it in the
  spawn body over the same signed `/internal/*` channel as everything else; the
  agent keeps it **in memory** keyed by session id. For an App token (~1h) the
  primary re-sends it (`PUT /internal/sessions/:id/github-auth`) ten minutes
  before it expires, and the agent refuses to serve an expired one. The agent
  drops it when the session is terminated. A local session uses the same
  in-process store (and, after a primary restart, is re-resolved on demand).
  The token is never written to `.git/config`, the session env or any file.
- **In the session.** git config comes from the numbered `GIT_CONFIG_*` env:
  a manual session appends `credential.helper=<mullion>` (so it is tried last);
  a task session first sets `credential.helper=` (empty — clears the chain) and
  then Mullion's. The helper (`src/hooks/git-credential-mullion.mjs`) answers
  only for `https://github.com`, asking the host's Mullion for the token over
  the session's own hook socket (`MULLION_HOOK_SOCKET` / `MULLION_HOOK_TOKEN`) —
  a session can only ever read its own. A `gh` wrapper (`src/hooks/bin/gh`)
  leads the session's `PATH` and runs the real `gh` with `GH_TOKEN` set for that
  one invocation; a manual session uses the host's own `gh` login when
  `gh auth token` succeeds.
- **The `gh` wrapper on Windows.** Only Git Bash can run a script without an
  extension; PowerShell would ask which app opens it. So the first session with
  GitHub credentials builds `gh.exe` beside the script, from
  `src/hooks/windows/gh-launcher.cs` with the C# compiler that ships with
  Windows. Windows PowerShell, `pwsh`, `cmd.exe` and direct process starts run
  that; it starts the same script through Git Bash (`MULLION_GH_BASH`), so the
  rules live in one place. Arguments travel in environment variables, so none is
  re-parsed or rewritten on the way. A real `gh` that is a `.cmd` or `.bat`
  cannot take line breaks, quotes or `cmd.exe` metacharacters: the wrapper
  refuses those and names `--body-file`. If the build fails, a `gh.cmd` in the
  same directory fails with a message (Git Bash keeps working).
- **No token.** If no GitHub is connected (manual) or no App is installed on the
  repo (task), the helper and the wrapper print an actionable message — connect
  GitHub in Settings, or install the Mullion GitHub App — and fail instead of
  hanging or prompting.
- **Version skew.** An agent that predates this strips the new spawn field: its
  sessions simply have no Mullion credentials, as before.

The SSH agent bridge is **not** this path — see
[`ssh-agent.md`](ssh-agent.md#not-the-github-auth-path).

### Headless enrollment: stdin pairing code and the descoped items (issue #2703)

- `install.sh --role agent` reads a one-time pairing code from the first line
  of stdin when `MULLION_AGENT_PAIRING_CODE_STDIN=1` (redeemed immediately into
  `agent-identity.json` without writing any secret to `.env`). It never appears
  in a process argument or the install log; an empty first line is refused.
  Tested in a sandbox in `test/scripts/install-identity.test.ts`. The legacy
  `MULLION_AGENT_ENROLLMENT_TOKEN_STDIN` / `-TokenFromStdin` inputs are
  accepted but ignored (issue #3577), with one notice.
- The Ansible example task and the revoked-agent recipe as tasks are in
  `deploy/README.md` ("Reruns, upgrades and changing credentials").
- The headless test (`test/plugins/headless-agent-control.test.ts`) carries a
  spawn, the agent's recorded seed and a terminate over the real channel. The
  agent's pty and systemd processes are faked in it (a test never lets a real
  `systemd-run` fire); the hop is not.
