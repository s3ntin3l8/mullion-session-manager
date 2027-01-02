# Control socket API

Mullion's HTTP REST API (`/api/*`) requires a base URL and, when in-process
auth is enabled, a bearer token or session cookie. That's fine for the
frontend, but awkward for a host-local script or CLI that just wants to list
sessions, tail output, or drive the browser. Phase 4 adds a second,
general-purpose transport for exactly that: a Unix domain control socket.

**Every socket operation has an HTTP equivalent — the socket is not a
separate API, it's an alternative transport.** Internally, each
request/response op re-enters Fastify via `app.inject()` against the real
REST route, so it inherits the same validation, multi-host proxying, and
side effects the HTTP route already has.

This document covers the transport and handshake (Phase 4.1, #185), session
lifecycle ops (Phase 4.3, #187), PTY I/O streaming (Phase 4.2, #186),
notification events (Phase 4.4, #188), browser-action ops (Phase 4.5, #189),
the persisted-history query op (Phase 4.7, #213), and the device/projects/
previews/bundle op families added since (see the canonical Ops table below).
This is also the **canonical op ↔ scope ↔ REST ↔ CLI ↔ MCP mapping** for
every control-socket op — [`docs/cli.md`](cli.md) and
[`docs/agent-context.md`](agent-context.md) link here instead of maintaining
their own partial copies of it (`docs/agent-guide.md` and the `host` skill
keep their own condensed lists, since those ship to end users' agents
without this repo alongside them).

## Locating the socket

| Variable              | Meaning                                                                           |
| --------------------- | --------------------------------------------------------------------------------- |
| `MULLION_SOCKET_PATH` | Absolute path override. Empty (the default) derives the path from `SESSIONS_DIR`. |

With no override, the socket lives at `<SESSIONS_DIR>/mullion.sock`,
alongside the existing hook socket (`<SESSIONS_DIR>/hooks.sock` — see
[`docs/agent-hooks.md`](agent-hooks.md)). `SESSIONS_DIR` defaults to
`./data/sessions` in a dev checkout and is overridden to an absolute path by
a versioned install (`deploy/install.sh`).

**Remote-host sessions.** The control socket is primary-only. A session on an agent host (Linux,
macOS or Windows; on Windows the endpoint is a named pipe narrowed to the current user and SYSTEM,
`src/cli/ipc-path.mjs`) gets `MULLION_SOCKET_PATH` pointing at the agent's `relay.sock`, which carries the
connection to the primary at **session scope** (the same wire protocol; the handshake token is
validated on the agent). The streaming ops (`sessions.attach`, `events.subscribe`,
`sessions.microphone`) work there too: each runs on its own relayed connection, is re-checked
against the session every 30 seconds
and ends with a `{"id":N,"type":"closed","reason":...}` frame when the session is gone or moved.
`501 not-available-over-relay` is only what a connection with no socket behind it (a test sink)
answers. `MULLION_CONTROL_UNAVAILABLE=remote-host` (the CLI/MCP
clients then refuse up front) is only set for an agent that serves no relay. A frame with
`"id": null`, `"ok": false` and `"fatal": true` is the relay refusing the whole connection, for example
`relay-unavailable` or `relay-disconnected`. See
[`multi-host.md`](multi-host.md#control-from-a-session-on-an-agent-host) (#1656).

**Server restart (#2271).** Before a graceful shutdown drops its open connections, the control
socket writes one `{"id":null,"ok":false,"fatal":true,"status":503,"error":"server-restarting"}`
frame to each, so a request in flight (a long `sessions.wait`, say) fails with a reason instead of
a bare closed connection. The bundled CLI and MCP clients surface it as an error with
`code: "server-restarting"` and retry the **connect** — only a failure before the connection
exists, `ENOENT` or `ECONNREFUSED` — for about 30 s while the new process comes up
(`MULLION_CONNECT_RETRY_MS` overrides the window; `0` fails fast). A request that was already sent
is never replayed. A connection that drops with no frame reports `code: "connection-closed"`.

## Wire protocol

Newline-delimited JSON, UTF-8 encoded, 2 MiB max per line (large enough for a
base64'd screenshot or a scrollback replay chunk once those ops land). This
cap is enforced on **inbound** lines only — nothing today caps an outbound
frame's size, since scrollback and PTY-output frames stay well under 2 MiB
even after base64 inflation (`SCROLLBACK_MAX_BYTES`, `scrollback-buffer.ts`). If a
future op's outbound payload could exceed that, a symmetric outbound cap
(and a defined behavior for exceeding it) would need to be added then — it
isn't a gap this PR needs to close.

### Handshake (line 1)

```json
{ "token": "<credential>" }
```

Two accepted credentials, each resolved via a constant-time comparison:

- **`MULLION_AUTH_TOKEN`** (the operator's own credential, when in-process
  auth is enabled) → **full scope**: every op is available.
- **A live session's own `MULLION_HOOK_TOKEN`** (the same value injected as
  `$MULLION_HOOK_TOKEN` into that session's shell — see
  [`docs/agent-hooks.md`](agent-hooks.md)) → **session scope**: the
  connection is pinned to that one session for its lifetime. This is what
  lets an agent running inside a Mullion session use ops that target "my own
  session" with no session id at all.

When in-process auth is disabled entirely (no `MULLION_AUTH_TOKEN` and no
OIDC configured), **every** handshake is accepted at **full scope** — not
just an empty one — the socket's `0600` filesystem permissions (on Windows,
the named pipe's access list, once narrowed to the user Mullion runs as and
SYSTEM — see Security notes below) are the only gate in that mode, the same
posture the HTTP API already takes when auth is off (a Bearer header
presented when `MULLION_AUTH_TOKEN` is unset isn't rejected either; the whole
gate is simply absent). This is checked before any token comparison, so a
stale or forged token in this mode is never treated worse than presenting no
token at all.

Note: an OIDC-only deployment (OIDC configured, no `MULLION_AUTH_TOKEN`) has
no static full-scope secret to present here — only session-scoped
connections work. Set `MULLION_AUTH_TOKEN` (it can coexist with OIDC) to use
full-scope ops like `projects.list` from a bare shell.

A failed handshake (malformed JSON, or a token matching neither principal)
closes the connection with no reply.

### Requests (after a successful handshake)

```jsonc
{ "id": 7, "op": "sessions.list" }
{ "id": 7, "ok": true, "status": 200, "result": [ /* ... */ ] }
```

```jsonc
{ "id": 8, "op": "sessions.list", "body": { "projectId": "3" } }
{ "id": 8, "ok": false, "status": 400, "error": "kind must be 'terminal' or 'dock'" }
```

- `id` — caller-chosen number, echoed back on the reply so a client can
  correlate concurrent in-flight requests. For a streaming op (below), `id`
  additionally names the stream itself: every subsequent message belonging
  to that stream (`sessions.input`/`resize`/`detach`) reuses the same `id`
  that opened it.
- `op` — one of the ops below.
- `body` — optional object; for a GET-shaped op it's serialized as a query
  string, matching the REST route's own query parameters. For an op that
  targets one specific session (`sessions.get`/`scrollback`/`rename`/`kill`/
  `attach`, `browser.action`/`find`/`bindings`), `body.sessionId` names it.
  `events.query`'s `body.sessionId` is different — a filter, not a required
  target (see its own section below).

## Ops

See [`docs/agent-guide.md`](agent-guide.md) (issue #405) for this same table
condensed for an in-session agent, alongside the scope caveats most likely
to trip one up (the auth-disabled full-scope-for-everyone mode in
particular).

**CLI** names the `mullion <command>` (see [`docs/cli.md`](cli.md)) that
wraps this op, if any. **MCP** names the `mcp__mullion__<tool>` (see
`src/mcp/tools.mjs`) that wraps it, if any — `promote_to_worktree`/
`report_status`/`use_browser`/`browser_action` are NOT in this column even though they
sound related: those four are hook-socket tools, a different transport
entirely (see [`docs/agent-hooks.md`](agent-hooks.md)), not control-socket
ops. A composite CLI/MCP surface that drives more than one op internally
is marked with a dagger (†) and explained below the table, rather than
split across two cells.

| Op                          | Scope           | REST equivalent                                                                                                                                                  | CLI                                                                           | MCP                                                   |
| --------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------- |
| `ping`                      | full, session   | — (answered in-process, no REST call)                                                                                                                            | `config` (reachability probe)                                                 | —                                                     |
| `connection.info`           | full, session   | — (answered in-process: `{scope}`, the scope this connection authenticated at)                                                                                   | —                                                                             | — (used by the MCP confirm, see ‡)                    |
| `sessions.list`             | full, session   | `GET /api/sessions`                                                                                                                                              | `session list` (alias `ps`)                                                   | `list_sessions`                                       |
| `sessions.get`              | full, session   | `GET /api/sessions/:id`                                                                                                                                          | `session get`                                                                 | —                                                     |
| `sessions.children`         | full, session   | `GET /api/sessions?parentSessionId=:id`                                                                                                                          | `session children`                                                            | `list_child_sessions`                                 |
| `sessions.create`           | full            | `POST /api/sessions`                                                                                                                                             | `session create`; `dock start`†                                               | `start_dock_session`†                                 |
| `sessions.spawn_child`      | full, session   | `POST /api/sessions`                                                                                                                                             | `session spawn-child`                                                         | `spawn_child_session`                                 |
| `sessions.wait`             | full, session§  | — (server-side wait over `GET /api/sessions/:id`)                                                                                                                | `session wait`                                                                | `wait_for_session`                                    |
| `sessions.wait_for_output`  | full, session§  | — (server-side wait over the child's PTY output)                                                                                                                 | `session wait-output`                                                         | `wait_for_output`                                     |
| `sessions.prompt`           | full, session§  | — (types into the child's PTY)                                                                                                                                   | `session prompt`                                                              | `prompt_session`                                      |
| `sessions.watch_pr`         | session         | `PATCH /api/sessions/:id` (`{watchPr}`; own session only)                                                                                                        | `session watch-pr on\|off`                                                    | `watch_pull_request`                                  |
| `sessions.interrupt`        | full, session§  | — (types the agent's cancel key into the child's PTY)                                                                                                            | `session interrupt`                                                           | `interrupt_child_session`                             |
| `sessions.detach_child`     | full, session   | `PATCH /api/sessions/:id` (`{parentSessionId: null}`; at session scope only the caller's own child)                                                              | `session detach-child`                                                        | `detach_child_session`                                |
| `sessions.restore`          | full, session   | `POST /api/sessions/:id/restore` (own or coordinated projects; never more permissive than the caller)                                                            | `session restore`                                                             | `restore_session`                                     |
| `sessions.message`          | session         | — (queued, then typed into the target)                                                                                                                           | `session message`                                                             | `message_session`                                     |
| `sessions.message_status`   | session         | — (the primary's durable queue)                                                                                                                                  | `session message-status`                                                      | `get_message_status`                                  |
| `sessions.microphone`       | full, session   | — (a stream — see above)                                                                                                                                         | — (the `mic-bin` recorder)                                                    | —                                                     |
| `sessions.kill`             | full, session‡  | `DELETE /api/sessions/:id`                                                                                                                                       | `session kill` (alias `kill`); `dock stop <sessionId>`                        | `stop_dock_session` (sessionId), `kill_child_session` |
| `sessions.rename`           | full, session   | `PATCH /api/sessions/:id`                                                                                                                                        | `session rename`                                                              | —                                                     |
| `sessions.scrollback`       | full, session   | `GET /api/sessions/:id/scrollback[?mode=rendered]`                                                                                                               | `session logs [--text]` (alias `logs`)                                        | `get_scrollback`                                      |
| `sessions.transcript`       | full, session   | `GET /api/sessions/:id/transcript[?afterSeq=&limit=]`                                                                                                            | `session transcript [--after <n>] [--limit <n>] [--tools]`                    | `get_session_transcript`                              |
| `reviews.request`           | full, session   | `POST /api/sessions/:id/review-request`                                                                                                                          | `review [--pr <n>] [--repo <o/n>] [--branch <b>]`                             | `request_review`                                      |
| `reviews.status`            | full, session   | `GET /api/sessions/:id/review-request`                                                                                                                           | `review status [--pr <n>] [--repo <o/n>] [--branch <b>]`                      | `review_status`                                       |
| `reviews.wait`              | full, session   | — (server-side wait over the relay's run index and the PR poller's cache; resolves like `reviews.status`)                                                        | `review wait [<runId>] [--pr <n>] [--timeout <s>]`                            | `wait_for_review`                                     |
| `reviews.stop`              | full, session   | `POST /api/sessions/:id/review-stop`                                                                                                                             | `review stop <runId>`                                                         | `stop_review`                                         |
| `triage.request`            | full, session   | `POST /api/sessions/:id/triage-request`                                                                                                                          | `triage --issue <n> [--repo <o/n>]`                                           | `request_triage`                                      |
| `triage.status`             | full, session   | `GET /api/sessions/:id/triage-request`                                                                                                                           | `triage status --issue <n> [--repo <o/n>]`                                    | `triage_status`                                       |
| `sessions.attach`           | full, session   | stream — see below                                                                                                                                               | `session exec` (alias `exec`)                                                 | —                                                     |
| `sessions.input`            | full, session   | stream — see below                                                                                                                                               | `session exec` (alias `exec`)                                                 | —                                                     |
| `sessions.resize`           | full, session   | stream — see below                                                                                                                                               | `session exec` (alias `exec`)                                                 | —                                                     |
| `sessions.detach`           | full, session   | stream — see below                                                                                                                                               | `session exec` (alias `exec`)                                                 | —                                                     |
| `events.subscribe`          | full, session   | stream — see below                                                                                                                                               | `events tail`                                                                 | —                                                     |
| `events.seen`               | full, session   | stream — see below                                                                                                                                               | `events tail`                                                                 | —                                                     |
| `events.unsubscribe`        | full, session   | stream — see below                                                                                                                                               | `events tail`                                                                 | —                                                     |
| `events.query`              | full, session   | `GET /api/events`                                                                                                                                                | `history`                                                                     | —                                                     |
| `browser.action`            | full, session   | `POST /api/sessions/:id/browser`                                                                                                                                 | `browser <subcommand>`                                                        | — (see `browser_action`, hook socket)                 |
| `browser.find`              | full, session   | `POST /api/sessions/:id/browser/find`                                                                                                                            | `browser find`                                                                | — (see `browser_action`, hook socket)                 |
| `browser.bindings`          | full, session   | `GET /api/sessions/:id/browser`                                                                                                                                  | —                                                                             | —                                                     |
| `browser.unbind`            | full, session   | `DELETE /api/sessions/:id/browser`                                                                                                                               | `browser unbind`                                                              | —                                                     |
| `device.list`               | full, session   | `GET /api/devices`                                                                                                                                               | `device list`                                                                 | `list_devices`                                        |
| `device.get`                | full, session   | `GET /api/devices/:id`                                                                                                                                           | —                                                                             | —                                                     |
| `device.create`             | full, session\* | `POST /api/devices`                                                                                                                                              | `device create`; `device connect` (see \* below)                              | — (no MCP wrapper)                                    |
| `device.action`             | full, session   | `POST /api/devices/:id/action`                                                                                                                                   | `device screenshot`/`tap`/`swipe`/`text`/`key`/`logcat`/`clipboard`/`openurl` | `use_device` (alias `device_action`)                  |
| `device.start`              | full, session   | `POST /api/devices/:id/start`                                                                                                                                    | `device start`                                                                | `start_device`                                        |
| `device.terminate`          | full, session   | `POST /api/devices/:id/stop`                                                                                                                                     | `device stop`                                                                 | `stop_device`                                         |
| `device.delete`             | full            | `DELETE /api/devices/:id`                                                                                                                                        | `device delete`                                                               | `delete_device`                                       |
| `device.pair`               | full            | `POST /api/devices/pair`                                                                                                                                         | `device pair`                                                                 | — (no MCP wrapper)                                    |
| `device.pair-and-connect`   | full            | `POST /api/devices/pair-and-connect`                                                                                                                             | `device pair-and-connect`                                                     | — (no MCP wrapper)                                    |
| `device.qr-pairing.start`   | full            | `POST /api/devices/qr-pairing`                                                                                                                                   | `device pair-qr`                                                              | — (no MCP wrapper)                                    |
| `device.qr-pairing.status`  | full            | `GET /api/devices/qr-pairing/:sessionId`                                                                                                                         | `device pair-qr`                                                              | — (no MCP wrapper)                                    |
| `device.qr-pairing.cancel`  | full            | `DELETE /api/devices/qr-pairing/:sessionId`                                                                                                                      | `device pair-qr`                                                              | — (no MCP wrapper)                                    |
| `device.discovered`         | full, session   | `GET /api/devices/discovered`                                                                                                                                    | `device discovered`                                                           | —                                                     |
| `projects.list`             | full            | `GET /api/projects`                                                                                                                                              | `project list`                                                                | `list_projects`                                       |
| `projects.actions`          | full, session   | `GET /api/projects/:id/actions`                                                                                                                                  | `project actions`                                                             | `list_actions`                                        |
| `projects.spawn_targets`    | full, session   | — (answered from the DB; coordinators only, 403 otherwise)                                                                                                       | `project targets`                                                             | `list_spawn_targets`                                  |
| `settings.get` / `.set`     | full, session   | `GET` / `PATCH /api/settings` (`set` takes `{key, value}`, one setting from `services/agent-settings.ts`'s list; `403` otherwise)                                | `settings get\|set`                                                           | `get_settings`, `set_setting`                         |
| `hosts.list` / `.change`    | full, session   | `GET /api/hosts` and its job and install/update routes (`change` takes `{hostId, software, action}`; `software` is a CLI or `mullion`)                           | `hosts list\|install\|update`                                                 | `list_hosts`, `update_host_software`                  |
| `hosts.set`                 | full, session   | `PUT /api/hosts/:id/settings` or `…/agents/:cli/auto-update` (`{hostId, key, value}`; `key` is `browserEnabled`, `emulatorGpu` or `autoUpdate.<cli>`)            | `hosts set`                                                                   | `set_host_setting`                                    |
| `models.list`               | full, session   | — (primary host's CLI catalogs; a missing CLI is `error` on that row, not a failed call)                                                                         | `models [--agent <name>]`                                                     | `list_spawn_models`                                   |
| `issues.lint`               | full, session   | `POST /api/issues/lint` (`{title, body, labels?, sceneNames?}`; read-only)                                                                                       | `issue lint`                                                                  | `lint_issue`                                          |
| `projects.dock`             | full            | `GET /api/projects/:id/dock`                                                                                                                                     | `project dock`                                                                | —                                                     |
| `docks.list`                | full, session   | `GET /api/projects/:id/dock/controls`                                                                                                                            | `dock list`                                                                   | `list_dock_controls`                                  |
| `docks.start`               | full, session   | `POST /api/projects/:id/dock/controls/:controlId/start`                                                                                                          | `dock start`†                                                                 | `start_dock_session`†                                 |
| `docks.logs`                | full, session   | `GET /api/sessions/:id/scrollback?mode=rendered` (the control's running session)                                                                                 | `dock logs`                                                                   | `get_dock_logs`                                       |
| `docks.wait_for_output`     | full, session   | in-process wait (as `sessions.wait_for_output`)                                                                                                                  | —                                                                             | `wait_for_dock_output`                                |
| `docks.switch`              | full, session   | `POST /api/projects/:id/dock/controls/:controlId/switch`                                                                                                         | `dock switch`                                                                 | `switch_dock_branch`                                  |
| `projects.get_dock_config`  | full, session   | `GET /api/projects/:id/dock/config` (`?sessionId=` = the caller's own session)                                                                                   | `dock config get`                                                             | `get_dock_config`                                     |
| `projects.set_dock_config`  | full, session   | `GET` + `PUT /api/projects/:id/dock/config` (read-modify-write for `upsert`/`remove`)                                                                            | `dock config set`                                                             | `set_dock_config`                                     |
| `projects.get_setup_recipe` | full, session   | `GET /api/projects/:id` (only `setupRecipe`)                                                                                                                     | `project setup`                                                               | `get_setup_recipe`                                    |
| `projects.set_setup_recipe` | full, session   | `PATCH /api/projects/:id` `{setupRecipe}`; `run` = `runSetupOnHost`                                                                                              | `project setup --set/--clear [--run]`                                         | `set_setup_recipe`                                    |
| `projects.wait_setup`       | full, session   | — (server-side wait on the session's `setup_status`; `sessionId` at full scope only)                                                                             | `project setup --wait [--timeout <s>]`                                        | `wait_for_setup`                                      |
| `files.list`                | full, session   | `GET /api/projects/:id/files` (`?sessionId=` = the caller's own session)                                                                                         | `file ls`                                                                     | `list_project_files`                                  |
| `files.read`                | full, session   | `GET /api/projects/:id/file`; dotenv refused at session scope§                                                                                                   | `file read`                                                                   | `read_project_file`                                   |
| `files.stat`                | full, session   | `GET /api/projects/:id/file/stat`; dotenv refused at session scope§                                                                                              | —                                                                             | —                                                     |
| `files.search`              | full, session   | `GET /api/projects/:id/files/search` (`query` → `q`)                                                                                                             | —                                                                             | `search_project_files`                                |
| `files.write`               | full, session   | `PUT /api/projects/:id/file`; dotenv refused at session scope§                                                                                                   | `file write`                                                                  | `write_project_file`                                  |
| `files.mkdir`               | full            | `POST /api/projects/:id/files/mkdir`                                                                                                                             | —                                                                             | —                                                     |
| `files.delete`              | full            | `DELETE /api/projects/:id/file`                                                                                                                                  | —                                                                             | —                                                     |
| `docks.stop`                | full, session   | `POST /api/projects/:id/dock/controls/:controlId/stop`                                                                                                           | `dock stop`                                                                   | `stop_dock_session`                                   |
| `projects.get_tooling`      | full, session   | `GET /api/projects/:id/tooling`                                                                                                                                  | `project tooling <id>` (read)                                                 | `get_project_tooling`                                 |
| `projects.set_tooling`      | full            | `PUT /api/projects/:id/tooling[/{skill,reviewer-agent}]`                                                                                                         | `project tooling <id> --briefing/--skill/--reviewer`                          | `set_project_tooling`                                 |
| `previews.create`           | full            | `POST /api/previews`                                                                                                                                             | `preview create`                                                              | `create_preview`                                      |
| `previews.get`              | full            | `GET /api/previews/:slug`                                                                                                                                        | `preview get`                                                                 | —                                                     |
| `previews.delete`           | full            | `DELETE /api/previews/:slug`                                                                                                                                     | `preview delete`                                                              | `delete_preview`                                      |
| `previews.list`             | full            | `GET /api/previews`                                                                                                                                              | `preview list`                                                                | `list_previews`                                       |
| `agents.list`               | full            | `GET /api/agents`                                                                                                                                                | — (no CLI wrapper yet)                                                        | — (no MCP wrapper yet)                                |
| `bundle.status`             | full            | `GET /api/bundle-sync/status`                                                                                                                                    | `bundle status`                                                               | — (no MCP wrapper)                                    |
| `bundle.resync`             | full            | `POST /api/bundle-sync/resync`                                                                                                                                   | `bundle resync`                                                               | — (no MCP wrapper)                                    |
| `bundle.remove`             | full            | `POST /api/bundle-sync/remove`                                                                                                                                   | `bundle remove`                                                               | — (no MCP wrapper)                                    |
| `tasks.list`                | full, session   | `GET /api/tasks` (archived: no `reviewFindings`)                                                                                                                 | `task list [--status <s>] [--project <id>]`                                   | `list_tasks`                                          |
| `tasks.get`                 | full, session   | `GET /api/tasks/:id`                                                                                                                                             | `task get <id>`                                                               | `get_task`                                            |
| `tasks.retry`               | full            | `POST /api/tasks/:id/retry`                                                                                                                                      | `task retry <id> [--agent <a>] [--review-agent <r>]`                          | `retry_task`                                          |
| `tasks.start`               | full            | `POST /api/tasks/:id/claim`                                                                                                                                      | `task start <id> [--agent <a>] [--review-agent <r>]`                          | `start_task`                                          |
| `tasks.close`               | full            | `POST /api/tasks/:id/give-up`                                                                                                                                    | `task close <id> [--reason <text>]`                                           | `close_task`                                          |
| `tasks.archive`             | full            | `POST /api/tasks/:id/archive`                                                                                                                                    | `task archive <id>`                                                           | `archive_task`                                        |
| `tasks.unarchive`           | full            | `DELETE /api/tasks/:id/archive`                                                                                                                                  | `task unarchive <id>`                                                         | `archive_task` (`unarchive: true`)                    |
| `tasks.push`                | full, session   | `POST /api/sessions/:id/task-push`                                                                                                                               | `task push`                                                                   | `push_task_branch`                                    |
| `tasks.stop`                | full, session   | `POST /api/sessions/:id/task-stop`                                                                                                                               | `task stop --kind <k> --note <text>`                                          | `stop_feature_task`                                   |
| `tasks.done`                | full, session   | `POST /api/sessions/:id/task-done`                                                                                                                               | `task done`                                                                   | `finish_feature_task`                                 |
| `tasks.parts`               | full, session   | `GET /api/sessions/:id/task-parts`                                                                                                                               | `task parts`                                                                  | `list_feature_parts`                                  |
| `tasks.parts_set`           | full, session   | `PUT /api/sessions/:id/task-parts`                                                                                                                               | `task parts set`                                                              | `set_feature_parts`                                   |
| `tasks.part_push`           | full, session   | `POST /api/sessions/:id/task-part-push`                                                                                                                          | `task part-push --title <t>`                                                  | `push_task_part`                                      |
| `sessions.show_html`        | full or session | — (stores `{title, html}` for the caller's own session; `sessionId` required at full scope, `403` for another session's id at session scope, `413` over 512 KiB) | `show-html <file> --title <t>`                                                | `show_html`                                           |

**Session-scope reads (`sessions.list`, `tasks.list`, `tasks.get`).** Read-only, and
decided per row with `crossProjectAllowed(callerProject, rowProject)` (the rule that
gates cross-project children, `src/services/cross-project.ts`): the caller's own project
is always visible; another project's rows only when the caller's project is a
coordinator ("This project coordinates", `allowCrossProjectSpawn`) that reaches it
(`crossProjectTargets`, unset = every project) **and** the target accepts that caller
(`acceptsChildrenFrom`, the same consent as cross-project children). A project that is
out of reach or refuses is indistinguishable from one that does not exist: its rows are
omitted from lists (a `projectId` filter on it returns `[]`), and `tasks.get` answers
the same `404 Not Found` as a missing id. A caller whose own session is no longer
active gets `403`. Replies at session scope omit the fields that can carry credentials:
a session's `command` and `env`, and a task's `agentCommand`; full scope is unchanged.
Every write op (`tasks.retry/start/close/archive/unarchive`, `sessions.create/kill` of
anyone but your own child, `preview *`, another project's dock) stays full scope or
narrower. The `mullion` on a session's PATH is the deployed release, so
`task list/get` from a session need a release that contains them.

† **`dock start`/`start_dock_session`** call `docks.start` (#2494): the server
resolves the control from the project's `.crs/dock.json`, launches it through
`POST /api/sessions` and tags the session with `dock_control_id`.
`docks.list`/`docks.start`/`docks.stop` are reachable at **session scope for
the caller's own project only** (`resolveTargetProjectId`; another project is a
403, an unknown control a 404). They cover the project's Docker **log
monitors** too (#3051): `docks.list` includes them with `source: "docker"`,
`docks.start` starts the `docker-logs:<containerName>` session as the Dock does
(an already-running one is returned with `reused: true`, HTTP 200), and
`docks.stop`/`docks.logs`/`docks.wait_for_output` find it by that name.
`docks.stop` kills a session it started (tagged with the `docker:` id) straight
from that row, without re-discovering the service, so a renamed or removed
service, Docker services switched off, or a failing `docker` cannot strand a
live tail (#3813); stopping it again returns `sessionId: null`. Only an untagged one needs discovery to derive its name. Agents
can list, start and stop log monitors but not Compose **stack actions**
(`docker-stack:` sessions; their ids are a 404). Only `dock stop <sessionId>`
still goes through the full-scope `sessions.kill` path.

‡ **`connection.info`** replies `{scope: "full" | "session"}`. The `mullion`
MCP server asks it once per process, and caches a successful answer, to decide
whether to confirm a full-scope-only destructive tool (`close_task`,
`delete_device`) with the human through MCP elicitation: at session scope the
op would 403 anyway, so it skips the question and lets it. See
`MULLION_MCP_CONFIRM` in [`agent-hooks.md`](agent-hooks.md).

§ **`files.*`** (#1570) forward to the file editor panel's routes
(`routes/project-files.ts`), so containment, the 1 MiB text limit and
remote-host proxying are the panel's. At session scope the project is the
caller's own (`resolveTargetProjectId`; naming another is a 403) and the route
gets `sessionId=<the caller's own session>`, so paths are relative to that
session's working directory (its worktree, for a worktree session); full scope
names `projectId` and may pass `sessionId`. At session scope `files.read`,
`files.write` and `files.stat` refuse a dotenv path with 403: a normalized,
case-insensitive basename of `.env` or `.env.*` (`./.env`, `sub/../.env` and
`.ENV` included), except `.env.example` and `.env.sample`. A read or write
whose leaf is a symlink to a dotenv file is refused too (a write reads the
path first and checks the route's `symlinkTarget`; when that read fails with
anything but a 404, such as a 413 or 415 for an oversized or non-UTF-8 file,
the write is refused with that same status). `files.mkdir` and `files.delete`
are full scope only. Body fields: `path` (all but `search`; optional for
`list`), `content`/`create`/`expectedMtimeMs` (`write`), `query` (`search`).

\* `device.create` is reachable at session scope only for an emulator body
(`{avdName, ...}`); a `{kind: "physical", ...}` body 403s at session scope —
see "Four exceptions" below. `device connect` (registering an already-paired
physical device at its own connect address) is a separate CLI verb over the
same underlying `device.create` op with `kind: "physical"`.

`events.query` (issue #213, roadmap 4.7) is a one-shot request/response query
over the _persisted_ `session_events` table — distinct from `events.subscribe`
above, which is a live push feed of the in-memory ring buffer only. Full
scope may pass `body.sessionId` to scope the query to one session, or omit it
entirely to query every session; session scope may omit it (defaulting to
its own pinned session) or pass that same id explicitly, or name one of
its own children (`parent_session_id` = its pinned id, caller still
active) — anything else is a 403. Also takes `body.kind`/`since`/
`until`/`limit`/`cursor`, forwarded straight through to `GET /api/events`'s
own query parameters (see below). **Fleet-wide**: covers every enrolled
host's events, not just this process's own PtyManager — see
`src/plugins/event-store.ts`'s doc comment for how
`remote-event-subscriber.ts` captures a remote host's events independent of
any browser tab being open. When `sessions.eventPersistence` is off, the
response is `{"persistenceEnabled":false,"events":[],"nextCursor":null}`,
never an error — that flag is what lets a caller tell "no history because
persistence is off" apart from "no history because nothing happened yet."

`projects.actions` targets a project the same way session-targeted ops target
a session: full scope must pass `body.projectId` explicitly; session scope
may omit it, defaulting to the connection's own pinned session's project
(400 if that session has no associated project). `projects.dock` is full
scope only and always requires `body.projectId` — it is the operator's merged
view; an agent uses `docks.list` for its own project. Its response array (issue #73) may include entries
with `source: "docker"` and a `docker: {...}` payload — a discovered
Compose service, synthesized alongside `.crs/dock.json`'s own controls; see
`docs/dock.md`'s "Docker Compose services" section for the full shape. This
is transparent to every existing consumer of this op. The MCP
`start_dock_session` tool and `mullion dock start` no longer read it: a
Docker log monitor is started through `docks.start` like any control (#3051). `previews.get`/`.delete` take
`body.slug`.

`projects.get_tooling` and `projects.set_tooling` are how the per-project
`project_tooling` row is read and written (the same row the Mullion Briefing
panel edits in the UI). They're operator-facing surfaces — see
[`docs/agent-context.md`](agent-context.md) — and `set_tooling` is
**full-scope only**; `get_tooling` is reachable at both scopes (an agent
inside a session can read its own project's tooling, just not edit it).

`get_tooling` returns `{briefing, skill, reviewerAgent}`, each either a
string or `null` — `null` is the ordinary "not authored yet" case per
field, not a 404 (404 is reserved for an unknown project id). It always
targets exactly one project, but `body.projectId` isn't always required to
say which: full scope must pass it explicitly, while at session scope
omitting it defaults to the connection's own pinned session's project, the
same posture `projects.actions` already has (a session-scoped caller naming
a _different_ project's id still gets a `403`).

`set_tooling` is full-scope only, so `body.projectId` is always required —
there's no pinned session to default to at that scope. It
takes any subset of `{briefing, skill, reviewerAgent}` in the body and
upserts each field independently against the matching `PUT
/api/projects/:id/tooling[/skill|/reviewer-agent]` route. The response is
`{ok, briefing?, skill?, reviewerAgent?}` where each per-field entry is the
full `injectAndShape` wrapper around its PUT (`{ok, status, result}` on
success, `{ok: false, status, error}` on failure). The top-level `ok` is
**`false` if any individual field's upsert returned an error** — a caller
that only checks the top-level `ok` will at least not silently treat a
half-failed call as success.

**The per-field diagnostics are only directly accessible to callers
running their own control-socket client.** The `mullion` CLI surfaces
them as JSON (the whole reply is printed via the standard `--json`
output path); the `MullionClient` wrapper used by the MCP server, in
contrast, collapses any `ok: false` reply into a generic
`MullionSocketError`, so the MCP `set_project_tooling` tool surfaces
"request failed" with no per-field breakdown — the CLI is the right
surface if a partial-failure caller needs to know which field rejected
and why.

`previews.list` takes no body and returns every preview registered on the
host — previews are host-global (no session/user scoping column exists on
the table), which is also why this op is full-scope only: a session-scoped
connection listing all previews would leak every external preview's URL to
whichever session happens to hold a hook token.

A subagent's own conversation is **REST only**, with no socket op, CLI command or
MCP tool (#3996): `GET /api/sessions/:id/subagents/:agentId/transcript[?afterSeq=&limit=&tools=]`
takes the same query and answers the same page as `GET /api/sessions/:id/transcript`.
`:agentId` is a subagent in that session's own `subagents` list whose `hasTranscript`
is true (a transcript path was reported; it does not promise the file is readable,
and the path is never sent to a client). `404` for an unknown session,
an unknown subagent, or one with no readable transcript (including a reported path
outside the session's Claude project directory); `501` for a CLI that reports none
(only Claude Code does); on a remote host an agent build that predates the route
answers `501` too (the `session-subagent-transcript` operation).

**Session-targeted ops** (`sessions.get`/`scrollback`/`transcript`/`rename`) work
differently depending on scope:

- **Full scope** must pass `body.sessionId` explicitly — a full-scope
  connection has no session of its own to default to. Omitting it gets a
  `400`.
- **Session scope** may omit `body.sessionId` entirely, defaulting to the
  connection's own pinned session — this is what lets an agent inside a
  session say `{"op":"sessions.get"}` with no target at all. Naming a
  _different_ session id gets a `403`, never a silent redirect to its own.

**Children of the caller (parent→child control).** `sessions.get`,
`sessions.scrollback`, `sessions.transcript` and `events.query` at session scope may also name a
_child_ of the connection's own session (`sessions.parent_session_id` equal to
the pinned id), not just the session itself — so a parent can watch what it
spawned. `sessions.transcript` may also name the handoff's read-only source
session (`sessions.transcript_source_session_id` equal to that id); no other
operation on the source is allowed, and the grant is not inherited by children
or a later handoff. The relationship is read from the DB row, so an exited child stays
inspectable. Anything else — an unrelated session, a sibling, a nonexistent
id — is the same `403` (never a `404`, so a session can't probe which ids
exist). Acting on a child also requires the _caller's own_ row to still be
`active`. `sessions.children` lists the caller's children (live and exited)
with their derived `sessionStatus`; full scope names the parent via
`body.sessionId`. See below for its filters and views. A child whose
`sessionStatus` is `rate_limited` also carries `rateLimitResetAt` (ISO 8601, or
`null` when no future reset was stated), in both views. `sessions.rename`,
`attach`/`input` and `browser.*` remain self-only.

**`sessions.children` filters and views.** All optional; a bad value is a `400`.

- `status`: `active`, `killed` or `exited`, the stored status column.
- `alive: true`: shorthand for `status: "active"` (combining it with another
  `status` is a `400`).
- `sessionStatus`: a non-empty array of derived statuses and/or severities, the
  values `sessions.wait`'s `until` takes. Applied after the status is derived.
- `view`: `"full"` (the default here and in the CLI) returns the whole session
  rows. `"compact"` (the default of the `list_child_sessions` MCP tool) returns
  `id`, `name`, `sessionStatus`, `sessionStatusSeverity`,
  `sessionStatusDetail`, `status`, `liveBranch`, `lastTurnEndedAt`,
  `subagentCount`, `subagents` (`agentId`, `agentType`, `startedAt`, `endedAt`;
  no `summary`), `lastAssistantMessage` cut to 280 characters and
  `lastAssistantMessageTruncated`, plus `rateLimitResetAt` on a `rate_limited`
  child.
- `includeSubagentSummaries: false`: with the full view, drops each subagent's
  `summary`. Defaults to `true`.

§ `sessions.wait`, `sessions.wait_for_output`, `sessions.prompt` and `sessions.interrupt` at session scope may target **a child
only** (waiting on yourself could only time out; prompting yourself is
meaningless) — see below.

‡ `sessions.kill` at session scope may target **a child only** — a session
may never kill itself or an unrelated session through this socket (`403`).

**`sessions.wait`** blocks _server-side_ until a session's derived status
matches, so an agent doesn't spend a model turn per poll. Body:
`sessionId` (required; a child at session scope), `until` (array of
statuses — e.g. `finished`, `awaiting_permission`, `exited` — and/or
severities — `done`, `blocked`, `waiting`, `failed`, `gone`, `busy`,
`dormant`; default `done`/`blocked`/`waiting`/`failed`/`gone`, i.e. anything
needing attention), `timeoutMs` (default 600000, max 3600000) and `afterSeq`.
The default ignores one case: `needs_input` with `detail: "silence"` on a session
whose agent CLI has hooks. That is the watchdog for a dead hook pipeline, not a
request for input (that arrives as `finished` or `awaiting_*`), so the wait keeps
going and reports the state only if it times out. An explicit `until` naming
`needs_input` or `waiting` matches it, and a hookless session or any other signal
(bell, notification, ...) matches as usual. The `wait` of `sessions.prompt`
follows the same rule.
The reply is `{status, severity, detail, timedOut, eventSeq}`; on a timeout
`timedOut` is `true` and the status fields are the last observed values.
When the match has severity `done` or `gone` and the child reported a final
message, the reply also carries `lastAssistantMessage` (the child's last
assistant message, cut to 8 KiB of UTF-8) and `truncated` (`true` if it was
cut); both are absent otherwise, on a timeout, and for CLIs whose hooks report
no message (agy). The value is cleared when a new turn begins, so it never
describes an earlier turn. It works the same for a child on another host.
A `rate_limited` status (severity `waiting`, not `failed`) means the child is
alive and hit its provider's usage limit. The reply then carries
`rateLimitResetAt` (ISO 8601 or `null`), `detail` names the reset
(`rate_limit, resets 14:05Z`), and `autoResume` is `"scheduled"` (a continue
prompt is queued), `"off"` (the `autoResumeAfterRateLimit` setting is off) or
`"exhausted"` (the attempt limit is reached). `autoResume` is absent when the
setting is on but nothing is queued (no stated reset, a task session, a child
on another host): resume the child yourself. `rate_limited` is shown while the
error latch is live; check `rateLimitResetAt` with `list_child_sessions`. Once
the latch is cleared (after 30 min) the status reads `finished`
or `idle`, without these fields.
`afterSeq` is the stale-latch guard: a match only counts once the session has
emitted an event with `seq` different from `afterSeq`, i.e. a newer one — pass
a previous reply's `eventSeq` to mean "something newer than what I've seen". A
`gone` session always matches, and a cursor _ahead_ of the session's current
head is treated as stale (event seqs reset when the server restarts) and
ignored rather than wedging the wait. The check re-runs on every session event
and on a 1 s tick (`idle` and `needs_input` are time-based and emit no event).
The request stays in flight (counted against the per-connection
`MAX_INFLIGHT_OPS`) until it resolves, and a closed connection abandons it with
no reply. At most `MAX_WAITS_PER_CONNECTION` (4) waits may be pending per
connection (the next gets `429`). A session-scoped waiter must stay `active`
for the whole wait — if it is killed meanwhile the wait ends with `403`. Up to 2
consecutive failed status reads are retried on the next tick rather than
failing the wait. Its reliability tracks the hook coverage of the child's agent
CLI (`docs/agent-hooks.md`). Clients must raise their own request timeout above
`timeoutMs` — the `mullion` CLI and MCP client do.

**`sessions.wait_for_output`** blocks _server-side_ until a child prints some
text (issue #1625) — the output-content sibling of `sessions.wait`. Body:
`sessionId` (required; a child at session scope), `match` (required, max 256
chars), `regex` (default `false`: `match` is a literal substring), `timeoutMs`
(default 10 min, clamped to 1 h) and `afterOffset`. Matching runs over the last
16 KiB of the child's **ANSI-stripped** output. Reply: `{matched:true, text,
line, outputOffset}`, `{matched:false, timedOut:true, outputOffset}` or
`{matched:false, gone:true, outputOffset}` (the child exited; the buffer is
checked one last time first).

- **Only new output counts by default** — output printed before the wait
  starts is ignored. To also count output a prompt just provoked, pass the
  `outputOffset` that `sessions.prompt` returned as `afterOffset`: output
  produced since then (as much as the scrollback ring still holds) is checked
  first, so a fast reply is not missed. The offset is taken after the prompt was
  typed and submitted, so the typed echo is excluded — but a TUI may redraw the
  submitted prompt into its transcript. Also pass the `afterSeq` that
  `sessions.prompt` returned (#3159): for a CLI that emits hook events (Claude
  Code) the window then starts at the PTY offset where the child's first
  `turn_start`/`progress` hook after that seq fired (never earlier than
  `afterOffset`), so a marker the prompt itself contains cannot match its
  redrawn echo. With no hook yet, or a CLI without hooks, `afterOffset` applies
  unchanged and the marker must not be text the prompt contains. An `afterOffset` from before a
  server restart is ahead of the counter and simply contributes nothing.
- **Regex is opt-in and guarded**: Node regexes have no timeout, so with
  `regex: true` the pattern must be <= 256 chars, contain no backreferences or
  lookarounds, and have star height <= 1 (`safe-regex2`); anything else is a
  `400`. Flags are fixed (`m`). A worker-isolated, unrestricted regex is
  tracked in #1653.
- Same per-connection wait cap (`429`), abort-on-socket-close and
  caller-must-stay-active rules as `sessions.wait`. A child on another host
  (issue #1951) is waited on **on that host**: the primary asks the agent for
  one bounded wait at a time (at most 60 s each, resuming from the previous
  chunk's `outputOffset`) until your `timeoutMs`, so no agent holds a PTY
  subscription open on a primary that has gone away. A match split across the
  exact boundary between two chunks can be missed. An agent build too old to
  have the route answers `501` ("upgrade it"); an unreachable host `502`.

**`sessions.prompt`** types a prompt into a _running_ child agent and
submits it as a new turn — the follow-up primitive after `sessions.spawn_child`
(whose first-turn `seedPrompt` only works at launch). Body: `sessionId` (a
child at session scope), `text` (required, max 32 KB), `submit` (default
`true`; `false` pastes without pressing Enter), `wait` (`true`, or
`{until?, timeoutMs?}` with the same meaning as `sessions.wait`; requires
`submit`). Reply: `{delivered, submitted, outputOffset}` (`outputOffset` is the output watermark captured just before typing — feed it to `sessions.wait_for_output`'s `afterOffset`) plus, with `wait`, a `wait` object
(the `sessions.wait` result, or `{error, status}` if the wait itself failed —
the prompt _was_ delivered either way).

- **Delivery is per-agent and opt-in.** The input is framed by the matched
  hook adapter's `submitPrompt`: a bracketed paste when the app has enabled it
  (DECSET 2004, tracked by the terminal-mode tracker), then Enter after a
  150 ms gap. Without bracketed paste the text is collapsed to one line, since
  a bare newline would submit mid-prompt — note the tracked mode is forgotten
  across a backend restart until the app re-asserts it, so a just-reattached
  session can get a multi-line prompt folded into one line (safe, but lossy).
  Enabled for **Claude Code, Codex and opencode**; agy, plain shells and
  unknown CLIs get `501`. It is covered by tests of the framing and the
  tracked-terminal-mode logic against a fake PTY, **not** yet against each live
  TUI — re-verify when an agent CLI changes its input handling.
- **The text is sanitized**: every control character except `\n` and `\t`
  (notably ESC and the C1 range, incl. the 8-bit CSI), plus bidi marks, is
  dropped, and U+0085/2028/2029 become newlines — so a prompt cannot end the
  paste early with `ESC[201~` and have the rest interpreted as keystrokes.
  Without bracketed paste, tabs become spaces (a raw Tab is a completion
  keypress). Text that sanitizes to nothing is `400`, never a bare Enter.
- **Refuses rather than guesses.** `409 agent_blocked` if the child is waiting
  on a permission / plan / question / review-gate dialog (typing would answer
  it — resolve that first); this is checked before typing **and again after the
  150 ms gap** (if a dialog appeared in between, the Enter is withheld and the
  reply says the text may still be in the child's input box). `409 agent_gone`
  if it has exited; `409 agent_busy` for a prompt with `wait` while the child is
  mid-turn (the in-flight turn's end would otherwise satisfy the wait before
  the prompted turn ran). Send without `wait` instead — the TUI queues the
  message — or let the child go quiet first with `sessions.wait` using
  `until: ["done","dormant"]` (the default `until` never matches `busy`, and a
  child with outstanding background tasks or subagents stays `busy` even after
  its turn ends); `501` unsupported
  agent; `503` if the bytes could not be delivered (write-backpressure cap, no
  live PTY); `413`/`400` for bad text/arguments; `429` if `wait` would exceed
  `MAX_WAITS_PER_CONNECTION`. A session with no live process on its host is
  `409 … not running`.
  A child that **survived a Mullion restart** (its scope is running, but nothing has attached since
  the restart) is re-adopted on demand first (#2271): `sessions.prompt`, `sessions.interrupt`, `sessions.wait`,
  `sessions.wait_for_output`, `sessions.get` and `sessions.children` all do it, so the child
  answers instead of reading as not running until a dashboard client attaches. Only a scope that is
  verifiably alive is adopted; a dead one is still `409 … not running` and is never respawned, and a
  scope whose liveness cannot be checked answers a retryable `503`. (The
  reattach re-probes the dtach socket itself, so a master that exits in the instant between the
  scope check and that probe can still be respawned by it. The terminal attach has no such
  window: it never launches a program.) The child is reattached at the pty size it last had, which is recorded in its state
  file; a session that predates that falls back to 80×24 until a client attaches. `sessions.kill` and
  `sessions.scrollback` need no adoption and do not trigger one. A child on another host is that
  host's business.
- **A child on another host (issue #1951)** is prompted **on that host**: the
  primary keeps the derived-status gate (`agent_blocked` / `agent_gone` →
  `409`), then proxies the delivery to the agent, which types it under the
  same per-session lock. **`wait` works** (issue #1962): the child's host
  returns its own event counter with the delivery (`afterSeq`) and reports it,
  with whether a prompted turn is in flight, on every status read, so the "has
  a new turn started" guard and the `agent_busy` refusal use the child's own
  state — not the primary's, which has no such session. Every status read a
  remote wait makes bypasses the 1.5 s live-status cache (a cached read from
  just before the prompt could still say the previous turn `finished`), and the
  wait is checked once per second rather than woken by events. An agent build
  that predates the counter reports none, and the wait then runs without the
  guard — the reply's `wait` then carries `guardDisabled: true`, so a caller
  that needs certainty can cross-check with `sessions.wait_for_output`. A host
  that is unreachable reads as `suspended`; one that answers with an error (its
  rate limit, a stale token) ends the wait with that error after three failed
  reads, instead of running to its timeout blaming a dead host. Other differences from a local child: the second, pre-Enter blocked
  check is skipped; and a timeout _after_ the body was typed leaves it sitting
  unsubmitted in the child's input box (the call is not idempotent — do not
  blindly retry it). An agent too old for the route answers `501`.
- **One prompt at a time per session.** Concurrent prompts to one child are
  serialized (body, gap, Enter each) so they can't interleave into one merged
  prompt plus a stray empty submit.
- **Not human input.** The write goes through `Session.writeAgentInput`, which
  shares the backpressure accounting but skips `write()`'s user-input
  bookkeeping, so a parent's prompt does **not** acknowledge the child's
  pending attention badge or notification. It does start a new turn
  (`Session.beginAgentTurn` clears the previous turn's `finished` latch, stale
  error and background-task snapshot), and `wait` is armed with the child's
  event seq from _after_ that — so the wait is satisfied only by the child's
  own subsequent events, never by Mullion's bookkeeping or the previous turn.

`sessions.create` is **full scope only** — deliberately: an agent inside a
session has no business spawning an unrelated session. `body.sessionId` is
required for `sessions.kill` (there's no implicit self).
Optional `body.cascade` (`"detach"` default, or `"kill"`) governs the target
session's own LIVE children, if any: `"detach"` lets them survive as
independent top-level sessions (the `sessions.parentSessionId` FK's own
`ON DELETE SET NULL` behavior), `"kill"` recurses one level to kill them too
(nesting is capped at one level, so this never recurses further).

**`sessions.interrupt`** cancels a _running_ child's **current turn** without killing
the session — what pressing Esc does in its terminal — so a parent that sees a child going the
wrong way keeps its context and redirects it with `sessions.prompt`. Body: `sessionId` (a child at
session scope; full scope may name any live agent session). Reply: `{interrupted: true}`. It does
not steer: no text is sent, and an Esc that lands on an idle child cancels nothing (but two within a
moment can read as a double-Esc to the TUI, which Claude Code uses for its rewind menu).

- **Opt-in per agent.** The bytes come from the matched hook adapter's `interruptSequence`:
  Esc (`0x1b`) for **Claude Code and Codex** only. opencode, agy, plain shells and unknown CLIs get
  `501`. The sequence is written raw, through the same path as `sessions.prompt`, so it never reads
  as the human acknowledging the child's attention. Both CLIs document Esc as their cancel key in the TUI, but neither's `--help` lists key bindings and the sequence is covered by tests against a fake PTY, **not** yet against each live TUI — re-verify when a CLI changes its input handling.
- **Refuses rather than guesses.** `409 agent_blocked` if the child is _reported_ on a permission / plan /
  question / review-gate dialog (from its hooks: a dialog no hook reported, such as a startup trust
  prompt, or one left unanswered past the stale-latch TTL, is not detected) — Esc would _answer_ it (deny or dismiss), so resolve that first;
  `409 agent_gone` if it has exited, `409 … not running` if it has no live process on its host; `403`/`404` for a session that is not the
  caller's child (the same authority as `sessions.prompt`); `503` if the bytes could not be written
  (backpressure). The check runs under the per-session prompt lock, so it cannot land between a
  prompt's pasted body and its Enter.
- **The turn is ended locally.** An interrupted turn fires no turn-end hook, so a prompted turn
  would otherwise count as in flight until a timeout and a `sessions.prompt` with `wait` would be
  refused as `agent_busy`. A successful interrupt clears that; the follow-up prompt + `wait` is then
  refused only if the child is still visibly busy (it may redraw for a moment after Esc), in which
  case retry. The agent-side route of a remote child does no dialog check of its own: the primary's
  check precedes the proxied call.
- **A child on another host** is interrupted **on that host** (`POST /internal/sessions/:id/interrupt`,
  under the `session-control` capability): the primary keeps the blocked/gone gate, then proxies.
  An agent build too old to have the route answers `501` ("update it").

**`sessions.spawn_child`** (Phase 5, issue #193 5.3b) is the narrow
exception to "`sessions.create` is full scope only" — it creates a REAL
child session (own PTY, own dtach socket) of a specific parent, and is
reachable at **session scope**: an agent inside a session may spawn a child
OF ITSELF (never of an unrelated session) by calling
`{"op":"sessions.spawn_child","body":{"command":"claude"}}` with no
`parentSessionId` at all — it defaults to, and can never be overridden away
from, the connection's own pinned session. Full scope must instead pass
`body.parentSessionId` explicitly (there's no pinned session to default to).
`body.projectId` is never read from the caller in either scope — it's
derived server-side from the resolved parent session's own project, via a
real `GET /api/sessions/:id`, never trusted from the request. The ONE way to put
the child in another project is `body.project` (issue #2110): a project id or an
exact project name, honoured only when the parent's project is a **coordinator**
(`projects.allowCrossProjectSpawn`, the "This project coordinates" checkbox in Edit
project; off by default) — otherwise `403` naming the setting. Two optional limits
narrow that (issues #2123, #2124): the coordinator may be limited to a **list of target
projects** (`projects.crossProjectTargets`, empty = every project), and the **target**
project may refuse coordinators (`projects.acceptsChildrenFrom`: `any`, the default;
`listed`, only the projects in `acceptsChildrenFromList`; or `none`). Both are set in Edit
project (a drop-down multi-select of projects, not free text) and checked in one place
(`validateParent`), so a direct `POST /api/sessions` is bound by them too. At session scope a
project that does not exist, one outside the coordinator's list and one that refuses
coordinators all get the **same** `403`, so a session cannot probe which projects and
names exist; full scope (the operator) keeps `404` for an unknown project. A name shared by
several usable projects is `409` listing the ids, a blank or
non-string/number value `400`. The rule is checked when a child is created: narrowing a
coordinator's list or a target's consent later does not stop children that already exist
(they stay the parent's children, and `children`/`wait`/`prompt`/`kill` keep working). A value made only of digits is always read as an id, so a project
named "2024" can be addressed by its id only. A session whose project is NOT a coordinator gets
the same `403` for any other project, existing or not (decided before any lookup, so it cannot
be used to probe which projects exist). Naming the parent's own project **by its numeric id** needs no permission (a session that is not a coordinator is refused for any other value, its own project's _name_ included: it never needs to name its own project anyway).
The resolved id is what is forwarded as `projectId`, and `cwd`, `isolate` and
`targetHostId`/`targetPlatform` are then evaluated against that **target** project.
The `projects.spawn_targets` op (session or full scope; full scope names the session in
`body.parentSessionId`) lists `{id, name, hostId}` of every other project the coordinator may reach (its target list
and each target's consent applied) and is `403` for a session that is not a coordinator. `sessions.show_html` (full or session scope) takes `{title, html}` and stores it as a new item for **the calling session** on the primary (`<sessionsDir>/<id>.show-html/`, also for a remote-host session, whose connection the relay pins to its primary-side id). At session scope a body `sessionId` naming another session is a `403`; at full scope (an auth-disabled primary) the id is required, and the CLI and MCP client send `MULLION_SESSION_ID` when the first try is refused for lacking one; `html` over 512 KiB of UTF-8 is a `413`; the latest 10 items per session are kept and they are removed when the session is killed. It replies `{sessionId, id, title, createdAt, bytes}`. The dashboard reads them from `GET /api/html-items` (one summary row per session), `GET /api/sessions/:id/html-items` and `GET /api/sessions/:id/html-items/:itemId`: always JSON, with `html` as a string field, never served as a document. A pane renders one in `<iframe sandbox="" srcDoc>`, so the page is static HTML, CSS and inline SVG only: no script, no same-origin access, no top-level navigation, no forms, and a meta Content-Security-Policy that blocks every external resource (only inline styles and `data:` images and fonts load). `models.list` (session or full scope, optional `body.agent` of `claude`, `codex`, `opencode`, `agy`, `mcode` or `grok`) returns `{host: "primary", agents: [{agent, models, tiers, smallModels?, source: "cli"|"static", error?}]}`. The lists describe the **primary** host's CLIs, not a remote agent host. Claude's list is static (`source: "static"`); the others reuse the Settings catalogs. A CLI that is not installed, or whose catalog throws, sets `error` on that row and the call still succeeds. `mullion models` and the MCP tool `list_spawn_models` are the same op. `body.open` (`"right"` | `"below"`, issue #1624) is stored as the child row's advisory `openHint`: the frontend opens the child's panel beside its parent's (on the phone and in the folded halves, which show one pane, as a background tab in the parent's pane instead; even with the auto-open-child-panels setting off) the first time it sees the child; the backend never touches `workspaces.layout`. The rest of
`body` (`command` required; optional `name`/`cwd`/`kind`/`skipPermissions`/
`env`/`seedPrompt`/`model`/`smallModel`/`targetHostId`/`targetPlatform`/`isolate`/`part`) maps onto `POST /api/sessions`; `part` (issue #4621) is the part of a feature build the child is given, and the three before it (issue #1951) run the child on a chosen host id or platform and, with `isolate`, in a server-chosen worktree on that host — `POST /api/sessions` answers 409 when no eligible host matches and 400 for `isolate` with `cwd`/`worktree` or both targets, and all three are forwarded at session scope;
`worktree`/`worktreeRefresh` are stripped even if present, since a child
spawn's cwd-containment check (below) assumes no worktree was requested.
`seedPrompt` is deliberately NOT in the session-scope strip list below — it
grants no extra privilege, only text for the child's first turn, which a
session-scoped caller already fully controls via `command` itself. `model`/
`smallModel` are likewise forwarded unstripped at either scope — inheriting
the parent's own model/smallModel when omitted is opencode-only (see
[`docs/cli.md`](cli.md#session)'s own caveat that the CLI has no flag for
either today; only the MCP `spawn_child_session` tool or a raw socket
client can set them). With `part` none of that applies to `model`: the child
starts on the model the stored plan names, and a `model` or a model flag in
`command` is refused. **`kind` and `env` are additionally stripped for a
SESSION-scoped caller** (`kind`: independent review, PR #426; `env`: issue
#822): both are privilege-adjacent — `kind:"dock"` hides the child from the
normal per-project session list, and `env` lets the caller inject arbitrary
child-process environment — and a session-scoped connection's hook token is
inherited by every subprocess an agent spawns, so letting it set either
would let an already-compromised or merely misbehaving subprocess grant
itself a less visible or differently-configured session than its own. Full
scope keeps both, matching `sessions.create`'s own behavior for that scope.

**`quotaWarning` (issue #4202).** A successful spawn's `result` may carry
`{agent, liveChildrenOnAgent, windows: [{windowType, pctUsed, resetAt}], message}`; see
[`docs/sessions.md`](sessions.md#fan-out-quota-warning). A `requestId` replay returns the first
answer's field, or none; it is not recomputed.

**`requestId` makes a spawn safe to retry (issue #3976).** `sessions.spawn_child` takes an
optional `body.requestId` (a string of 1-128 characters, else `400`; it is never forwarded to
`POST /api/sessions`). The same (parent, `requestId`) within 10 minutes returns the first
child's reply with `reused: true` in its `result` and creates nothing; a retry that arrives while
the first create is still running awaits it. A failed create is not remembered, so its retry
creates normally. If the first create ended `outcome-unknown` (a `503`), the retry returns that
same `503` with `reused: true` and the kept session's `sessionId` (also named in `error`), not a
new child. Reusing the id with a different `command` or `seedPrompt` is a `409`. The ledger is
in memory: it is lost on a server restart.

**`skipPermissions` IS forwarded at session scope (issue #1733), but it can
only ever NARROW.** The parent's own posture is the ceiling: leave the field
out and the child inherits the parent's value exactly; pass `true` and the
child gets it only if the parent already runs with permissions skipped; pass
`false` and the child is narrowed to prompts-on. A session-scoped caller can
therefore never grant itself — or a child — MORE permission than its own
session has, which is what made stripping it necessary in the first place
(PR #426). The cap is applied server-side in the `sessions.spawn_child`
handler, where the connection's scope and the parent's row are both in hand.
Server-side validation (not just this op's own scope check) additionally
enforces: the parent must be in the target project — or the parent's project
must be a coordinator (#2110; checked here too, so a direct full-scope
`POST /api/sessions` with `parentSessionId` is bound by the same rule) — the parent must not itself
be a child (one level of nesting only), `cwd` must resolve inside the
project directory **or be a directory that's itself a registered git
worktree of the project's own repository** (`isSiblingWorktreeCwd`, issue
#1332 — membership is decided by `git worktree list` run against the
project's own cwd, never a caller-supplied path; a subdirectory _of_ a
sibling worktree still isn't allowed, and this exception only applies on a
local host — a remote-hosted project's child spawn keeps the strict
project-directory-only rule, since `isSiblingWorktreeCwd` shells out
locally), and a hard cap on that parent's LIVE children
(`settings.sessions.maxChildSessionsPerParent`, default 5, checked and the
new row inserted inside one transaction so concurrent spawns can't both
slip past the same check) — each violation is a clean 4xx (`400` for the
first three, `429` for the cap), never a `500`. A child its parent detached
itself (`sessions.detach_child`) still takes its place under the cap and may
have no children; one a human detached does not count. The cap bounds the worst
case (every child staying busy at once) but not a sustained low-rate abuse
pattern (spawn to the cap, wait for a child to exit, spawn again) — a rate
limiter would be the real fix for that, tracked as a follow-up. Every spawn
is logged (`app.log.info`) regardless of scope.

A session-scoped connection invoking an op outside its allowed scopes, or
naming a session id it isn't pinned to, gets
`{"ok":false,"status":403,"error":"..."}`. An unrecognized `op` gets a `404`.

### `sessions.transcript`

What the session said, as plain text, read from the agent CLI's own transcript
file (Claude Code's JSONL, Codex's rollout) rather than the terminal, whose
bytes are a full-screen TUI's repaints (`sessions.scrollback`). Body:
`{ sessionId?, afterSeq?, limit?, tools? }`. `afterSeq` is the opaque cursor a
previous page returned as `nextSeq` (default `0`, from the start); `limit` is
1-500 (default 50); `tools: true` keeps tool calls and results in full instead of
a one-line summary. Result:

```json
{
  "entries": [
    { "seq": 2000, "role": "user", "text": "run the tests", "ts": "2026-10-29T10:00:00Z" }
  ],
  "nextSeq": 9999,
  "more": false,
  "file": "3f9a1c2e"
}
```

`role` is `user`, `assistant` or `tool`. Entries come in transcript order; `seq`
increases, and one line of the file can yield several entries (so seqs are not
consecutive). `more: true` means the page ended on a cap (`limit`, or 256 KiB of
text) and `afterSeq: nextSeq` reads the rest; with `more: false`, `nextSeq` is
the cursor to poll from. An entry longer than 16 KiB is cut and carries
`truncated: true`. A subagent's own messages and the harness's injected context
are left out. `file` identifies the transcript file that was read: a cursor is a
line number in one file, so when `file` changes (the agent resumed or compacted
into a new transcript) read again from `afterSeq: 0`. A last line still being
written, with no newline yet, is not returned until it is complete.

The REST route, `GET /api/sessions/:id/transcript`, also reads from the end of
the file (the socket op, the CLI and the MCP tool do not take these):
`?tail=1` answers the last `limit` entries, still in file order, and
`&beforeSeq=<seq>` the last `limit` entries before that cursor, so passing a
page's first `seq` pages backwards. The answer adds `older: true` when earlier
entries exist. The same caps apply, and a page cut by the byte cap keeps its
newest entries. `more` is `true` only for a `beforeSeq` read, and `nextSeq` is
then the last entry's `seq`. `tail=1` together with `afterSeq` is a `400`. An
agent host too old to know `tail` would answer from the start, so the route
reports that as `501` instead.

The reader runs on the host that runs the session; the hook-reported path is
untrusted, so it is opened only when it resolves to a regular file inside the
session's own project directory under the CLI's config directory (Claude Code
files a conversation by the directory it was launched in; Codex under its
sessions directory). Errors: `404` the session is not running or the file
is unreadable, `409` the session has not reported its transcript yet (it arrives
with the agent's first hook; a primary restart relearns it on the next hook),
`501` the agent CLI has no readable transcript (`not-supported`: opencode, agy
and plain shells), or a Claude session whose working directory path is over 200 characters
(Claude hashes that project directory's name in a way Mullion cannot reproduce, so it is not read
rather than guessed). Over the control relay it is an ordinary request/response op.

### `sessions.message` (issue #2270)

Hands a note to an already-running **top-level** session in **another project** (session scope
only; a full-scope client uses `sessions.prompt`). Body: `{ sessionId, text, ttlSeconds?, wait? }`.

Who may send: the caller's project is a **coordinator** (`allowCrossProjectSpawn`) that reaches the
target's project (its `crossProjectTargets` list, if any), **and** the target's project has opted in
(`acceptsMessagesFrom`: `none`, the default; `listed`, only the projects in `acceptsMessagesFromList`;
or `any`, set in Edit project). The target must be active, have no parent, and not be the caller.
Every other case — a session that does not exist, a child, the caller's own project, a project that
has not opted in — is the **same `403`** with the same message, decided from rows alone, so a sender
cannot probe which sessions and projects exist. Wrong-shaped bodies are `400` (`text` over 8 KiB is
`413`, `ttlSeconds` must be 1 to 3600). A sender may send 10 messages per minute (`429`), and at most
8 may wait for one target (`429`).

The text is **queued, not typed**. The primary tries about every two seconds and types it into the
target once the target is idle: not on a permission/plan/question dialog (typing would answer it),
not mid-turn, and its agent supports prompts. It is typed as

```
Message from session <id> (project "<name>"):
<text>
```

through the same framing `sessions.prompt` uses, so the target agent knows who is speaking. It carries
no flags: it cannot raise the target's permissions. The sender and the consent are checked again at
delivery time; a message whose consent was revoked, or whose sender has exited, is refused. If the
target does not become idle within `ttlSeconds` (default 600) the message **expires**.

Reply: `202 { messageId, status: "queued", targetSessionId, createdAt, expiresAt }`; with
`wait: true` the reply is held (counting against the per-connection wait limit) until it is `200`
with `status` `delivered`, `refused` (with `reason`) or `expired`. **`sessions.message_status`**
`{ messageId }` returns the same object later; only the sender can read it, and an unknown id,
someone else's, and a message the primary has forgotten are all `404`. The queue is **durable**
(the `session_messages` table): a queued message survives a primary restart or redeploy and is
delivered afterwards, still subject to its `expiresAt` and the same delivery-time checks. A message
that was already being typed when the primary died (`delivering`) is **refused** with a reason after
the restart and never typed a second time. Finished messages are forgotten an hour later (at most
500 are kept). The queue also carries `human` and `system` messages, a `notBefore` time, `cancelled`
status and per-source caps (8 waiting per target per source; 7 days maximum TTL for them, 60 minutes
for agents); `sessions.message` is the only producer a socket can reach; the PR watch notifier (`docs/github-integration.md`) is the second, and uses `system`, `notBefore` and `cancelled` internally; the REST routes under `/api/sessions/:id/queued-prompts` (`docs/sessions.md`) are the third, producing `human` messages. Each message is audited: a `sessions.message` log line, and `message_sent` /
`message_received` events on the two sessions' event history (for sessions this primary hosts).
Works the same from a session on an agent host, through the control relay, and to a target on one.

## PTY I/O streams (`sessions.attach`/`input`/`resize`/`detach`)

One connection can multiplex several concurrent PTY streams — `id` (the
same request-correlation number every op uses) is the stream key. A client
opens a stream with `sessions.attach`, then reuses that stream's `id` for
every `sessions.input`/`sessions.resize`/`sessions.detach` addressing it:

```jsonc
{ "id": 9, "op": "sessions.attach", "body": { "sessionId": 42, "cols": 120, "rows": 40 } }
{ "id": 9, "type": "data", "b64": "G1s…" }              // server→client, scrollback replay, then live output
{ "id": 9, "op": "sessions.input", "body": { "b64": "bHM=" } }   // client→server keystrokes
{ "id": 9, "op": "sessions.resize", "body": { "cols": 100, "rows": 30 } }
{ "id": 9, "type": "exited" }                            // server→client, the program exited
{ "id": 9, "op": "sessions.detach" }
{ "id": 9, "ok": true, "status": 200 }
```

- **`sessions.attach`** — `body.sessionId` follows the same rules as
  `sessions.get`/`scrollback`/`rename` (omit at session scope to attach to
  the connection's own pinned session; a full-scope connection must supply
  it). `body.cols`/`body.rows` default to `80`/`24` when omitted, matching
  `/ws/terminal`'s own query-param defaults. A killed, exited, or unknown
  session id gets an error reply (`{"ok":false,"status":...}`); attaching
  twice on the same `id` without an intervening `detach` gets a `400`.

  **There is no separate success acknowledgment.** The scrollback replay —
  an unsolicited `{id,type:"data",b64}` frame — is written synchronously as
  part of handling the attach, before any ack could be sent, and it's
  unconditional (the synthesized alt-screen preamble is never actually
  empty, even for a session with no real output yet). That first data frame
  on the stream's `id` **is** the success signal. Only a failed attach gets
  a `reply()` on this `id`.

  Attaching never launches a program. A session this server has not tracked
  since a restart is checked first, so its first frame arrives a moment later.
  If its program has ended, the stream gets `{id,type:"exited"}` and then
  `{id,type:"closed"}` with no data frame; if that cannot be verified yet,
  only `closed` (attach again). A session that is still launching gets a `409`
  reply.

- **`sessions.input`** — `body.b64` (required) is base64-decoded and written
  to the PTY as raw keystrokes, exactly like a WS binary frame. Silent on
  success (acking every keystroke would flood an interactive session); an
  unknown/closed stream `id` or a missing `b64` still gets an error reply.
- **`sessions.resize`** — `body.cols`/`body.rows` (both required numbers).
  Silent on success, same posture as `sessions.input`.
- **`sessions.detach`** — ends this one stream only; the underlying
  connection and any other stream multiplexed on it are untouched, and the
  session itself is **not** killed (matching `/ws/terminal`'s own "socket
  close ≠ session death" behavior — use `sessions.kill` for that). Unlike
  `input`/`resize`, this one does reply `{"ok":true,"status":200}` on
  success, since there's no follow-up data frame to imply it. Closing the
  whole connection (dropping it without an explicit `detach` first) closes
  every stream still open on it.

**A stream can also end without an explicit `sessions.detach`** — most
notably, a multi-host session's attach is proxied to the owning agent host
(`proxyToRemoteAttach`), and that upstream connection can itself fail
(agent restart, network error) at any point after the attach succeeded, with
no request/response op involved. When that happens, the server writes an
unsolicited `{"id":<stream id>,"type":"closed"}` frame — the same signal a
client should treat as "this stream is gone, `sessions.attach` again (or
give up)". This frame is never sent for a `sessions.detach`-initiated close
(that op's own `{"ok":true}"` reply already says so) or when the whole
connection is dropping (there's no one left to write to).

Both request/response ops (`sessions.get`, etc.) and these streaming ops
dispatch through the same `resolveTargetSessionId()` authorization used
everywhere else on this socket — a session-scoped connection can never
`attach` to, or otherwise address, a session other than the one it's pinned
to.

**Reusing an in-flight stream `id` for an unrelated request/response op is
protocol misuse, not a supported pattern.** E.g. sending
`{"id":5,"op":"sessions.get"}` while stream `id=5` is still open from an
earlier `sessions.attach` produces a reply indistinguishable on the wire
from that stream's own data frames (both lack any envelope beyond
`type` vs. `ok`) — a well-behaved client picks a request `id` for each
concurrent op the same way it already must for concurrent request/response
calls, and never overloads a currently-open stream's `id` for anything
other than that stream's own `input`/`resize`/`detach`.

**Backpressure (`bufferedAmount`) is tracked per stream, not per connection.**
One underlying socket can multiplex several `sessions.attach` streams at
once, and a naive `net.Socket.writableLength` reading reflects the whole
connection's outstanding writes — under that, one chatty session's output
would throttle an unrelated session multiplexed on the same connection. Each
stream instead tracks its own queued-but-not-yet-flushed byte count (updated
from the underlying write's own completion callback), so `bufferedAmount` is
a real signal for that one stream alone, matching the isolation a client
would get from one WebSocket per session.

## Microphone stream (`sessions.microphone`)

The microphone of a browser showing a session, for the recorder that session's CLI
starts (`src/hooks/mic-bin/`, setting `terminal.voice.hostMicrophone`).

```jsonc
{ "id": 3, "op": "sessions.microphone" }
{ "id": 3, "ok": true, "status": 200 }
{ "id": 3, "type": "data", "b64": "AAD/fw…" }  // server→client, 16 kHz, 16 bit, mono
{ "id": 3, "type": "closed" }                   // the browser stopped, or sent nothing for 10 s
```

- Own session only: a session-scoped connection may omit `body.sessionId`.
  Full scope gets `403`, except on a host with auth disabled, where every
  connection is full scope and `sessionId` is required.
- With no terminal pane open on the session, the reply is `409`. Otherwise the
  pane that sent input last is told a microphone is `wanted`, and only its audio is
  taken.
- There is no stop op: close the connection. The pane is then told `idle`.
- A reader with more than two seconds unsent loses the new audio. Nothing is
  stored or logged.

The browser side is JSON text frames on the session's `/ws/terminal` socket
(`src/shared/ws-protocol.ts`), handled on the primary and never forwarded to an
agent host: `{"type":"microphone-audio","b64":"…"}` and
`{"type":"microphone-stop"}` from the browser,
`{"type":"microphone","state":"idle"|"wanted"}` back.

## Notification events stream (`events.subscribe`/`seen`/`unsubscribe`)

The socket counterpart to `/ws/events` (issue #166): one multiplexed stream
per `events.subscribe`, replaying every already-buffered
[`NotificationEvent`](../src/services/pty-manager.ts) on connect and then
pushing new ones live, exactly like the WS route.

```jsonc
{ "id": 11, "op": "events.subscribe" }
{ "id": 11, "seq": 3, "sessionId": 42, "kind": "attention", "ts": 172..., "payload": { /* ... */ } }
{ "id": 11, "ok": true, "status": 200 }
{ "id": 11, "seq": 4, "sessionId": 42, "kind": "title_change", "ts": 172..., "payload": { "title": "done" } }
{ "id": 11, "op": "events.seen", "body": { "sessionId": 42, "seq": 4 } }
{ "id": 11, "op": "events.unsubscribe" }
{ "id": 11, "ok": true, "status": 200 }
```

- **`events.subscribe`** takes an optional `body` (`includeChildren`, session
  scope only — see below). **Unlike `sessions.attach`, this
  DOES send an explicit `{"ok":true,"status":200}` ack** — a
  `sessions.attach` success is implied by its scrollback replay frame, which
  is unconditionally non-empty; an events replay batch can genuinely be
  empty (an idle system with nothing buffered yet), so there's no data frame
  guaranteed to arrive that could serve as an implicit signal instead. The
  ack is sent AFTER attaching, which flushes any already-buffered replay
  events first — so a client can rely on: everything received on this `id`
  before the ack is replay, everything after is live. Subscribing twice on
  the same `id` without an intervening `unsubscribe` gets a `400`, same as
  `sessions.attach`.
- **Event frames carry no `type` field** — unlike every other unsolicited
  frame on this socket (`{"type":"data"}`, `{"type":"exited"}`,
  `{"type":"closed"}`), an event frame is the `NotificationEvent` object
  itself with `id` merged in: `{id, seq, sessionId, kind, ts, payload}`.
  `kind` is that object's own discriminator (`"attention"`,
  `"title_change"`, etc.) and is **not** renamed to `type` — do not
  normalize this; a client recognizes an event frame by the presence of
  `seq`/`kind` rather than a generic `type` tag.
- **`events.seen`** — `body.sessionId`/`body.seq` (both required, finite
  numbers) forwards a read-cursor update for one session, exactly the
  `{"type":"seen",...}` message a real `/ws/events` browser connection
  already sends over the same channel. Silent on success (acking every
  cursor update would be as much of a reply flood as acking every
  `sessions.input` keystroke); errors still reply.
- **`events.unsubscribe`** — ends this one stream; replies
  `{"ok":true,"status":200}` on success (no follow-up frame implies it, so
  unlike `sessions.input`/`resize` an explicit ack is needed here too).

**Session scope is filtered, full scope is the full aggregate.** A
session-scoped connection's `events.subscribe` only ever replays/streams
events belonging to its own pinned session, and an `events.seen` naming a
different session is silently ignored — the same isolation
`resolveTargetSessionId` gives the request/response ops. Pass
`body.includeChildren: true` to also receive the events of the caller's own
children (replayed and live, including children spawned after the subscribe —
each id is looked up when one of its events arrives; a child that is detached
meanwhile drops out). This only widens
what is _received_: an `events.seen` naming a child is still ignored, so a
parent can't advance its child's read cursor. The caller's row must be active
when subscribing (else 403); unlike `events.query`, the stream is not
re-checked afterwards and lasts until the socket closes. Siblings and
unrelated sessions are never delivered. A full-scope `events.subscribe` gets the complete,
unfiltered aggregate across every session, local and remote-hosted alike
(the same multi-host relay `/ws/events` itself uses) — there is currently no
way for a full-scope connection to filter down to one session's events via
this op; use `sessions.get`'s own polling shape, or a session-scoped
connection, for that.

**The raw `/ws/events` WS route's own `cursors`/`seen` frames (issue
#1427, multi-host as of #1459).** Before any replay, a real `/ws/events`
browser connection (and the control socket's own full-scope
`events.subscribe`, via the same `attachAggregatedEventsSocket`) receives
`{"type":"cursors","bootId":"...","cursors":{"<sessionId>":{"seen":N,"head":M},...}}`
— this process's own locally-tracked sessions' read cursors, so a client can
reconcile its own possibly-stale local cursor against the server's. A
subsequent `{"type":"seen","sessionId":N,"seq":M}` is a live cross-client
broadcast: another connection just advanced that session's read cursor.
Multi-host deployments get one additional `cursors`/`seen` frame per
enrolled remote host, each tagged with that host's own `hostId` field (e.g.
`{"type":"cursors","hostId":"remote-a","bootId":"...","cursors":{...}}`) —
absent (`undefined`) on the primary's own local frame, meaning "local". A
client must track each `hostId` (or the absence of one) as an independent
boot generation, not a single shared one, since a local restart and a
remote host's own restart are unrelated events. This is opt-in on the wire:
the primary's `relayRemoteEventsHost` opens each remote agent's
`/internal/ws/events?cursors=1` with the flag set, and the agent only sends
its own `cursors`/joins its own "seen" broadcast when it sees that flag —
an older agent, or an older primary that never sets it, behaves exactly as
it did before issue #1459 (no `cursors`/`seen` frames for that host at
all). The primary also filters every remote `cursors`/`seen` entry down to
sessions that host's `sessions` DB row actually resolves to (the same
numeric-session-id collision hazard plain events already guard against) —
an entry for a session that doesn't belong to the reporting host is
silently dropped, never forwarded.

## Browser automation ops (`browser.action`/`find`/`bindings`)

See [browser-automation.md](browser-automation.md) for the full action set
and REST equivalents; this section covers only the socket transport.

Request/response, not streams — a single `browser.action` call already
returns a full snapshot/console/errors envelope in one shot (same as
`POST /api/sessions/:id/browser` itself), so there's nothing here that needs
multiplexing the way PTY output or the events feed does.

```jsonc
{ "id": 20, "op": "browser.action", "body": { "sessionId": 42, "action": "navigate", "url": "https://example.com" } }
{ "id": 20, "ok": true, "status": 200, "result": { "ok": true, "url": "https://example.com", "title": "Example", "snapshot": { /* ... */ }, "console": [], "errors": [] } }

{ "id": 21, "op": "browser.find", "body": { "sessionId": 42, "by": "text", "value": "Sign in" } }
{ "id": 21, "ok": true, "status": 200, "result": { "ok": true, "matchCount": 1, "elements": [ /* ... */ ] } }

{ "id": 22, "op": "browser.bindings", "body": { "sessionId": 42 } }
{ "id": 22, "ok": true, "status": 200, "result": [ /* browser pane bindings */ ] }

{ "id": 23, "op": "browser.unbind", "body": { "sessionId": 42 } }
{ "id": 23, "ok": true, "status": 200, "result": { "ok": true, "unbound": 1 } }
```

- **`browser.action`** — `body` is `AgentAction`
  (`src/routes/browser-automation.ts`) plus `body.sessionId` targeting the
  session, following the exact same rules as `sessions.get`/`scrollback`/
  `rename`/`attach` (omit at session scope to default to the connection's
  own pinned session; a full-scope connection must supply it explicitly).
  `sessionId` is stripped before forwarding — the REST route's own schema
  has no such field, only the action body it already expects. Every one of
  the REST route's 19 actions (`navigate`, `snapshot`, `click`, `fill`,
  `eval`, `screenshot`, `press`, `type`, `select`, `check`, `uncheck`,
  `wait`, `dialog`, `hover`, `scroll`, `get`, `console`, `errors`,
  `download`) works unchanged — this op is a pure transport, not a
  reimplementation. `body` may also include `frame` (issue #382) — a CSS
  selector scoping the action to an iframe's own document; see
  `docs/browser-automation.md`. `download` (issue #381) returns a `path`
  naming a file on whichever host actually ran the browser — meaningless to
  a caller connected to a different host's socket; use `contents` (base64)
  instead when the connection isn't necessarily local to that host.
- **`browser.find`** — same target-id rules; `body`'s remaining fields
  (`by`/`value`/`name`/`limit`/`frame`) are `FindElementsBody` verbatim.
- **`browser.bindings`** — read-only inspect of which browser pane(s) a
  session is bound to; no body fields beyond `sessionId`. Unlike
  `action`/`find`, its REST route (`GET /api/sessions/:id/browser`) is a
  plain local DB read — no `BROWSER_ENABLED` gate and no multi-host
  proxying, since a session's browser-pane bindings are recorded
  independently of whether a Playwright instance is actually running.
- **`browser.unbind`** — drops the session's browser binding (closing the
  target's browser when no other session uses it) so its next browser call
  resolves the session's current host and checkout; the way out of a
  `binding_unavailable` refusal. Same target-id rules as `browser.bindings`.

Errors (an unknown/killed session, an invalid action, or — for
`action`/`find` specifically — `BROWSER_ENABLED` off) come back shaped
exactly like every other op's error reply —
`{"ok":false,"status":...,"error":...}` — since these dispatch through the
same `injectAndShape()` every other session-targeted op uses.

**`eval` is arbitrary in-page JavaScript execution** — the control socket
adds no restriction beyond what `POST /api/sessions/:id/browser` itself
already allows an authenticated caller to do; see that route's own doc
comment for the trust-boundary reasoning (same tier as shell access through
a terminal session, scoped to whatever the browser can reach).

## Device automation ops (`device.*`)

See [device-panel.md](device-panel.md) for the full design; this section
covers only the socket transport, and — the one thing that makes this family
different from every other op above — its **three-tier scope story**.

```jsonc
{ "id": 30, "op": "device.list" }
{ "id": 30, "ok": true, "status": 200, "result": [ /* ... */ ] }

{ "id": 31, "op": "device.create", "body": { "avdName": "pixel_7", "name": "Pixel 7" } }
{ "id": 31, "ok": true, "status": 201, "result": { "id": 3, "avdName": "pixel_7", /* ... */ } }

{ "id": 32, "op": "device.action", "body": { "deviceId": 3, "action": "screenshot" } }
{ "id": 32, "ok": true, "status": 200, "result": { "screenshot": "<base64>", "mimeType": "image/png", "width": 1344, "height": 2992, "nativeWidth": 1344, "nativeHeight": 2992 } }
// optional "maxWidth": N downscales to a JPEG at most N px wide ("mimeType": "image/jpeg");
// omitted or 0 = native PNG. MCP use_device defaults it to 720 and returns an image block.
// The result can include a "note" string explaining FLAG_SECURE capture handling.

{ "id": 33, "op": "device.pair", "body": { "pairingAddress": "192.168.1.5:41235", "pairingCode": "123456" } }
{ "id": 33, "ok": true, "status": 200, "result": { "ok": true } }

{ "id": 34, "op": "device.terminate", "body": { "deviceId": 3 } }
{ "id": 34, "ok": true, "status": 204, "result": "" }

{ "id": 35, "op": "device.start", "body": { "deviceId": 3 } }
{ "id": 35, "ok": true, "status": 200, "result": { "id": 3, "status": "active", /* ... */ } }

{ "id": 36, "op": "device.delete", "body": { "deviceId": 3 } }
{ "id": 36, "ok": true, "status": 204, "result": "" }
```

- **`device.list`** / **`device.get`** — `body.deviceId` required for `get`
  (a device has no "belongs to this session" relationship the way a browser
  pane's project does, so unlike `sessions.get`/`browser.action` there is no
  "omit it, default to my own" — `deviceId` is always explicit, at either
  scope).
- **`device.action`** — `body.deviceId` plus the same `action` union
  `POST /api/devices/:id/action` accepts (`screenshot`/`tap`/`swipe`/`text`/
  `key`/`logcat`/`clipboard`/`openurl`); `deviceId` is stripped before forwarding, the
  rest is the action body verbatim. `clipboard` additionally carries
  `{op: "get"}` (returns `{text: string | null}` from a last-known cache,
  never a live device round-trip) or `{op: "set", text, paste?}` (writes via
  the scrcpy control channel) — see
  [`device-panel.md`](device-panel.md#1-mullion-device-cli) for the full
  reasoning.
- **`device.create`** — `body` is either `{avdName, projectId?, name?}`
  (emulator) or `{kind: "physical", address, projectId?, name?}` (physical).
  Reachable at **session scope for an emulator**, but a `kind: "physical"`
  body is rejected with a 403 at **session** scope — see the scope table
  below.
- **`device.start`** — `body.deviceId`; flips a stopped row back to `active`
  and makes sure something is actually running behind it (spawn/reconnect/
  reattach, all inside `getOrCreate`). Returns the refreshed row. A 404 for a
  deleted row, a 400 when devices are disabled, a 409 when another **active**
  physical row already owns this device's adb address (the same
  one-active-row-per-address guard REST applies, issue #1350). Start re-reads
  the row after `getOrCreate()` resolves, so a `DELETE` or `device.terminate`
  landing during that await wins and the scope it just made is torn back down
  with it: 404 for the deleted row, 409 ("device was stopped while starting")
  for the stopped one.
- **`device.terminate`** — `body.deviceId`; stops the device but **keeps its
  row**, which flips to `killed` (rendered as `stopped` everywhere). The
  reversible half of the lifecycle — the row stays listed so it can be
  started again. Forwarded to `POST /api/devices/:id/stop`.
- **`device.delete`** — **full scope only**. `body.deviceId`; the irreversible
  half: tears the live process/scope down, then **removes the row** from the
  list (`DELETE /api/devices/:id`). If teardown fails the row is kept (marked
  `killed`) and the op returns 500 rather than reporting a deletion that
  didn't happen — so a `killed` row surviving a failed delete is recoverable
  by retrying.
- **`device.pair`** — **full scope only**, no exceptions. `body` is
  `{pairingAddress, pairingCode}`, forwarded to `POST /api/devices/pair`.
- **`device.pair-and-connect`** — **full scope only** for the same reason as
  `device.pair` below. `body` is either `{discoveryId, pairingCode,
connectAddress?, name?}` (use `device.discovered` first to look up an
  `id`) or `{pairingAddress, connectAddress, pairingCode, name?}` (manual
  fallback — both ports must be supplied). Insert → pair → fire-and-forget
  connect: 201 + row on success, 409 on active-row collision, 400 + row
  rollback on pair failure; connect errors surface later via device status.
- **`device.discovered`** — `body: {}`, or `{hostId}` for an agent host's snapshot (400 unknown/outdated host, 503 unreachable; `device.pair` / `device.pair-and-connect` take the same optional `hostId`). Returns the current mDNS snapshot of
  nearby phones in Wireless-debugging mode (`{id, name, host, pairingAddress?,
connectAddress?, device?, model?, product?, discoveredAt}[]`). Empty array
  when the device panel is off or nothing is in range.

**Why `device.*` is reachable at session scope at all**, unlike most
control-socket ops: the device panel exists so an agent can screenshot, tap,
and read logcat to verify its own UI changes, the same way `browser.action`
closes that loop for the web. A device is a much lower blast-radius resource
than the session/SSH-agent traffic the rest of this file's scope pinning
exists to protect — worst case for `device.action` is an unrelated
tap/screenshot, not a leaked credential.

**Five exceptions carve out a bigger blast radius, all full-scope only:**

- **`device.pair`**, unconditionally — pairing authorizes the _host's_ adb
  server to trust a new piece of hardware, a materially bigger act than
  driving a device Mullion already manages.
- **`device.pair-and-connect`** — same "dials an arbitrary address" reasoning
  as the next bullet; the same full-scope gate applies, unconditionally.
- **`device.qr-pairing.start`/`.status`/`.cancel`** (#3745) — a scanned code
  makes the host's adb server trust a phone, as `device.pair` does, and the
  start's answer carries the code's password.
- **`device.delete`** — same destroy-something-permanently shape as
  `sessions.kill`/`previews.delete`: it drops the row and the id that
  identifies its systemd scope, with no undo. Start/stop stay reachable at
  session scope, so a session-scoped caller can still bring a stopped device
  back up.
- **`device.create` when `body.kind === "physical"`** — `wireless.connect()`
  makes the host's adb server dial an arbitrary network address a caller
  supplies, an outbound-dial/internal-network-probe primitive the emulator
  path never had. An ordinary emulator `device.create` is unaffected — the
  gate only applies to the physical branch. Once paired, a physical device
  is driven through the already-session-scope `device.action` like any other.

MCP does not expose `device.create` or `device.pair` at all (`src/mcp/tools.mjs`
has no wrapper for either, even though `src/mcp/client.mjs` carries a
`createDevice()` method) — only the CLI and REST do; see
[`docs/cli.md`](cli.md).

## Security notes

- The socket is created with mode `0600` — only the user Mullion runs as can
  connect at all. Verified against the real on-disk mode (not just ajv/unit
  coverage) in
  [`test/e2e/control-socket.e2e.test.ts`](../test/e2e/control-socket.e2e.test.ts)
  (`make test-e2e`, opt-in — see [`test/e2e/README.md`](../test/e2e/README.md)).
- On Windows the socket is a named pipe (`src/cli/ipc-path.mjs`), which has
  no mode bits. A pipe's default access list grants full control to SYSTEM,
  Administrators and the user Mullion runs as, and read to Everyone and
  anonymous users. So once it is listening Mullion replaces that list with
  one granting only the user Mullion runs as and SYSTEM
  (`src/cli/pipe-acl.mjs`, #2065; verified against a real pipe in
  [`test/cli/pipe-acl.test.ts`](../test/cli/pipe-acl.test.ts), which runs in
  CI's `test-windows` job). Until it is narrowed — the second or so a
  Windows PowerShell takes to start, up to its 15 s timeout — and for good if
  narrowing fails (Mullion logs a warning and keeps serving), the default
  list applies. With auth disabled that means an **elevated administrator**
  could connect and handshake at full scope in that window; other local users
  can open the pipe only for reading, which is never enough to handshake.
- `MULLION_SOCKET_PATH` is injected into every spawned session, the same
  env-leak class documented for the hook socket in
  [`docs/agent-hooks.md`](agent-hooks.md). This is exactly why session-scoped
  connections are restricted to a narrow, explicit op allowlist rather than
  inheriting the full-scope surface — see the per-op `scopes` table above,
  which grows as later PRs add ops.
- The minted auth cookie (`buildAuthHeaders` in `control-socket.ts`) carries
  no scope or session-id claim of its own — authorization happens entirely
  before that cookie is ever minted. Full-scope-only ops (`sessions.list`,
  `sessions.create`, `sessions.kill`, `projects.list`) go through
  `injectRoute()`, which hard-fails any connection that isn't `scope ===
"full"`. Ops reachable at both scopes (`sessions.get`/`scrollback`/`rename`)
  instead call `resolveTargetSessionId()` first (or `resolveOwnedSessionId()`,
  which additionally admits the caller's own children — declared `owned()`) — which resolves and
  authorizes the _target_ session id (defaulting to the connection's own pin
  at session scope, rejecting a mismatched one) — and only then call
  `injectAndShape()` directly. **Any new op that needs session-scoped REST
  access must follow this second pattern**, not call `injectRoute()`
  unchanged; that function's own doc comment states this as a hard
  invariant, not a suggestion.
- Every op dispatched via `app.inject()` is tagged with a sentinel
  `remoteAddress` so it's exempt from the app-wide HTTP rate limiter (a
  `mullion ps` polling loop would otherwise be throttled the same way a
  hostile HTTP client is) — see `src/services/control-socket-addr.ts`. The
  exemption is checked against the raw socket's `remoteAddress`, not
  Fastify's `request.ip`, so it stays correct even if a future PR enables
  `trustProxy` (which would otherwise let an external client forge the
  exemption via `X-Forwarded-For`).
- A connection that never completes its handshake is force-closed after 10
  seconds, and every open connection is destroyed (not just stopped from
  accepting new ones) on graceful shutdown — `server.close()` alone only
  affects new connections.
- `sessions.attach`'s open streams (`conn.openChannels`) are scoped to the
  connection that opened them, never shared or looked up globally — a
  session-scoped connection can only ever `input`/`resize`/`detach` a stream
  it opened itself (attach itself already enforced the session pin via
  `resolveTargetSessionId`). Dropping the whole connection without an
  explicit `detach` first closes every stream still open on it, the same way
  a real WebSocket's own `close` event would.
- `events.subscribe` streams share that same per-connection `openChannels`
  map with `sessions.attach` streams (keyed by the same request `id`
  namespace) — reusing an `id` that's already open for the other kind of
  stream gets the same `400` `sessions.attach` gets for a duplicate attach,
  rather than silently overwriting it.
