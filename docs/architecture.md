# Architecture

A tour of the repo's layout: what lives where, and which subsystem doc owns
the detail.

**The non-obvious session model** — read this before touching
`src/services/pty-manager.ts` or the terminal WS protocol: a session is a
host PTY attached via `dtach`, running inside a transient `systemd --user`
scope so it survives service redeploys/restarts. The `sessions` DB row
records _intent_ (has this been explicitly killed?); live process state
lives only in `PtyManager`'s in-memory map, and routes merge the two rather
than trusting the DB column alone. After a restart that map is empty even though
the scopes are still running. A session is re-tracked when a terminal attaches,
on demand by `adoptSurvivingSession` (`src/services/session-adopt.ts`, #2271)
for a control-socket op that needs its live PTY, and — for the active local
sessions of claimed, in-progress, and reviewing tasks — at boot and again from
the task reconciler when a local live-status read comes back null (#2929).
Adoption checks the scope first and never respawns a dead one. A task session
adopted this way also has a turn end the restart dropped replayed, from the codex
rollout file (`replayDroppedCodexStop`, #2939) or the Claude Code transcript
(`replayDroppedClaudeStop`, #4373), under the conditions described in "Healing an
untracked remote session" below. `sessions.command` and
`workspaces.layout` are deliberately **opaque blobs** — the backend never
parses a shell command line or a dockview layout, it just stores and
replays what it's given. **The exception** is `src/services/hook-adapters/`:
each adapter's own `commandTransform` (Claude Code appends `--settings`/
`--mcp-config`/`--plugin-dir`; Codex and agy append their own MCP/model
flags the same way) inspects and rewrites the launch command at spawn time,
and a handful of narrow, purpose-built helpers exported alongside them —
`commandIsOpencode`/`commandModelCli`/`commandSupportsSeed`/`buildModelFlag`/
`validateModel`/`validateCliModel` (`hook-adapters/index.ts`/`shared.ts`) —
are what callers elsewhere (`task-claim.ts`, `task-reconciler.ts`,
`task-model-resolve.ts`, `routes/sessions.ts`) use to branch on a command's
agent family or inject a model flag, rather than re-deriving that shape
themselves with their own ad-hoc parsing. Any `session.command` inspection
outside these sanctioned adapter/helper call sites is the red flag, not a
call into one of them.

**The surviving hook token (issue #3166).** A session's hook token is
persisted next to its socket (`<sessionsDir>/<id>.token`, minted by
`loadOrCreateHookToken` in `src/services/hook-token.ts`), so it outlives the
process that created it; the process-wide hook-token registry
(`src/services/hook-token-registry.ts`) does not. After a
restart, every hook handshake a surviving session's agent makes is refused —
"hook connection presented an unknown or invalid token" — including the final
`Stop`, which is how a Task Master worker reports that it finished. On the
primary, `adoptActiveTaskSessions` (#2945) covers the local task sessions and
the part children of running feature builds (#4920),
because rebuilding a `Session` re-reads the token file — but that path reads
the `sessions`/`projects` TABLES, and an agent-role host has no database at
all (see `src/app.ts`'s role branch). `src/services/hook-token-adopt.ts` is
the database-free half: at boot, an agent-role host finds the scopes it still
owns and registers each one's persisted token with `PtyManager.resolveToken()`
— without rebuilding the session, without a database row, and without
touching the running program. The registry it writes into
(`src/services/hook-token-registry.ts`) is PROCESS state, not a field of one
`PtyManager`: a hook token is a bearer secret for one session of one host,
and a host runs one Mullion process. The scope backend answers the liveness and
ownership question (on Linux `listOwnedScopes`, resolving ownership by the
scope's dtach socket path and never by unit name; on macOS the detached
backend's probe of that same socket), and the candidate's own socket is
probed too, so a token is never paired with a scope that is not the one it
belongs to. It is strictly read-only: no respawn, no reattach, no
`terminate()`, no scope stop — a dead scope's token stays unresolvable, and
the summaries it logs carry session ids and reasons, never a token value.
The primary runs the same sweep at boot (issue #3881), with an `allowIds`
filter built from its own `sessions` rows (`status != killed`, host resolved
the way `resolveSessionHostId` does, local only), so a surviving INTERACTIVE
session — which `adoptActiveTaskSessions` does not rebuild — gets its token
back without a browser reattach, while a live scope with no row or a killed
row stays refused (logged at warn as `not-allowed`); if that row query fails,
the primary registers nothing.

That re-registration is what the handshake needs, and only that: the hook
socket now ACCEPTS the surviving session's agent again, and the hook kinds
the server answers on its own (`session_start`, `github_token`,
`browser_action`) work for it. A message that is routed into a
`Session` (`PtyManager.emitHookEvent`) is still dropped for a session this
host does not track — re-attaching it needs the session's row, which lives
on the primary. That half is the primary-side reconciler's job (see
[#3175](https://github.com/s3ntin3l8/mullion-session-manager/issues/3175)).

**A dead scope's token stops resolving (issue #3206).** The boot sweep above
is a SNAPSHOT, and the registry it writes into is PROCESS state, so something
has to take an entry back out when the scope behind it dies. `PtyManager.kill()`
used to be that something — but it only knows the sessions THIS PROCESS
TRACKS, and an adopted id deliberately has no `Session` object (the session
was never rebuilt), so nothing ever dropped an adopted token: a session whose
scope died after the sweep kept its token resolvable until the process
exited. The registry can now drop an entry for an id it does not track —
`forgetHookToken(token, sessionId)` forgets by (token, id), so a stale forget
can never unregister a live session's token — and the agent boot path
re-checks the adopted scopes on a timer (`recheckAdoptedHookTokens` in
`src/services/hook-token-adopt.ts`, called by `src/plugins/pty.ts`), asking
the SAME liveness question the sweep asked and forgetting the token of an id
whose scope is confirmed dead. It fails CLOSED: only a confident "dead" drops
a token, an "unknown" (a systemctl failure, an id this instance cannot place,
a socket probe that timed out) keeps it, because the agent inside a scope
that is merely unconfirmed is exactly the party presenting that token. Like
the sweep, the re-check is strictly read-only — it never stops, terminates,
respawns or reattaches anything, and ownership stays resolved by the scope's
socket path, never by unit name.

**Healing an untracked remote session (#3175).** An agent that restarts
mid-turn re-registers a surviving session's hook token
(`adoptSurvivingHookTokens`) but its `PtyManager` does not track the session
again, so `liveStatus` answers `null` for it. If the worker's `Stop` was lost
too (the forwarder retries for about 97 s, `STOP_RETRY_DELAYS_MS`), the primary
would never see "finished" and fail a finished task at the budget (task
1060562: a 120-minute failure for minutes of work). `healUntrackedLocalSession`
already covers the local host; `healUntrackedRemoteSession`
(`src/services/session-adopt-remote.ts`) is its counterpart, called from the
same two reconciler sites (workers, review sessions) when a remote session's
`liveStatus` is `null`.

_Decision (2026-12-04): the primary polls and heals through the RPCs it
already has._ The agent stays database-less and the agent channel stays
request/response. The heal asks `liveness` whether the dtach master is alive;
if so it sends a reattach-only `POST /internal/sessions`, then re-reads
`liveStatus` (fresh, past the 1.5 s cache). A dead master keeps today's
failure path; an agent that cannot be reached, or a master that cannot be
verified, skips the tick (the agent being down must not by itself fail a task),
though an unverifiable or refused answer stops holding the task once its budget
is gone. A reattached worker that is still mid-turn reads as working and is
left alone. Attempts back off in memory (`REMOTE_HEAL_BACKOFF_MS`, one per
session per three ticks; entries are dropped when the task ends and the map is
capped).

_Reattach never launches._ `getOrCreate` re-bootstraps a program when a dtach
socket probes dead, so the spawn body gained `reattachOnly`: the agent checks
the master first and answers 409 for a dead one (503 when it cannot tell) and
keeps the stored terminal size. The option also reaches the session's own spawn,
whose dead-socket probe throws (also a 409) instead of bootstrapping, so a
master that dies between the check and the launch is not relaunched. An agent too old to know the field would strip
it and spawn, so the primary sends it only to a host that advertises the
`reattachOnly` launch option. With the claim time (`replayStopSince`) the agent
also replays a codex turn end its restart dropped, from the rollout file
(`replayCodexStopSince`, the DB-free half of the local `replayDroppedCodexStop`).
A Claude Code turn end is replayed the same way from the session's transcript
(`replayClaudeStopSince`, #3946). The transcript path is kept in the session
state file, never guessed from the project directory: a reviewer session shares
the worker's worktree. The replay needs an `end_turn` text with no later
user or assistant record, its `turn_duration` record (all Stop hooks have
finished), and no pending background agent or workflow, queued input (wherever
in the transcript it was queued), scheduled wakeup or armed cron (`CronCreate`
with no `CronDelete`). Unfinished background shells and monitors are reported as
outstanding, as the lost `Stop` would have.

_Rejected:_ (1) the agent pushing the turn end — it needs a new agent-to-primary
message direction plus boot-time re-evaluation of every session on a database-less
agent, a lot of machinery for one recovery path; (2) accepting the residual
window — it is not small: any agent restart during a turn leaves the session
untracked until the budget runs out, up to 120 minutes of a finished task
reported as failed.

_Residual window._ An agent that stays unreachable for the whole period up to
the budget still fails the task at the budget, and so does a master that stays
unverifiable. A Claude Code `Stop` is not replayed when the state file has no
transcript path (written before #3946), or when the transcript does not meet
every condition above (including a Stop hook still running at the reattach,
whose forwarder delivers it itself). Such a session reports when it next ends a
turn.

The scope's unit name (`crs-session-<instanceId>-<id>`,
`session-process.ts`'s `scopeUnitName`) is namespaced per Mullion instance
(issue #1140) since the underlying systemd `--user` namespace is
Unix-user-global while `sessions.id` is per-database. The unit name itself
is not what identifies a session as this instance's own, though — that's
always resolved from the scope's dtach socket path
(`listOwnedScopes`/`resolveOwningUnit`), which is per-instance by
construction and handles a pre-rename session's legacy unit name the same
way as a namespaced one.

**The ownership set (issue #1770).** "This instance's own scope" is resolved
against a SET of dirs, not a single one: the sessions dir the instance uses
today, plus every fallback root an earlier release shipped for the same
configured path (`resolveSessionsDirs` in `src/plugins/pty.ts`). A scope
created before the sessions dir _moved_ keeps its socket in the OLD dir —
under a single-dir rule it stopped being this instance's own, was read as
"dead", and the reconciler flipped the session's row to "exited" (and tore
the session down) while the scope kept running. The set keeps such a scope
both alive and stoppable, and it only ever names dirs this instance itself
created — the "never stop a scope you have not confirmed you own" rule
(issue #1137) is unchanged.

**The sessions-dir history (issue #1771).** That set can name every dir an
earlier _release_ would have used for the same configured path, but not every
dir this _install_ has used: an operator who moved `SESSIONS_DIR` (or moved
the project it is relative to), or a `TMPDIR` whose value changed between two
runs, leaves a scope's dtach socket in a dir no derivation can name — so the
scope reads as "dead" and the reconciler tears the session down while the
scope keeps running. The install root (`MULLION_HOME`) therefore keeps a
trail of the dirs this install has resolved
(`src/services/sessions-dir-history.ts` → `<MULLION_HOME>/sessions-dirs.json`,
mode `0600`, at most 16 entries, written atomically because two plugins
resolve the same path in one process), and the ownership set grows by that
trail. Only what the instance itself resolved is ever recorded, so the trail
cannot widen the set beyond dirs this instance created (issue #1137); a
missing, corrupt or unwritable file is warned about and ignored, never fatal.
The trail is per install root — it survives a `SESSIONS_DIR` move and a
`TMPDIR` change, but a wiped install root loses it, and a scope whose dir was
never recorded by this install stays unplaceable (and still reads "dead").

**The scope seam (`src/services/scope/`, issue #1715).** Everything above
about `systemd --user` is one _implementation_ of a platform-neutral seam:
"run a detached long-lived process and track it". `src/services/scope/types.ts`
defines the `ScopeBackend` interface; `scope/systemd.ts` is the systemd
implementation (a thin wrapper — the systemd-specific logic still lives
unchanged in `src/services/session-process.ts`); `scope/spawn.ts` holds the
shared spawn orchestration; `scope/index.ts`'s `getScopeBackend()` picks the
implementation **on the host that owns the scope**, from that host's own
`process.platform` — a primary and its remote agents each pick their own
and never negotiate. `pty-manager.ts` goes through the seam for every scope
operation (launch, liveness, teardown, process inventory) and no longer
knows that a Linux scope happens to be a systemd transient scope. The
launch itself is unchanged: `launch-plan.ts` composes the _program_ (a
`dtach` master) and the resource _constraints_, and the backend decides
how to supervise them.

**The macOS backend (`scope/detached.ts`, issue #1716).** A second
implementation of the same seam, selected on `darwin`. macOS has no
`systemd --user`, so there is no supervisor to wrap the program in: the
`dtach -n` master daemonizes itself and is reparented to launchd, which is
what makes the session survive the agent exactly as the systemd scope makes
it survive on Linux.

_Liveness_ is decided by asking the session's **dtach socket** whether
anything is serving it — the repo's own `probeSocket()`, which the session
reattach path already uses for that question, and whose tri-state maps
one-to-one onto this backend's (`live` → `alive`, `dead` → `dead`,
`unknown` → `unknown`). Connecting is safe here, which was measured rather
than assumed: dtach's master serves any number of attached terminals, so a
probe is one more client; it does not displace a live attach, does not kill
the session, and closed probe connections do not pile up in the accept
queue. The socket file itself proves nothing either way — dtatch removes it
on a clean exit, but a master killed outright leaves it behind — so it
is not used as a liveness signal.

The _process table_ is used for the two things it is actually good for:
finding the master's pid (to terminate it) and building the process
inventory. The scope's identity is the session's **dtach socket path** — the
same anchor the systemd backend recovers from a unit's `Description` —
matched against `ps -ax -o pid=,ppid=,pgid=,command=` output (the one form BSD and
procps `ps` both spell the same way). `scope/dtach.ts` holds the conventions
both backends share (the dtach argv pattern, the session-socket-path
convention) so the two cannot drift apart on what a session's socket path
is. `dtach` is not preinstalled on macOS — it comes from Homebrew
(`brew install dtach`), with an identical CLI.

The dtach and `ps` behaviours above were measured on Linux, not macOS. Run
`scripts/macos-scope-check.sh` once on a Mac (needs only `dtach`) to confirm
the Homebrew build and BSD `ps` match: the socket path visible in `ps`, the
four-field `pid ppid pgid command` shape, harmless probe connections, and the
stale socket left after a `SIGKILL`. Results are recorded in issue #1741.

**The Windows backend (`scope/windows.ts` + `src/pty-host/`, issue #1728).**
A third implementation, selected on `win32`. Windows has no `dtach`, so
`src/pty-host/` is a small Node stand-in for it: `pty-host.mjs -n <endpoint>
<program...>` takes dtach's argument shape, launches a **detached master**
that holds the program in a ConPTY (via node-pty) and serves it on the
session's endpoint, and exits once the master is serving — so the session
outlives the process that started it. The backend runs the launch plan's
`dtach -n …` argv with `node pty-host.mjs` in dtach's place, so nothing above
the seam changes. Endpoints are **named pipes** on Windows
(`src/cli/ipc-path.mjs` maps every socket path to one, issue #1728's first
PR).

- _Attach_: a session on a pipe attaches through `src/services/pty-host-client.ts`
  — an in-process client with the five `IPty` methods a `Session` drives —
  instead of spawning `dtach -a` (a second ConPTY around the first would
  re-render and garble a TUI). The wire format is `src/pty-host/protocol.mjs`:
  length-prefixed DATA/RESIZE/EXIT/HELLO frames.
- _Compatibility_ (#2168): a master outlives the release that started it, so a
  new backend attaches to old masters all the time. The protocol therefore
  changes **additively only** — an existing frame's encoding never changes
  (`test/fixtures/pty-host-protocol-v1.json` pins them), and unknown frame
  types are ignored. A deliberate break is announced: the master sends a
  VERSION frame after accepting HELLO (its version and the oldest client it
  serves), and a client that cannot talk to it ends the attach with
  `incompatible` set. Two limits (see `protocol.mjs`): the announced minimum
  only binds clients that understand VERSION, and a master that sends none is
  not judged yet - that needs a grace period before `MIN_MASTER_VERSION` is
  ever raised above 1. `Session` reports that as
  `status_change {reason: "incompatible"}` and the terminal route as
  `{type: "exited", reason: "incompatible"}` — the session's process is still
  running, so the UI says so instead of showing it as exited.
- _Access_: the master serves only clients whose first frame carries the
  session's token (`pty-host-token.ts`, a file in the sessions dir, handed to
  the master in its environment and removed from the program's) — the
  second gate behind the pipe's OS access control, as the hook and control
  sockets' handshake tokens are for theirs. That access control is narrowed
  once the pipe is listening: a pipe's default access list lets Everyone and
  anonymous users open it for reading, so `src/cli/pipe-acl.mjs` replaces it
  with one granting only the user Mullion runs as and SYSTEM (#2065). The
  same applies to the hook and control sockets. The ssh-agent bridge socket
  is no pipe on Windows: it is an MSYS-emulated unix socket whose file is
  created readable only by that user and SYSTEM (`msys-socket.ts`, #2131).
- _Liveness_ is the same `probeSocket()` as macOS, on the pipe (a missing
  pipe is ENOENT → `dead`).
- _Teardown_ and the _process inventory_ go through a **job object** per
  session (#2076, `src/pty-host/job.mjs`, via Node's built-in `node:ffi`),
  named after the endpoint. The master joins it before it starts the program,
  so every process of the session is in it, orphans included: stopping is
  "terminate the job", with no process listing. An outer job around the agent
  (Task Scheduler, a service wrapper) does not get in the way: since Windows 8
  jobs nest. The session's job sets no
  limits (closing a handle ends nothing, and no process can break away); the
  CPU cap sits on the parent jobs of the background sessions (below,
  "The shared background limit" in [`sessions.md`](sessions.md)). The master holds the
  job's handle, which is what keeps its name findable, so after the program
  exits it stays until nothing but console hosts is left in the job. `stop()`
  rejects when the session is still running, and when Mullion itself is in
  the job (started by hand from inside that session). Sessions of another
  Mullion instance started inside a session end with it.
- A master started before there were job objects is found by its `--serve
<endpoint>` command line in the CIM process table (`Get-CimInstance
Win32_Process`) and its tree is ended with `taskkill /T /F`.
- The master itself is platform-neutral (a unix socket elsewhere), which is
  what lets `test/pty-host/` run a real one on Linux CI.

- `src/server.ts` — the entry point for both the primary and the agent role.
  Before building the app it calls `installOutboundDispatcher()`
  (`src/services/outbound-http.ts`), so outbound `fetch()` uses **HTTP/1.1**,
  never HTTP/2: undici's default multiplexes every request to an origin over one
  session, so one stalled connection would block all of them (GitHub calls, for
  one). HTTP/2 also hits a Node bug
  ([nodejs/node#67363](https://github.com/nodejs/node/issues/67363)): a stream
  closed with `NO_ERROR` and then destroyed with its request body still queued
  gets no `RST_STREAM`, and nghttp2 queues empty DATA frames inside one native
  call until memory runs out, so the event loop never runs again. undici
  triggered it when a `fetch()` was aborted during a network stall (the server
  grew to about 40 GiB within 45 minutes). The fix
  ([nodejs/node#67372](https://github.com/nodejs/node/pull/67372)) is in Node
  **26.15.0** and **24.24.0**, and undici **8.14.0** and newer avoids the bug
  by resetting aborted streams with `CANCEL`
  ([undici#6299](https://github.com/nodejs/undici/issues/6299),
  [#6187](https://github.com/nodejs/undici/issues/6187)). Weigh both reasons
  before turning HTTP/2 on again. `npm run lint` fails on an undici dispatcher
  in `src/` without `allowH2: false`. A `dispatcher:` passed per call bypasses
  the global one, so a new
  undici client gets its dispatcher from `createOutboundDispatcher()` (the
  GitHub pool does). That sets HTTP/1.1 and, when Node's
  [environment proxy](configuration.md#outbound-http-proxy) is enabled, is an
  `EnvHttpProxyAgent`. The pinned dispatchers in `pinned-connect.ts` stay
  direct, because a proxy would hide the address they check, and set
  `allowH2: false` themselves.
- `src/app.ts` — the app factory (`buildApp()`); registers plugins then
  routes. `src/server.ts` calls it and handles listen + graceful shutdown
  (`SIGINT`/`SIGTERM`).
- `src/plugins/` — `env` (validated config, see [`configuration.md`](configuration.md)),
  `logging`, `security` (helmet, rate-limit, CORS, and the preview
  subdomains' `frame-src` CSP entry), `db` (migrations + `app.db`/
  `app.encryption` decorators), `pty` (`app.pty` session manager + periodic
  exited-session reconciler), `websocket`, `auth` (optional in-process
  auth — a global `onRequest` hook covering every `/api/*` route and every
  `/ws/*` upgrade by prefix, so `/ws/terminal`, `/ws/events`, `/ws/github`,
  `/ws/tasks`, and `/ws/browser/:sessionId` alike; inert until
  `MULLION_AUTH_TOKEN` or `MULLION_OIDC_*` is set — see [`auth.md`](auth.md)),
  `static` (serves the built frontend once it exists), `preview-proxy` (the
  subdomain reverse proxy + HMR websocket proxying for browser previews —
  see [`browser-previews.md`](browser-previews.md); fully inert until
  `PREVIEW_BASE_HOST` is set), `hooks` (`app.hookServer` — the agent hook
  socket, `MULLION_HOOK_SOCKET` injected per-session, plus
  `app.resolveHookGate` for the minimal review gate's decision round-trip;
  see [`agent-hooks.md`](agent-hooks.md)), `control-socket` (`app.controlServer` —
  the general-purpose control socket behind the `mullion` CLI; dispatches
  by re-entering the routes below via `app.inject()` rather than
  duplicating their logic — see [`socket-api.md`](socket-api.md)), `browser`
  (Playwright browser-control lifecycle backing the routes below), `device`
  (the Android emulator/scrcpy `DeviceManager` backing the routes below —
  registers regardless of `DEVICE_ENABLED`, inert until it's set, same
  posture as `browser` — see [`device-panel.md`](device-panel.md)),
  `event-store` (wires the persisted-history query surface behind
  `GET /api/events`), `push` (web-push subscription lifecycle),
  `host-heartbeat`, `github-pr-poller`, `webhook-reconciler`, `task-watcher`,
  `git-fetcher` — these are the always-on primary-side pollers/reconcilers
  for multi-host, GitHub, Task Master, and webhook registration; see those
  subsystems' own docs for what each does. `runtime-settings` applies
  Settings → Server's log-level override once the DB is available (and on
  every later Settings change). `agent-bridge` decorates `app.connectedBridges`
  (the live SSH-agent bridge connection map `routes/agent-bridge.ts` and
  `ssh-agent-fanout.ts` both read) and `bridge-cleanup` periodically sweeps
  expired pairing codes off the `bridges` table — both primary-only, part of
  the SSH-agent bridge (issue #820, see `docs/ssh-agent.md`). `review-marker-sweep`
  (primary-only) closes the review relay's in-flight `Hermes review` check run
  once its Hermes run has finished — see `docs/cli.md`. `ssh-agent`
  registers on **both** roles: on an `agent`-role host it materializes the
  local unix socket a launched session's `SSH_AUTH_SOCK` points at, wired to
  the primary's dial-in; on the primary it serves that same socket for the
  primary's own local sessions directly. `ssh-agent-fanout` (primary-only)
  reconciles which bridge serves which enrolled host whenever a bridge
  connects/disconnects or a host is enrolled/removed. `agent-enrollment` is
  the mirror image of the primary-side pollers above: registered only on an
  `agent`-role host, not the primary, for registering with its primary and
  keeping its machine credential renewed. `bundle-sync` is the
  one plugin that runs on both roles (issue #941 — a boot-time `onReady`
  hook, registered on both the primary and an `agent`-role host, that syncs
  the shipped `src/bundle/skills/` bundle into **the five skill-installing CLIs'** (Claude
  Code, codex, agy, opencode, mcode) own global skill/agent directory once per
  process start, tracked by a manifest at `~/.mullion/bundle-sync.json`; see
  `src/services/bundle-sync.ts` and
  [`agent-guide.md`](agent-guide.md#where-your-skills-actually-come-from)).
  Before this shipped, codex and agy got a real per-launch copy
  (`installBundleSkills`, called fire-and-forget on every session spawn —
  still called today too, as a cheap idempotent fallback for the rare case
  where boot-time sync hasn't run yet on this host) while Claude Code and
  opencode got a zero-copy per-session pointer instead
  (`hook-adapters/claude-code.ts`'s `--plugin-dir`,
  `hook-adapters/opencode.ts`'s `skills` config entry); `bundle-sync` aligned all
  four onto the one boot-time mechanism (mcode joined that set later, landing
  on the boot-time mechanism directly). Claude Code's `--plugin-dir` is
  **not** fully retired by this, though: it's still emitted per-session
  whenever a project has its own DB-authored skill/reviewer content to
  compose alongside the shipped bundle (`composeClaudeSessionBundle`), and
  it falls back to pointing at the plain shipped bundle directly whenever
  `isBundleSyncedFor("claude-code")` reports the boot-time sync hasn't run
  yet on this host.
  Ownership of installed content the manifest didn't (yet) track — e.g. the
  first sync after a shipped skill/agent gets renamed, or a
  deleted/corrupted manifest — is settled by two orphan-scan-safe markers,
  not the manifest: an installed skill directory carries a sibling
  `.mullion-managed` sentinel file (`INSTALLED_MARKER_NAME`,
  `mullion-bundle.ts`), and an installed flat agent `.md` file (which has no
  "inside" to carry a sibling file) instead carries an in-body HTML-comment
  marker, `<!-- mullion:managed -->` (`INSTALLED_AGENT_MARKER`) — the same
  inert-to-every-parser convention as `marked-region.ts`'s own
  `<!-- mullion:*:start/end -->` markers below, just a single sentinel line
  rather than a delimited region, since these files have no surrounding
  user content to preserve. `pruneOrphanManagedDirs`/`pruneOrphanManagedFiles`
  (mullion-bundle.ts) are the marker-gated scans both `syncBundleContent`
  and the legacy per-launch `installBundleSkills`/`uninstallBundleSkills`
  share — issues #947/#1090 — and neither ever removes a same-prefixed
  `mullion-*` skill directory or agent file that lacks its marker, even with
  no manifest at all (PR #891's ownership-safety rule). The same marker gates
  the install: an existing directory or file under a shipped name that has no
  marker and no manifest entry is the user's own, and is neither overwritten
  nor marked.
- `src/routes/` — `health` (`/health`, `/ready`), `auth` (`/api/auth/login`,
  `/logout`, `/me`, and `/oidc/login`, `/oidc/callback` — see
  [`auth.md`](auth.md)), `root` (placeholder `/`, disabled once the
  frontend build exists — template-inherited), `projects` (CRUD — `GET /api/projects/:id` returns one project in exactly the
  shape of a `GET /api/projects` row, sharing its serializer — discovery,
  per-project actions/dock, and Source Control's branch/worktree endpoints, see
  [`git-panel.md`](git-panel.md)), `sessions` (durable terminal sessions,
  including `POST /api/sessions/:id/review-gate` — the minimal review
  gate's decision endpoint, see [`agent-hooks.md`](agent-hooks.md), and
  `GET /api/sessions/:id/processes` — the cgroup-based per-session process
  inventory), `workspaces` (named/grouped saved layouts), `groups`
  (workspace groups), `agents` (installed shell/AI-CLI detection),
  `actions` (global launcher presets), `fs` (`GET /api/fs/dirs` — bounded
  directory-only navigation for the Add project folder picker), `server-info`
  (`GET /api/server-info`, read-only diagnostics for Settings → Server
  info), `terminal` (`/ws/terminal` PTY bridge), `terminal-palette` (`PUT /api/terminal/palette`: the dashboard's resolved theme colors, which the backend uses to answer a program's startup OSC 10/11/12 + DA1 queries **by writing to the PTY** whether or not a pane is attached (Codex 0.166 gives its startup probe only 250 ms, too short for a browser round trip under load), and stripping the answered queries from what the pane sees; first 30 s of a session only; the dashboard that creates a session sends its own palette as `palette` on `POST /api/sessions`, and that wins over the process-wide last-reporter cache for that session (#2528); a session on a remote host gets it in the spawn body (`palette` on `POST /internal/sessions`, #2857) and that agent answers from it, falling back to its own cache (older primary or no palette); the primary also forwards it to every remote agent host via `PUT /internal/terminal/palette`, on each report and when a host comes online, because a remote session's PTY is answered by the agent's own cache), `hosts` (remote-host
  registry for multi-host sessions), `enrollment` (`POST
/api/internal/register`/`/deregister` — an agent's self-registration
  handshake with the primary, see [`multi-host.md`](multi-host.md)),
  `internal` (an `agent` process's token-gated API, called by a `primary`'s
  host routing — including its own `POST
/internal/sessions/:id/review-gate`, so a review-gate decision reaches
  whichever host actually holds the pending hook connection), `integrations`
  (GitHub PAT/device-flow/GitHub-App connect, webhook toggle/management —
  see [`github-integration.md`](github-integration.md)), `webhooks`
  (`/api/webhooks/github` — the HMAC-verified webhook handler, including
  Task Master's webhook-driven ingest), `ws-github` (`/ws/github` —
  real-time event push to connected frontends), `previews` (list/create/
  read/delete browser previews — see [`browser-previews.md`](browser-previews.md)),
  `events` (`/ws/events` — the live notification-event stream, plus `GET
/api/events`, the opt-in persisted-history query — see
  [`socket-api.md`](socket-api.md)), `agent-channel` (`GET
/internal/agent-channel` — the outbound-channel handshake an agent host
  dials in on, so a host behind NAT reaches its primary without an inbound
  port — see [`multi-host.md`](multi-host.md)), `host-pairing`
  (`GET`/`POST /api/host-pairings` and `POST /api/internal/pair` — the
  pairing-code surface a new agent host redeems its way in with, plus
  revoke/list), `review-relay` (`POST /api/sessions/:id/review-request` and
  `/review-stop` — the per-session review requests the relay dispatches, and
  `POST /api/sessions/:id/triage-request` for a triage run — see
  [`github-integration.md`](github-integration.md)), `reviews` (`GET /api/reviews` — the
  operator-facing list of the review runs THIS Mullion dispatched (Settings →
  Integrations → Review relay → Recent reviews); unlike the per-session ops
  in `review-relay`, this is not pinned to a session, so the operator can
  stop any tracked run), `task-push` (`POST /api/sessions/:id/task-push` —
  the push a Task Master worker makes THROUGH Mullion instead of with its own
  git credentials, so the push runs inside the agent's own turn and through
  the same approval gate as the reconciler's), `task-parts` (`GET`/`PUT
/api/sessions/:id/task-parts` and `POST /api/sessions/:id/task-part-push` — the
  plan of a feature build and the push of one of its parts — see
  [`tasks-internals.md`](tasks-internals.md)), `task-retry-refusal` (not a
  route file — the HTTP response for a REFUSED Retry, kept beside
  `routes/tasks.ts` so that file stays under its size ceiling), `tasks`
  (Task Master's CRUD plus its
  action verbs — claim/approve/reject/retry/re-review/give-up/archive/
  unarchive/archive-merged/clear-done/merge — see [`tasks.md`](tasks.md)),
  `ws-tasks` (`/ws/tasks` — live task-transition push, see
  [`tasks.md`](tasks.md)), `bundle-sync` (`GET`/`POST /api/bundle-sync/*` —
  reports and re-triggers THIS process's own boot-time bundle sync,
  host-local by design; see the `bundle-sync` plugin above),
  `agent-bridge` (the primary-side SSH-agent bridge surface — pairing-code
  issue/redeem, bridge list/reorder/rotate/delete, and the
  `/internal/ws/ssh-agent` dial-in an agent host uses to connect back — see
  `docs/ssh-agent.md`), `dock-config` (`GET`/`PUT
/api/projects/:id/dock/config` — the write half of a project's dock
  config; the existing `GET /api/projects/:id/dock` on `projects` stays the
  merged, Docker-discovery-aware read), `opencode-models` (`GET
/api/opencode/models` and `GET /api/agy/models`, also for codex, mcode and grok — bare-array model catalogs
  for the Settings model pickers, despite the route's own name only naming
  opencode), `system-resources` (Settings → Storage's resource-monitoring
  surface — CPU/memory/disk sampling plus the Docker, host temp-file
  (`services/temp-storage.ts`, with Claude scratch in
  `services/claude-scratch.ts`) and opt-in `~/.cache`
  (`services/cache-storage.ts`) cleanup tiers, plus a guarded `VACUUM` of
  opencode's own database (`services/opencode-storage.ts`) and stale developer
  worktrees (`services/dev-worktrees.ts`) and, opt-in per type, the build output
  inside kept worktrees (`services/worktree-artifacts.ts`), all run as one background job
  (`services/disk-cleanup-job.ts`) the page polls; see `docs/disk-cleanup.md`),
  `internal-schemas` (not a route file at all — the extracted JSON Schema
  bodies/params `internal.ts`'s DB-less agent API registers, kept out of
  `internal.ts` itself to stop ~450 lines of hand-written schema literals
  drifting from their own parallel TS interfaces), `internal-probes`
  (`GET /internal/capabilities` and `GET /internal/protocol` — an agent
  host's small "what are you" answers, registered from `internal.ts` so they
  sit behind its auth hook and share its rate limit), `internal-browser`
  (`POST /internal/sessions/:id/browser[/find]` and `POST
/internal/browser/close` — the agent-side browser-control surface, the
  counterpart of `browser-automation`'s primary-side routes), `internal-streams`
  (not a route file — the agent-side bodies of `/internal/ws/attach`,
  `/internal/ws/events` and `/internal/ws/ssh-agent`, shared by the inbound
  routes and by the same streams carried over the outbound channel so both
  transports validate and behave identically), `demo-fixtures` (demo-only
  fixture routes — the demo instance needs tasks in states the REST API
  refuses to create, so this inserts rows directly, the way the route tests
  do, and the demo instance's routes are not registered in a normal
  deployment), `skills` (per-agent Skill enable/disable),
  `agent-rules` (per-agent rule-file read/write), `project-files` (the
  file-editor panel's surface — `GET /api/projects/:id/files[?path]` listing,
  `GET`/`PUT`/`DELETE /api/projects/:id/file`, `POST .../files/mkdir` and
  `.../files/rename`, `GET .../files/search?q`, and the streamed byte transfer
  `POST .../files/upload?path[&mkdirs=1]` (raw body, create-only: temp file +
  `link(2)`, so an existing name is a 409 and a racing writer can't be clobbered)
  and `GET .../files/download?path` (always an opaque attachment) — over `services/project-files.ts`,
  which holds every path to the project root by lexical + realpath containment
  and `O_NOFOLLOW` opens; an optional `sessionId` re-roots it at that session's
  cwd (a worktree's own checkout) — accepted only when that cwd is inside the project or a
  registered git worktree of its repo on the session's host (`services/execution-context.ts`); remote-hosted projects proxy through
  `/internal/project-files/*`, and an agent too old to have them yields a 501;
  `GET /api/projects/:id/external-file?path=` is the one read-only exception to the
  project-root rule — an absolute or `~/` path under a Settings `externalReadRoots`
  folder (default `~/.claude/plans`, `~/.minimax/v2/sessions`; a `/` or home-dir root is
  ignored), read through the same `readProjectFile` with that folder as the root, 403
  `not_allowlisted` otherwise, local hosts only (501 for remote); there is no write twin),
  `settings` (the runtime
  Settings-override store backing Task Master's safety envelope and other
  deploy-time-default overrides), `updates` (Settings → Server's
  "Update now" flow), `push` (`GET /api/push/vapid-public-key`, `POST
/api/push/subscribe`/`unsubscribe` — the web-push subscription surface
  backing mobile/background attention alerts), `browser`/
  `browser-automation`/`browser-cookies`/`browser-urls` (the Playwright
  browser-control REST surface, `/ws/browser/:sessionId` streaming, and
  cookie-profile import — see [`browser-automation.md`](browser-automation.md)),
  `device`/`devices` (`/ws/device/:deviceId` H.264 streaming + input proxy,
  and the `devices` CRUD/action/pair REST surface, respectively) and `avds`
  (AVD listing/creation and installed-system-image/device-profile listing —
  see [`device-panel.md`](device-panel.md)), `project-urls` (per-project saved external-URL shortcuts), `preview-targets` (`GET`/`PUT
/api/projects/:id/preview-targets` — the per-project registry of preview
  destinations, the named targets a browser preview can be opened against),
  `project-git`/`project-git-writes` (the project's Git surface, split into
  its read half — the batch and per-project status, refs, diff and log
  routes, `GET /api/projects/git-*` and `GET /api/projects/:id/git-*` — and
  its write half: fetch, pull, health, repair, and the branch and worktree
  operations, `POST /api/projects/:id/git-*`; see
  [`git-panel.md`](git-panel.md)), `project-github`/`project-github-writes`
  (the project's GitHub surface — the read half: `GET /api/projects/:id/github`
  and its issue/CI-jobs sub-routes, and the release-please routes — and the
  sidebar's own writes: reply to or resolve a review thread, comment on an
  issue or PR, and submit a PR review; see
  [`github-integration.md`](github-integration.md)), `project-docker` (the
  Docker Compose-service routes of the projects API — the per-project
  discovered services behind the dock panel), `projects-placement`/
  `projects-launchers`/`projects-checkouts`/`projects-dev-status` (the parts
  of the projects API that `projects.ts` mounts beside its CRUD and
  discovery: the placement preview, a project's launchers and dock controls,
  its checkouts on other hosts and the duplicate-project merge, and the
  dev-server liveness probe), `project-tooling`
  (`GET`/`PUT`/`DELETE /api/projects/:id/tooling[/skill|/reviewer-agent]` —
  a project's DB-authored pinned note/skill/reviewer subagent, primary-only,
  no host branching — see [`agent-context.md`](agent-context.md)),
  `project-setup` (`POST /api/projects/:id/setup/preview`/`apply`/`generate`,
  plus `POST .../setup/generate/start`, `GET .../setup/generate/jobs/:jobId`,
  `POST .../setup/generate/jobs/:jobId/cancel` (202, or 404 when unknown or finished)
  and `GET .../setup/generate/active` to run and poll Generate as a background
  job —
  scaffold a committed briefing region + starter skill/reviewer into a
  project's own repo as a real pull request; all work for local AND
  remote-hosted projects. `preview`/`apply` (issue #895) use
  `host-files.ts`'s `readHostFiles`/`writeHostFiles`, `host-git.ts`'s
  `resolveHostFileDiff`/`commitHostWipChanges`. `generate` (real
  agent-generated content instead of placeholder text) needed a separate
  fix on top (issue #1101): it spawns a real agent CLI turn
  (`scaffold-generate.ts`'s `generateScaffoldContent`), which now runs on
  whichever host owns the project's checkout via a new
  `POST /internal/run-generation-turn` route — see
  [`agent-context.md`](agent-context.md#scaffolding-it-into-the-repo-instead)),
  `workflow-conventions` (`GET /api/workflow-conventions/questions`, `POST
/api/workflow-conventions/preview` — the two read-only endpoints backing
  the Settings → Agent context & skills wizard; neither reads nor writes the actual
  `settings.sessions.workflowConventionsText` value, which rides the
  ordinary `PATCH /api/settings` path — see
  [`agent-context.md`](agent-context.md#workflow-conventions-issue-937)).
- `src/services/` — ~140 files; grouped here by subsystem rather than
  listed flat (see each subsystem's own doc for the full detail):
  - **Sessions & hosting**: `pty-manager` (dtach/node-pty session
    lifecycle), `scope/` (the platform-neutral scope seam — `types`
    (the `ScopeBackend` interface), `systemd` (the Linux implementation),
    `spawn` (shared spawn orchestration), `index` (platform selection) —
    see the "scope seam" note above), `project-config` (layered
    `.crs/actions.json`/`dock.json` + `package.json`/`tasks.json` resolution),
    `agent-detect`,
    `attention-detect` (BEL/OSC parsing), `session-reconciler`,
    `cgroup-inventory` (per-session process inventory via each dtach
    master's own transient systemd scope), `event-history` (query/insert/
    retention logic behind the opt-in persisted session-event history — see
    `src/plugins/event-store.ts`), `encryption` (AES-256-GCM), `date-utils`,
    `host-registry`/`remote-host-client`/`session-backend` (multi-host
    routing — see [`multi-host.md`](multi-host.md)), `control-protocol`/
    `control-socket-addr`/`socket-channel`/`unix-socket`/`ws-pipe` (the
    control socket's transport — see [`socket-api.md`](socket-api.md)),
    `oidc` (native OIDC login — see [`auth.md`](auth.md)), `push-delivery`/
    `push-store` (the web-push subscription/delivery surface behind
    `src/routes/push.ts`).
  - **Git & browser previews**: `git-branch`/`git-branch-delete`/
    `git-status`/`git-diff`/`git-fetch`/`git-push`/`git-refs`/`git-ignore`/
    `git-env` (the Git panel's own read/write operations — see
    [`git-panel.md`](git-panel.md); every call routes through `git-env.ts`'s
    `gitEnv()` to stay outside the env-leak-corruption class),
    `preview-registry`/`preview-host`/`http-proxy`/`dev-server-detect`/
    `docker-service-detect`/`url-guard`/`pinned-connect` (browser previews,
    Docker Compose discovery, and their SSRF guards, including
    connection-time IP pinning — see
    [`browser-previews.md`](browser-previews.md)), `browser-manager`/
    `browser-cookie-import`/`session-browsers` (the Playwright pool,
    per-project storage state, and cookie-profile import behind
    [`browser-automation.md`](browser-automation.md)).
  - **Task Master**: `task-state`/`task-claim`/`task-dispatch`/
    `task-github-sync`/`task-promote`/`task-approve`/`task-reconciler`/
    `task-watcher`/`task-events`/`task-config`/`task-agent-resolve`/
    `task-model-resolve`/`task-dependencies`/`task-issue-context`/
    `task-prompt`/`task-reseed`/`task-rate-limit-grace` (the transition
    table and live `/ws/tasks` broadcast, the claim/dispatch queue, GitHub
    sync, PR promotion and approval, the reconciler that drives autonomous
    progress — gates, auto-return, auto-approve, auto-rebase, rate-limit
    grace — the poll/webhook ingest watcher, dependency-aware claiming,
    prompt construction, re-seeding, and worker/review agent + model
    resolution — see [`tasks.md`](tasks.md) and
    [`tasks-internals.md`](tasks-internals.md)), `git-worktree` (per-task
    worktree create/remove/prune, including the orphan sweep and
    remote-host proxying), `release-merge`/`project-release-please`
    (autorelease-after-merge decision logic and the release-please
    detection/auto-enable sweep — see
    [`tasks-internals.md`](tasks-internals.md#autorelease-after-tasks-land-744)).
  - **Bundle & agent context**: `hook-protocol` (hook message validation),
    `hook-deliveries` (the at-most-once ledger behind a retried `Stop`
    delivery — issue #3174), `hook-adapters/` (per-agent hook auto-injection
    at spawn — Claude Code,
    OpenCode, Codex, and agy; Codex's and agy's are both managed merges into
    the user's real `~/.codex/hooks.json` / `~/.gemini/config/hooks.json`,
    not ephemeral like Claude Code/OpenCode — Codex's own hook-trust model
    and `CODEX_HOME`'s all-or-nothing scope rule out an ephemeral injection
    there; agy has no documented env var to relocate its config at all —
    see [`agent-hooks.md`](agent-hooks.md)), `hook-adapters/mullion-bundle`
    (ships `src/bundle/skills/`'s nine skills — `host`, `browser`,
    `troubleshooting`, `session-ops`, `taskmaster-issues`, `task-worker`,
    `task-reviewer`, `task-orchestrator`, `manual-review-methodology` — into all four CLIs' own
    global skill/agent directories via `bundle-sync.ts`'s boot-time sync
    (see the `bundle-sync` plugin above), and — the same mechanism,
    extended — composes a per-session Claude Code `--plugin-dir` carrying a
    PROJECT's own DB-authored skill/reviewer subagent alongside the shipped
    bundle when one is configured; opencode's own project skill/reviewer
    instead ride its `skills`/`agents` config entries directly — see
    [`agent-context.md`](agent-context.md)), `skills` (per-agent Skill
    discovery/enable-disable across Claude Code/codex/opencode/agy's own
    config locations, plus the hand-rolled SKILL.md frontmatter parser
    `mullion-bundle.ts`/`mullion-scaffold.ts` both reuse), `marked-region`
    (the `<!-- mullion:*:start/end -->` marker-delimited-region read/write
    helpers shared by `agent-guide.ts`, `project-briefing.ts`, and
    `mullion-scaffold.ts`), `project-briefing`/`project-tooling` (a
    project's own DB-authored briefing/skill/reviewer — resolution vs. a
    committed AGENTS.md region, and the primary-only DB row backing it,
    respectively — see [`agent-context.md`](agent-context.md)),
    `mullion-scaffold` (pure "current file contents + options → target file
    set" computation backing the scaffold-as-PR flow — see
    [`agent-context.md`](agent-context.md#scaffolding-it-into-the-repo-instead)),
    `opencode-session-transfer` (PR #696 — full opencode conversation-
    history carryover into a promoted worktree via `opencode session
export`/`import --standalone`, re-keying the imported session to the
    worktree's project/directory; local host only — see [`agent-hooks.md`](agent-hooks.md)),
    `agent-guide` (serves this doc set's own
    [`agent-guide.md`](agent-guide.md) into a spawned session at
    `SessionStart`).
  - **Devices**: `device-manager`/`device-process`/`device-defaults`/
    `device-discovery` (the Android emulator/scrcpy lifecycle — spawn under
    a transient `systemd --user` scope, adb+scrcpy attach, restart-survival
    reattach, port allocation, mDNS discovery — and its scope-naming/
    marker-file/liveness plumbing, deliberately a separate implementation
    from `pty-manager`/`session-process`, not a generalization of them),
    and `device-drivers/` (the platform-neutral `DeviceDriver` seam the
    device routes call: `types.ts` the interface and `DeviceActionError`,
    `input.ts` the live-input validator, `actions.ts` the one-shot action
    mapping, `android.ts` the adb+scrcpy implementation — an iOS Simulator
    driver is the next implementation, #1943),
    `avd-manager` (AVD listing/creation and installed-system-image scanning
    — the provisioning counterpart to `device-manager`'s running half; see
    [`device-panel.md`](device-panel.md)).
  - **SSH agent** (issue #820, see [`ssh-agent.md`](ssh-agent.md)):
    `ssh-agent-socket` (the local unix socket a launched session's
    `SSH_AUTH_SOCK` points at), `ssh-agent-mux` (the multiplexed channel
    protocol carried over the primary↔agent-host bridge websocket),
    `ssh-agent-fanout` (which bridge serves which enrolled host),
    `ssh-agent-filter` (per-project/session key-forwarding scope),
    `ssh-agent-relay`, `bridge-registry` (the `bridges` table's pairing-code
    issue/redeem/rotate/expiry logic), `request-scheme`.
  - **GitHub & release**: `github`/`github-integration`/
    `github-device-flow`/`git-remote`/`github-webhook`/`github-pr-poller`/
    `github-activity-tracker`/`github-ws-broadcast`/`github-app`/
    `github-write` (GitHub status + connect flows + webhook registration +
    adaptive polling + WS push + GitHub App installation-token minting +
    the write-side API client Task Master's sync/promote use — see
    [`github-integration.md`](github-integration.md)), `github-request` (the
    shared REST request path those clients use — `githubRequest` and the
    scope error it raises), `github-pagination` (the one paginated-list
    helper the GitHub clients share), `github-release` (the release-please
    detection/dispatch feature and its two module-level caches).
  - **Host & update**: `systemd-unit` (cgroup-based autodetection of the
    running unit for self-update), `update-checker` (Settings → Server's
    update surface).
- `src/mcp/` — the MCP server Mullion exposes over the same control socket
  the `mullion` CLI uses: `server.mjs` (the MCP protocol handler),
  `client.mjs` (control-socket client), `tools.mjs` (the `TOOLS` registry;
  the tool definitions live in the `tools-*.mjs` and `*-tools.mjs` modules
  beside it, spanning session/project/preview/browser control, device control
  (`list_devices`/`use_device`/`device_action`/`start_device`/`stop_device`/
  `delete_device`), and a project's DB-authored tooling
  (`get_project_tooling`/`set_project_tooling`) — `list_previews`/
  `set_project_tooling`/`delete_device` are full-scope-only, refused for an
  in-session agent's own session-scoped token). Copied byte-for-byte into `dist/mcp/`
  by `make build`; exec'd by `src/cli/mullion.mjs`'s `mullion mcp` command —
  see [`cli.md`](cli.md). Which MCP protocol revision it speaks (2025-11-25
  today), and the decision on 2026-07-28, SDK v2, tasks and skills over MCP:
  [`mcp-protocol.md`](mcp-protocol.md).
- `src/hooks/` — plain-JavaScript (not TypeScript) files loaded directly by
  an agent's own hook runner or plugin loader, not imported by the server
  process: `forwarder.mjs` bridges a shell-command-hook agent's stdin JSON
  to the hook socket (`forwarder-core.mjs` holds its pure, unit-tested
  per-agent mapping logic; `forwarder-delivery.mjs` holds the delivery
  protocol below, importable in-process so it can be tested directly).
  Most hooks are fire-and-forget (connect, write,
  exit); a `Stop` is the one exception — it is delivered with an explicit
  acknowledgement and retried with a bounded backoff when the socket
  refuses it, so a `Stop` that lands in a restart window (Mullion or an
  agent host restarting, the session's token not registered again yet) is
  not lost, and a retried one never reaches the session twice (issue #3174 —
  see [`agent-hooks.md`](agent-hooks.md#delivery-handshakes-a-retried-stop));
  mcode's ten-second hook ceiling cannot cover that retry bound, so its
  Stop command uses `exec` and the forwarder hands the entire delivery
  (including its stable delivery id) to `forwarder-background.mjs` over IPC.
  This detached worker holds no hook output pipes, stays in the session
  scope, and exits on delivery, at the retry bound (about 97 seconds), or
  when its agent PID disappears (checked every 250ms). Agent exit therefore
  never waits for the retry; delivery remains best-effort if the agent
  exits first or the outage exceeds the bound (issue #3189).
  A failed worker hand-off falls back to foreground delivery using the same
  id, preserving deduplication if the worker also received it; this fallback
  makes one attempt with a five-second timeout, below mcode's ten-second ceiling.
  `opencode-plugin.js` is OpenCode's own bridge,
  auto-injected as a per-session plugin directory referenced from
  `OPENCODE_CONFIG_CONTENT`, with the TUI launched `--standalone` (OpenCode
  v2 has no shell-command hooks, only a JS plugin API — see
  [`agent-hooks.md`](agent-hooks.md)); `forwarder-shim.sh` is a small POSIX `sh`
  script installed at a fixed, host-stable location
  (`~/.mullion/hooks/mullion-forwarder-shim.sh`) that agy's/Codex's
  host-global hook configs invoke instead of `forwarder.mjs` directly, so
  those configs never embed a checkout-specific path — see
  [`agent-hooks.md`](agent-hooks.md#how-a-hook-command-finds-the-forwarder).
  Copied byte-for-byte into `dist/hooks/` by `make build`.
- `src/cli/` — the `mullion` CLI: `mullion.mjs` is a thin, spawned
  `#!/usr/bin/env node` entry point (plain JavaScript, same dev/prod-parity
  reasoning as `src/hooks/`, copied byte-for-byte into `dist/cli/` by
  `make build`); a versioned install symlinks it at `~/.local/bin/mullion`
  (`deploy/install.sh`) — `package.json`'s `"bin"` field is documentary
  only (`npm ci --omit=dev` never links a root package's own bin). The
  actual arg parsing/command table (`core.mjs`) and control-socket client
  (`client.mjs`) are imported, not spawned, so they're unit-tested and
  count toward the coverage floor. See [`cli.md`](cli.md).
- `src/db/` — Drizzle schema, client, seed. Migrations live in `drizzle/`.
- `frontend/` — standalone Vite + React + TypeScript app (own
  `package.json`/tsconfig/eslint); dockview-based tiled terminal UI.
- `deploy/` — `install.sh` (the versioned-install/self-update flow),
  `mullion.service`/`mullion-agent.service` (the primary/agent-role
  `systemd --user` unit templates), `traefik-dynamic.yml`/
  `authentik-middleware-example.yml` (reverse-proxy + identity-header
  templates for the trusted-gateway posture — see [`auth.md`](auth.md)),
  `macos/` (the macOS tray-app installer's background image) — fully
  supported native host deployment; see
  [`../deploy/README.md`](../deploy/README.md).
- `docs/` — see [`README.md`](README.md) for the full index.
- `.github/workflows/` — thin callers of the reusable workflows in
  `s3ntin3l8/.github` — see [`ci-cd.md`](ci-cd.md).
- `.claude/` — `settings.json` + `hooks/session-start.sh`: a SessionStart
  hook that installs deps and tooling so
  [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web)
  sessions can build, test, and lint (runs only in the remote env);
  `agents/mullion-reviewer.md` (a Claude Code sub-agent preloaded with this
  repo's own review invariants — see
  [`.claude/skills/mullion-review-invariants/SKILL.md`](../.claude/skills/mullion-review-invariants/SKILL.md),
  which the sub-agent reads first) and `skills/mullion-review-invariants/`
  (that skill itself, the mechanically-checkable form of this doc's own
  session model / opaque-blob / ESM / config / migration / worktree
  invariants).

## Resource readings

Each host, primary and agent alike, measures how much CPU its background
sessions (Task Master workers and child sessions) and everything else use
(`services/resource-usage.ts`, registered by `plugins/resource-usage.ts`).
Nothing is shown from these numbers yet. The resource manager
(`services/resource-manager.ts`) calculates each session's share from them, see
[sessions.md](sessions.md#cores-and-shares).

A reading covers one interval, 5 s long (10 s on macOS):

- `hostBusyCores`: busy logical cores of the host, from `busyCores()`
  (`services/host-load.ts`);
- per running background session, `busyCores` and `memoryBytes`;
- `otherBusyCores`: the host's minus the background sessions' sum, never below 0. Interactive sessions and the server are in here.

`null` means unknown and is never counted as 0: a session's first interval,
a counter that went backwards, and a Windows session without a job object. One unknown
session makes that interval's `otherBusyCores` null too. The last 60 s are
kept in memory; `app.resourceUsage.average(spanMs)` averages the known values.

The timer exists only while a background session runs. A finished background
spawn starts it, the first tick that finds none ends it, and a sample still
running when the next is due is skipped. A session knows it is in the
background pool from its launch, or after a restart from its state file.

Where the per-session counters come from:

- **systemd:** `usage_usec` in the scope cgroup's `cpu.stat`, plus
  `memory.current`. The cgroup path is resolved once
  (`services/scope/systemd-cgroups.ts`), so a sample only reads files.
- **macOS:** one `ps` for all sessions, over each dtach master's process tree
  (`services/scope/detached-cpu.ts`). CPU used by a process between the last
  sample and its exit is not seen. Memory is not read.
- **Windows:** the accounting of each session's job object: user and kernel
  time, exited processes included, and committed memory. No process is started.

A session that survived a restart is measured once this process tracks it
again (task sessions at boot, others on first attach). Until then it counts
as "everything else".

## The frontend shell: two modes, two rails, five widths

The design is `docs/design/tasks-mode/mockup.html` (epic #2976); this is what
the code does.

**Width, not device.** `lib/layoutTier.ts` resolves the width into one of five
bands (`LayoutBand`, exposed as `data-band` on `.app`) and a coarser tier
(`LayoutTier`, `data-tier`) that most code reads. Settings → Appearance →
Layout mode (`settings.layoutMode`) can force a tier.

| Band             | Width        | Tier      | Shell                                                                        |
| ---------------- | ------------ | --------- | ---------------------------------------------------------------------------- |
| `phone`          | under 700    | `phone`   | top bar (Workspace), one pane at a time, a five-entry tab bar; no rails      |
| `rails-full`     | 700 to 799   | `tablet`  | left rail, grid, right rail; an open right-sidebar view takes the full width |
| `rails-halves`   | 800 to 1099  | `tablet`  | two halves, a rail each (`useLayoutPresentation` returns `"halves"`)         |
| `desktop-narrow` | 1100 to 1279 | `tablet`  | the desktop shell, with the left sidebar collapsed by default                |
| `desktop`        | 1280 and up  | `desktop` | left rail, docked left sidebar, grid, docked right sidebar, bottom Dock      |

A coarse pointer changes target sizes (44px), adds the terminal key bar, turns
popovers into sheets and drops hover-only controls at any width; it does not
change the layout. It also turns the bottom Dock off (`lib/dockAvailability.ts`;
see [`dock.md`](dock.md)). Every control in the browser toolbars (agent browser
and iframe preview: back/forward/reload, Go, quick pick, keyboard, the URL
dropdown, the mode-switch segments and the address field) gets the 44px floor
there too, and the toolbar wraps rather than squeezing the address
(`tablet.css`, #3443).

**Two modes.** `viewMode` in the store (`"list"` is Workspace, `"kanban"` is
Tasks; `data-mode` on `.app`, remembered per device) switches between the
dockview grid and the task board (`KanbanBoardOverlay`, an overlay over the
grid, so the grid and its terminals stay mounted). Tasks mode hides the left
sidebar (from 1100px, where there is one) and the Dock from 700px. See [`tasks.md`](tasks.md).

**Left rail** (`LeftRail.tsx`, from 700px): the mode switch, the left
sidebar's toggle (from 1100px only), the workspace chip and list
(`rail/WorkspaceChip.tsx`), the open panes with a "+" while the left sidebar is
not showing (`rail/RailPaneList.tsx`), and at the bottom the command box (the
⌘K palette), the notification bell and Settings.

**The notification bell** (`NotificationBell.tsx`; design note
[`design/notification-bell/note.md`](design/notification-bell/note.md)) lists
what waits on a human decision: a permission, plan, question, review gate,
promote request or dev-server offer, a failure the agent will not recover from
alone (an API error, a non-zero exit, a manual session's red PR), a review
verdict. `eventDescriptions.ts`'s `bellClass` says what kind of row an event
is; `sessionOpenDecisions` says whether it is still open, from the session's
own live latches (`permissionState`, `gates`, `errorState`, ...), so a row
leaves when its decision is answered however it was answered. The badge counts
sessions with an open decision. Informative events (a finished turn, an exit)
sit in a collapsed "Earlier, no decision needed" group, never counted; opening
the bell and "Read all" advance the read cursor only for sessions with no open
decision, since that cursor also drives the pane tab badges. Byte-parsed
signals (bell, silence, ...) and tool failures stay in the timeline only.
A Sessions | Tasks switch splits it in two, each with its own needs-you
count: Tasks lists `needsYouTasks(tasks)` (`github/taskMasterSummary.ts`), the
list behind the rail's and the phone bar's Tasks badge, one row per task with
`needsYouReason` as its text, opened through `useOpenTask`. The bell's badge is
the sum of the two counts, and the panel opens on Sessions unless only Tasks
has something.
On the phone the bell is a full-height `BottomSheet`; on tablet and desktop it
is one full-height side panel fixed to the right edge of the left rail (420px,
or 480px and modal over a scrim on a touch tablet; Esc, an outside click and
its close button close it). Both carry the section switch, then status chips
(Sessions: Needs you, All, and Permission, Plan, Question, Failed, Review from
`decisionCategory`; Tasks: Needs you, and Failed, Review, Stopped), then the
list (`notification-bell/feed.ts` builds it, `notification-bell/rows.tsx`
draws it). A row opens its target (a session in Workspace, a PR in the right
sidebar, a task through `useOpenTask`) and records the panel's section and
chip in the store's `bellReturn`, which the next opening restores once; on the
phone the back gesture from the target reopens the bell from it (App.tsx,
beside `crossLinkReturn`), and a real mode change forgets it.

**Left sidebar** (projects and their sessions, workspaces; `Sidebar.tsx` with
`WorkspaceSwitcher.tsx`): docked from 1100px, pushing the grid, never
floating. From 1280px it is open by default and the rail's toggle flips the
persisted `sidebarCollapsed`; from 1100 to 1279px it is collapsed by default
and the toggle flips a flag local to that band (App.tsx's
`narrowSidebarShown`, reset each time the window enters the band), so the
wider preference is not touched. From 700 to 1099px there is no left sidebar
and no toggle: the rail's workspace chip switches workspaces, its pane list
and "+" reach the open panes and the launcher, and the launcher (its Where row,
and its Open existing tab under a coarse pointer) and the ⌘K palette's
session search reach any project's sessions (#3041). Like the phone's, the
sidebar still mounts there, hidden, because it loads projects, sessions, hosts
and tasks and owns the GitHub subscriptions. A forced `tablet` layout mode
resolves to the two-halves band, so it gets no left sidebar either.

The tree lists the workspace's projects: the tiled ones, then the projects
pinned to the active workspace (`workspace_pinned_projects`, one row per
workspace and project with a `position`, carried on each workspace as
`pinnedProjectIds` and replaced through `PATCH /api/workspaces/:id`), then the
Dock's localStorage pins (`scopedProjectIds` in `dock/dockHelpers.ts`, #3537).
The right sidebar's project picker and the Dock's columns use the same list
(#4014). A workspace-pinned Dock section has no remove control, even when the
project is also Dock-pinned. The pins sit beside the layout, not inside it,
so `workspaces.layout` stays an opaque blob. Either side's delete cascades
the pin, and a project merge moves it to the survivor.

The project tree renders plainly (one `ProjectSection` per project) until it
holds more than 20 sessions or more than 30 projects (the workspace's own plus
"Other projects"), and from there as one flattened list windowed by
`@tanstack/react-virtual` (`VirtualizedProjectTree`), so only the rows near the
viewport mount (#3062: a dashboard with many projects and few sessions used to
mount every project header). Both counts ignore the filter box and what is
expanded, so typing or opening a section never swaps the rendering path under
the focused row. Collapse state, drag, keyboard focus and the "spawned by"
marker work the same on both paths; on the windowed one the marker scrolls the
list to the coordinator's row, which may not be mounted yet.

**Right rail and sidebar** (`right-sidebar/`): docked at every width from
700px, never floating. The rail's views are Git, History, GitHub, Tasks (when
Task Master is on), Files, Project and Devices, plus **Browser** and **Dock**
below 1100px (`viewBands.ts`), where there is no room for a browser pane or the
bottom Dock beside the grid. From 1100px the Browser icon stays on the rail as
a button that opens or focuses the grid Browser pane (`railButtonOutsideBands`,
#3403); Dock has no icon there. A view's detail (a task, a PR, an issue) opens
inside the sidebar; the task detail is that one surface on every width, with a
pop-out to a docked panel from 1100px (`useCanPopOutTask`).

**Two halves** (800 to 1099px, `fold/`, `lib/foldHalves.ts`): the left half is
the grid with the left rail's panes, the right half shows one session or one
right-sidebar view, so at most two sessions are on screen. Which pane shows on
which half is device-local (`crs.foldHalves`) and never written into the saved
workspace layout.

**A session opened on the fold or the phone joins the shared workspace**
(#3033). Both are device-local views and never save `workspaces.layout`
(`useWorkspacePersistence` suspends saves there). Instead,
`useFoldHalves` diffs the panes it sees and records each session opened
there on the server (`POST /api/workspaces/:id/pending-opens`, the
`workspace_pending_opens` table, with the session it replaced on its half as
the reference). A client that saves the layout (the grid presentation)
polls `GET …/pending-opens` (`useApplyPendingOpens`, every 5s while the
tab is visible), adds each pane with its own dockview API, not activated, and
acknowledges it (`POST …/pending-opens/:sessionId/ack`, one atomic
delete). The usual autosave then persists the pane. The hook uses the same
gates as `useAutoOpenChildPanels`: the restore has finished, `restoringRef` is
down, and saves are not suspended. A session already open, or one that has
ended, is acknowledged without adding anything. A session the client has not
listed yet is left for a later poll. An open older than a day is left out of
the list and deleted on the next record or acknowledge (the polled GET stays a
plain read), so a long stretch on the phone does not land at the desk as a
burst of panes. The backend never reads the layout for any of this.

Closing a pane on the fold or the phone stays local: the desk's pane stays,
and a pending open not yet applied is withdrawn (`DELETE
…/pending-opens/:sessionId`). Killing a session there removes its pane at the
desk as well. `killSession` drops its pending opens, a killed session cannot
be recorded, and `useCloseKilledSessionPanels` closes the desk's pane.

The placement rule is `placePendingOpen` in `panelUtils.ts`, a pure function
over the tiled groups' rects. The user's own column count limits the width,
each column may be split once into two rows, and after that new sessions
become tabs:

1. One pane: the new session opens to its right, 50/50.
2. Two or more columns: no column is added. A column with a single row is
   split `below`, so two columns fill to 2x2 and three to 3x2.
3. When every column has two rows, or a split would break the size floor, the
   new session becomes a tab.
4. The pane split is the reference session's, if rule 2 allows it. Otherwise
   it is the largest pane rule 2 allows. A tab goes to the reference
   session's pane, otherwise to the pane last active.
5. A split only happens when the axis it halves keeps at least 40 columns (a
   split to the right) or 10 rows (a split below) of the desktop's terminal
   font (`terminalCellPx`) in both resulting panes. The other axis does not
   change and is not checked. The floor only stops slivers in a small window:
   2x2 fills on a 1440px laptop even with both sidebars open (a grid of about
   900 x 700px).
6. The added pane is not activated, so the desk keeps showing what it showed.
   The issue's attention marker until first activation is not implemented: no
   such marker exists yet, and the pane shows only the session's own status
   badge.

An empty workspace gets the session as its single pane. A layout whose
columns are not plain stacks of rows counts its leaf panes: with fewer than
2 x columns, and room above the floor, the largest pane is split `below`;
otherwise the new session is a tab.

**Phone** (under 700px): in Workspace mode the top bar (`Toolbar.tsx`: the
session switcher and the palette; Tasks mode has none, so the board's own row
is the top of the screen, `#4386`) and the tab bar at the bottom
(`PhoneModeBar.tsx`, #3288): Workspace · Tasks · New · Inbox · More, each an
icon over its label. New is the mode's primary action (the new-session
launcher, or the Tasks board's new-task form, whose open state is in the store
for that reason); Inbox is the phone's one `NotificationBell`, its feed a page
(`page`, mounted in the bar's `.phone-inbox-host`, not a dialog); More opens a
sheet that lists exactly the right rail's views and Settings. The bar is
hidden, not unmounted, while the on-screen keyboard is up, so the Inbox page
survives a field in it raising the keyboard. Nothing the bar opens covers it:
a view, the Inbox page and Settings (`.settings-host`) each end above the tab
bar, which stays visible and is the way out (#3216). Exactly one entry is
current: Inbox while its page shows, More while a view or Settings does.
Tapping another entry closes what is open, and another view from the sheet
replaces the open one. A view's head names it, with no back control of its
own; a pushed detail (a task, a PR) keeps its Back. The one-pane presentation
is a maximized dockview group, which dockview drops when a group is removed,
so `useLayoutPresentation` maximizes again after a pane closes.
There is no drawer: the left sidebar still mounts, hidden, because it loads
projects, sessions and their GitHub subscriptions. Android's back gesture
closes the topmost sheet, then the Inbox page or Settings, then a detail, then
the view (`hooks/usePhoneBackStack.ts`).

**Where Devices, Browser and the Dock live.** Devices: the right sidebar's
Devices view on every width (the phone through "⋯"), plus a device's own
dockview pane. Browser: a dockview browser pane from 1100px, the Browser view
below. The grid's Browser pane (`BrowserPaneHost.tsx` around `BrowserShell.tsx`)
hosts both browsers behind a Preview / Agent's browser switch; both panel
components a saved layout can hold, `browser` and `browserPane`, load it, one
starting in Preview and the other in Agent's browser, and the mode lives in the
panel's params, so the backend still stores the layout as an opaque blob. Dock: the bottom Dock under a fine pointer from 700px (under the left half on
the two halves), and the read-only Dock view below 1100px; under a coarse
pointer from 1100px there is no Dock yet (a decision still open).

## Terminal WebSocket backpressure and resync

`/ws/terminal` carries raw binary frames (PTY bytes) plus JSON control frames
(`src/shared/ws-protocol.ts`'s `TerminalWSMessage`: `resize` browser→server;
`exited`, `geometry`, `resync` server→browser; `resync-request` primary→agent only). When a connection's
`bufferedAmount` exceeds 4 MiB the server drops output rather than growing
unbounded, which would leave the client's xterm garbled. The connection is
marked dirty (nothing more is forwarded) until the buffer drains below 256 KiB;
the server then sends `{"type":"resync"}`, a fresh scrollback replay, a
`geometry` frame, and a redraw nudge. On `resync` the client calls
`term.reset()` and treats what follows as an initial attach replay. For a
remote-host session the primary has no scrollback of its own, so it resyncs
in place too (issue #1539): on the first dropped chunk it marks the proxy
dirty (PTY bytes discarded, small control frames still forwarded), waits for
the browser buffer to drain, then sends the agent a primary→agent
`{"type":"resync-request"}` on the existing `/internal/ws/attach` upstream. The
agent answers exactly like the local path (`resync`, scrollback, `geometry`,
redraw nudge); that `resync` frame is the ack, is forwarded to the browser
as-is, and the proxy resumes forwarding from there. This works the same for a
control-socket `SocketChannel` browser side, since it only uses the channel's
normal `send`. Backward compatibility: an older agent ignores the unknown
frame and never acks, so after 3 s the proxy falls back to the previous
behaviour — closing the browser socket with code `4001` so the client's normal
reconnect re-attaches and replays. A `SocketChannel` has no close codes, so
there the fallback is a plain `close()` (the client sees `{id,type:"closed"}`
and must re-attach itself).
