# Dock

The Dock is a persistent bottom panel showing per-project monitors — dev
servers, logs, status watchers. A single shared rail lists every project
currently tiled in the active workspace (plus any manually pinned) as its
own collapsible section, and one primary (+ optional pinned) log pane —
shared by every section, not duplicated per project — shows whichever
row is currently selected. Each project's section can have multiple
toggleable monitors, each running as a `kind: "dock"` session that stays
out of the normal per-project session inventory.

A monitor is just a shell command that runs on the host (the same
`dtach` + `systemd --user` lifecycle as regular terminal sessions), so
it survives service restarts and tab closures. The Dock never **auto-starts**
a monitor — every one, whether configured in `dock.json` or auto-discovered
(see [Docker Compose services](#docker-compose-services-issue-73) below),
stays off until you click it.

A project's own section can also show:

- **GitHub status** — open issue/PR counts and a CI status dot, if a
  GitHub account is connected and the project has a `github.com` origin
  remote. Clicking opens the GitHub view in the right sidebar. See
  [`docs/github-integration.md`](github-integration.md).
- **Browser preview** — a shortcut to open the project's dev server URL
  in a dockview panel, if one is configured. Clicking opens the browser
  preview panel. See [`docs/browser-previews.md`](browser-previews.md).
- **Docker Compose services** — running containers belonging to a Compose
  stack rooted in (or under) the project's directory, each shown as its
  own log-streaming monitor with a status dot, image tag, and update
  actions. See the dedicated section below.

## Quick start

Create `.crs/dock.json` in your project's repo (the path must be exactly `.crs/dock.json` relative to the project root) — or, from the dashboard itself, open **Project settings → Dock** (the **Dock** row of the right sidebar's Project view, or the Command Palette → **Project › Dock**) and use the built-in editor (see [Editing from the UI](#editing-from-the-ui) below); either way produces the same file:

```json
{
  "controls": [
    {
      "id": "dev-server",
      "title": "Dev server",
      "command": "make dev"
    },
    {
      "id": "logs",
      "title": "Logs",
      "command": "tail -f data/app.log"
    }
  ]
}
```

Refresh the dashboard — the Dock appears at the bottom with a section for
your project in its rail, each monitor showing a toggle switch. Click a
monitor to select it (starting it if it's off); its terminal output
appears in the dock's shared log pane.

## dock.json schema

The file lives at `.crs/dock.json` inside a project's repo (tracked,
team-shareable). A global fallback lives at `~/.config/crs/dock.json`
(controlled by `CRS_CONFIG_DIR`).

### Fields (`DockControl`)

| Field             | Type                    | Required | Description                                                                                                     |
| ----------------- | ----------------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| `id`              | `string`                | yes      | Unique identifier for this monitor                                                                              |
| `title`           | `string`                | yes      | Display name shown on the monitor's own rail row                                                                |
| `command`         | `string`                | yes      | Shell command to run (`npm run dev`, `tail -f log`, ...)                                                        |
| `cwd`             | `string`                | no       | Working directory override (defaults to project root)                                                           |
| `height`          | `number`                | no       | Initial terminal height in pixels for the monitor body                                                          |
| `env`             | `Record<string,string>` | no       | Extra environment variables for the session (see Validation below for reserved keys and storage caveats)        |
| `worktreeRefresh` | `boolean`               | no       | Periodically `git reset --hard` a preview worktree to the branch's local tip to live-sync it (default: `false`) |
| `preview`         | `boolean`               | no       | The control branch previews run (see "Branch previews and `PORT`" below; default: `false`)                      |
| `port`            | `number`                | no       | TCP port (1–65535) the control's server binds; checked before launch (see "Port conflicts" below)               |

### Driving the dock from an agent session

An agent session can list, start and stop its **own project's** dock controls
(`mullion dock list|start|stop`, or the MCP tools `list_dock_controls`,
`start_dock_session`, `stop_dock_session`) — see
[`agent-guide.md`](agent-guide.md#dev-servers-and-the-dock). The dock session
is tagged with the control it came from (`sessions.dock_control_id`), which is
how `list` and `stop` find it. The project's Docker log monitors are included
(see [Docker Compose services](#docker-compose-services-issue-73)); Compose
stack actions, previews, devices and other projects' docks stay full-scope.
The same session can read a running
control's output (`docks.logs`, `docks.wait_for_output`) and restart it on
another branch or worktree (`docks.switch`; a `worktreePath` must be the
project checkout, a directory inside it, or one of its git worktrees; a relative path is anchored at the project checkout, and the resolved path is what runs). Switching a control that is not running simply starts it there.

An agent can also edit the dock config itself (`dock config get|set`, MCP
`get_dock_config` / `set_dock_config`), which rewrites the project's `.crs/dock.json` (the file the dock reads, on
the session's host; not a separate worktree's copy) under the same validation
as the Settings editor.

### Running a control on another host

A dock control is a session, so it runs where the project is placed. To run one
on another host the project has a checkout on (its `hostCwds`) — a Mac agent for
an iOS Simulator, say — pick the host in the Dock's **Next start on** dropdown (it
appears when the project reaches more than one host), or pass `--host <hostId>`
to `mullion dock start`/`switch` or `host` to the MCP `start_dock_session` /
`switch_dock_branch`. The dropdown picks where the **next** Start runs: that
host's checkout, with that host's own `.env`. The choice is per launch and is
not stored: a fresh Dock starts on the project's own placement again.

- A running control shows the host it runs on beside its name (`on this server`,
  `on Mac mini`; the Dock view's row says `running on …`). The badge comes from
  the control's session, never from the dropdown, and a stopped control shows
  none. A project on one host shows no badge unless a control landed elsewhere.
- While any of the project's commands runs, the dropdown reads **Running on**,
  shows that control's host and is disabled; its tooltip names the control to
  stop. A choice made earlier cannot contradict the log pane beside it. With
  controls on two hosts (`--host` from the CLI or MCP), it shows the newest one
  on a host other than the project's own, and a stopped control starts there.
  Compose service log streams do not lock it.
- A control runs in one place at a time: starting one that is already running
  (on any host) answers `409`. To move it, stop it, pick the host and Start (or
  `mullion dock switch <control> <branch> --host <id>`). Until you pick, the
  dropdown follows where the project's dock already runs (the newest control on
  another host), and starting a stopped control goes there. Restart keeps a
  running control on the host its own session is on. This holds for a project
  placed automatically too: a dock control is a persistent monitor, so Restart
  does not hand it back to placement to re-decide.
- The control is read from `.crs/dock.json` **in the checkout on that host**, so
  its command and `cwd` are that checkout's. A host the project has no checkout
  on is refused with `409 no_checkout_on_host`, before anything stops.
- From the Dock, the worktree selector's paths are this host's: the main
  checkout runs in the project's checkout on the chosen host, and a directory
  inside it in the same directory there. A linked worktree exists here only, so
  starting one on another host is refused with a message; pick a branch preview
  instead, which is cut on that host.
- With another host chosen, the branch previews listed are **that host's**
  (#3620): its own local branches, plus origin's branches (`(from origin)`),
  read from the host's agent when the choice changes
  (`GET /api/projects/:id/git-branches?hostId=<host>`). A branch only this
  host's clone has is listed disabled, `only on <host>; push it first`. A
  branch whose upstream was deleted (merged, say) reads `upstream gone`, on
  either host. A start fetches the branch from origin on that host first when
  its clone lacks it (the branch preview's ensure step), and a checkout git
  refuses is reported with git's own reason — the last lines of its stderr,
  e.g. `x is not in <host>'s clone and could not be fetched from origin —
fatal: invalid reference: x` —
  in the toast and in a warn log line on both the agent and the primary
  (host, checkout, branch and the git command). An agent older than this
  reports only that the checkout failed.
- A launch that fails on the host (a directory that does not exist there, say)
  is reported with the host's own reason, as a toast, and the control stays
  off. A control that exits within two minutes of its start (other than with
  exit code 0) is reported too: a toast and, for a run on an agent host, its
  exit code and last output in the log pane (read from that host). A run on
  this server keeps neither once it has exited, so its report says only that
  it ended. The
  reason a launch failed on an agent reaches the primary only when both run
  this version or later: an older agent answers before the launch has run,
  and an older primary gives an agent's spawn reply only 5 s.
- A remote checkout is its own clone: untracked files the dev server needs
  (`.env`, local config) are not copied to it. Create them in that checkout; a
  server that exits for want of one shows it in the log pane.
- Its dependencies come from the project's
  [setup recipe](configuration.md#setup-recipe-for-new-worktrees-and-clones)
  (#3588): a start there waits for it, on that host, whenever the checkout's
  lockfiles changed since the last successful run there (the row reads
  "Installing dependencies…"); a failed recipe fails the start with its log's
  tail, and the command is not run. With no recipe set, nothing installs them.
- The project's preview and its dev-server status follow the host its preview
  control runs on, so the Browser pane shows the Mac's dev server. This needs
  previews enabled (`PREVIEW_BASE_HOST`); with them off the Dock says so, because
  the pane would otherwise open the URL on this machine.
- The agent reaches the dev server on its own loopback: `127.0.0.1` first, then
  `::1`, since Node servers (Vite among them) often bind `localhost` to IPv6
  alone on macOS. A server on a LAN address only is not reached.
- A simulator or emulator on that host reaches the dev server at the host's own
  localhost (`http://127.0.0.1:<port>` in the simulator's Safari); nothing links
  the two yet.
- Dev-server port detection and Docker Compose discovery run on the agent too
  (see "Docker Compose services" and the detection section below); a host
  without Docker, or an older agent, just contributes no Docker monitors.
- Branch previews run on the project's own host, the agent preparing the
  branch, its worktree and the port (see
  [`browser-previews.md`](browser-previews.md#on-a-remote-host-3428)).

### Port conflicts

Mullion picks a port only for a preview control (see "Branch previews and
`PORT`" below), so two sessions for one control with a fixed port (two
worktrees, a second tab, `mullion dock start`, MCP `start_dock_session`) can
race for it. When a control sets `port` — or, for the project's only control
when it is not preview-flagged, when `devServerUrl` is a bare port — Mullion
probes `127.0.0.1:<port>` before spawning a dock session. If it is taken, the
start is refused with `409 { "code": "port_in_use", "port", "holderSessionId"? }`
and nothing is spawned. `holderSessionId` is a live Mullion session whose
output announced that port; absent means another process holds it. The Dock
shows "Port 5173 is in use by session 12" on the row, with **Open holder** and
**Stop holder and start** when a session holds it; the CLI and MCP print the
same message. On a remote launch target the probe runs on the agent
(`POST /internal/dock-port-check`, read-only), against the agent's own checkout
and loopback; `holderSessionId` is a session the agent holds, mapped to the
primary's row (an unknown one reads as "another process"). An agent that cannot
answer (an older build, unreachable) never blocks the launch. An Auto-placed
or `targetPlatform` launch still skips the check (the host is unknown before placement).

If a session's output ends in `EADDRINUSE`, "address already in use" or
"Port N is in use" (not Vite's "…trying another one"), its ended detail reads
"port N in use".

### Branch selection

When the project has multiple branches (or worktrees), the monitor header
shows a branch selector the first time you start the monitor. You can:

- Pick an **existing worktree** on this project — the session runs inside
  that worktree's checkout directly.
- Pick a **branch** without a worktree — a transient preview worktree is
  auto-created under `.mullion-worktrees/dock-preview-<sanitized-branch>-<hash>`,
  checked out with a **detached HEAD** rather than a real branch checkout.
  Preview worktrees are cleaned up when you switch branches or toggle the
  monitor off. A new preview worktree gets what the project's
  `.worktreeinclude` lists (a gitignored `.env`, say) copied in from the main
  checkout, on the host that cut it, so a dev server that needs it boots; see
  [`sessions.md`](sessions.md#files-a-new-worktree-gets-worktreeinclude). A
  copied `.env` with a relative `DATABASE_URL` gives the preview its own,
  empty database. The `worktreeRefresh` reset below leaves the copy alone (it
  is gitignored), and a preview worktree that is already on disk is never
  copied over.

The selected branch or worktree is remembered per control in the browser:
stopping a monitor (including after a Dock remount or page reload, or when
started externally) keeps that selection rather than resetting to the main
checkout, falling back to the main checkout only if that branch or worktree is
no longer available.

If you want the preview worktree to stay in sync with commits an agent makes
in the main checkout, set `"worktreeRefresh": true` on the control (or enable
"Refresh worktree on agent commits" in Settings → Projects & previews). The backend polls
`git reset --hard` against the branch's local tip every 5 seconds — no fetch,
no network — so HMR dev servers pick up local commits live. The detached HEAD
is what makes this safe to run even while that same branch is checked out
elsewhere (e.g. the primary checkout, or another worktree): the reset only
ever moves the preview worktree's own HEAD, never the branch ref itself, so
nothing else that has the branch checked out is affected. This is safe only
for HMR-capable servers — disable it for non-HMR servers (e.g., production
builds, static generators).

Preview worktrees work the same way on multi-host (remote-hosted) projects
(issue #345) — creation, live sync, and cleanup all run on whichever host
actually owns the project's filesystem, proxied through the same
`SessionBackend`/`/internal/*` pattern Source Control uses (see
[`git-panel.md`](git-panel.md)). There's no user-visible difference between
a local and a remote preview worktree.

For managing branches and worktrees directly — deleting a branch, removing
a worktree, pruning stale worktree metadata — see Source Control, documented
separately in [`git-panel.md`](git-panel.md).

### Branch previews and `PORT`

Source Control's **Preview this branch** and the GitHub view's **Preview
this PR** (issues #2016, #2018) start the project's **preview control** in a
preview worktree of that branch — the control flagged `"preview": true`, or
the project's only control. Several branches can be previewed at once, so
each gets its own port: Mullion allocates a free one and passes it as
**`PORT`** in the session's environment, and proxies the branch's preview to
it on `127.0.0.1`. A preview control must therefore listen on `$PORT` rather
than a fixed port, on IPv4 loopback (a bare `localhost` can bind `::1` only):

```json
{
  "id": "web",
  "title": "Web",
  "command": "npx vite --host 127.0.0.1 --port $PORT --strictPort",
  "preview": true
}
```

A control marked `"preview": true` also gets `PORT` when it is started
directly: Start in the Dock or the right sidebar, `start_dock_session`, and
switching its branch or restarting it. It is the control's own `port` if it has
one, otherwise a free port on the host it runs on, picked with the same
allocation as branch previews, so the two never share one. The run's row offers
**Open in browser** once its output names the port. A port Mullion picked is
never offered as the project's dev server.

The control's own `env` is kept, with `PORT` set on top. A control can't set
`PORT` itself (it is a reserved session env key); only Mullion supplies it. See
[`browser-previews.md`](browser-previews.md)'s "Branch previews" for the full
behavior.

### Full example

```json
{
  "controls": [
    {
      "id": "dev-server",
      "title": "Dev server",
      "command": "npm run dev",
      "cwd": "packages/frontend",
      "height": 300,
      "env": { "NODE_ENV": "development" }
    },
    {
      "id": "typecheck-watch",
      "title": "TypeScript",
      "command": "tsc --noEmit --watch"
    }
  ]
}
```

### Validation

- `id`, `title`, and `command` must be non-empty strings.
- `height` must be a positive integer (pixel value for the monitor body).
- `env` entries must be string-to-string, with non-empty, shell-identifier
  keys. Keys starting with `MULLION_`, and `SSH_AUTH_SOCK`, are **reserved**
  and rejected when saving — Mullion sets those itself for every session
  (see [`configuration.md`](configuration.md)'s Per-session table and
  [`ssh-agent.md`](ssh-agent.md)), and applies this env before them, so an
  attempt to override one would silently do nothing even if it were allowed.
- `.crs/dock.json` is a plain, git-tracked file — its `env` values are
  **not encrypted at rest**. Don't put secrets in it; use it for ordinary
  configuration (`NODE_ENV`, feature flags, ports), the same trust level as
  any other value in a repo you're already committing.
- A malformed file is silently treated as empty — the backend logs a
  warning but never throws.

This is the read-side contract (`resolveProjectDock`'s merge, described
above). The UI editor's own write path (below) is intentionally stricter: it
rejects a malformed save outright with a specific error, rather than
persisting something the merge would later have to shrug off as empty.

### Editing from the UI

Open the project's **Project settings** dialog on its **Dock** section (the
right sidebar's Project view → **Dock**, or the Command Palette → **Project ›
Dock**) to edit a project's own `.crs/dock.json` from the dashboard — a structured
form (add/remove a monitor, edit its fields) rather than a raw-JSON editor,
since `dock.json` is small, fixed-shape data. A few things to know:

- **Suggestions from `package.json`.** When the project has `dev`, `start`,
  `serve`, `preview` or `watch` scripts that no monitor already runs, the
  editor lists them under "Suggested from package.json" with a one-click add.
  Adding only edits the draft; nothing is written until you Save.
- **Only the project-scope file.** The global `<configDir>/dock.json`
  default (see [Global vs. per-project config](#global-vs-per-project-config)
  below) isn't editable from this section yet — hand-edit it on the host, same
  as today.
- **Whole-file replace, not a per-control patch.** Saving writes the
  editor's full monitor list back to `.crs/dock.json`; it never merges in
  the global default or a Docker-discovered monitor (those stay
  read-only/synthesized, exactly as `dock.json schema`'s Validation section
  above says a project's own file can never carry them).
- **An already-broken file is called out, not hidden.** If `.crs/dock.json`
  on disk doesn't parse or validate, the editor opens with an inline notice
  saying so instead of silently showing an empty (and therefore
  overwrite-on-save-able) form — you still get a blank slate to build a
  fresh, valid config from, and saving replaces the broken file.
- **A change on disk is not overwritten.** If `.crs/dock.json` changed since
  the editor loaded it (an agent edited it, or it was created or deleted), Save
  is refused and the editor keeps your draft and offers **Reload from disk** or
  **Overwrite**. The agent rules editor does the same for its files. A remote
  host running an older Mullion saves without this check.
- **Takes effect immediately**, not just on the next poll or a page reload
  (see the Troubleshooting note below) — a save is picked up by every
  tiled/pinned project's own section right away.

## Global vs. per-project config

The Dock merges two config layers by monitor `id`:

1. **Global defaults** — `<configDir>/dock.json`
   (`~/.config/crs/dock.json` by default).
2. **Per-project overrides** — `<project>/.crs/dock.json`.

Per-project wins on `id` conflict. Unlike the action launcher
(`actions.json`), there is no `override` flag — dock monitors are
commonly additive across a team's shared config and a developer's
personal ones, so only `id`-based merge is supported.

## Docker Compose services (issue #73)

The Dock also discovers any Docker Compose
service already running on the host whose stack directory (the
`working_dir` compose recorded at `up` time) is the project's own directory
or a descendant of it, and merges one monitor per service in — under
whatever `.crs/dock.json` already configures. A manually-configured control
with the same `id` wins (see the id format below), same "manual overrides
win" precedence as the global/per-project merge above.

Each discovered monitor:

- **Streams the service's logs** (`docker compose logs -f --tail=200
<service>`, reconstructed with the stack's own recorded `-f`/`--env-file`
  flags — so a prod stack started with `-f docker-compose.prod.yml` streams
  logs for that stack, not a dev `docker-compose.yml` sitting in the same
  directory — or a plain `docker logs -f` fallback when one of those
  recorded files no longer exists on disk) — an ordinary `kind: "dock"`
  session, identical in every other respect to a configured one.
- Shows a **status dot**, with an always-visible text label beside it
  (running/exited/restarting/…, not just a hover tooltip) for the
  container's own state — independent of whether the log stream itself is
  currently toggled on, which the "logs on"/"logs off" tag at the end of
  the header still tracks (a plain, non-Docker monitor keeps the older
  "on"/"off" wording, since it has no separate container-state dot to
  disambiguate from).
- **Settings → Projects & previews → "Auto-attach Docker logs"** (default off): when on, a
  discovered monitor whose container is `running` and has no log session
  attached starts one automatically, and re-attaches after a stopped
  service comes back up. It never fights a manual "logs off" — the log
  stream stays off until the container's state actually changes (or the
  setting is toggled), not merely re-polled.
- Shows an **image tag** pill (hover for the full image reference) — for a
  `buildable` service whose own image has since been superseded and pruned
  (its container now reports a bare `sha256:<digest>`, not a readable
  name), this shows compose's own default build-image name
  (`<composeProject>-<service>`) instead of the raw digest, which would
  otherwise read as a meaningless hash. Gated on `buildable`, not
  `pullable`: a service that's both `buildable` and `pullable` still has a
  bare digest that belongs to its own local build, so the pill still shows
  the compose default name for it.
- Has its own **⋯ menu with only that container's own actions**:
  - **Restart service** / **Stop service** — `docker compose restart|stop
<service>`. Stop arms for 3 seconds before firing; restart doesn't.
  - **Start service** — `docker compose start <service>`, only offered when
    the status dot shows the container isn't already `running`.
  - **Check for update** — runs a quiet `docker compose pull` for that one
    service and compares the resulting local image id against the running
    container's own image, without pulling or restarting it. Disabled for
    a non-`pullable` service (no registry image to compare) — the disabled
    item carries a hover tooltip stating that reason, rather than leaving a
    clickable-looking item with no explanation of why it does nothing
    (issue #1106). Stays per-service rather than moving to the stack header
    below: `pullable` is a per-service property, and the image pill this
    re-tints on an available update belongs to this one container
    specifically.

**From an agent session** (#3051): the project's own log monitors are
reachable through the `docks.*` ops (`mullion dock list|start|stop|logs`, MCP
`list_dock_controls` / `start_dock_session` / `stop_dock_session` /
`get_dock_logs`). `docks.list` includes them with `source: "docker"` and the
`docker` payload; `docks.start` starts the log tail exactly as the Dock does
(named `docker-logs:<containerName>`, `nameLocked`) and, when one is already
running, returns that session with `reused: true` instead of starting a
second; `docks.stop` and `docks.logs` find it by that name. `docks.stop` kills
a tail started through `docks.start` by its tagged session row, so it still
stops after the service is renamed or removed, Docker services are switched
off, or discovery fails (#3813). A log monitor runs
on the project's own host, so `branch`, `worktreePath` and `hostId` are
refused, and `docks.switch` does not apply. An agent can only tail logs: the
per-service and stack actions above (restart, stop, start, pull, apply,
rebuild — the `docker-stack:` sessions) stay with the operator, and their ids
are a 404 through `docks.*`. With **Settings → Projects & previews → Docker services** off,
an agent sees no log monitors either.

Discovery computes two independent facts per service, `buildable` (does it
declare a `build:` key at all) and `pullable` (does it have a registry image
worth pulling) — issue #1243 split these apart because a service can be
BOTH: a `build:` key next to a real, registry-qualified `image:` is
perfectly valid, and forcing a choice between offering Rebuild or Pull for
that shape (the pre-#1243 single `buildOnly` flag's behavior) meant
whichever one lost was simply unavailable even though it would have worked.

`pullable`/`buildable` detection (issue #1221, then #1243) reads `docker
compose ... config --format json` directly, whenever the stack's compose
file(s) are still resolvable on disk, one probe per distinct compose
project, cached until any of that project's services' config changes.
`buildable` is simple: does the service declare a `build:` key. `pullable`
needs an `image:` key to be present, no `pull_policy: build`/`pull_policy:
never` override, and — only when `buildable` is ALSO true, since that's
what makes the `image:` ref ambiguous (it might be a local build tag rather
than something a registry can serve) — the ref must contain a `/` (an
unqualified single-segment tag like `myimage:local` has no `/`; the `:`
there is a tag separator, not a registry-host marker, so this is _not_ the
same test as looking for a `.`/`:` anywhere in the ref). This covers three
real cases: a rebuilt-and-pruned service whose own old, default-named image
gets pruned once superseded (its container reverts to a bare digest a
name-shape guess alone can never recognize as buildable), a service that
declares both `build:` and an explicit custom local `image:` tag (e.g.
`image: myapp:local` next to a `build:` key) — still nothing to pull, even
though it has an `image:` key, and a service that declares both `build:`
and a REAL registry-qualified `image:` — both facts true, both actions
offered. The name-shape guess (`<composeProject>-<service>[:latest]`,
compose's own default build-image name) is kept only as the fallback for
when the probe can't run, and can only ever produce the old
mutually-exclusive pair (it has no visibility into whether a service
declares `build:` at all beyond the name match itself).

One rare shape is deliberately left misclassified rather than special-cased:
`build:` + a single-segment _official_ Docker Hub image with no
`pull_policy` override (e.g. `image: redis` next to a `build:` key) has no
`/`, so it's flagged `pullable: false` even though it does have a real
registry image to pull. That's user-visible, not just a labeling quirk —
per-service "Check for update" stays disabled and the stack header's ⋯ menu
won't offer "Pull & restart stack" for that service — but this shape is
vanishingly rare in practice (a service with a `build:` key almost never
also names an unqualified official Hub image), so it's accepted rather than
worth the complexity of resolving unqualified refs against Hub. Splitting
`buildOnly` into `buildable`/`pullable` (issue #1243) does NOT fix this
residual case — the ref still has no `/`, so it's still classified
`pullable: false` — it only fixes the DIFFERENT case above, where the
`image:` ref is genuinely registry-qualified.

Every compose project discovered in a project's own section also gets its
own **stack header**, above that stack's monitors, labelled with the
compose project name — a project's section can host more than one compose
project at once (e.g. a dev `docker-compose.yml` and a separate prod
`docker-compose.prod.yml`), so this is one header per compose project
rather than one label for the whole section. Its
own **⋯ menu** carries the actions that apply to the **whole** stack, not
just one service — these used to repeat identically on every service row of
the same stack; they're hoisted here instead so a two-service stack doesn't
offer "Restart stack" twice with no indication they're the same button.
Unlike the per-service Check for update above, Pull/Rebuild are **omitted**
from this menu entirely when they don't apply, not shown disabled — a
`build:`-only stack's ⋯ simply has no "Pull & restart stack" item to
explain:

- **Restart stack** / **Apply config** — `docker compose restart` / `up -d`
  for the whole stack, no confirmation needed.
- **Pull & restart stack** — `docker compose pull && docker compose up -d`,
  offered when at least one service in the stack is `pullable`. Requires
  two clicks (arm for 3 seconds after the first).
- **Rebuild & restart stack** — `docker compose build --pull && docker
compose up -d`, offered when at least one service in the stack is
  `buildable`. Requires two clicks.
- **Stop stack** — `docker compose stop` for the whole stack. Arms for 3
  seconds before firing.

Pull and Rebuild are **independently gated**, not either/or: a **mixed**
stack (one service with a registry image, one `build:`-only) shows **both**
items in this one menu — exactly the two actions that would have appeared,
spread across two different rows, before this menu was hoisted. A single
service can also be both `buildable` and `pullable` at once (issue #1243) —
in that case the SAME service is picked as the representative for both
actions, so a one-service stack of that shape still shows both items, not
just one. Whichever one you click runs against a representative service for
the whole stack (preferring a currently-`running` one, since a dead
container's own labels are what reconstructing the stack's
`-f`/`--project-directory`/`--env-file` flags reads) — the pull path always
picks a `pullable` service, the rebuild path always picks a `buildable` one,
so neither can ever hit the backend's own mirror-image 400 guard for the
other case (each route's guard checks exactly the fact its own
representative was selected on, not the inverse of the other route's fact).

Every stack-wide action (pull-restart, rebuild-restart, restart, apply,
stop) runs as its own `kind: "dock"` session, same as the log stream, so
its output streams live and a slow operation can't time out the request —
it appears as its own temporary monitor in that stack's own group until it
exits. The per-service actions (restart/stop/start) run synchronously
instead, since `restart`/`stop`/`start` are all bounded operations with
nothing worth streaming.

A discovered service's log-stream session can outlive the service's own
rail row: a `docker compose down`, or discovery briefly missing the service
past its own hold window (a few seconds mid-recreate, held so the row
doesn't flicker), both drop the service from `controls` while its
`docker-logs:<containerName>` session stays alive server-side. Rather than
leaving that session unreachable, the dock synthesizes a standalone
**orphaned** row for it — marked with a warning icon and a tinted border,
grouped back under its former stack when the container name still parses
against compose's own `<project>-<service>-<replica>` convention and that
stack still has other live rows, otherwise standalone. Because the row has
no discovered service behind it, it has no image pill, kebab, or
start/restart/stop actions — the only thing you can do with it is view its
log or stop its stream, which ends the session and lets the row disappear
on the next poll.

An action that can recreate the container(s) (`up -d`, either restart
variant of pull/rebuild) checks the on-disk compose config against what the
running container was actually created from, and surfaces a "will
recreate" note on the stack header if they've drifted — advisory only, it
never blocks the action.

Discovered monitor ids are `docker:<compose-project>:<service>` — put a
`.crs/dock.json` control at that same id to replace one (e.g. to point its
log command at extra flags), or `docker-update:<compose-project>` (also
`docker-restart:`, `docker-apply:`, `docker-rebuild:`, `docker-stop:`) if
you ever need to collide with one of the ephemeral stack-action monitors
(unlikely; none of those ids are ever emitted by discovery, only by a live
run of the matching action). These same id prefixes are also how the
frontend groups an ephemeral stack-action monitor under the right stack
header — see `frontend/src/dock/dockHelpers.ts`'s `composeProjectForControl`.

Turn this off entirely in **Settings → Projects & previews → "Docker Compose services"**;
discovered monitors are still just monitors, so switching it off/on never
starts or stops anything already running.

### Known limitations

- **Remote projects** are discovered on their agent
  (`GET /internal/docker-services`): the agent reports the services under the
  project's directory and whether `docker compose` is available there, and the
  primary maps them to projects with the same nesting rule. The per-service
  actions and "Check for update" run on the agent
  (`POST /internal/docker-compose-action`, which re-resolves the service on the
  agent rather than trusting any docker argument); stack-wide actions run as dock
  sessions on the project's host as usual. An agent without Docker or an older
  agent shows no Docker monitors, never an error; an unreachable one makes the
  stack action report failure rather than a 5xx.
- **Only stacks already linked to a registered project.** A Compose stack
  whose directory isn't inside any registered project's directory doesn't
  show up anywhere in the Dock — register a project pointing at that
  directory first. There's no "pseudo-project" auto-created for it.
- **One-off `docker compose run` containers are excluded**, and replicas/
  stale containers for the same service are deduped down to one
  (preferring the running one).
- **No `docker compose down` action, deliberately.** It removes the
  container(s) entirely, so the service would drop out of `docker ps -a`,
  discovery would stop finding it, and its Dock monitor would vanish with
  no UI path back. **Stop stack**/**Stop service** cover "I want this off"
  while leaving an `exited` container that still shows up and can be
  started again.
- **Restart/stop/start service run synchronously with a 35s timeout.** A
  service with a `stop_grace_period` override longer than that (compose's
  own default is 10s) can report a failed action even though the container
  goes on to stop gracefully moments later — the request times out and
  kills the client-side `docker compose` process, but the daemon-side stop
  isn't cancelled by that. Rare in practice; a subsequent Dock poll shows
  the container's real end state regardless of what the action reported.

### Published ports

Discovery also records the TCP ports a running service publishes on the host
(`docker ps`'s `Ports` column, host side only, IPv4 and IPv6 bindings of one
port counted once). The Dock does not show them; the Browser pane's quick pick
lists each one under "Running now" (see
[browser-previews.md](browser-previews.md)).

## Dev server port detection

When a dock monitor's session output contains a dev server startup banner
matching `Local: http(s)://localhost:<port>`, the backend extracts the
port and surfaces it as a suggestion when editing the project's
`devServerUrl` setting. The detected port is never auto-applied.

Detection covers Vite, Next.js, Create React App, and Astro startup
banners. It strips ANSI escape sequences before matching (real PTY
output includes color/bold formatting). Only the _last_ matching port
is returned, so a dev server that restarts on a different port produces
the right result.

Dock sessions are grouped by the host each one runs on (not the project's
host): this process reads the ones in its own PtyManager, and asks each agent
host for the sessions it holds (`GET /internal/dev-server-port`, answered from a
10 s cache, offline hosts skipped), so a remote project's dev server is
detected too.

## Dev server auto-detect in plain sessions (issue #404)

The detection above only ever runs against a project's `kind: "dock"`
sessions, and only ever offers a suggestion for the manual `devServerUrl`
field. If you start a dev server by hand in an ordinary "+ Session"
terminal instead of a dock control, Mullion separately watches that
session's output for the same startup banner and, once it appears, raises
a **"Dev server detected"** notification (the bell's notification panel:
the left rail's bell, or the phone tab bar's Inbox) offering **"Use this port"** / **"Ignore port"**.

Accepting the offer does **not** spawn a second session or a dock
control — the dev server is already running live in your plain terminal,
and a second copy of the same command would collide on its port. (A dock
control that listens on `$PORT` doesn't: each branch preview gets its own
port — see "Branch previews and `PORT`" above.) Instead, accepting:

1. Patches the project's `devServerUrl` to the detected port.
2. Creates (or reuses) the project's preview, if `PREVIEW_BASE_HOST` is
   configured (see `docs/browser-previews.md`) — a no-op, not an error,
   when it isn't.
3. Opens (or focuses) the project's preview pane.

The plain session itself is left completely alone.

This background scan is throttled (a fixed ~10s sweep, independent of
the reconcile timer) and only considers sessions that are
NOT dock sessions and whose project has no `devServerUrl` set yet. For the
life of this Mullion process, each distinct (session, port) pair is only
ever offered once: dismissing an offer, or a dev server restart that
reprints its banner on the SAME port, never re-notifies — only a restart
that lands on a genuinely different port raises a new offer. This dedup
state is in-memory only, though — since sessions themselves survive a
Mullion restart/redeploy (dtach/systemd), a _dismissed_ offer (unlike an
_accepted_ one, which the `devServerUrl` write itself protects) can
reappear after the next restart if the banner is still in scrollback.

The detection regex itself is reused unchanged from the dock-only
detector above, applied here to an otherwise-unconstrained plain session —
so anything that merely prints or pastes a `Local: http://localhost:PORT/`
-shaped line (a README, test output, a chat transcript) can trigger a
dismissible notification. This is bounded: nothing is ever auto-applied,
and worst case is one extra notification to dismiss.

Controlled by **Settings -> Projects & previews -> "Detect dev servers in plain
sessions"** (`dock.autoDetectDevServer`, default `"ask"`). Set it to
`"off"` to disable the background scan entirely. There is deliberately no
`"always"` option that would silently rewrite `devServerUrl` from PTY
output without asking — the inline one-time suggestion in
`CreateProjectModal.tsx` is the only place this repo pre-fills a value
without a human clicking something, and even that never auto-applies it.

## UI reference

The dock is a single shared rail — one project per collapsible section —
plus one primary (+ optional pinned) log pane, shared by every section
rather than duplicated per project. Only one project is "active" at a
time; its own row selection drives the primary pane. Before the
unified-rail rework, the dock rendered one full rail-plus-pane column PER
tiled project, side by side, which made two or more tiled projects blow
out the dock's own width — that's what this design replaces.

| Operation                                   | How                                                                                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Toggle a monitor on/off**                 | Click the monitor's own trailing "on"/"off" tag                                                                                        |
| **Select a monitor / activate its project** | Click the monitor's row body — starts it too if it was off                                                                             |
| **Resize the Dock height**                  | Drag the top border handle (`ns-resize` cursor), or focus it (Tab) and use ↑/↓ (16px), Home (min), End (max)                           |
| **Collapse/expand the Dock**                | Click the chevron button (collapsed header shows live monitor count)                                                                   |
| **Collapse/expand a project's section**     | Click the chevron on that project's own rail header                                                                                    |
| **Pin a project into the dock**             | Use the "+ Add project" dropdown in the Dock header                                                                                    |
| **Remove a pinned project**                 | Click the "×" on a "+ Add project" section that is neither tiled nor pinned to the workspace                                           |
| **Open GitHub (sidebar view)**              | Click the GitHub status glance on a project's own header row                                                                           |
| **Open browser preview**                    | Click the browser URL row in a project's section                                                                                       |
| **Check/pull a Docker service**             | Click the ⋯ menu on a discovered Docker monitor                                                                                        |
| **Pin a second log pane**                   | Click the "pin" tag on any row — in ANY tiled project, not just the active one — other than the row currently driving the primary pane |
| **Unpin a second log pane**                 | Click the "pinned" tag again (on the row it's pinned to)                                                                               |
| **Resize the rail**                         | Drag the divider between the rail and the log pane (`col-resize` cursor), or focus it (Tab) and use ←/→ (16px), Home (min), End (max)  |
| **Resize the two log panes**                | Drag the divider between the primary and pinned log panes (`col-resize` cursor), or focus it and use ←/→ (16px), Home (min), End (max) |

A project pinned to a _workspace_ from the sidebar's "⋯" menu
([`workspaces.md`](workspaces.md#pinning-a-project-to-a-workspace)) gets a Dock
section while that workspace is active, even with nothing of it tiled — the
same order as the sidebar: tiled projects, then workspace pins, then "+ Add
project" pins. The section has no remove "×", including when the project is
also Dock-pinned. Unpinning removes the section unless the project is still
tiled or Dock-pinned. Other workspaces are unaffected.

Dock state persists to `localStorage`: collapsed state, region height,
manually pinned project IDs, rail width, each project's own selected rail
row (`crs.dockSelectedRows`, per project), which project is active
(`crs.dockActiveProject`), which project+row is pinned
(`crs.dockPinnedRow`), which project sections are collapsed
(`crs.dockCollapsedGroups`), and the primary/pinned pane split ratio (see
below) — the last four keyed by the active **workspace**, not by project,
mirroring the split ratio's own reasoning below.

The dock's log pane is normally a single terminal, showing whichever rail
row the ACTIVE project has selected. Clicking the "pin" tag on a row in any
project (it's hidden on the row currently driving the primary pane —
pinning yourself as your own second pane is meaningless) adds a second,
independently-selected log pane to the right of the primary one, side by
side, divided by a draggable divider (`col-resize` cursor) rather than a
fixed 50/50 split — this pin can point at a row in a **different** project
than the one currently active, so you can watch one project's log while
browsing another's rail. Dragging the divider resizes the primary pane's
share of the two-pane area; the pinned pane absorbs whatever's left. The
ratio persists per **workspace**, not per project — `crs.dockPaneSplitRatio`
in `localStorage`, keyed by the active workspace id — since a workspace can
hold several projects and a split chosen while looking at that workspace
applies uniformly regardless of which project is active. Widening or
narrowing the dock doesn't reset it: the dock clamps the stored ratio
against its own measured width at render time, so a ratio that's legal at
one width but would push a pane below its floor at a narrower one just
degrades the rendering (without touching the stored value) until the dock
is wide enough to honor it exactly. Both dividers are also keyboard-operable
window splitters (`role="separator"`, `tabIndex=0`, a visible
`:focus-visible` ring): ←/→ nudge by 16px, Home/End jump to the same min/max
a drag clamps to, and `aria-valuenow`/`aria-valuemin`/`aria-valuemax` track
the real value and bounds. A key press persists exactly as a finished drag
does. (The former between-columns divider no longer exists since the
unified-rail rework. The dock-height handle on the top border is a keyboard
splitter too: ↑ grows, ↓ shrinks, Home/End jump to min/max, persisted to
`crs.dockHeight` like a drag.) Only one row can be pinned at a time, in at most
one project — pinning a different row (in the same or a different project)
replaces the previous pin, and selecting the currently-pinned row as the
new primary selection simply clears the pin (no automatic swap promoting
the old primary into the now-empty pin slot).

The second pane needs enough width to hold two log panes side by side, on
top of the rail itself — below that threshold it's hidden entirely (never
stacked vertically), but the pin itself is **not** cleared: the "pinned" tag
switches to a dimmed variant on its row instead of a plain unpinned "pin",
so it stays clear the pin is still active, just out of room. A pin also
survives a reload (or any other transient resize that hides it), via
`crs.dockPinnedRow`, and falls back to unpinned if its project is no longer
tiled or the previously-pinned control's identity no longer matches any row
in it.

## The Dock view in the right sidebar (below 1100px)

Where the window is between 700 and 1099px wide (the rails layouts, among
them a foldable unfolded, where the screen is a session with its
companions beside it), the right rail has a **Dock** view. On a phone the
"⋯" sheet lists it with the rail's other views, and it opens full screen for
the current session's project; its log is read only there too, so the key
bar never types into it. From 1100px it is
not registered and the Dock stays the bottom panel described above.

The view shows the project the right sidebar follows:

- **Commands**: one section for the `dock.json` controls.
- **One section per Compose stack**, headed by its compose project's name,
  so a dev and a prod stack stay apart. A service that belongs to no stack,
  and an orphaned log stream, go under **Other containers**.
- **Selecting a row** (a tap) shows its actions as buttons and its log
  under the list. Selecting never starts a command; **Start** does.
  Selecting a Compose service starts its log stream if it is off, as the
  bottom Dock does.
- **A command's actions**: Restart, Stop or Start, and the branch picker
  when the project has more than one checkout. Stop asks for a second tap
  when Settings → Session management → "Confirm before kill" is on.
- **A service's actions**: Restart, Stop (two taps) or Start, and Check for
  update. The image tag stays on the row and is tinted when an update is
  available. While the service's log stream runs, **Stop log** ends the
  stream (its `docker-logs:<container>` session) and leaves the container
  running; like a command's Stop, it asks for a second tap when "Confirm
  before kill" is on. Tap the row again to start the stream again.
- **A stack's own actions** (Restart stack, Apply config, Pull & restart,
  Rebuild & restart, Stop stack) open from the "⋯" on the stack's heading as
  a sheet with touch-size rows. Pull, rebuild and stop take a second tap.
- The port-in-use message, held (recreating) rows and orphaned rows work as
  in the bottom Dock.

The view leaves out the bottom Dock's GitHub row and its **Preview ▾**
shortcut: GitHub and Browser are right-rail views of their own.

**"Auto-attach Docker logs" runs on exactly one surface per project**
(#3031). The bottom Dock runs it while it is mounted for the project; the
view runs it when the bottom Dock is not: on a touch screen and on the phone
tier (where the bottom Dock is never mounted), while the bottom Dock is
collapsed, and in Tasks mode. With a mouse at these widths both can be on
screen for one project, and the view then leaves it to the bottom Dock. The
choice is made in one place, `useDockProject` (its `surface` option): the
bottom Dock registers itself for the project (`frontend/src/dock/dockAutoAttach.ts`) while its `DockProjectGroup` is
mounted. Which containers have already been attached is kept per project,
not per surface, and outlives both: the surface that takes the effect over
does not attach a container a second time, and a view that remounts (another
rail view, another project and back) does not bring back a stream ended with
**Stop log**.

**The log is read only.** The bottom Dock is not mounted under a touch
pointer, because the mobile key bar sends input by session and cannot tell a
session's own pane from a Dock monitor of the same session. The view shows
the log in a read-only terminal (`TerminalPane`'s `readOnly`): it never
registers as a key-bar target, sends nothing typed or pasted to the PTY, and
raises no on-screen keyboard. Selecting, copying and find still work. To type
into a monitor, open it as a session.

Both surfaces run the same data and actions: `frontend/src/dock/useDockProject.ts`
holds a project's controls, grouping, polling and every action, and the
bottom Dock's `DockProjectGroup` and the view's `DockSidebarView` are two
layouts over it. **The poll is shared per project**
(`frontend/src/dock/dockProjectShared.ts`, #3036): every mounted
`useDockProject` for a project reads one `GET .../dock` poll, so the bottom
Dock and the view together still make one request every 15 s and show the
same container state after each fetch. The first surface to mount starts the
poll, the last one to unmount stops it, and a dock config save re-fetches
once for all of them. What is per surface stays per surface: held rows, a
stack action's rows, the selection and an armed kill.

## Troubleshooting

- **Monitors don't appear.** Check that `.crs/dock.json` is valid JSON
  with a `controls` array. A parse failure is silently reduced to an
  empty list — check the backend logs for a warning.
- **Config changes don't take effect.** A save from the UI editor (see
  [Editing from the UI](#editing-from-the-ui) above) takes effect
  immediately — no wait. A **hand** edit to either `.crs/dock.json` or the
  global `<configDir>/dock.json` doesn't go through that same immediate
  path, so it shows up once every tiled/pinned project's poll catches up (one per
  project, shared by the bottom Dock and the Dock view):
  `GET .../dock` every ~15s (issue #73's own Docker-discovery poll, which
  re-fetches the FULL merged list — configured controls included, not just
  discovered ones). Re-navigating to the project still works too, for an
  immediate refresh rather than waiting out the poll.
- **A Docker service doesn't appear.** Confirm its stack's `working_dir`
  (`docker inspect <container> --format
'{{index .Config.Labels "com.docker.compose.project.working_dir"}}'`) is
  the project's own directory or a subdirectory of it, that `dockerServices`
  is on in Settings → Projects & previews, and that `docker` itself is reachable from the
  Mullion process (its own user must be in the `docker` group, or
  equivalent). Discovery is best-effort: `docker` missing or unreachable
  degrades to no Docker monitors at all, never an error.
- **No dev server port detected.** An agent host that cannot be reached, or an
  older agent without the route, is not scanned.
  The banner must contain `Local:` followed by an `http(s)://localhost`
  URL — some frameworks use different labels or non-standard ports
  without the word "Local".

### Named preview destinations

**Preview ▾** in each project header opens its configured destinations even when the monitor group is collapsed. Configure the Dev server and additional IP:port or HTTP(S) destinations under **Project → Dock → Previews**. These runtime settings live in Mullion's database, independently of the monitor definitions in `.crs/dock.json`. Per-monitor badges no longer repeat the project's same URL. See [Named project targets](browser-previews.md#named-project-targets).
