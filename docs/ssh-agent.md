# SSH agent access from a session

A Mullion session runs on a host, so it cannot directly reach an SSH agent
that remains on your laptop. Mullion supports two ways to bridge that gap:

- **Mullion desktop app** (recommended) pairs once with the primary and serves every
  enrolled host.
- **A manual `ssh -R` tunnel** forwards one socket to one host.

The private key never leaves your laptop in either setup. Approval prompts
from 1Password, Touch ID, `ssh-agent`, or `gpg-agent` still happen there.

## Mullion desktop app

[Mullion desktop app](https://github.com/s3ntin3l8/mullion-helper) is the
laptop-side tray application. While its tray icon is present, it owns and
supervises the bundled bridge worker. Closing the settings window only hides
the window; choosing **Quit** from the tray stops the worker and the app.

One desktop app connection supplies `SSH_AUTH_SOCK` to sessions on the primary
and every enrolled agent host. Adding another host does not require another
laptop-side installation or tunnel.

The tray app replaces the former `mullion helper` command-line installation
(see "Existing helper migration" below) — running `mullion helper` today
just errors with a pointer to install the tray app instead
(`src/cli/core.mjs`).

### Install

- **macOS 13.5 or newer on Apple silicon:** download the DMG from the
  [latest Mullion desktop app release](https://github.com/s3ntin3l8/mullion-helper/releases/latest),
  drag Mullion to Applications, and open it.
- **Windows 10 or 11 on x64:** download and run the NSIS `setup.exe` from
  the same release page.

Preview builds are ad-hoc signed on macOS and unsigned on Windows. The
operating system may therefore require the normal explicit override for an
app from an unidentified publisher. Platform identity signing is tracked in
[mullion-helper#6](https://github.com/s3ntin3l8/mullion-helper/issues/6).

Linux and Intel macOS packages are not currently shipped. Their rollout is
tracked in [mullion-helper#11](https://github.com/s3ntin3l8/mullion-helper/issues/11)
and [mullion-helper#12](https://github.com/s3ntin3l8/mullion-helper/issues/12).
Use the [manual tunnel](#manual-tunnel-ssh--r) on those platforms for now.

### Pair

1. In Mullion, open **Settings → Hosts → a host → SSH agent bridges (all hosts)**
   and choose **Pair a new bridge**.
2. Copy the one-time payload. It expires after 10 minutes.
3. Open the Mullion desktop app, paste the payload into its pairing screen, and pair.
4. Confirm that the desktop app shows **Connected** and Mullion shows the bridge
   as connected.

The desktop app starts at login after onboarding. Its settings let you select the
SSH-agent socket, pause or resume the bridge, control autostart, inspect local
status, and check for updates. Update checks run at startup, daily while the
app remains open, and on demand; installation is always prompted.

### Existing helper migration

On first launch, the Mullion desktop app detects credentials from the former
`mullion helper` command-line installation. It imports and validates the
credential, starts its bundled worker, and only disables the old launchd or
Windows autostart entry after the new worker has connected successfully. If
validation or connection fails, the imported copy is rolled back and the old
installation remains active. The retired binary is left on disk, inactive,
so recovery remains possible.

### Status and revocation

The tray app reports the state of the bridge on the current laptop. Mullion's
Settings screen remains the source of truth for the list of paired laptops:

| Mullion status             | Meaning                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `connected`                | The desktop app is connected and sessions can use the agent.                                |
| `SSH agent not responding` | The desktop app is connected, but its last SSH agent request failed; cleared on next reply. |
| `pairing pending`          | A payload exists but has not been redeemed, or expired.                                     |
| `session expired`          | The credential can no longer reconnect; pair again.                                         |
| `last seen … ago`          | Paired but currently disconnected.                                                          |

Choose **Revoke** beside a bridge in Mullion to delete its server-side
credential and close its live connection immediately. Re-pairing afterward
requires a new payload.

When more than one laptop is paired, Mullion tries them in the order shown
in Settings → Hosts → a host → SSH agent bridges (all hosts) — drag a row to
reorder the list and set which laptop should be preferred. Reordering takes
effect immediately,
including for a laptop that's already connected. A bridge that isn't
currently reachable — or a connected bridge that cannot open the channel,
closes it early, or fails to answer an identity list request —
is skipped in favor of the next one, regardless of its position in the list,
so a locked, sleeping, or agent-less top-priority laptop never stalls a
session's SSH agent while a lower-priority laptop is available.

### Security model

For sessions on an agent host, Mullion permits only identity listing
(`SSH_AGENTC_REQUEST_IDENTITIES`) and signing
(`SSH_AGENTC_SIGN_REQUEST`). Requests that add, remove, or lock keys are
rejected independently by both the helper worker and the primary. The shared
conformance vectors for this policy are maintained in both repositories.

A compromised primary can see public identities and request signatures, just
as SSH agent forwarding can, but it cannot extract private keys through the
agent protocol. Primary-local sessions are not filtered at this trust
boundary; restricting those is tracked in
[mullion-session-manager#873](https://github.com/s3ntin3l8/mullion-session-manager/issues/873).

Treat the helper credential as a long-lived bearer token. A paired session is
valid for 7 days; the helper renews it while it is awake and connected, and
every successful reconnect extends the expiry to a full 7 days again (a
reconnect keeps the session id, whereas a renewal rotates it, which is what
invalidates a leaked copy). A renewal keeps the previous id valid until the
new id is first presented (or the session expires), so a renewal reply lost in
transit does not strand the helper; renewing again with the previous id is
idempotent and returns the id already issued. That makes the invalidation of a
leaked copy time-bounded: until the new id is first presented, a leaked
superseded id can still be exchanged for the current one via
`/api/bridges/renew`, though it can never extend the session. A laptop that
stays asleep, offline, or quit for
longer than that must be paired again, since the primary keeps no bootstrap
credential for it. The extension has no absolute ceiling: a session id that
reconnects at least once every 7 days stays valid indefinitely (the id is the
credential, and the legitimate helper keeps working the same way an attacker
holding a copy would). Revoke the bridge in Mullion if the laptop or credential
may be compromised; revocation takes effect immediately.

If pairing is redirected to an SSO login page, a forward-auth proxy is
intercepting `/ws/agent-bridge` before it reaches Mullion. See the
[deployment guide](../deploy/README.md) for the required route exemption.

## Manual tunnel (`ssh -R`)

Set `MULLION_SSH_AUTH_SOCK` on a host to a Unix socket forwarded from your
laptop. This remains fully supported and takes precedence over the bridge.

On the receiving host, enable stale-socket replacement in `sshd`:

```text
# /etc/ssh/sshd_config.d/mullion-ssh-agent.conf
StreamLocalBindUnlink yes
```

Reload `sshd`, then create a private socket directory:

```sh
mkdir -p -m 0700 ~/.local/state/mullion-ssh-agent
```

From the laptop, start the reverse forward:

```sh
ssh -N -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -R /home/you/.local/state/mullion-ssh-agent/agent.sock:"$SSH_AUTH_SOCK" \
  your-mullion-host
```

Configure the host:

```dotenv
MULLION_SSH_AUTH_SOCK=/home/you/.local/state/mullion-ssh-agent/agent.sock
```

Restart Mullion after changing the environment. New sessions inherit
`SSH_AUTH_SOCK`; existing sessions keep the environment they started with.
Use one tunnel per host and supervise the command with your normal launchd or
systemd user service if it should survive sleep, network changes, and login.

## Precedence

For each host, Mullion resolves the session socket in this order
(`resolveSshAuthSock`, `ssh-agent-socket.ts`):

1. `MULLION_SSH_AUTH_SOCK`, when explicitly configured — wins over both 2 and 3.
2. Otherwise, an **ambient** `SSH_AUTH_SOCK` this host process already
   inherited (`systemd --user` environment, PAM, a desktop keyring) — wins
   over 3, the paired bridge. This is an upgrade-safety trade-off:
   a host that already had a working agent before ever pairing a bridge
   keeps using it unchanged, rather than a newly-paired bridge silently
   taking over sessions that worked fine before. It applies on both the
   primary and any agent host, whether or not a laptop has ever actually
   paired — the bridge socket is materialized on every host regardless (see
   [`multi-host.md`](multi-host.md#current-limitations)). The host logs a
   shadow warning at boot when this shadowing happens, since Settings'
   `connected` bridge status doesn't otherwise distinguish it from a session
   actually using the bridge.
3. Otherwise, the local socket the Mullion desktop app bridge materializes on
   this host — bound unconditionally at boot, whether or not a laptop has
   ever paired, so a session spawned before any laptop pairs starts working
   the moment one does, with no respawn needed. Resolution isn't gated on
   whether a helper is actually connected at the moment; an unpaired or
   disconnected bridge just means nothing answers on the other end yet.
4. No `SSH_AUTH_SOCK`.

This lets a host keep an intentional manual tunnel (or a pre-existing
ambient agent) while other hosts use the same paired helper.

### On macOS, tier 2 usually wins

macOS's GUI launchd domain ships an ambient `SSH_AUTH_SOCK` of its own (a
per-user socket under `/var/run/com.apple.launchd.*/Listeners`), so a Mac
host almost always resolves to tier 2 and **never to tier 3**. Two
consequences worth internalizing:

- **A session on a Mac uses that Mac's own SSH agent** — its own `ssh-agent`
  identities, or whatever a keyring like 1Password puts behind the socket.
  The private key never leaves the Mac, and no helper is involved in that
  path at all.
- **A paired helper's keys are _not_ what a Mac-hosted session uses.** The
  host logs the shadow warning at boot (tier 2 above), and Settings still
  shows the bridge as `connected` — because the bridge really is connected;
  it just is not the socket this host's sessions point at. On Linux the
  ambient tier usually does not exist, so the bridge wins there.

So a Mac that runs Mullion as an agent needs **no helper of its own** for its
own sessions. It is still, however, a _compute_ host and not a _key_ host: the
agent's own agent is never exposed to the primary — the primary's fan-out
carries bridge traffic only, and an agent's resolved socket reaches the
primary as diagnostics alone. To let the primary use the Mac's keys, pair the
Mullion desktop app on that Mac as an SSH agent bridge, which needs no tunnel,
or use the [manual tunnel](#manual-tunnel-ssh--r) below.

### On a Windows agent host

Sessions on a Windows host run in Git Bash, whose `ssh`, `ssh-add` and `git`
are MSYS builds. They cannot open a named pipe, so the bridge socket there is
not one: it is an **MSYS-emulated unix socket** (`msys-socket.ts`,
[#2131](https://github.com/s3ntin3l8/mullion-session-manager/issues/2131)) —
a file at `<SESSIONS_DIR>/ssh-agent.sock` naming a port on `127.0.0.1` and a
128-bit secret. Git Bash's tools connect to it with no configuration;
`SSH_AUTH_SOCK` holds the file's plain Windows path, which MSYS accepts.

- **The secret is the gate**, since every local user can reach a loopback
  port. Mullion creates the file with a protected access list — the user it
  runs as and SYSTEM, nothing inherited — in the same call that creates it,
  so the secret is never readable by another account, even under a
  `SESSIONS_DIR` on a drive where every authenticated user can read.
- **The path must fit 107 bytes** (MSYS's `sun_path`). A longer
  `SESSIONS_DIR` disables the bridge tier with a boot warning saying so.
- **Native Windows tools do not see it.** `C:\Windows\System32\OpenSSH\ssh.exe`
  and an IDE's git cannot read an MSYS socket; that is
  [#2146](https://github.com/s3ntin3l8/mullion-session-manager/issues/2146).
- **A user-level `SSH_AUTH_SOCK` wins.** Windows' own OpenSSH agent is
  often configured with a user environment variable
  (`SSH_AUTH_SOCK=\\.\pipe\openssh-ssh-agent`). That is tier 2 above, so
  the bridge is shadowed (the boot warning says so) — and Git Bash's `ssh`
  cannot use that pipe either. Remove the variable for the Mullion process to
  use the bridge.

## Not the GitHub auth path

The bridge exists mainly for server-to-server `ssh`. It only helps git over ssh
when your key is registered on GitHub, needs the desktop app connected, and never
helps `https` remotes or `gh`. Giving a session's own `git fetch` / `gh` GitHub
access is a separate mechanism — a session-scoped token served over the
session's hook socket; see
[GitHub auth for sessions on a remote host](multi-host.md#github-auth-for-sessions-on-a-remote-host).

## Troubleshooting

- `ssh-add -l` reports no agent: start a new session after connecting the
  desktop app or changing host configuration.
- The desktop app is paired but disconnected: open it from the tray and verify the
  configured socket and primary URL.
- A manual tunnel will not bind after reconnecting: verify
  `StreamLocalBindUnlink yes` is active and remove any stale socket.
- Signatures time out: unlock the laptop's SSH agent and check for a local
  approval prompt.
- The desktop app logs "did not complete the WebSocket upgrade":
  - Look in Mullion's log (`journalctl --user -u mullion | grep agent-bridge`)
    for `agent-bridge websocket upgrade rejected`. It is logged at `warn` with
    the `statusCode`, `hasUpgradeHeader` and `hasOrigin` of the request:
    `429` is the connect rate limit, `403` is the Origin check, and `404`
    means the request carried no `Upgrade` header (a proxy stripped it, or it
    was a plain GET).
  - No such line means the request never reached Mullion. Check that the
    reverse proxy's bridge router (`/ws/agent-bridge` and
    `/api/bridges/renew`) is exempt from forward-auth (see
    [`deploy/README.md`](../deploy/README.md)), and read the proxy's own
    access log for that time.
  - The connect rate limit is one 20/min bucket per client IP. Behind a
    proxy that IP is the proxy's, so several helpers (or a reconnect storm)
    share it.
