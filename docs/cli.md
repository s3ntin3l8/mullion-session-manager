# `mullion` CLI

The `mullion` command is the primary consumer of the [control socket
API](socket-api.md) — a local-only CLI for listing/creating/attaching to
sessions, driving a session's bound browser (see
[browser-automation.md](browser-automation.md) for the underlying action
set), and tailing notification events, with no HTTP base URL or bearer
token required. Run from inside a Mullion session, it defaults to targeting
that session with zero flags (via `MULLION_HOOK_TOKEN`'s session-scoped
handshake when in-process auth is enabled, or `MULLION_SESSION_ID` as a
retry fallback on an auth-disabled host — see below); run from an
operator's own shell, it needs `MULLION_AUTH_TOKEN` (see [Authentication
and scope](#authentication-and-scope) below).

**On an auth-disabled host**, every connection resolves to full scope with
no session pin (`control-socket.ts`'s `resolveHandshake`), which breaks the
"omit it, get your own" shape `session get`, every `browser` action, and
`session spawn-child` support at session scope. The CLI retries once
against `MULLION_SESSION_ID` on exactly that failure (issue #1457, mirrors
the MCP client's own `ownSessionId` fallback, issue #1291/#1292) — never an
eager substitution, so this never changes behavior on a normal,
session-scoped connection. `MULLION_SESSION_ID` is set in every spawned
session's own env (`launch-plan.ts`), so this is transparent from inside a
session; it only matters if you're scripting the CLI from outside one on an
auth-disabled host, where you'd need to export it yourself or pass
`--session <id>` explicitly.

A versioned install links it at `~/.local/bin/mullion` (see
`deploy/install.sh` — it skips the link if that release predates the CLI, and
`~/.local/bin` needs to be on `PATH`), so on an installed host it's just:

```bash
mullion <command> [args] [flags]
```

Running from a checkout (e.g. during development) instead invokes it directly:

```bash
node src/cli/mullion.mjs <command> [args] [flags]
```

On an agent host (Linux, macOS or Windows) the CLI reaches the primary through the agent's relay endpoint at
session scope (see [`multi-host.md`](multi-host.md#control-from-a-session-on-an-agent-host));
`session attach` and `events tail` are not available there.

## Global flags

| Flag              | Meaning                                                                                                                                                                                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--json`          | Print the raw op response instead of the command's default rendering.                                                                                                                                                                                       |
| `--session <id>`  | Target a session explicitly. Omit it when run from inside the session you want to target — it defaults to that session (see [Authentication and scope](#authentication-and-scope)).                                                                         |
| `--socket <path>` | Override control-socket discovery (`MULLION_SOCKET_PATH`, then `$SESSIONS_DIR/mullion.sock`, then `~/.local/state/mullion/sessions/mullion.sock`). A missing socket is retried for about 30 s (a Mullion restart); `MULLION_CONNECT_RETRY_MS=0` fails fast. |
| `--quiet`         | Suppress stdout on success (exit code still reflects success/failure).                                                                                                                                                                                      |

These may appear anywhere in the command line, before or after the command
itself.

## Commands

```
mullion session list|get|children|wait|prompt|interrupt|detach-child|restore|watch-pr|create|spawn-child|kill|rename|logs|transcript|exec
mullion browser navigate|click|fill|type|press|select|check|uncheck|hover|
                scroll|wait|dialog|get|upload|eval|snapshot|screenshot|find|console|errors|
                download|unbind
mullion project list|actions|targets|dock|tooling|setup
mullion review [--pr <n>] [--repo <owner/name>] [--branch <b>] [--force]
mullion review status [--pr <n>] [--repo <owner/name>] [--branch <b>]
mullion review wait [<runId>] [--pr <n>] [--repo <owner/name>] [--branch <b>] [--timeout <s>]
mullion review stop <runId>
mullion preview create|get|delete|list
mullion task list [--status <s>] [--project <id>] [--archived]
mullion task get <id>
mullion task retry <id> [--agent <a>] [--review-agent <r>]
mullion task start <id> [--agent <a>] [--review-agent <r>]
mullion task close <id> [--reason <text>]
mullion task archive <id>
mullion task unarchive <id>
mullion task push
mullion task stop --kind plan|preview|question --note <text>
mullion task done
mullion issue lint --title <t> --body-file <path> [--label <l>]...
mullion dock start|stop|list
mullion file read <path> | write <path> [--create] [--expected-mtime <ms>] | ls [<path>]
mullion device list|create|pair|pair-qr|discovered|pair-and-connect|connect|start|
               stop|delete|screenshot|tap|swipe|text|key|logcat|clipboard|openurl
mullion bundle status|resync|remove
mullion events tail [--children]
mullion history [--session <id>] [--kind <k>] [--since <ms>] [--until <ms>]
                [--limit <n>] [--cursor <c>]
mullion notify --message "..." [--title "..."]
mullion status <working|done|needs_input> [--message "..."]   # --message ignored for working
mullion mcp
mullion models [--agent <claude|codex|opencode|agy|mcode|grok>]
mullion settings get [<key>] | set <key> <value>
mullion hosts list [<hostId>] | install|update <hostId> <cli|mullion>
mullion hosts set <hostId> <key> <value>
mullion show-html <file> --title <title>   # static HTML/CSS/inline SVG, max 512 KiB
mullion config
```

Aliases: `ps` → `session list`, `kill` → `session kill`, `logs` → `session logs`,
`exec` → `session exec`.

### session

- `session list [--project <id>] [--kind terminal|dock]` — read-only; at session scope shows your own project's sessions, plus other projects' only when yours is a coordinator they accept (`command`/`env` omitted).
- `session get [<id>]` — omit `<id>` to inspect the session you're running
  inside (or pass `--session <id>`).
- `session create --project <id> --command <cmd> [--name <n>] [--cwd <path>] [--kind terminal|dock] [--skip-permissions]`
- `session spawn-child --command <cmd> [--parent <id>] [--project <id|name>] [--name <n>] [--cwd <path>] [--host <hostId> | --platform darwin|linux|win32] [--isolate] [--part <key>] [--model <tier|model>] [--kind terminal|dock] [--skip-permissions] [--initial-prompt <text>] [--open right|below] [--request-id <id>]` (Phase 5, issue #193 5.3b) — spawns a real child session (own PTY) of `--parent`, or of the session you're running inside when `--parent` is omitted (falls back to `--session`). The project is derived from the parent unless `--project <id|name>` names another one (issue #2110): that needs the parent's project to be a **coordinator** ("This project coordinates" in Edit project, off by default) and is otherwise a 403 naming the setting; an unknown name is a 404 and a name shared by several projects a 409 (pass the id). `cwd`, `--isolate` and `--host`/`--platform` then refer to the target project. `mullion project targets [<sessionId>]` lists the projects a coordinator session may name. Reachable at session scope (`sessions.spawn_child`), unlike `session create` above — see [`socket-api.md`](socket-api.md) for the full validation rules (same project, one level of nesting, cwd containment — including the sibling-git-worktree exception on a local host — a per-parent live-child cap). `--kind` only takes effect for a full-scope caller (`MULLION_AUTH_TOKEN` set); silently ignored at session scope. `--skip-permissions` IS honoured at session scope, but a child is never more permissive than the session that spawns it: it is capped by the parent's own posture, so a child of an unattended session is unattended and a child of a prompting one still prompts (issue #1733 — see [`socket-api.md`](socket-api.md)). `--initial-prompt` is sent as the underlying `seedPrompt` field (matching the MCP `spawn_child_session` tool's `initialPrompt` param name, the clearer name from a caller's point of view) and is honored at both scopes. `--host`/`--platform` (issue #1951, mutually exclusive) run the child on a chosen agent host or on any eligible host of that platform — refused with a 409 when none matches, never silently placed elsewhere; the project needs a checkout on that host (`hostCwds`), or must be a Git project Mullion can clone there. `--isolate` gives the child its own fresh worktree on the host it runs on, and cannot be combined with `--cwd` — see [`multi-host.md`](multi-host.md#dispatching-a-child-session-to-another-host). `--open right|below` (issue #1624) asks the dashboard to open the child's panel beside its parent's (on the phone and in the folded halves, which show one pane, as a background tab in the parent's pane instead) — even when the user's auto-open-child-panels setting is off; it is only a hint, dropped if the parent's panel isn't in the user's current workspace within about a minute of the spawn. `--request-id <id>` (1-128 chars, issue #3976) makes the spawn safe to retry: repeat the command with the same id within 10 minutes and it returns the first child with `reused: true` instead of creating a second; a failed spawn is not remembered; an `outcome-unknown` first spawn is returned again with its `sessionId`; the same id with a different `--command`/`--initial-prompt` is a 409. Kept in memory only, so a server restart forgets it — see [`socket-api.md`](socket-api.md). The reply may carry a `quotaWarning` when live children share a nearly used provider quota (needs Runway; spawn fewer or stagger them — see [`sessions.md`](sessions.md#fan-out-quota-warning)). `--model` takes a tier (`max`, `high`, `medium`, `low`), resolved by the primary for the child's CLI, or an exact model name. **No `--small-model` flag exists on this command** — only the MCP `spawn_child_session` tool or a raw control-socket client can set the child's smallModel. When `--parent`/`parentSessionId` is given and no model is, `model` inherits the parent session's own model **for opencode only** (ignored for any other command), and `smallModel` inherits the same way whenever the resolved command is an opencode adapter.
- `session children [<id>] [--status active|killed|exited] [--alive] [--compact]` — lists the children (live and exited) of `<id>`, or of the session you're running inside when omitted, with their derived `sessionStatus`. `--alive` is shorthand for `--status active`; `--compact` prints a short row per child instead of the whole session row (fields in [`socket-api.md`](socket-api.md)). Reachable at session scope for your own children only.
- `session wait <id> [--until <a,b,...>] [--timeout <seconds>] [--after-seq <n>] [--exit-status]` — blocks server-side until the child's derived status matches `--until` (statuses and/or severities; default: anything needing attention — `done`, `blocked`, `waiting`, `failed`, `gone`; the default ignores the hook watchdog's `silence` on a child whose agent CLI has hooks, reporting it only on timeout) or the timeout (default 600 s, max 3600 s) passes. Prints `{status, severity, detail, timedOut, eventSeq}` — plus `lastAssistantMessage` (the child's final message, up to 8 KiB) and `truncated` when the child is `done` or `gone` and reported one, so a short answer needs no transcript read; on a timeout `timedOut` is `true` (exit code still 0 unless `--exit-status` is set — see below). `--after-seq` ignores a status reached before that event seq (use a previous result's `eventSeq`). At session scope `<id>` must be a child of your own session. See [`socket-api.md`](socket-api.md) for the full semantics.
- `session wait-output <id> <text...> [--regex] [--timeout <seconds>] [--after-offset <n>] [--after-seq <n>] [--exit-status]` — blocks server-side until a **child** prints `<text>` (a literal substring, or with `--regex` a guarded regular expression: no backreferences/lookarounds/nested quantifiers) and prints `{matched, text, line, outputOffset}` (`text`/`line` come from a rendered view: the recent output replayed through a terminal emulator at the session's size, so a full-screen TUI's in-place repaints resolve to what a person would read, not repaint noise), `{timedOut:true}` or `{gone:true}`. Only output printed from now on counts, unless `--after-offset` is the `outputOffset` a `session prompt` printed. Add `--after-seq` (that reply's `afterSeq`) and, for a CLI that emits hook events (Claude Code), the window starts where the child began answering (its first `turn_start`/`progress` hook after that seq), so a marker the prompt itself contains no longer matches the TUI's redrawn echo; for a CLI with no hook events, or before its first one arrived, the post-submit offset applies and the marker must not be text the prompt contains. `--timeout` is in SECONDS (default 600, max 3600). With `--session <id>`, every positional is the text. At session scope `<id>` must be a child of your own session. A child on another host is waited for on that host, in bounded chunks (issue #1951); see [`multi-host.md`](multi-host.md#dispatching-a-child-session-to-another-host).
- `session message <id> <text...> [--wait] [--ttl <seconds>]` / `session message-status <messageId>` — hand a note to an already-running **top-level** session in **another project** (not your own child: that is `session prompt`). Allowed only when your project is a coordinator that reaches that project and that project has opted in under **Accepts messages from other projects** (off by default); every other case is one `403` that does not say which. The text is queued and typed into the target once it is idle and not on a dialog, prefixed `Message from session <id> (project "<name>"):`, or it expires after `--ttl` seconds (default 600, max 3600). Prints `message <id>: queued` at once, or with `--wait` holds until it is `delivered`, `refused` or `expired`; `message-status` asks again later. `<text>` is the remaining words, or `-` for stdin. Limits: 8 KiB, 10 per minute per session, 8 waiting per target. Session scope only. See [`socket-api.md`](socket-api.md#sessionsmessage-issue-2270).
- `session prompt <id> <text...> [--wait [--until <a,b,...>] [--timeout <seconds>] [--exit-status]] [--no-submit]` — types a prompt into a running **child** agent (Claude Code, Codex or opencode) and submits it as a new turn; `<text>` is the remaining words joined by spaces, or `-` to read it from stdin (with `--session <id>`, every positional is the text). With `--wait` it then blocks (as `session wait`) until the child's turn ends and prints `{delivered, submitted, outputOffset, wait: {...}}`; `--until`/`--timeout` only apply with `--wait`, and `--wait` cannot be combined with `--no-submit` (which only pastes). Refused with `409 agent_blocked` while the child is waiting on a permission/plan/question dialog, `409 agent_busy` for `--wait` while it is mid-turn (prompt without `--wait` to queue the message), and `501` for a shell or unsupported agent. At session scope `<id>` must be a child of your own session. See [`socket-api.md`](socket-api.md) for the framing, sanitization and error semantics. For a child on another host the prompt is typed on that host (issue #1951) and `--wait` works there too (issue #1962): the child's host reports its own turn state, so `agent_busy` and the "has a new turn started" check behave as for a local child; the wait polls that host once a second.
- `--exit-status` (issue #3989) is opt-in on `session wait`, `session wait-output` and `session prompt --wait`. Without it every successful request still exits 0, including a timeout. With it the printed JSON is unchanged and the process exit code is taken from the wait's **severity** (not its status string): 0 done (or, for `wait-output`, the text matched), 3 severity `failed`, 4 needs input (severity `blocked` or `waiting`, which includes `rate_limited`), 5 timed out, 6 severity `gone`. A `prompt --wait` whose nested wait failed (`wait.error`) exits 1. `--exit-status` on `prompt` without `--wait` is a usage error. 2 stays "bad usage".
- `session kill <id> [--cascade detach|kill]` — `detach` (default) leaves any live children of `<id>` running as independent top-level sessions; `kill` cascades to them too. At session scope `<id>` must be a child of your own session (killing yourself or an unrelated session is `403`). `session get <child>` and `session logs <child>` work for your children too.
- `session watch-pr on|off` — asks Mullion to wake **this** session (as a queued message) when its pull request's CI fails, it gets conflicts, a review or comments, or it is merged or closed; off again after a merge or close and after 10 wake-ups. Session scope only; the message carries numbers and the URL, never PR text. See [`github-integration.md`](github-integration.md).
- `session interrupt <id>` — cancels a **child**'s current turn (the agent's Esc) without killing it, so you keep its context and can redirect it with `session prompt`. Claude Code and Codex only (`501` otherwise, or for a host whose agent is too old); refused with `409 agent_blocked` while the child is on a permission/plan/question dialog (Esc would answer it), `409 agent_gone` when it has exited and `409 … not running` when it has no live process. Afterwards the child no longer counts as mid-turn, so `session prompt --wait` is accepted unless it is still visibly busy (retry). At session scope `<id>` must be a child of your own session. Prints `{interrupted: true}`. See [`socket-api.md`](socket-api.md).
- `session detach-child <id>` — makes a **child** an ordinary session of its own. It keeps running; its parent no longer hears from it and cannot control it. Refused for a child of a Task Master session.
- `session restore <id>` — brings back a session its host's reboot killed, as a new session (`resumed` says whether its conversation was reopened). Inside a session: your own project and the ones it coordinates, a session with skipped permissions only if yours skips them too, and never from a Task Master session or its children.
- `session rename <id> <name>` — or `session rename <name>` with `--session <id>` supplying the target.
- `session transcript <id> [--after <seq>] [--limit <n>] [--tools]` — what the session said, as plain text: the ordered conversation (user turns, assistant replies, and one summary line per tool call and result), read from the agent CLI's own transcript file rather than the terminal. Use it instead of `logs` to read a child's reply. Each page ends with the cursor to resume from; pass it as `--after` to read only what came after (the natural companion to `prompt` + `wait`). `--limit` (default 50, max 500) bounds the entries, `--tools` keeps tool calls and results in full (otherwise cut to a line), and a page is capped at 256 KiB with a long entry truncated and marked. `--json` returns `{ entries: [{ seq, role, text, ts }], nextSeq, more }`; `seq` is an opaque increasing cursor. Works for Claude Code and Codex sessions, on any host, for yourself, your own children, and (if started via handoff) your source session at session scope; other CLIs answer `501 not-supported`, and a session that has not yet reported its transcript path (it arrives with the agent's first hook) answers `409`. Limits: the session must still be tracked on its host, it needs the `transcript_path` the agent reported through its hooks (`409` until the first hook arrives), and only Claude Code and Codex are supported (`501` for other CLIs; `404` for an unknown session or one that is no longer tracked). Not a live tail: for streaming, see `events tail`.
- `session logs <id> [--text]` (alias: `logs <id>`) — dumps the session's scrollback buffer (raw bytes, including ANSI escapes) to stdout. One-shot, not a live tail. `--text` replays the buffer through a headless terminal emulator at the session's own size and prints the result as plain text — the scrolled-off lines, then the visible screen — which is what you want for a full-screen agent CLI (Claude Code, Codex, opencode), whose raw stream is cursor-movement escapes and spinner frames. If the program ended on the alternate screen, the normal buffer is printed first, then the alternate screen under an `--- alternate screen ---` line. Output is capped at the last 2000 lines. A full-screen program keeps no scrollback on the alternate screen, so the `--text` result is its last screen plus whatever the normal buffer held before it started, and the marker line is followed by a hint line saying so; raw output of such a program shows partial repaints as dropped or merged characters. To read what an agent CLI (Claude Code, Codex) did or said, use `session transcript` instead (below); keep `logs` for plain shells and for what is on screen now.
- `session exec <command...> --project <id> [--kill-on-exit]` (alias: `exec`) — creates a session, attaches to it, and forwards your terminal's stdin/resize until the remote program exits or you interrupt (Ctrl-C). **Detaches, never kills, on interrupt** — the session keeps running in the background exactly like any other Mullion session; pass `--kill-on-exit` to kill it instead.

### browser

Every [browser-automation](browser-automation.md) action is its own subcommand
(not a `--action` flag), taking the same fields as the underlying
`AgentAction` schema (`src/routes/browser-automation.ts`). Targeting for
actions that operate on a specific element uses `--ref e17` (from a prior
`snapshot`/`find`'s ref table) or `--selector "button.submit"` —
mutually exclusive.

**`--frame <selector>`** (issue #382) scopes a subcommand to an iframe's own
document — `<selector>` targets the iframe's **host element** (e.g.
`--frame "#payment-iframe"`), not anything inside it. Allowed on `click`,
`fill`, `select`, `check`, `uncheck`, `hover`, `get`, `upload`, `wait`, `scroll`,
`snapshot`, `find`, and `eval`; allowed on `press`/`type` only alongside
`--ref`/`--selector` (their no-target form falls back to a global keyboard
action, which has no per-frame meaning). Rejected client-side (fails fast,
no round trip) on `navigate`, `screenshot`, `dialog`, `console`, `errors`,
`download`, and on `press`/`type` with no target. Nested iframes (an iframe inside an
iframe) aren't supported — `--frame` resolves one selector against the
top-level page only. A ref returned from a `--frame`-scoped `snapshot`/
`find` only resolves against that same frame — pass `--frame` again on the
follow-up action, or the ref lookup won't find it.

`mullion browser unbind [--session <id>]` is not an action: it drops the
session's browser binding (the `browser.unbind` op, `DELETE
/api/sessions/:id/browser`) so the next browser command re-binds to the
session's current host and checkout. Run it when a browser command is refused
with a "binding unavailable" reason (its worktree was deleted or its host
removed); the error text says so.

The 20 actions that predate `upload` (19 `AgentAction` variants plus `find`) are exercised against
a real Playwright page, not just ajv-validated, in
[`test/e2e/browser-actions.e2e.test.ts`](../test/e2e/browser-actions.e2e.test.ts)
(`make test-e2e`, opt-in — see [`test/e2e/README.md`](../test/e2e/README.md)).

| Subcommand                       | Target   | `--frame`?                                      | Extra args                                                                            |
| -------------------------------- | -------- | ----------------------------------------------- | ------------------------------------------------------------------------------------- |
| `navigate <url>`                 | none     | no                                              | `[--wait-until load\|domcontentloaded\|networkidle\|commit]`                          |
| `snapshot`                       | none     | yes                                             | —                                                                                     |
| `click`                          | required | yes                                             | —                                                                                     |
| `fill <value>`                   | required | yes                                             | —                                                                                     |
| `press <value>` / `type <value>` | optional | yes, only with a target                         | with no target, falls back to a global keyboard action (`page.keyboard.press/type`)   |
| `select <value...>`              | required | yes                                             | one value → bare string; 2+ → array (multi-`<select>`)                                |
| `check` / `uncheck` / `hover`    | required | yes                                             | —                                                                                     |
| `get`                            | optional | yes                                             | with no target, returns the whole page's HTML (`page.content()`)                      |
| `upload <file...>`               | required | yes                                             | 1-10 files, each a regular file up to 100 MiB inside the session's own directories    |
| `wait [<value>]`                 | optional | yes (ignored for a numeric timeout — see below) | `<value>` is a selector-string-or-numeric-timeout; needs at least one of value/target |
| `dialog [accept\|dismiss]`       | none     | no                                              | `[--text <prompt-value>]` — omitting the value clears any pending dialog handling     |
| `scroll [top\|bottom]`           | optional | yes                                             | `[--x <n>] [--y <n>]`                                                                 |
| `eval <script>`                  | none     | yes                                             | —                                                                                     |
| `screenshot`                     | none     | no                                              | `[--out <path>]` (default: stdout)                                                    |
| `console` / `errors`             | none     | no                                              | —                                                                                     |
| `find <value>`                   | none     | yes                                             | `--by text\|role\|label\|placeholder\|testid [--name <n>] [--limit <1-50>]`           |
| `download`                       | none     | no                                              | `[--timeout <ms>] [--contents] [--max-bytes <n>] [--save] [--out <path>]` (#381)      |

`download` is the only subcommand with a `--timeout`/`timeout_ms` flag —
every other action's server-side schema has no such field. `--timeout`
(default 30000ms, clamped server-side to a max of 120000ms) waits for a
download to arrive if none is already buffered; `--contents` includes the
file as base64 (implied by `--out`); `--max-bytes` caps how large a file
`--contents` will include (default and hard cap 1 MiB — see
`docs/browser-automation.md`'s `download` section for why); `--save` copies
each returned file into the session's temp dir (`$TMPDIR/mullion-downloads/`)
and reports it as `savedPath`; `--out <path>` implies `--save` and copies the
saved file to `<path>` when that file is on this machine (any size; checked
by its sha256, so a different file at the same path on another machine is
never copied), falling back to writing the decoded `contents` (the 1 MiB cap
applies) otherwise.

`upload <file...>` puts files into the file input at `--ref`/`--selector`, or
into the file picker that element opens when clicked (a button or label). The
paths are resolved against your current directory and must lie inside the
session's own directories: its worktree (the browser's checkout), its working
directory, or its temp dir (`$TMPDIR`, including saved downloads). Anything
else — `~/.ssh`, another project — is refused, symlinks included: copy the
file into your worktree or `$TMPDIR` first. A file input is often hidden
behind a styled button, and hidden elements get no ref: target it with
`--selector 'input[type=file]'`, or the visible button that opens the picker.

`wait`'s numeric-timeout branch (`page.waitForTimeout`) always runs against
the top-level page regardless of `--frame` — a frame has no independently
meaningful timer. Only `wait`'s selector/locator branches are frame-scoped.

**Output:** by default, every action except `find`/`console`/`errors`/`get`/
`eval`/`screenshot`/`download` renders the response's aria snapshot tree plus a
`ref  role  name` table so a ref is copy-pasteable straight into your next
command. `find` renders its own match table; `download` renders a
filename/size/path line per buffered download (the saved path with `--save`);
`upload` prints the uploaded paths above the snapshot. `--json` prints the raw
response for any action. `screenshot` writes the decoded PNG to `--out
<path>` (stdout by default); `download --out <path>` writes the first
(newest) download to `<path>`: a copy of its saved file, or its decoded
`contents` when the saved file is not on this machine (implicitly requesting
`--contents` if not given explicitly).

**Refs are invalidated by the next `navigate`/`snapshot`/`find` call** — take
a fresh snapshot before reusing one. This is the single most likely footgun
when scripting a multi-step interaction.

Worked example, driving a session's browser from an operator shell (swap
`M`'s assignment for `M="node src/cli/mullion.mjs"` when running from a
source checkout instead of an installed release):

```bash
M="mullion"
S="--session 3"

$M browser navigate http://localhost:5173 $S --wait-until networkidle
$M browser snapshot $S                        # note a ref from the printed table, e.g. e3
$M browser find "Sign in" --by text $S
$M browser click --ref e3 $S
$M browser type --selector "#email" "a@b.c" $S
$M browser select --selector "#plan" pro $S
$M browser screenshot $S --out /tmp/shot.png
```

### project

- `project list` — full scope only.
- `project actions [<id>]` — omit `<id>` to default to your own session's
  project (session scope); full scope must pass it explicitly.
- `project dock <id>` — full scope only; lists this project's dock controls
  (see `mullion dock start` below).
- `project setup [<id>] [--set <cmd> [--run] | --clear]` — the project's
  setup recipe (#3592), the shell command Mullion runs in every fresh worktree
  and new checkout. Reachable at **session scope** for your own project (`<id>`
  omitted; another project is a 403); full scope must pass `<id>`. With no flag
  it prints `{projectId, setupRecipe}`; `--set` saves the command (trimmed, at
  most 4096 characters, blank = none) and `--clear` removes it. `--run` (with
  `--set`) also runs it once in the session's directory on its host and adds
  `run: {outcome, exitCode, detail, cwd, hostId, logTail, logTruncated}`; it
  waits for the recipe (up to 15 minutes), replaces the session's setup log and
  status, and at full scope needs the global `--session <id>`. MCP:
  `get_setup_recipe` / `set_setup_recipe`.
- `project setup --wait [--timeout <seconds>]` — waits for your session's setup
  run to settle (#4359; default 600, max 3600) and prints
  `{status, timedOut, logTail?}`. Exit code 0 for `ok` and `none`, 1 otherwise.
  At full scope the global `--session <id>` names the session. MCP:
  `wait_for_setup`.
- `project tooling <id> [--briefing <path|->] [--skill <path|->] [--reviewer <path|->]`
  — the read and write halves have different scope requirements. Without
  any of the write flags, this **reads** the project's `project_tooling` row
  and prints `{briefing, skill, reviewerAgent}` (each a string or `null` —
  there is no separate "row exists" flag; `null` per field just means
  "not authored yet"). The read is reachable at **session scope** too
  (`<id>` may be omitted there, defaulting to the connection's own pinned
  session's project, same as `project actions`); only **writing** (passing
  any of `--briefing`/`--skill`/`--reviewer`) is full scope only. A write
  upserts that field; the file content is read from the given path, or
  from stdin if `-` is passed (only one flag may read from stdin per
  invocation). Each field is independent. On a partial-failure upsert
  the CLI prints the full reply, including the per-field `ok`/`status`/
  `error` for any field that rejected — this is the one surface that
  exposes the per-field diagnostics (the MCP `set_project_tooling` tool
  collapses them to a generic error). See
  [`docs/agent-context.md`](agent-context.md) for what each field
  does and how the resolved values reach spawned sessions, and
  [`docs/socket-api.md`](socket-api.md#ops) for the underlying
  `projects.get_tooling`/`projects.set_tooling` ops.

### preview

- `preview create (--project <id> | --url <url>)` — the two flags are
  mutually exclusive; `--project` mints a preview for a registered project,
  `--url` for an arbitrary external URL.
- `preview get <slug>`
- `preview delete <slug>`
- `preview list` — lists every registered preview on the host (previews are
  host-global, not scoped to a session or project).

### task

- `task list [--status <s>] [--project <id>] [--archived]` — lists Task Master tasks, one
  line per task (`id`, `status`, `title`, plus `archived` for an archived one); `--archived` lists only archived tasks. Read-only; works from a session for your own project, and for other projects only when yours is a coordinator they accept (`agentCommand` omitted).
- `task get <id>` — fetches one task by id; default rendering is the task
  JSON (identical with or without `--json`). Same visibility as `task list`; an unreachable task answers like a missing one.
- `task retry <id> [--agent <a>] [--review-agent <r>]` — retries a `failed`
  task (re-queues a resume, which syncs the GitHub label, or resets a
  branchless task to `ready`). Prints `<id>\t<status>`, or the full task with
  `--json`. Full-scope only.
- `task start <id> [--agent <a>] [--review-agent <r>]` — claims/enqueues a
  `ready` task (`POST /api/tasks/:id/claim`). Prints `<id>\t<status>`, or the
  full task with `--json`. Full-scope only.
- `task close <id> [--reason <text>]` — gives up on a `reviewing` task
  (`POST /api/tasks/:id/give-up`), marking it `failed`. Prints `<id>\t<status>`,
  or the full task with `--json`. Full-scope only.
- `task archive <id>` / `task unarchive <id>` — archives or unarchives a
  finished (`done`/`failed`) task. Prints `<id>\t<status>\tarchived|unarchived`,
  or the full task with `--json`. Full-scope only.
- `task push` — pushes the current Task Master task's branch and opens its
  pull request (`tasks.push`; reachable at full or session scope for the
  caller's own task).
- `task stop --kind <kind> --note <text>` / `task done` — a feature build's
  worker waits for a person, or declares the feature finished (`tasks.stop` /
  `tasks.done`; full or session scope, own task only).
- `task parts` / `task parts set` — a feature build's worker lists the parts of
  its plan (`<key>\t<state>\t<pull request or session>\t<title>`, then `\t<model>` when the
  part has one), or stores the
  plan from a JSON array of `{key, title, issueNumber?, model?, dropped?}` on stdin
  (`tasks.parts` / `tasks.parts_set`; full or session scope, own task only).
  `session spawn-child --part <key>` gives a part to a child, on the model the
  plan names (no `--model`).
- `task part-push --title <title>` — a child pushes its part and opens or updates
  its pull request into the feature branch (`tasks.part_push`; full or session
  scope, own part only).

### issue

- `issue lint --title <t> --body-file <path> [--label <l>]...` — checks an issue against the Task Master authoring rules before `gh issue create`: title, task label, directive lines, visual-expect marker (when the checkout has `visual/scenes.json`), Scope / acceptance criteria / Out of scope, and bare `#N` references. Prints `error`/`warning` lines and exits 1 on an error. MCP: `lint_issue`.

### dock

Sessions spawned from a project's dock controls (persistent monitors — dev
servers, log tails — distinct from one-shot launchers).

- `dock list [<projectId>]` — the project's dock controls and the session
  running each. Session scope: your own project (omit the id).
- `dock start [<projectId>] <dockControlId> [--branch <name>] [--host <hostId>]` — starts the
  control (`docks.start`); a lone id is your own project's control. `--branch`
  runs it in a preview worktree of that branch. `--host` runs it on that host
  (the project needs a checkout there; see [Running a control on another
  host](dock.md#running-a-control-on-another-host)). A Docker log monitor
  (`docker:<project>:<service>`, see `dock list`) starts too, or hands back
  the one already running; Compose stack actions are not available here.
- `dock logs [<projectId>] <dockControlId>` — the running control's screen as text.
- `dock switch [<projectId>] <dockControlId> <branch>` / `--worktree <path>` (the project checkout, a directory inside it, or a git worktree; a relative path is anchored at the checkout), optionally with `--host <hostId>` —
  restart the control on a branch (preview worktree) or an existing worktree.
- `dock config get [<projectId>]` — the raw `.crs/dock.json` (`{controls, invalid, reason}`).
- `dock config set [<projectId>] --upsert '<json>' | --remove <id> | --controls '<json>'` —
  add/replace one control, drop one, or replace the list; validated like Settings → Projects & previews.
- `dock stop <dockControlId> --control` (your own project) /
  `dock stop <projectId> <dockControlId>` / `dock stop <sessionId>` (full scope
  only: kills any session by id).

### file

Files in your own project (#1570), through the file editor's own routes
(`files.read` / `files.write` / `files.list`), so containment, the 1 MiB text
limit and remote-host proxying are the editor panel's. At session scope paths
are relative to your session's working directory (your worktree, for a
worktree session) and the project is your own; full scope passes
`--project <id>`; without it on a full-scope connection (an auth-disabled
host) each verb retries against `MULLION_SESSION_ID`'s own project and
checkout. At session scope `.env` and `.env.*` are refused (403), through a
symlink alias too; `.env.example` and `.env.sample` are allowed. There a write first
reads the path to check for an alias, and when that read fails with anything
but a 404 (a 413 or 415 for an oversized or non-UTF-8 file) the write is
refused with that same status.

- `file read <path>` — prints the file's content as-is (`--json` for
  `{path, content, size, mtimeMs}`).
- `file write <path> [--create] [--expected-mtime <ms>]` — replaces the file
  with stdin (`--create` makes a new one instead; `--expected-mtime` refuses
  the write if the file changed since that read).
- `file ls [<path>]` — one `name<TAB>kind<TAB>size` line per entry.

Creating directories and deleting are full scope only (`files.mkdir`,
`files.delete` on the socket; no CLI verb).

### device

Android emulator/phone control — see [`device-panel.md`](device-panel.md) for
the full architecture. Devices are host-global (a `deviceId`, not a
sessionId), not scoped to any project or session.

- `device list`
- `device create <avdName> [--project <id>] [--name <label>]` — spawn a new
  Android emulator instance (`<avdName>` must exist on the target host and
  cannot start with `-` — the CLI catches `--` locally and the API rejects any
  leading `-`; for iOS simulators, use `POST /api/devices` or
  control-socket `device.create` with `{ platform: "ios", udid }`).
- `device pair <pairingAddress> <code> [--host <hostId>]` — one-time `adb pair` against a phone's
  Wireless debugging pairing address/code (Android 11+). Doesn't create a
  device row; the adb server remembers the pairing across Mullion restarts.
- `device discovered [--host <hostId>]` — (`--host`, here and on `pair`/`pair-and-connect`, targets an enrolled agent host's adb server instead of the primary's; an unknown/outdated agent is a 400, an unreachable one a 503) list nearby phones in Wireless-debugging mode
  (mDNS snapshot from `GET /api/devices/discovered`). Empty when
  the device panel is off or nothing is in range.
- `device pair-and-connect --discovery-id <id> --pairing-code <code> [--connect-address <addr>] [--name <label>] [--host <hostId>]` — atomic pair+connect+insert in
  one call (issue #1378). Drives the new "Pair a phone" modal's flow from the
  CLI: list with `device discovered`, pick an `id`, supply the 6-digit code
  Android shows on the Wireless-debugging screen. `--connect-address` is
  optional and overrides the cached connect port. Manual fallback:
  `--pairing-address <addr> --connect-address <addr> --pairing-code <code>`
  — both ports must be supplied when mDNS doesn't reach the phone. Returns
  the inserted device row.
- `device pair-qr [--host <hostId>]` — pair a phone by QR code (#3745): prints
  the code in the terminal (black on white, so it scans on any theme) and
  waits while the phone scans it from Wireless debugging → **Pair device with
  QR code**; the server pairs and connects the phone that advertises the
  code's service name. Prints the connected device (the final session status
  with `--json`, the code then going to stderr); exits non-zero when the code
  expires (2 minutes) or the pairing fails. Ctrl-C cancels the session. Needs
  the device panel with physical phones on the pairing host; without it
  the start is a 400 and `pair-and-connect` with a manual address is the way.
- `device connect <address> [--project <id>] [--name <label>]` — registers and
  connects a physical device already paired, at its (separate) connect
  address. `address` and `pairingAddress` are typically different ports on the
  same phone — Android shows both under Developer options → Wireless
  debugging.
- `device start <id>` — start/reconnect a stopped device (`POST
/api/devices/:id/start`); returns the refreshed row.
- `device stop <id>` — stop the device but keep its row, listed as `stopped`
  (`POST /api/devices/:id/stop`).
- `device delete <id>` — **irreversible**: tears the device down and removes
  its row from the list (`DELETE /api/devices/:id`).
- `device screenshot <id> [--out <path>]`
- `device tap <id> <x> <y>`
- `device swipe <id> <x1> <y1> <x2> <y2> [<durationMs>]`
- `device text <id> <text...>`
- `device key <id> <androidKeyCode>`
- `device logcat <id> [--lines <n>] [--filter <expr>]`
- `device clipboard get <id>` — prints the device's last-known clipboard text
  (empty if nothing has been copied or set this session). Answers from a
  cache, never a live round-trip — see
  [`docs/device-panel.md`](device-panel.md#1-mullion-device-cli) for why.
- `device clipboard set <id> <text...> [--paste]` — sets the device clipboard
  via the scrcpy control channel; `--paste` also simulates a paste after
  setting it.
- `device openurl <id> <url>` — opens an http(s) URL in the device's browser:
  `xcrun simctl openurl` on an iOS Simulator, `am start -a
android.intent.action.VIEW -d <url>` on Android. On Android a loopback URL
  (`http://127.0.0.1:<port>`) gets an `adb reverse tcp:<port> tcp:<port>` first,
  so it reaches the host running adb; the mapping is removed when the device stops
  (best-effort, within one backend run).

`x`/`y` are in the device's native **screen pixels** — the same space as a
`screenshot`, and independent of the (downscaled) live-panel stream. Every verb
takes an explicit device id — there's no implicit default device.

**Five scope-restricted operations, full scope only** (`MULLION_AUTH_TOKEN`
required — every other verb above is reachable at session scope too, since
a device is a much lower blast-radius resource than a session):
`device pair`, `device pair-and-connect`, `device pair-qr`, `device delete`, and a
**physical** `device create`/`device connect` (an emulator `device create`
stays session-reachable — the restriction is on the physical branch of the
underlying `device.create` op, not the CLI verb). See
[`docs/socket-api.md`](socket-api.md#device-automation-ops-device) for why.
MCP has no wrapper at all for `device create`/`device pair`
(`src/mcp/tools.mjs` has no `create_device`/`pair_device` tool, even though
the CLI and REST both support them) — only the CLI and REST expose those
two verbs.

### bundle

Issue #944/#945 — status/troubleshooting for the host-local, boot-time sync
of Mullion's own shipped skill/agent bundle into every detected CLI's global
config root (see [`architecture.md`](architecture.md) and
`src/services/bundle-sync.ts`). Never a precondition for the integration
working — the boot-time sync already runs automatically with no user action.

- `bundle status` — per-CLI sync status (`synced`/`not-synced`/`stale`/`n-a`/
  `disabled`) for skills and agents, plus whether each CLI's binary was
  detected on this host at all.
- `bundle resync` — re-runs the same sync the boot-time hook performs, for
  troubleshooting ("I deleted something, bring it back") or
  immediately-after-upgrade impatience. Returns `409` if
  `sessions.injectMullionBundle` is off.
- `bundle remove` — removes Mullion's bundle content from this host
  entirely (manifest-tracked paths, a legacy sweep for pre-manifest
  installs, and agy's own `mullion` MCP entry) and turns
  `sessions.injectMullionBundle` off so it stays removed on the primary.
  Issue #884-style threading propagates this setting to a new _session's_
  own ephemeral per-launch gate on a remote agent host (the
  `--plugin-dir`/`skills`/`installBundleSkills` decision each CLI
  adapter makes at launch time). Issue #1089 closed the boot-time-reinstall
  half of the remaining gap this used to have: this command now ALSO fans
  out to every registered agent host, removing bundle content there too
  and persisting a durable "disabled" flag on that host's own filesystem
  (`src/services/agent-bundle-state.ts` — an agent host has no settings DB
  of its own to read `sessions.injectMullionBundle` from) so its own
  **boot-time** global sync (`src/plugins/bundle-sync.ts`'s `onReady` hook)
  takes the removal branch on its next restart instead of silently
  reinstalling everything. Best-effort per agent host: an unreachable or
  version-skewed one is logged and skipped, never blocks the primary's own
  removal.
  **Re-enable now fans out too (issue #1128):** turning
  `sessions.injectMullionBundle` back on (Settings panel) fires
  `reenableAgentBundles` (`src/plugins/bundle-sync.ts`) on the false→true
  edge, which clears the persisted "disabled" flag on every registered agent
  host by calling the same removal route with the opposite direction —
  deliberately without also re-syncing the **primary** itself, since the
  primary reads this setting live and was never stuck the way an agent
  host's persisted flag was. Best-effort per host, same posture as the
  removal fan-out above: a host that's unreachable, or predates the
  `/internal/bundle-sync/remove` route, is logged and skipped rather than
  blocking the others — that host's bundle stays disabled until it's
  reachable or updated, and its own next boot-time sync will still consult
  its stale flag until then. No confirmation prompt at the CLI layer, same
  as `session kill`/`preview delete` — a confirming UI is the dashboard
  panel's job, not this command's.

### events

- `events tail` — subscribes to the aggregated notification-event stream and
  prints one JSON line per event until interrupted (Ctrl-C). Inside a
  session, the stream is that session's own events; `--children` adds the
  events of the sessions it spawned (including children spawned after the
  stream opened).

### history

Issue #213 (roadmap 4.7) — queries **persisted** session-event history (the
`session_events` table), a one-shot query with filters. Distinct from
`events tail` above, which is a live push feed of the in-memory ring buffer
only, not durable storage. Also distinct from `session logs` (alias `logs`)
above, which is unrelated: raw base64 PTY scrollback bytes, not notification
events at all.

- `history [--session <id>] [--kind <k>] [--since <ms>] [--until <ms>] [--limit <n>] [--cursor <c>]`
  — `--session` is the [global flag](#global-flags), not command-specific:
  omit it to query every session (full scope) or your own session (session
  scope, matching `session get`'s own default); full scope may also name any
  other session's id explicitly. `--since`/`--until` are epoch-millisecond
  bounds on the event's own timestamp. `--limit` caps the page size (server
  clamps it regardless). `--cursor` is the `nextCursor` value from a
  previous response's JSON — pass it back to fetch the next, older page.
  Wraps the `events.query` control-socket op (see
  [`docs/socket-api.md`](socket-api.md)).

History persistence itself is opt-in and off by default (Settings ->
event-persistence toggle, `sessions.eventPersistence`) — when it's off, this
command's response is `{"persistenceEnabled":false,"events":[],"nextCursor":null}`
rather than an error, so you can tell "nothing recorded because persistence
is off" apart from "nothing recorded because nothing happened yet." Turning
it on does **not** backfill: only events emitted after that moment are
captured, so a session's existing in-memory scrollback/`events tail` output
predating the toggle won't retroactively appear in `history`.

**Scope note:** persisted-history coverage is **fleet-wide**, not just
sessions this process itself spawned — the event-persistence writer
subscribes to this process's own `app.pty.onEvent()` for local sessions, and
maintains one long-lived `/internal/ws/events` subscription per enrolled
remote host (`src/services/remote-event-subscriber.ts`) independent of any
browser tab being open. See `src/plugins/event-store.ts`'s own doc comment.

### notify

- `notify --message <text> [--title <t>]` (default title: `"mullion"`) —
  writes a notification directly to the **hook** socket
  (`MULLION_HOOK_SOCKET`/`MULLION_HOOK_TOKEN`), bypassing the control socket
  entirely. Only works from inside a session (errors clearly otherwise).
  Deliberately has no `--session <id>`: hook-socket auth pins the connection
  to whichever session's token was presented, so there is no way to notify a
  _different_ session over this channel.

### status

- `status <working|done|needs_input> [--message <text>]` — self-reports this
  session's state for CLIs without a hook adapter (issue #1623). Maps onto the
  existing hook messages (`turn_start`, `progress: done`, `notification`) over
  the hook socket, so `session wait` / `sessions.wait` see it. `--message` is
  ignored for `working`, and cut at 200 chars (the output says so).
  `needs_input` also clears a prior `done`. Only works from inside a session.

### review

- `review [--pr <n>] [--force]` — asks the Mullion server to relay a review request
  to the configured reviewer (Settings → GitHub & reviews;
  currently Hermes, a review-bot that posts under its own GitHub App
  identity) for the PR of the session's project (the `reviews.request` op,
  `request_review` over MCP). Without `--pr`, the open PR for the session's
  current branch is used. **Which repository:** the CLI reads the origin
  remote and branch of the directory it is run from, so a session in one
  project that also works in another checkout (`cd ../.github && mullion
review`) asks about _that_ repository's PR with no flags. `--repo
<owner/name>` (MCP: `repo`) and `--branch` name it explicitly — they are what
  an MCP client needs, since it has no working directory to read. The server
  honours a repository only if it is the session's project's own or another
  registered Mullion project (403 otherwise); a repository the CLI merely
  _inferred_ and the server refuses is retried against the session's project,
  as before. For a repository other than the project's, pass `--pr` or
  `--branch`: the session's own branch says nothing about it. With the reviewer set to None the command exits non-zero (412). The
  Hermes API URL and key never reach the session; the prompt repository is
  optional, and an empty one uses Mullion's built-in review prompt. The
  review is dispatched asynchronously and posts to the PR in 10-30 minutes.
  **One review per pull request at a time:** a request while a review of the
  same PR is still running exits non-zero with a 409 that names the run id of
  the review already in flight — wait for it, or stop it deliberately with
  `review stop <runId>`. A request for a commit that has **already been
  reviewed** is refused the same way: there is nothing new to review, so push
  a new commit to ask for another round (or dismiss that review first). A run
  that ended `failed`, `cancelled` or `interrupted` without posting a review is
  not a review: ask again for the same head (the cooldown does not apply) and
  no empty commit is needed. "Already
  reviewed" means the head holds the content of the last commit the reviewer
  demonstrably reviewed — read from the ledger marker (the check run named by
  `reviewRelay.ledgerName`, default `Hermes review`), not from the
  review's own `commit_id`, which GitHub re-points at the head when the branch
  is rewritten — so a rewrite that changes nothing is refused, and an "Update
  branch" merge is reviewed. The marker is searched on the pull request's newest
  50 commits and on the heads it had before its last 20 force-pushes, so a rebase
  or a recreated branch that dropped the reviewed commit is still recognised
  (s3ntin3l8/.github#136). A review is a
  marker's own only if it was submitted while the run ran — between the marker's
  start and its close, and at most 90 minutes after the start, so a marker that
  was closed hours late does not claim a later, unrelated review. When the marker
  cannot be used (the check-run token lacks access, the ledger is off, or the
  marker was never closed so its run has no end) the
  review's `commit_id` is used only while that commit is not newer than the
  review; otherwise the whole diff is reviewed. The relay and the shared Hermes
  workflow must derive the same base (it goes into one idempotency key), so two
  relay settings mirror workflow inputs and have to be set together with them:
  `reviewRelay.ledgerName` is `hermes-review-ledger-name` (default `Hermes
review`; **empty = the ledger is off**, like `hermes-review-ledger: off`), and
  `reviewRelay.reviewerBotLogin` is the workflow's `mention-trigger` plus `[bot]`
  (if it is empty the relay derives no base and reviews the whole diff). A
  repeat request for the **same commit** inside the configured cooldown exits
  non-zero with a 409 as well. A session that works an **active Task Master
  task** (in progress or reviewing) is refused with a 409 for that
  task's own pull request — Task Master runs the task's review; a request
  naming a different pull request, or one made after the task is done or
  failed, is not affected. A request for a
  **new** head commit — the normal re-review after pushing fixes to a
  changes-requested review — is dispatched right away, even inside the
  cooldown window of the previous one. Once the review bot has approved,
  the next request is refused with a 409 instead: apply its suggestions and
  push without another round (small fixes do not change the verdict, and
  re-reviewing them only breeds more nits). Only the reviewer bot's own
  newest approving or changes-requesting review counts — a later
  changes-requested review, a dismissed approval or a human's approval does
  not — and `reviewRelay.reReviewAfterApproval` (`refuse`, the default, or
  `allow`) turns the guard off. `--force` (MCP: `force`) asks anyway, for a
  change that grew beyond the suggestions or a human's request. The guard is for
  agents: the dashboard's **Re-review** button is a human asking, so it is never
  refused, whatever the setting. The confirmation names the run id. A commit that has already been
  reviewed is refused the same way — there is nothing new to review, so push
  a new commit to ask for another round (or dismiss that review first).
  The relay also writes an in-flight **marker** (a check run named by
  `reviewRelay.ledgerName`, default `Hermes review`; none if it is empty) that the repository's own review workflow reads to see the
  run; only a GitHub App with Checks: Read & write can write it. When it
  cannot, the review still runs, and the confirmation ends with
  `— marker not written: <reason>` (JSON: `marker.written: false` with a
  `reason` and `message`); `review status` prints a `marker:` line. Mullion closes the marker itself
  (a once-a-minute sweep, plus `review status`) when the run finishes — `success` for a completed
  run, `failure` for a failed, cancelled or interrupted one, `neutral` after two hours — so nobody
  has to poll for the pending check to clear.
- `review status [--pr <n>] [--repo <owner/name>] [--branch <b>]` — checks a requested review: the run's
  Hermes status (`queued`, `running`, `completed`, `failed`, `cancelled`,
  `interrupted`, `stopping` while a stop is in flight, `unknown` when Hermes
  answered with something unreadable — retry later — or `not_found`), the review bot's reply or error, and whether
  a review from a bot account actually landed on the PR after the request
  (Hermes can report `completed` for a run that posted nothing, e.g. when it
  had no App credentials) — including the review's own text and a link to
  it. A review this Mullion did not dispatch (the repository's own
  workflow started it, or the server restarted) is found through the PR's
  `Hermes review` check — the ledger marker, whose `external_id` is the Hermes
  run id — and prints `(started outside this Mullion …)`. `stuck (<reason>)`
  means it will not finish on its own: `dead_run` (the marker is open but
  Hermes says the run failed, was cancelled or interrupted) and `lost_run`
  (open, past an hour, and Hermes no longer knows the run) mean nothing is
  working on it; `overdue` is a run Hermes still calls running after an hour,
  likely wedged — `review stop <runId>` stops it if you requested it. Tell the human; do not @mention the review bot, which
  only queues another run behind the stuck one — a dead run, or a workflow-started
  one still "working" past an hour, is no longer "in flight", so `review` may be
  requested again. Status also closes such an
  orphaned marker when its run finished (`success` or `failure`, `neutral` for
  a lost run past two hours), so the pending check clears — only if the GitHub
  App that wrote the marker is the one Mullion writes with. A `not_found` with a
  run id means Hermes no longer knows that run (it expired or was lost); one
  without a run id means this Mullion has no run for the PR and its head has no
  review check.
  Call it once,
  about ten minutes after requesting — a review takes 10-30 minutes, and
  asking again while one is in flight is refused (so the answer to "still
  nothing" is to wait, not to ask again). The MCP spelling of this command
  is `review_status`, and of `review` itself `request_review`.
- `review wait [<runId>] [--pr <n>] [--repo <owner/name>] [--branch <b>] [--timeout <s>]` —
  blocks (server-side, the `reviews.wait` op; MCP `wait_for_review`) until the
  requested review lands on the pull request, then prints its verdict, author,
  text and link. Without a run id it waits on the latest review of the PR
  `review status` would pick. A review the repository's own workflow started —
  the run id a refused `review` names, or a PR the workflow reviewed when it
  opened — is waited on too: the wait adopts it from the head's ledger marker
  (the PR flags say where to find it, else the session's PR). It also ends when
  the run failed (`failed`, with Hermes' status), when a newer run replaced it
  (`superseded`), or when no run is known (`not_found`). A workflow review that
  has already finished with no review Mullion can see answers at once
  (`untracked`, with its state). An adopted run lives
  only as long as a wait on it: everywhere else (the request guard, `review
status`, Settings) it stays the workflow's run. `--timeout` is in
  seconds (default 600, max 3600); on a timeout it says whether to wait again or
  — when Mullion cannot see the review land (no GitHub token, no PR poller entry,
  or a run Hermes finished that posted nothing) — to run `review status` once. It
  only watches: it never requests a review, so waiting is always safe. Each
  tick reads the relay's run index and the PR poller's cache, never GitHub or
  Hermes; a run being waited on has its Hermes status refreshed by the
  once-a-minute marker sweep.
- `review stop <runId>` — stops a run **this session** dispatched; another
  session's run is refused (403). Operators can stop any tracked run from
  Settings → GitHub & reviews → Recent reviews.

`review`, `review status` and `review wait` work for local and remote-hosted projects — a
remote session's branch is resolved on the host that owns it. `review stop`
takes a run id and does not look at the project.

### triage

- `triage --issue <n> [--repo <owner/name>]` — asks the Mullion server to relay an issue triage to
  the configured reviewer (Settings → GitHub & reviews; currently
  Hermes) for an issue in the session's project (the `triage.request` op,
  `request_triage` over MCP). The issue number is required: unlike a pull
  request, there is no "current issue" to infer from the session's branch.
  The repo defaults to the session's project's; `--repo <owner/name>` (or the
  directory the CLI is run from) names another registered project's repo, on
  the same rules as `review`.
  The triage is dispatched asynchronously and posts its findings as a
  comment on the issue within a few minutes; a repeat request for the same
  issue inside the configured cooldown exits non-zero with a 409. The
  confirmation names the run id, and carries a warning when the issue is
  closed (the triage still goes out).
- `triage status --issue <n> [--repo <owner/name>]` — troubleshoots a requested triage: the run's
  Hermes status, the triage bot's reply or error, and whether a comment
  actually landed on the issue after the request — including the comment's
  own text and a link to it. The comment is matched by the marker Mullion's
  own triage prompt asks for ("## Triage"); with a custom prompt that does
  not use the marker, the newest comment after the request by the reviewer
  bot (`reviewRelay.reviewerBotLogin`; any bot if it is empty) is reported
  instead, and the output says so — it may be another comment of that bot's
  rather than the triage (the issue-comment counterpart of a review has no
  head commit to pin it to). Another bot's comment is never reported when a
  reviewer bot login is set; when such a comment is why nothing shows up, the
  output names its author ("ignored a comment by …"), which is also how a
  mistyped login shows.
  `not_found` means this Mullion has no run for the issue (nothing was
  requested here, or the server restarted).
- `triage stop <runId>` — stops a run **this session** dispatched (the same
  op as `review stop` — a relay run is stopped by its id, whatever kind it
  is); another session's run is refused (403).

`triage` works for local and remote-hosted projects, exactly like `review`.

### mcp

- `mullion mcp` — execs `dist/mcp/server.mjs` (`src/mcp/server.mjs` in dev),
  Mullion's stdio MCP server. Equivalent to invoking that file directly.
  Registration into the launched agent's own MCP config happens
  automatically for all four CLIs Mullion hosts (Claude Code, opencode,
  Codex, agy) — see [`docs/agent-hooks.md`](agent-hooks.md)'s per-CLI
  capability matrix; running `mullion mcp` by hand (as an operator, with
  `MULLION_AUTH_TOKEN` set) is a separate, full-scope use of the same
  binary.

53 tools total (`src/mcp/tools.mjs`'s `TOOLS` array). Four
(`promote_to_worktree`, `report_status`, `use_browser`, `browser_action`) are **hook-socket**
tools, a different transport — see [`docs/agent-hooks.md`](agent-hooks.md).
The other 49 each thinly wrap a control-socket op —
[`docs/socket-api.md`](socket-api.md#ops)'s canonical Ops table is the
single list of which op each one wraps and at which scope, rather than
duplicating that list here. Two of those 24
(`get_project_tooling`/`set_project_tooling`) are operator-side tools for
automating the same per-project row the Mullion Briefing panel edits in the
UI — `get_project_tooling` is reachable at session scope, `set_project_tooling`
is full scope only; see [`docs/agent-context.md`](agent-context.md). Note:
the `set_project_tooling` MCP tool surfaces a partial-failure upsert as a
generic tool error — the CLI is the right surface if a caller needs to see
which field rejected (the per-field `ok`/`status`/`error`).

**Scope applies here too.** Claude Code's auto-injected MCP config
(`buildClaudeMcpConfig`) only ever carries the session-scoped
`MULLION_HOOK_TOKEN` as this server's control-socket credential — deliberately,
per [Authentication and scope](#authentication-and-scope) below: writing the
full-scope `MULLION_AUTH_TOKEN` into a per-session config file would let any
agent read its own operator credential straight off disk. So from inside a
normal agent session **when authentication is enabled**,
`list_projects`/`create_preview`/
`delete_preview`/`list_previews`/`set_project_tooling` reply with a scope
error (same message as the CLI's own, above) rather than succeeding —
they're for a client that sets `MULLION_AUTH_TOKEN` itself (e.g.
`mullion mcp` run directly by an operator). `start_dock_session` /
`stop_dock_session` are session-reachable for the caller's own project
(another project's dock stays full scope). `get_scrollback` (defaults to
the caller's own session; returns the rendered screen text by default, `mode: "raw"` for the byte stream), `list_actions` (defaults to the caller's own
project), and `get_project_tooling` (same default, and full-scope-only only
for its write counterpart `set_project_tooling`) are reachable at session
scope and work normally from inside a session regardless. **When
authentication is
disabled** (`isAuthEnabled(app.config)` false — the `0600` socket mode, or
on Windows the named pipe's access list once narrowed, is the only gate in
that mode, same posture plain HTTP already takes), every
handshake resolves to full scope, so all of the above are reachable from
inside a session too — this isn't new to these tools, it's the existing
socket-wide posture from `docs/socket-api.md`.

### config

- `mullion config` — prints the resolved socket path, which env var supplied
  the token (or none), the session id you're running inside (if any —
  `MULLION_SESSION_ID`, omitted when run outside a session), whether the
  socket is reachable, and the resolved scope (`full`/`session`) determined
  by probing a full-scope-only op. Useful for debugging the [scope
  trap](#authentication-and-scope) below.

## Settings and hosts

`mullion settings get [<key>]` and `mullion settings set <key> <value>` read and
change settings; the value is read as JSON, else as a plain string.
`mullion hosts list [<hostId>]` and `mullion hosts install|update <hostId>
<cli|mullion>` list hosts and change their software. `mullion hosts set <hostId>
<key> <value>` sets a host's `browserEnabled` or `emulatorGpu`, or
`autoUpdate.<cli>`. Secrets, a host's project folders and agents'
permissions stay with the user (see the agent guide, "Settings and hosts").

## Models

`mullion models [--agent <claude|codex|opencode|agy|mcode|grok>]` prints the models the **primary** host's CLIs can be spawned with (`model` / `smallModel` on `spawn_child_session`), and what each tier means for them (`tiers`). Claude's list is static; the others come from the same catalogs as Settings. A CLI that is not installed is a row with `error` set, not a failed command. This does not describe a remote agent host. The MCP tool is `list_spawn_models`.

## Authentication and scope

See [`docs/agent-guide.md`](agent-guide.md) for the same scope model written
for an in-session agent reading it directly (issue #405) — this section is
the authoritative source it points back to.

Every session's own environment carries `MULLION_HOOK_TOKEN` (injected by
`pty-manager.ts`), which authenticates at **session scope**: pinned to that
one session, sufficient for everything a session-scoped agent needs to do to
itself (`session get/rename/logs`, the full `browser` subcommand,
`project actions`, `events tail`, `history` — restricted to its own
session's events). It is never sufficient for **full-scope**
ops — `session create`, `session kill` of anything but your own child,
`project list/dock`, `preview *` and `mcp`-adjacent listing — because
`MULLION_AUTH_TOKEN` is deliberately stripped from every spawned session's
environment (`src/services/session-env.ts`) so a session can never mint itself
operator credentials. (`session list`, `task list` and `task get` work at
session scope, read-only, for your own project and, for a coordinator, for
targets that accept it. So do your own project's `dock list`/`start`/`stop`,
`session spawn-child`, and most of `device`; another project's dock stays
full scope.)

Running a full-scope-only command from inside a session fails with a message
naming which token was used and what to do about it:

```
not permitted for this connection's scope (connected via MULLION_HOOK_TOKEN).
This command needs full scope — set MULLION_AUTH_TOKEN, or run it from
outside a session (session env only ever carries MULLION_HOOK_TOKEN).
```

`mullion config` reports the resolved scope directly rather than making you
find this out by trial and error.

### Running `mullion` from your own shell

An operator who wants full scope needs `MULLION_AUTH_TOKEN`, the static token in
the install's `.env` (see [`docs/auth.md`](auth.md)):

- **A terminal outside Mullion:** `export MULLION_AUTH_TOKEN=<token>`. With
  authentication disabled the `0600` socket alone grants full scope.
- **A shell Mullion started (a session):** its env carries only
  `MULLION_HOOK_TOKEN`, so it is session scope. Exporting `MULLION_AUTH_TOKEN`
  yourself in that shell gives it full scope (the CLI prefers it), and so does
  anything that runs in it, so do this in a plain shell, not one an agent is
  using. `mullion config` shows the scope.
- **An OIDC-only install** has no static token, so no shell can reach full scope:
  add `MULLION_AUTH_TOKEN` to the `.env` (it coexists with OIDC) or use the web UI.

`mullion task list` prints every task, archived ones included (marked
`archived`); `--archived` lists only those, and `--status` and `--project`
narrow it further.
