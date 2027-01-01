# Configuration

All config is validated at startup by `@fastify/env` — the schema in
[`src/plugins/env.ts`](../src/plugins/env.ts) is the single source of truth.
This page is the single documented copy of it; every other doc that used to
carry its own env-var table links here instead, so a value only ever needs
updating in one place. `npm run lint` (and so `make lint`, CI, and the
pre-commit hook) runs `scripts/check-env-docs.mjs`, which fails if
`src/plugins/env.ts`, `.env.example`, and this page's tables ever name a
different set of keys — a new env var can't go undocumented the way
`PREVIEW_RATE_LIMIT_MAX` briefly did.

Copy `.env.example` to `.env` to get every key with its default and an
explanatory comment. Booleans accept `true`/`false` (see
`src/plugins/env.ts`'s own note on the pitfall of writing e.g. `"false"` in
a way that doesn't coerce to `false`).

## Core

| Variable                | Default           | Description                                                                                                                                                                                                                                                                                         |
| ----------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`              | `development`     | `development` \| `production` \| `test`                                                                                                                                                                                                                                                             |
| `PORT`                  | `3000`            | HTTP listen port                                                                                                                                                                                                                                                                                    |
| `HOST`                  | `127.0.0.1`       | interface `app.listen()` binds to; loopback-only by default, see [`auth.md`](auth.md#network-exposure-issue-603)                                                                                                                                                                                    |
| `LOG_LEVEL`             | `info`            | pino log level; Settings-overridable (Settings → Server)                                                                                                                                                                                                                                            |
| `CORS_ORIGIN`           | _(empty)_         | comma-separated allowlist; empty disables CORS                                                                                                                                                                                                                                                      |
| `RATE_LIMIT_MAX`        | `300`             | max `/api` + `/ws` requests per window — the static app shell is exempt (issue #1005). Must not collide with any per-route limiter's own max (3/5/10/20/30/60/90/120/240/1000/6000 in this repo), or boot hard-fails to preserve the frontend's global-vs-per-route 429 discriminator (issue #1006) |
| `RATE_LIMIT_WINDOW`     | `1 minute`        | rate-limit window                                                                                                                                                                                                                                                                                   |
| `FRONTEND_DIST`         | `./frontend/dist` | built frontend assets; served at `/` once present                                                                                                                                                                                                                                                   |
| `PROJECTS_ROOTS`        | _(empty)_         | comma-separated dirs to scan for `GET /api/projects/discover`                                                                                                                                                                                                                                       |
| `PROJECTS_ROOTS_LOCKED` | `false`           | agent hosts: pin `PROJECTS_ROOTS` so the primary cannot change it from Settings → Hosts → the host's Settings (see [`multi-host.md`](multi-host.md#changing-an-agents-project-roots))                                                                                                               |
| `CRS_CONFIG_DIR`        | `~/.config/crs`   | global launcher/dock config dir (a project's own `.crs/` wins)                                                                                                                                                                                                                                      |

### Where a session's `PATH` comes from

Agent detection and every session run `$SHELL -lc …` (login, non-interactive), which
does not read `~/.zshrc` or an interactive-only `~/.bashrc`. Many installers (nvm, bun,
pyenv, opencode, mcode, …) add their `PATH` line only there, so Mullion resolves your
interactive shell's `PATH` once (a throwaway `$SHELL -ilc`, bash and zsh only, 10 s
timeout by default, `SESSION_ENV_RESOLVE_TIMEOUT_MS`; a timeout or other transient
failure is retried on later agent-detection refreshes, after 1 min and then a doubling
backoff of at most 15 min) and merges the entries your service environment lacks, added **in front** of the existing `PATH` — so a directory your rc file _appended_ (`export PATH="$PATH:/opt/tools/bin"`) takes precedence over `/usr/bin` in sessions, unlike in your terminal. A rescan
(**Settings → Agents → Check** on that host's row of an agent's page, or **Check all hosts**;
for the primary's own CLIs, `GET /api/agents?refresh=1` on the primary does the same)
re-resolves it after you edit your rc file. If an rc file misbehaves without a TTY, set `MULLION_RESOLVE_INTERACTIVE_ENV=0`
in the service environment to skip this; anything on `PATH` via `~/.zshenv` or
`~/.profile` is always picked up regardless.

The same one-shot interactive shell also recovers a short allowlist of SDK
variables that are usually exported only in `~/.zshrc`/`~/.bashrc`. They are named
by `SESSION_ENV_RECOVER_KEYS` (comma-separated; default
`ANDROID_HOME,ANDROID_SDK_ROOT,ANDROID_NDK_HOME,JAVA_HOME`; empty disables it).
Only exported variables on that list are read, never the whole environment, and a
variable already in the service environment or set in a session's own `env` wins.
Anything else must go in `~/.zprofile`/`~/.zshenv` (or `~/.profile`). The agent logs
once at info which variable _names_ were recovered, never the values.

## Git in your projects

Mullion fetches in your project repositories — the background auto-fetch sweep
(every `gitAutoFetchIntervalSeconds`, 300 seconds by default, in every project
whose auto-fetch is on), the **Fetch** and **Pull** buttons, and the fetch
before a push. Both of those settings live in the **Settings → Projects**
panel rather than in the environment, so they are not in the table below:

| Setting                       | Default | Description                                                                                                                              |
| ----------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `gitAutoFetchIntervalSeconds` | `300`   | how often the background auto-fetch runs; `0` disables it everywhere, and the per-project auto-fetch toggle overrides it for one project |
| `autoFetch` (per project)     | inherit | `true`/`false` override the global interval for one project; `null` (the default) inherits it                                            |

A fetch also asks git whether it should tidy up the repository in the
background, and that background job can interfere with a write happening at the
same moment. Mullion answers "no" to it for its own commands, and never writes
to your repository's settings — see
[`git-panel.md`](git-panel.md#the-background-tidy-up-git-does-on-its-own) for
what that covers, what it does not, and the one command to run if you want the
tidy-up off in a repository you share with Mullion.

### Git identity for sessions

Agent sessions commit with whatever git identity their host has, if any — so an
agent's commits can be attributed differently from yours, and a fresh remote
host often has none. Set one identity and every Mullion session uses it:

- **Settings → Sessions → Git identity for sessions** (`sessions.gitIdentity`,
  a `{ name, email }` pair). **Use this server's git config** fills it in from
  the server's `git config --global user.name` / `user.email`; edit it freely.
- **Per project:** the project's panel has its own identity field
  (`projects.git_identity`, PATCH `/api/projects/:id` `gitIdentity`). It beats
  the settings value for that project's sessions; clearing it falls back.

Leaving either field blank means unset: nothing is injected and each host's own
git identity applies, exactly as before.

The identity travels as command-scope git config in the session's environment
(`GIT_CONFIG_COUNT` plus numbered `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`
entries, merged with the entries Mullion already injects). It is the same
`GIT_CONFIG_*` env on a remote host, because it is part of the launch payload, so
nothing has to be configured there. It overrides system, global and repository
config, only for processes inside a Mullion session, and writes nothing to the
host: it is gone when the session ends. Mullion's own salvage commit of an
agent's uncommitted work uses the same identity. It does not cover GitHub
credentials.

### Commit signing for task sessions

A signing key that needs someone to unlock it (a password manager's agent, a
passphrase prompt) leaves an unattended worker unable to commit. So every Task
Master session, local or on a remote host, gets `commit.gpgsign=false` in the
same command-scope git config, and the commits Mullion makes for a task (the
salvage commit, the rebase of a task branch on a re-placed retry) do the same.
No git config file is written. Sessions you start yourself, and a rebase you
start from the dashboard, sign as your config says.

For a repository that requires signed commits, turn on **Sign task commits**
(Settings → Task Master, `settings.taskMaster.signCommits`, default off). Nothing
is injected then and each host's own git config decides, so the key must work
without anyone at the machine. An agent host older than this setting keeps its
own signing config either way.

### Telling a parent when its child finishes

When a child session ends a turn (on an API error too) or exits, Mullion queues one message for its
parent (a `system` message in the durable message queue) and types it in once
the parent is idle. It names the child (id and name), the outcome, and up to 2
KiB of the child's final message, quoted line by line and labelled as the
child's own output, not an instruction. A turn that ended on an API error is
named as such, with the error label and the reset time when the provider stated
one, and carries no final message. Children that finish while a wake is
still queued are added to that one message. Nothing is sent when the parent
already got the result (a `sessions.wait` on that child returned `done`,
`gone` or that turn's API error), when the parent killed the child (or a cascade kill of the parent did), when the
parent is gone, or when its agent has no prompt framing (a plain shell, say).

A child that is waiting for a human (status `awaiting_review_gate`,
`awaiting_permission`, `awaiting_plan` or `awaiting_question`) gets the same
treatment, one message per gate or question: it names the child, the status and
up to 1 KiB of the gate or question text (quoted, labelled as the child's own
content), and says the parent cannot answer it: a human must, in the
notification bell or the child's terminal. The message is cancelled if the gate
is answered or lapses (a review gate after about 5 minutes; the other states
have no timer) before it is delivered, or if a
`sessions.wait` by the parent already returned that state. Answering stays with
the human; agy has no permission hook, so it never raises a gate.

- **Settings → Sessions → Tell the parent when a child finishes or needs a human**
  (`sessions.notifyParentOnChildFinish`, default **on**). Off sends nothing, for
  either kind of message.

Events that happen while the server is down are not replayed.

### Continue a session after a usage limit resets

- **Settings → Sessions → Continue a session after a usage limit resets**
  (`sessions.autoResumeAfterRateLimit`, default **off**). When on, a local non-task
  agent session that hits a `rate_limit` failure with a future reset (up to 7 days
  away; if the event itself carries no reset, recent `stop_failure` history is checked
  as a fallback) gets one queued system prompt one minute after the reset. Cancelled if the
  session makes progress, receives human input, or exits. Stops after 3 consecutive
  automatic continues with no completed turn.

### Extra MCP servers for every agent CLI

`mcpServers` in the settings blob (managed in **Settings → MCP servers** — add,
edit, rename, enable, disable, and delete — or via `PATCH /api/settings`) names
MCP servers to add to every **Claude Code**, **Codex**, **opencode**, **agy**,
**mcode** and **grok** session, beside Mullion's own `mullion` server, so a server is
configured once instead of once per CLI.

```json
{
  "mcpServers": {
    "docs": {
      "command": "npx",
      "args": ["-y", "some-mcp-server"],
      "env": { "API_KEY": "${DOCS_API_KEY}" }
    },
    "search": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${SEARCH_TOKEN}" }
    },
    "paused": { "enabled": false, "command": "npx", "args": ["-y", "other"] }
  }
}
```

- An entry is either `{command, args?, env?}` (a local process) or
  `{url, headers?}` (streamable HTTP, `http`/`https` only), each with an
  `enabled` flag (default `true`). A name is `[a-z0-9_-]`, 1-64 characters;
  `mullion` is reserved. The map is replaced as a whole by a PATCH that carries
  it (omit an entry to remove it), and a PATCH with an invalid entry is refused
  with a 400 and changes nothing.
- `${VAR}` in `env` and `headers` values is resolved from the environment of the
  **host that launches the session**: the agent host, for a remote session, not
  the primary. A server naming a variable that is not set there is skipped for
  that session, with a `[mcp-servers]` warning in that host's log (it names the
  variable, never a value). A resolved value is not scanned again.
- Claude Code gets the servers in the session's `--mcp-config` file
  (`<sessionsDir>/<id>.mcp.json`, mode 0600); Codex gets one
  `-c mcp_servers.<name>.*` override per setting on its command line. Values are
  data in both (a JSON string, a quoted TOML string inside one shell-quoted
  argument), so spaces, quotes and `$(...)` in a value stay inside that value.
  The one cost: Codex's resolved `env`/`headers` values are in its process
  arguments, readable by other users of the host, so a secret
  there is exposed to them, which Claude Code's 0600 file is not. Your own `~/.claude.json`,
  `.mcp.json` and `~/.codex/config.toml` are never edited.
- opencode gets them in the session's `OPENCODE_CONFIG_CONTENT` (`mcp.<name>`,
  `local` or `remote`). A name your own `opencode.json`/`opencode.jsonc` (global, the
  project's or an ancestor directory's, or the file `OPENCODE_CONFIG` names) already defines is skipped with a warning, because that variable
  would otherwise shadow yours.
- agy gets them in its own `~/.gemini/config/mcp_config.json` (a stdio entry,
  or `serverUrl` + `headers` for a URL), a file you also edit. Mullion records a
  hash of each entry it writes in `mcp_config.json.mullion-managed` and only
  updates or removes an entry that still matches it: an entry you added, or
  edited after Mullion wrote it, is never touched, and a same-named entry of
  yours wins (with a warning). A server deleted or disabled in the setting is
  removed at the next agy launch. Resolved `env`/`headers` values sit in that
  file, which Mullion writes 0600. Removing Mullion content from the host also
  removes the entries Mullion added and the sidecar.
- mcode gets them in the `.mcp.json` of Mullion's own plugin directory (`stdio`
  or `http`), written 0600 when a server carries `env`/`headers`. A name your
  own `<dataDir>/mcp.json` defines is skipped with a warning, as is a server
  with a value containing `${CLAUDE_PLUGIN_ROOT}`, which mcode would expand.
  Your own `~/.minimax` config is not edited.
- grok gets them as `[mcp_servers.<name>]` tables in its own
  `~/.grok/config.toml`, by the same rules as agy (sidecar
  `config.toml.mullion-managed`, your entries win, resolved values in a file
  Mullion then sets to 0600). Your comments and layout stay, and a server you
  switch off with `grok mcp disable` stays off. Skipped with a warning: a name
  your `~/.claude.json` or `~/.cursor/mcp.json` defines, since grok reads those
  too; a name grok would refuse (it has to start with a letter or `_`, without
  `__` or a trailing `_`); and a server with a value containing `$NAME`,
  `${NAME}` or `$$` after Mullion resolved it, which grok would expand again.
- Codex servers are skipped, like Mullion's own, when the launch command is a
  chain or pipe (`codex && …`).
- Only the full-scope settings API changes this: no session-scoped token, hook
  route or MCP tool can, so a session cannot add a server for later sessions.
- A remote agent that predates the `mcpServers` launch option launches the
  session without the extra servers, and the primary logs a warning.

### Setup recipe for new worktrees and clones

A fresh worktree starts without `node_modules`, and a freshly cloned host has no
installed dependencies at all. A project can carry a **setup recipe** that Mullion
runs for you:

- **Where:** the project's panel (Agent context & skills → the "Setup recipe" field,
  `projects.setup_recipe`, PATCH `/api/projects/:id` `setupRecipe`). One shell command
  string, at most 4096 characters, run with `sh -c` (Git Bash's `bash -c` on Windows) in the new tree — e.g.
  `npm ci && (cd frontend && npm ci)`. Blank clears it; with no recipe nothing runs
  and nothing is flagged. Mullion never infers one.
  An agent session can read and set its **own** project's recipe without full scope:
  `mullion project setup [--set <cmd> [--run] | --clear]`, or the MCP tools
  `get_setup_recipe` / `set_setup_recipe` (#3592). `--run` / `run: true` also runs it
  once in the session's directory and returns the exit code and log tail.
- **When:** after a worktree is cut for a session — an isolated child, a Task Master
  worker or reviewer, a dock preview, **Promote to worktree**, or continuing
  a session on another host — and (once the checkout-materialization job lands,
  #2243) after a clone. Not on a Task Master retry/resume, whose tree is already
  set up.
- **Where it runs:** on the host that owns the tree. It has a 15-minute timeout, and
  only one run per directory at a time (a second session in the same directory
  starts without its own badge).
- **Agent sessions don't wait:** an agent session starts at once and the recipe
  runs beside it.
- **Waiting for it (#4359):** a worker must not install dependencies while the
  recipe runs: two installs in one folder break each other. `mullion project setup
--wait [--timeout <seconds>]` (MCP `wait_for_setup`) returns when the session's
  run has settled: `{status, timedOut, logTail?}`, with `status` `ok`, `failed`,
  `timeout`, `running` (only when the wait's own limit passed) or `none` (no run
  for this session). The CLI exits 0 for `ok` and `none`, non-zero otherwise. A
  session waits only for itself; full scope names one (`--session <id>`). Task
  Master's worker prompt says to use it when the project has a recipe.
- **Status and log:** the session's tab and its task card show an **installing
  dependencies / dependencies ok / dependency install failed / dependency install
  timed out** badge (`sessions.setup_status`); clicking it opens the
  log, which lives on the session's host at `<sessionsDir>/<sessionId>.setup.log`
  (`GET /api/sessions/:id/setup-log`). A failed or timed-out recipe never kills or
  blocks an agent session — it is only flagged.

**Dock dev servers wait for it (#3588).** A dev server exits on the first missing
module, so a **dock** session — a Dock start, a branch preview, a control started on
another host — waits for the recipe before its command runs, on the host it runs on
(in-process on the primary, `POST /internal/run-setup` on an agent):

- **A fresh worktree** (a branch preview, a Dock start on a branch): the recipe
  always runs.
- **The project's checkout on another host** (Dock **Run on: <host>**): the recipe
  runs only when that checkout's tracked lockfiles (`package-lock.json`,
  `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `uv.lock`, `poetry.lock`,
  `Pipfile.lock`, `Cargo.lock`, `Gemfile.lock`, `composer.lock`, `go.sum`, …)
  differ from the last successful run there — Mullion keeps a hash of them per
  project, host and directory (`setup_stamps`). The first start after this
  change installs once; an unchanged checkout is not reinstalled on every start.
  A checkout whose lockfiles can't be read (the host does not answer within
  30 s) is installed every time; a single lockfile that exists but can't be
  read counts as absent.
- **The project's own checkout on its own host:** never — that is your working
  tree, and an install there could replace `node_modules` under whatever else
  runs in it.

Meanwhile the Dock row and the preview button read **Installing dependencies…**
(`GET /api/projects/:id/dock/setups` lists the starts waiting). A failed or
timed-out recipe fails the start (`424 setup_failed`, the message naming the
outcome and the last 20 lines of the log) and the command is never run; a
worktree cut for it is removed. The log is `<sessionsDir>/dock-<n>.setup.log` on
that host (removed after a successful local run). `mullion dock start`/`switch`
and the `start_dock_session` tool wait up to 32 minutes for such a start (another
run already installing in the same directory is waited out first). A second start
of a control that is still installing is refused (`409`). The stamp also covers the
recipe text, so changing the recipe installs again. A tracked lockfile in a
subdirectory counts too (for example `frontend/package-lock.json`). An agent too
old to list them still only sees lockfiles at the top of the directory, and that
does not fail the start.

**No recipe:** nothing is guessed or run. When a dock session starts in a fresh
worktree or another host's checkout that has a lockfile, the session is marked
(`sessions.setup_hint = "no-recipe"`), and if it then exits the Dock's report, the
branch preview's exited page and the project's Edit project dialog and setup-recipe
field say: "This project has no setup recipe; new worktrees and other hosts get no
dependencies." The hint goes away once a recipe is set.

### Outbound HTTP proxy

To send outbound requests through a proxy, start the server with Node's own
`NODE_USE_ENV_PROXY=1` (or `--use-env-proxy`, on the command line or in
`NODE_OPTIONS`) and set `HTTPS_PROXY` / `HTTP_PROXY`, with `NO_PROXY` for the
hosts to reach directly. Set them in the service's process environment: Node
reads them at startup, so a `.env` file does not enable the proxy. Without the
option, the proxy variables are ignored. Give the proxy URL a scheme
(`http://host:port`), or Node refuses to start.

This covers GitHub calls and other plain outbound `fetch()` requests.
Connections that check the address they connect to (`pinned-connect.ts`) stay
direct.

## Database and sessions

| Variable                         | Default                                                    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                   | `file:./data/app.db`                                       | SQLite `file:` URL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DB_ENCRYPTION_KEY`              | _(empty)_                                                  | base64url 32-byte key; enables encryption-at-rest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SESSIONS_DIR`                   | `./data/sessions`                                          | dir holding one dtach socket per terminal session; a path too long for a socket name is redirected to a short per-user fallback — see [the sessions dir fallback](#the-sessions-dir-fallback)                                                                                                                                                                                                                                                                                                                                                                                          |
| `MULLION_SESSION_CPU_QUOTA`      | _(empty)_                                                  | optional cgroup v2 `CPUQuota` override applied to manual session scopes (e.g. `400%`); empty preserves 100% burst capacity on manual sessions, while background Task Master sessions are limited together by the shared background limit (with a per-session cap based on host cores only when that limit cannot be set up). Child sessions (spawned by another session) also get this value when it is lower than that cap                                                                                                                                                            |
| `MULLION_SESSION_MEMORY_HIGH`    | _(empty)_                                                  | optional cgroup v2 `MemoryHigh` soft throttle limit applied to session scopes (e.g. `4G`, `8192M`, or `75%`); empty leaves session memory unconstrained                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MULLION_SOCKET_PATH`            | _(empty)_                                                  | path for the control socket (the `mullion` CLI's transport); empty derives it from `SESSIONS_DIR` — see [`socket-api.md`](socket-api.md)                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `MULLION_SSH_AUTH_SOCK`          | _(empty)_                                                  | path to a unix socket implementing the SSH agent protocol (typically a manual `ssh -R` tunnel), injected as `SSH_AUTH_SOCK` into every session; empty falls through to an inherited ambient `SSH_AUTH_SOCK`, then to the SSH-agent bridge's own materialized socket (`<SESSIONS_DIR>/ssh-agent.sock`) — the bridge socket is materialized regardless of whether a laptop has ever paired, so an unpaired host still resolves to that path (the socket just refuses connections until one does) — see [`ssh-agent.md`](ssh-agent.md)'s Precedence section for the full three-tier order |
| `SESSION_ENV_RECOVER_KEYS`       | `ANDROID_HOME,ANDROID_SDK_ROOT,ANDROID_NDK_HOME,JAVA_HOME` | comma-separated variable names recovered from the user's interactive shell into every session's env (never overriding the service env or a session's own `env`); empty disables                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SESSION_ENV_RESOLVE_TIMEOUT_MS` | `10000`                                                    | ms the one-shot interactive shell may take to print its `PATH`; a timeout is retried later on a backoff (1 min doubling to 15 min). Read by each agent from its own environment: setting it on the primary does not change a remote host's timeout                                                                                                                                                                                                                                                                                                                                     |
| `MULLION_UPLOAD_RETENTION_DAYS`  | `7`                                                        | days after which files under a project's `.mullion-uploads/` (terminal drag & drop / paste uploads) are pruned; checked, at most hourly per directory, when a new upload lands there. `0` disables pruning. An env var rather than a Setting so remote agents honour it too                                                                                                                                                                                                                                                                                                            |
| `FILE_TRANSFER_MAX_BYTES`        | `2147483648`                                               | per-file size cap (bytes) for the file browser's streamed upload and download. Bytes are streamed, never buffered, so this bounds disk use and transfer time rather than memory. Also read on remote agents                                                                                                                                                                                                                                                                                                                                                                            |

The database holds credentials, so Mullion creates it (and tightens an existing
one, with its `-wal` and `-shm` files) with mode 0600, and creates a missing
database directory with mode 0700. Without `DB_ENCRYPTION_KEY` the credentials
are stored in plaintext. `deploy/install.sh` generates a key when it writes a new
primary `.env`. Keep a copy: if the key is lost, the stored credentials cannot be
read.

Generate an encryption key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

### The sessions dir fallback

`SESSIONS_DIR` holds one Unix socket per terminal session, and a Unix socket path
has a hard length limit — **104 bytes on macOS, 108 on Linux** (the limit counts
the terminating NUL, so the usable path is one byte shorter). When the
configured path is too long for the socket names Mullion puts in it
(`<id>.sock`, `hooks.sock`, `mullion.sock`), the sessions dir moves to a short
fallback:

```
~/.mullion/sessions/ms-<8 hex chars>
```

The name is a hash of the **configured** path, so every project gets its own
fallback dir and never shares one with another project. The root is a per-user
directory under `HOME` — private (no world-writable shared parent), stable
across restarts, reboots and `TMPDIR` changes, and short enough to hold the
sockets on any realistic home path.

Two levers, in order of preference:

- **shorten `SESSIONS_DIR`** — the fallback exists because the configured path
  is too long for a socket name, and a shorter path is the real fix;
- **shorten `HOME`** — only relevant if the home path itself is too long to
  hold the sockets;
- **make `HOME` writable** — a home directory the app cannot write (a
  container running as a UID that does not own it, an unmounted NFS home, a
  read-only home) is skipped, and the POSIX `/tmp` is used instead; when no
  root works at all, the start-up error names the reason.

The fallback dir is created `0700`, and a dir that already exists is tightened
to `0700` — but a symlink or a directory owned by another user is refused
outright rather than used.

**Older locations stay owned.** A session started before the fallback moved
keeps its socket in the old dir (`$TMPDIR/ms-<8 hex>`, `/tmp/ms-<8 hex>`), and
Mullion still recognizes it as its own: it stays alive, and it can still be
stopped. Moving the fallback root therefore never orphans a running session.

**A dir you moved away from stays owned too.** The rule above covers the
locations Mullion itself chose; it cannot name a dir _you_ moved — an
operator who relocates `SESSIONS_DIR`, or a `TMPDIR` whose value changed
between two runs, leaves the running session's socket in a dir Mullion no
longer resolves to. So a versioned-release install keeps a small trail of the
dirs it has resolved, in `<MULLION_HOME>/sessions-dirs.json` (mode `0600`, at
most 16 entries, the oldest dropped first), and a scope in one of those dirs
stays alive and stoppable. The trail only ever holds dirs this install
resolved itself, so it cannot widen what Mullion claims to own; a missing,
corrupt or unwritable file is reported in the log and ignored, and the start-up
never fails because of it. It is per install root, so it survives a
`SESSIONS_DIR` move — but a wiped install root loses it, and a session whose
dir was never recorded stays unplaceable. See
[`architecture.md`](architecture.md)'s ownership-set section for the
mechanism.

## Auth (optional, off by default)

See [`auth.md`](auth.md) for the full setup/security writeup.

| Variable                     | Default   | Description                                                                                                                                                                                                                  |
| ---------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MULLION_AUTH_TOKEN`         | _(empty)_ | shared token gating every `/api/*` route and every `/ws/*` upgrade (prefix-matched, so any future `/ws/*` route inherits it too); empty disables in-process auth entirely                                                    |
| `MULLION_TRUST_GATEWAY`      | `false`   | required to boot with neither `MULLION_AUTH_TOKEN` nor `MULLION_OIDC_*` set — acknowledges a reverse-proxy gateway already gates access; adds no check of its own (boot refuses otherwise)                                   |
| `MULLION_ALLOWED_HOSTS`      | _(empty)_ | comma-separated host names accepted on `/api/` and `/ws/` when no in-process auth is configured; other names get 403 (DNS rebinding). IP literals, `localhost` and the public URL's host always pass. See [auth.md](auth.md) |
| `MULLION_GATEWAY_LOGOUT_URL` | _(empty)_ | optional gateway sign-out target; root-relative or absolute HTTP(S), and requires `MULLION_TRUST_GATEWAY=true`                                                                                                               |
| `MULLION_SESSION_SECRET`     | _(empty)_ | signs the session cookie; required whenever `MULLION_AUTH_TOKEN` or `MULLION_OIDC_*` is set (boot refuses otherwise)                                                                                                         |
| `MULLION_OIDC_ISSUER`        | _(empty)_ | OIDC discovery/issuer URL; all four `MULLION_OIDC_*` keys must be set together                                                                                                                                               |
| `MULLION_OIDC_CLIENT_ID`     | _(empty)_ | OIDC client id                                                                                                                                                                                                               |
| `MULLION_OIDC_CLIENT_SECRET` | _(empty)_ | OIDC client secret (confidential client — this process does the code exchange server-side)                                                                                                                                   |
| `MULLION_OIDC_REDIRECT_URI`  | _(empty)_ | must exactly match a redirect URI registered at the provider, e.g. `https://mullion.example.com/api/auth/oidc/callback`                                                                                                      |

## Multi-host

See [`multi-host.md`](multi-host.md) for the full design.

| Variable                          | Default   | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MULLION_ROLE`                    | `primary` | `primary` \| `agent` — `agent` is a DB-less process that only runs PtyManager locally. Every Settings-overridable knob above whose feature also runs on an agent (`BROWSER_MAX_INSTANCES`/`BROWSER_FRAMERATE`, `DEVICE_DISCOVERY_ENABLED`, `DEVICE_EMULATOR_HEADLESS`/`DEVICE_EMULATOR_GPU`) falls back to this env value there — an agent has no settings DB to read an override from (`browserPlugin`/`devicePlugin`'s own `app.db ? getStoredSettings(app.db) : DEFAULT_SETTINGS` fallback) |
| `MULLION_PRIMARY_URL`             | _(empty)_ | `agent`-side: base URL of the primary to connect to; requires a paired `agent-identity.json` under `SESSIONS_DIR` (redeemed once from a one-time pairing code)                                                                                                                                                                                                                                                                                                                                 |
| `MULLION_AGENT_ADVERTISE_URL`     | _(empty)_ | `agent`-side: `baseUrl` this agent reports at registration; unset advertises nothing (reached over the outbound channel) unless `HOST` is non-loopback, which keeps the old `http://<hostname>:<PORT>` guess                                                                                                                                                                                                                                                                                   |
| `MULLION_AGENT_NAME`              | _(empty)_ | `agent`-side: human label for this host in the primary's Hosts list; falls back to the reported hostname                                                                                                                                                                                                                                                                                                                                                                                       |
| `HOST_HEARTBEAT_INTERVAL_SECONDS` | `30`      | seconds between the primary's liveness sweeps of every registered remote host's `/health` route; `0` disables the poller; Settings-overridable (Settings → Hosts → Advanced)                                                                                                                                                                                                                                                                                                                   |
| `HOST_AGENTS_TTL_SECONDS`         | `600`     | seconds a remote host's detected agent CLIs and Mullion version are cached before the heartbeat sweep re-reads them (also re-read when the host's agent channel becomes ready, or on request with `POST /api/hosts/:id/agents/refresh`); placement excludes a host known to lack the session's CLI (minimum `30`)                                                                                                                                                                              |

`deploy/install.sh --role agent` additionally reads
`MULLION_AGENT_PROJECTS_ROOTS`/`MULLION_AGENT_PRIMARY_URL` (and a pairing
code, preferably via `MULLION_AGENT_PAIRING_CODE_STDIN=1`) from its own
invoking environment and writes them into the agent's `.env` as the vars
above; the code is redeemed into `agent-identity.json`, never written to
`.env`. See [`deploy/README.md`](../deploy/README.md)'s "Automating agent
deploys" section for the installer-side contract. `MULLION_ENROLLMENT_TOKEN`
and the installer's `MULLION_AGENT_ENROLLMENT_TOKEN` were removed in issue
#3577; a leftover value is ignored.

## GitHub integration

See [`github-integration.md`](github-integration.md) for the full design.

| Variable                             | Default   | Description                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------ | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_OAUTH_CLIENT_ID`             | _(empty)_ | GitHub OAuth App client id; enables the device-flow "Connect with GitHub" button. PAT connect works with no client id at all                                                                                                                                                                                                                    |
| `MULLION_WEBHOOK_BASE_URL`           | _(empty)_ | public `https://` base URL GitHub POSTs webhook events to; empty disables webhook support (polling stays active as the fallback)                                                                                                                                                                                                                |
| `MULLION_PUBLIC_URL`                 | _(empty)_ | bare http(s) origin of this primary, used for the one-time pairing link instead of the request `Host`; set it behind a proxy that rewrites `Host` or terminates TLS (see deploy/README.md). Empty derives it from the request. Also the dashboard link agents open. Settings → Hosts → Advanced → Addresses overrides it (see deploy/README.md) |
| `MULLION_WEBHOOK_SECRET`             | _(empty)_ | HMAC-SHA256 secret for webhook payload verification. Empty by default; if left empty when webhooks are enabled, one is auto-generated and persisted on first enable rather than requiring you to set it up front                                                                                                                                |
| `GITHUB_POLL_INTERVAL_ACTIVE`        | `15`      | seconds between refreshes of a repo with an open PR or activity in the last 2 minutes; Settings-overridable (Settings → GitHub)                                                                                                                                                                                                                 |
| `GITHUB_POLL_INTERVAL_QUIET`         | `60`      | seconds between refreshes of a quiet repo that has sent no webhook since the server started; Settings-overridable (Settings → GitHub)                                                                                                                                                                                                           |
| `GITHUB_POLL_INTERVAL_QUIET_WEBHOOK` | `300`     | seconds between refreshes of a quiet repo that has sent a webhook since the server started; Settings-overridable (Settings → GitHub)                                                                                                                                                                                                            |
| `GITHUB_POLL_STALE_THRESHOLD`        | `300`     | seconds without a webhook delivery before an active repo is refreshed at twice the active interval; Settings-overridable (Settings → GitHub)                                                                                                                                                                                                    |

## Task Master

See [`tasks.md`](tasks.md) for the full lifecycle/design.

| Variable                                 | Default        | Description                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MULLION_TASK_MASTER_ENABLED`            | `false`        | deploy-time default for autonomous Task Master behavior (GitHub ingest, auto-claim, claim/approve/retry); runtime-overridable from Settings → Task Master                                                                                                                                                                                                                                     |
| `MULLION_TASK_LABEL`                     | `mullion-task` | GitHub issue label the task watcher polls/ingests for; env-only (changing it mid-flight would orphan already-labeled issues)                                                                                                                                                                                                                                                                  |
| `MULLION_TASK_POLL_INTERVAL`             | `60`           | seconds between task-watcher poll sweeps; env-only (a GitHub rate-limit tradeoff)                                                                                                                                                                                                                                                                                                             |
| `MULLION_TASK_MAX_CONCURRENT`            | `2`            | install-wide cap on tasks `in_progress` (live workers) at once — queued `ready` tasks don't count, so a manual claim past this cap queues instead of failing; Settings-overridable — see [`tasks.md`](tasks.md#configuring-task-master)                                                                                                                                                       |
| `MULLION_TASK_BUDGET_MINUTES`            | `120`          | counted minutes (host-reachable time since dispatch) before the reconciler force-fails a stuck task; `0` = unlimited; Settings-overridable                                                                                                                                                                                                                                                    |
| `MULLION_TASK_PROGRESS_COMMENT_MINUTES`  | `15`           | minimum minutes between two `in_progress` progress comments on the same linked issue; `0` = no throttle; Settings-overridable                                                                                                                                                                                                                                                                 |
| `MULLION_TASK_RATE_LIMIT_GRACE_MINUTES`  | `5`            | wall-clock minutes the reconciler waits after a `rate_limit` stop_failure before failing a task, so a transient subscription-quota exhaustion doesn't kill a task that could resume once the quota refreshes; `0` = opt out (fail immediately); Settings-overridable                                                                                                                          |
| `MULLION_TASK_RATE_LIMIT_MAX_PARK_HOURS` | `24`           | longest a rate-limited worker is parked until the provider's reset; a reset further out fails the task with a "quota exhausted, resets …" reason instead (#3234). `0` = never park, max `168`; Settings-overridable                                                                                                                                                                           |
| `MULLION_TASK_TRUSTED_LOGINS`            | _(empty)_      | comma-separated GitHub logins (e.g. a bot account) whose issues and comments Task Master trusts in addition to repo owners/members/collaborators; unioned with Settings → Task Master → Trusted GitHub logins. Anyone else's labeled issues are ignored and their comments are kept out of worker prompts                                                                                     |
| `MULLION_TASK_SKIP_PERMISSIONS`          | `false`        | passes the resolved agent's own skip-permissions flag at spawn, so an autonomous worker doesn't stall at a permission/trust prompt with no one to answer it. Off by default — bypassing every tool-permission check is an explicit opt-in. Runtime-overridable from Settings → Task Master. Distinct from the launcher-only `skipPermissionsAgents` setting, which never reaches these spawns |

## Scaffold generation

| Variable                                    | Default | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED` | `true`  | opt-out for `/setup/generate`'s mandatory bwrap sandboxing of a generation turn. When `false`, a turn always runs unwrapped, regardless of whether bwrap is usable — the escape hatch for an agent whose writable-path needs aren't covered by `agentSandboxWritablePaths` and would otherwise hard-fail. `agy` still refuses to run unsandboxed even with this set (it needs `--dangerously-skip-permissions` to read the repo at all, and bwrap is its only containment — issue #1130/#1133). Read independently by each host that spawns a generation turn, never sent over the wire — set per agent host, not just on the primary |

## Browser previews

See [`browser-previews.md`](browser-previews.md) for the full design.

| Variable                     | Default             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PREVIEW_BASE_HOST`          | _(empty)_           | base host for browser preview subdomains (`preview-<slug>.<host>`); empty disables the subdomain-proxy feature entirely — direct-embed previews still work                                                                                                                                                                                                                                                                                                                                     |
| `PREVIEW_AUTH_REQUIRED`      | `false`             | requires a bootstrap token/preview cookie before proxying a preview-host request, on top of any gateway forwardAuth; requires `MULLION_SESSION_SECRET` — see [`auth.md`](auth.md)                                                                                                                                                                                                                                                                                                              |
| `PREVIEW_RATE_LIMIT_MAX`     | `2000`              | per-IP requests/minute ceiling on the preview subdomain proxy (`preview-proxy.ts`'s replacement counter for the exemption a preview otherwise needs from `RATE_LIMIT_MAX`, so a single page load's dozens of subresource requests don't 429 partway through the first paint). Deliberately its own config rather than a multiplier of `RATE_LIMIT_MAX`. `0` is **not** "unlimited" here — it 429s every request after the first in a window — so the schema rejects anything below `1` at boot |
| `PREVIEW_AUTH_DASHBOARD_URL` | _(empty)_           | optional absolute http(s) URL (e.g. `https://mullion.example.com/`) the static 401 page links to when `PREVIEW_AUTH_REQUIRED` rejects a bookmarked/direct preview navigation (issue #1310); rejected at boot if set to anything else, since `PREVIEW_BASE_HOST` is often a sibling label of the dashboard's own host, not something this process could derive it from                                                                                                                          |
| `PREVIEW_STRIP_COOKIES`      | `authentik_proxy_*` | comma-separated cookie names, or `prefix*` patterns, removed before a preview request reaches the previewed site. A value replaces the default. Operators of gateways other than Authentik must add their session cookie name. `mullion_session` and `mullion_preview` are always removed — see [`browser-previews.md`](browser-previews.md#gateway-credentials-are-not-forwarded)                                                                                                             |

## Browser automation (Playwright)

See [`browser-automation.md`](browser-automation.md) for the full design.

| Variable                | Default           | Description                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BROWSER_ENABLED`       | `false`           | gates the whole Playwright-driven Controllable Browser feature; when off, BrowserManager refuses to launch Chromium and the browser WS/REST routes return a clear 4xx. See [`deploy/README.md`](../deploy/README.md)'s Playwright/Chromium prerequisites before turning this on                                                                                                                                     |
| `BROWSER_MAX_INSTANCES` | `4`               | max concurrent Chromium instances in the pool (one per project); bounds host memory — each headless instance is real memory even at idle; Settings-overridable (Settings → Browser, clamped to 1-32), read once at boot so a change needs a restart. **Ignored on an agent-role host** — `browserPlugin` has no settings DB to read there, so an agent always uses this env value directly (see "Multi-host" below) |
| `BROWSER_FRAMERATE`     | `10`              | target frames-per-second for the CDP screenshot stream; Settings-overridable (Settings → Browser, clamped to 1-30), applied to the next browser stream that opens (not a live-stream change or a restart). Same agent-role caveat as `BROWSER_MAX_INSTANCES` above                                                                                                                                                  |
| `BROWSER_DATA_DIR`      | `./data/browsers` | where per-project Playwright storage state (cookies/localStorage) is written so a project's browser starts already-authenticated across restarts; cwd-relative like `SESSIONS_DIR` — a versioned-release install overrides this to an absolute path (see `deploy/install.sh`)                                                                                                                                       |

## Android device panel

See [`device-panel.md`](device-panel.md) for the full design.

| Variable                          | Default                | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEVICE_ENABLED`                  | `false`                | gates the whole Android device panel feature; needs real host provisioning (adb, emulator + a system image, KVM passthrough, the scrcpy-server binary) most deployments won't have                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DEVICE_ADB_PATH`                 | (empty)                | absolute path to the `adb` binary, used only for one idempotent `adb start-server` call at startup — empty means "not configured": unless `DEVICE_ANDROID_AUTODETECT` finds an installed SDK, no adb server is started and the Android kinds are not offered, so an iOS-only Mac host can leave it unset                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `DEVICE_ANDROID_AUTODETECT`       | `true`                 | with `DEVICE_ENABLED=true` and `DEVICE_ADB_PATH` empty, use an Android SDK already installed on the host. At boot the first of `$ANDROID_HOME`, `$ANDROID_SDK_ROOT`, `~/Library/Android/sdk` (macOS) and `~/Android/Sdk` (Linux) that holds an executable `platform-tools/adb` fills every **empty** `DEVICE_ADB_PATH`, `DEVICE_EMULATOR_PATH` (`emulator/emulator`), `DEVICE_AVDMANAGER_PATH`/`DEVICE_SDKMANAGER_PATH` (`cmdline-tools/latest/bin/`) and `DEVICE_ANDROID_SDK_ROOT` that exists in it, and logs `android sdk detected at <root>`. An explicit value always wins, and an explicit `DEVICE_ANDROID_SDK_ROOT` is then the only SDK looked at, so tools never come from a second one. The first SDK with an adb wins even if a later one has more of the SDK. Not on Windows. Off: only what is configured |
| `ANDROID_HOME`                    | (empty)                | the Android SDK's own variable, read only as the first `DEVICE_ANDROID_AUTODETECT` candidate. Inherited from the service environment it also passes through into sessions (Gradle and the SDK tools read it); set in `.env` it feeds detection only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ANDROID_SDK_ROOT`                | (empty)                | the SDK's older variable, the second `DEVICE_ANDROID_AUTODETECT` candidate; same pass-through rule as `ANDROID_HOME`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `DEVICE_ADB_SERVER_PORT`          | `5037`                 | TCP port the local adb server listens on — adb's own universal default; the boot-time `adb start-server` runs on this port                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `DEVICE_EMULATOR_PATH`            | (empty)                | absolute path to the `emulator` binary (Android SDK's `emulator/` package) — empty means "not configured"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `DEVICE_IOS_ENABLED`              | `false`                | enable the iOS Simulator panel on a macOS host (also needs Xcode's simulator toolchain and `DEVICE_IDB_COMPANION_PATH`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DEVICE_IDB_COMPANION_PATH`       | (empty)                | absolute path to the `idb_companion` binary — empty means "not configured" (no PATH fallback)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DEVICE_IOS_PYMOBILEDEVICE3_PATH` | (empty)                | absolute path to the `pymobiledevice3` binary, used to stream a physical iPhone's syslog for the `logs` action — empty means "not configured" (the action is unsupported)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `DEVICE_IOS_WDA_XCTESTRUN`        | (empty)                | absolute path to the WebDriverAgent `.xctestrun` built with `build-for-testing` under your own signing team — empty means not configured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `DEVICE_SCRCPY_SERVER_PATH`       | (empty)                | absolute path to the scrcpy-server binary pushed onto the device — empty means Mullion downloads the pinned release (scrcpy v3.3.3, the version `@yume-chan/adb-scrcpy` speaks; sha256-checked, written atomically) into `<SESSIONS_DIR>/scrcpy-server` on the first Android stream start and reuses it. A failed download is the device's start error; set this path on a host that cannot reach github.com                                                                                                                                                                                                                                                                                                                                                                                                           |
| `DEVICE_AVDMANAGER_PATH`          | (empty)                | absolute path to the `avdmanager` binary (Android SDK cmdline-tools), used to list/create AVDs — empty means "not configured"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DEVICE_SDKMANAGER_PATH`          | (empty)                | absolute path to the `sdkmanager` binary (Android SDK cmdline-tools), used for system image install/uninstall and license management — empty means "not configured"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `DEVICE_ANDROID_SDK_ROOT`         | (empty)                | Android SDK root, for scanning installed system images (`<root>/system-images/...`) — empty means "not configured"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DEVICE_DISCOVERY_ENABLED`        | `true`                 | when on, the backend binds a Bonjour/multicast-DNS socket and listens for `_adb-tls-pairing._tcp` / `_adb-tls-connect._tcp` advertisements from nearby phones in Wireless-debugging mode — the modal surfaces discovered phones so the user no longer has to type the phone's IP+port by hand. Settings-overridable (Settings → Devices), read once at boot so a change needs a restart. Pure additive: off just falls the UI back to the manual address+code entry. mDNS doesn't always reach segmented networks — set to false there. Also requires `DEVICE_ENABLED=true` and a configured `DEVICE_ADB_PATH` (combined gate in `src/plugins/device.ts`); a default install with `DEVICE_ENABLED=false` never opens a UDP socket. **Ignored on an agent-role host**, same reason as `BROWSER_MAX_INSTANCES` above     |
| `DEVICE_VIDEO_MAX_SIZE`           | `1280`                 | longest side, in px, of the streamed device video (scrcpy `--max-size`); `0` = native resolution. The emulator encodes in software, so a phone-native screen is costly — bounds the stream only, `tap`/`swipe`/`screenshot` stay native                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DEVICE_VIDEO_MAX_FPS`            | `60`                   | frame-rate cap for the streamed device video (scrcpy `--max-fps`; 60 matches the AVD's vsync); `0` = uncapped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DEVICE_VIDEO_BIT_RATE`           | `8000000`              | H.264 bit rate of the device stream, in bits/s (scrcpy's own default); lower it for a remote viewer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `DEVICE_EMULATOR_GPU`             | `swiftshader_indirect` | emulator `-gpu` mode: the default is software rendering (works headless anywhere); `host` uses the host GPU and requires a usable GL/EGL display plus access to the host graphics driver stack. Restart Mullion for an env change to become the new default; Settings → Devices can override it for the next emulator start without a restart. See [`device-panel.md`](device-panel.md#host-gpu-rendering). Others: `auto`, `swangle_indirect`, `guest`                                                                                                                                                                                                                                                                                                                                                                |
| `DEVICE_EMULATOR_HEADLESS`        | `true`                 | pass `-no-window` on emulator launch. Default on: the device panel streams through scrcpy, and a headless service has no display for a window. Set `false` when a workflow needs the emulator's own window. Settings → Devices overrides this for the next emulator start. `-no-audio` and the allocated port stay fixed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

> **cmdline-tools version matters.** The AVD device-profile list
> (`avdmanager list device`) is whatever the installed cmdline-tools
> package bundles — modern Pixel profiles (Pixel 8/9/10) need
> **cmdline-tools ≥ 22**. (The available-system-images list
> (`sdkmanager --list`) resolves from Google's remote repository, not
> the bundle.) Upgrade in place with
> `sdkmanager "cmdline-tools;latest"` (pass `--sdk_root=<root>` if your
> sdkmanager requires it), re-point `DEVICE_AVDMANAGER_PATH` /
> `DEVICE_SDKMANAGER_PATH` at `<root>/cmdline-tools/latest/bin/…` if
> they name a versioned bin dir, and restart Mullion.

## Deploy and update (versioned-release installs only)

Only relevant to a `deploy/install.sh`-provisioned host — see
[`deploy/README.md`](../deploy/README.md) for the full layout. Leave these
unset for a `make dev` source checkout.

| Variable                 | Default                             | Description                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MULLION_HOME`           | _(empty)_                           | absolute path to the versioned-release install root (the parent of `releases/`, the `current` symlink, and `data/`); empty means a dev checkout — the update checker (`GET /api/updates/check`) still works, but applying an update (`POST /api/updates/apply`) refuses without this set                                                                                                                                               |
| `MULLION_UPDATE_REPO`    | `s3ntin3l8/mullion-session-manager` | `owner/repo` polled for the latest GitHub Release by the update checker; override only for a fork publishing releases elsewhere                                                                                                                                                                                                                                                                                                        |
| `MULLION_GITHUB_API_URL` | `https://api.github.com`            | base URL of the GitHub REST/GraphQL API that every GitHub call goes through; operator config only, set by the demo instance to point at a loopback fake — leave unset for real use                                                                                                                                                                                                                                                     |
| `MULLION_SERVICE_UNIT`   | _(empty)_                           | override for the systemd `--user` unit `self-update.sh` restarts after applying an update; empty autodetects it from this process's own `/proc/self/cgroup` at apply time — set only if a host's cgroup layout defeats autodetection                                                                                                                                                                                                   |
| `MULLION_DEMO`           | `false`                             | registers the demo-only fixture routes (`POST /api/demo/fixtures/tasks`, `/devices`, `/hosts`) that insert rows the API cannot create; set only by the throwaway `make demo` instance, never in a real deployment                                                                                                                                                                                                                      |
| `MULLION_DEMO_VERSION`   | _(empty)_                           | the version a demo instance (`MULLION_DEMO`) reports instead of the package's, so the toolbar label in screenshots and visual-check shots does not change at a release; set only by the throwaway `make demo` instance, ignored outside a demo                                                                                                                                                                                         |
| `MULLION_KEEP_AWAKE`     | `true`                              | whether this host holds a `caffeinate` power assertion while it has live sessions, so an idle macOS laptop does not suspend mid-work (issue #1719); set it to `false` on a host whose owner would rather the machine sleep than hold a power assertion (a plain boolean — `0` is not a valid value and would fail the boot) — inert off macOS                                                                                          |
| `MULLION_PROTOCOL_TRACE` | `true`                              | journal lines (`session <id> protocol to-pty \| from-pty +<ms>ms …`) for the color/query escape sequences crossing each **local** session's PTY (OSC 10/11/12 and resets, CPR/DSR, DA, DECRQM, focus, DEC 997), capped per session; for diagnosing palette/stray-reply reports. A remote-host session has no PTY on this host, so it logs nothing here — check the journal on its own host. A plain boolean — `0` is not a valid value |

## Per-session (injected at spawn, not `@fastify/env`-validated)

These aren't in the schema above — they're written into a spawned session's
environment by `src/services/launch-plan.ts`, one set per session, not a
deploy-time default. See [`agent-hooks.md`](agent-hooks.md) and
[`socket-api.md`](socket-api.md).

A caller-supplied env (a dock control's `env`, see [`dock.md`](dock.md), or
a direct `POST /api/sessions` body) is applied FIRST, before every row in
the table below — so none of these can ever be overridden by it. Reserved
keys (`MULLION_*`, `SSH_AUTH_SOCK`) are rejected when a dock config is
saved, not silently dropped at launch time.

| Variable                 | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MULLION_HOOK_SOCKET`    | path to this session's hook socket, read by the hook forwarder/adapters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `MULLION_HOOK_TOKEN`     | per-session token authenticating that socket connection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `MULLION_SOCKET_PATH`    | path to the control socket. The MCP client reads it and defaults its targeting to this session with no flags; the `mullion` CLI only reads it for socket _discovery_, not session targeting — see the next row                                                                                                                                                                                                                                                                                                                                                                                |
| `MULLION_SESSION_ID`     | this session's own id. The MCP client reads it to scope calls to this session with no flags, even on an auth-disabled host (the same fallback [issue #1292](https://github.com/s3ntin3l8/mullion-session-manager/issues/1292) added). The `mullion` CLI does **not** have that fallback yet — it only reads this var for display in `mullion config`'s output — so a flag-less `session get`/`browser`/`spawn-child` on an auth-disabled host still 400s; see [`cli.md`](cli.md#authentication-and-scope) and [issue #1457](https://github.com/s3ntin3l8/mullion-session-manager/issues/1457) |
| `MULLION_FORWARDER_PATH` | absolute path to this session's `forwarder.mjs` — internal plumbing, read only by the fixed forwarder shim agy's/Codex's host-global hook configs invoke, never by the agent itself; see [`agent-hooks.md`](agent-hooks.md)                                                                                                                                                                                                                                                                                                                                                                   |
| `MULLION_FORWARDER_NODE` | absolute path to the node binary to run that forwarder with — same internal-plumbing posture as `MULLION_FORWARDER_PATH` above                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MULLION_HOST_CORES`     | number of host CPU cores detected by `getAvailableHostCores()`; published into every session as a convenience variable for build/test scripts and tooling                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SSH_AUTH_SOCK`          | set to `MULLION_SSH_AUTH_SOCK`'s configured path when that's non-empty; otherwise this session's inherited ambient `SSH_AUTH_SOCK` (if any) is left untouched; otherwise, on a host that materializes an SSH-agent bridge socket, set to that path (`<SESSIONS_DIR>/ssh-agent.sock`) — resolved once at process boot, not per session; see [`ssh-agent.md`](ssh-agent.md)'s Precedence section                                                                                                                                                                                                |

Additionally, resource governor concurrency caps (`VITEST_MAX_WORKERS` and `PYTEST_XDIST_AUTO_NUM_WORKERS` for `pytest -n auto`) are computed once at session spawn based on available host cores and 1-minute load average (on Windows and in a Linux container, the average number of busy logical cores over about the last minute) via `computeAdaptiveWorkers()`, while `MAKEFLAGS` is sized to `-j <cores> -l <cores>` from raw cores to rely on make's native load-limiting backoff, unless explicitly pre-set in the session environment.

A background session (Task Master worker or child session) starts with the resource manager's number instead, in `-j` too, and its bash and zsh command shells follow later numbers: see [`sessions.md`](sessions.md#the-current-number-in-each-command). It gets these as well:

| Variable                | Description                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------- |
| `MULLION_WORKERS_FILE`  | `<sessionsDir>/<id>.workers`: the current number of test workers (forward slashes on Windows) |
| `MULLION_WORKERS_SET`   | the number Mullion last set; a variable holding something else is not replaced                |
| `MULLION_WORKERS_KEEP`  | which of `vitest`, `pytest` and `make` were set by someone else                               |
| `BASH_ENV`              | Mullion's file that reads the number, after your own `BASH_ENV`                               |
| `MULLION_USER_BASH_ENV` | your own `BASH_ENV`, when you had one                                                         |
