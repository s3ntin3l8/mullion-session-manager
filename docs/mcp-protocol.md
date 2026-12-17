# MCP protocol revisions: what Mullion's MCP server speaks, and what comes next

This document records which MCP protocol revision Mullion's own MCP server
(`src/mcp/server.mjs`) speaks today, why, and what was decided about MCP
revision **2026-07-28**, the TypeScript SDK v2, the **tasks** extension and
the **skills** extension. The decision rests on a spike run on 2026-11-30.
The evidence is below, and trimmed wire transcripts are in the
[appendix](#appendix-trimmed-transcripts).

**Decision in short**

- **Stay hand-rolled. Do not adopt SDK v2.** SDK v2 does serve both eras from
  one stdio process (Q1), and one handler covers elicitation in both (Q3).
  But it has **no server-side tasks implementation** (Q2): the tasks
  surface has to be hand-written either way. The SDK would also add about
  17 MB to every production install, including remote and Windows agents
  (Q4). By the spike's decision rule (adopt the SDK only if Q1, Q2 and Q3
  hold), that means hand-roll.
- **Dual-era: go, and shipped.** Three of the five CLIs Mullion launches
  already probe for 2026-07-28: Claude Code 2.1.331, opencode 2.4.1 and agy
  1.5.20. Codex and mcode stay on the legacy handshake, so the server keeps
  answering `initialize`. Delivered by
  [#3640](https://github.com/s3ntin3l8/mullion-session-manager/issues/3640);
  [what the server speaks](#what-the-server-speaks-today-and-why) and
  [what was observed against the real CLIs](#dual-era-verified-against-the-real-clis)
  are below.
- **Tasks: go, and shipped** for `wait_for_session` and `wait_for_review`
  ([#3641](https://github.com/s3ntin3l8/mullion-session-manager/issues/3641)).
  The path is gated per request on the client's declared capability, and the
  blocking wait stays the fallback. An interactive, logged-in Claude Code
  2.1.331 declares the extension and was run against it; see
  [Tasks, as shipped](#tasks-as-shipped).
- **Skills over MCP: not now.** The reasons and the conditions for revisiting
  are [below](#skills-over-mcp-not-now).

## What the server speaks today, and why

`src/mcp/server.mjs` is a hand-rolled, newline-delimited JSON-RPC 2.0 server
over stdio. Since [#3640](https://github.com/s3ntin3l8/mullion-session-manager/issues/3640)
it speaks **both eras from one process**, and `src/mcp/protocol.mjs` holds the
rules that pick between them. Nothing in `protocol.mjs` does I/O, so it is
unit-tested directly; `server.mjs` only wires it to stdio.

The era is chosen per process, from the opening exchange:

| Opening                                         | Era                                                                   |
| ----------------------------------------------- | --------------------------------------------------------------------- |
| `initialize`                                    | legacy for the whole process                                          |
| any first request with no 2026-07-28 claim      | legacy (a client that skips `initialize`, as before)                  |
| a request with no claim after a modern pin      | `-32602` (every modern request must carry it)                         |
| a request with a valid 2026-07-28 `_meta` claim | modern                                                                |
| `server/discover`, then `initialize`            | legacy: a probe is a state, not a pin, so the client's fallback works |
| `initialize` after a modern pin                 | `-32022` `{supported: ["2026-07-28"], requested}`                     |
| a claim for any other version                   | `-32022`, and nothing is pinned                                       |

Notifications never pin an era. Unknown and removed ones (agy sends
`notifications/roots/list_changed` on a modern connection) are ignored.

- **Legacy** (`initialize`): echoes the requested version when it is
  `2025-11-25` or `2025-06-18` (Codex asks for the latter), and answers
  `2025-11-25` otherwise. Handlers share what `initialize` kept.
- **Modern**: `server/discover` returns `supportedVersions`, `capabilities`
  and `instructions`. Every result carries `resultType` and the server's
  identity in `_meta`; `tools/list` and `server/discover` also carry
  `ttlMs: 0` and `cacheScope: "private"` (opencode rejects a list without
  them). Each request's own `_meta` supplies the client's details to the
  per-call context, in place of what `initialize` kept.
- **No server-to-client requests on the modern era.** `ctx.request()`
  refuses there. A tool that needs the human ends the call with an
  `input_required` result and reads the answer when the client retries (next
  section).
- `MULLION_MCP_PROTOCOL=legacy` in the server's own environment turns the
  modern era off: `server/discover` is then an unknown method (as before
  #3640), and any other request that claims 2026-07-28 before `initialize`
  gets `-32022` rather than an unstamped result. **No adapter sets it**, so
  it is a hand-edit or test lever today. `modernEnabled(env)` in
  `protocol.mjs` is also the one place a per-host gate would go.

### Asking the human, in both eras

`confirmWithHuman` (`src/mcp/confirm.mjs`) is the one function every
destructive tool calls, and it picks the path from the call's context:

- **Legacy:** sends `elicitation/create` on the open connection and waits.
- **Modern:** throws `InputRequired`, which `server.mjs` turns into
  `{resultType: "input_required", inputRequests: {confirm: <the question>},
requestState}`. The client shows the dialog and retries the same
  `tools/call` with `inputResponses` and the `requestState` it was given. The
  handler runs again **from the top**, finds the answer and goes on, so a
  tool that asks must ask before it does anything with a side effect (all
  four do: `kill_child_session`, `delete_device`, `close_task`,
  `set_dock_config`).

The spec treats `requestState` as attacker-controlled. It is an HMAC, keyed
by a per-process random key (a stdio retry reaches the same process, so no
durable key is needed), over the tool name, the arguments, the exact
question, the time it was issued and a random nonce, valid for ten minutes. An answer only
counts when the state verifies, so a "yes" cannot be moved onto a different
call or a different child, and each state carries one answer: replaying a
retry asks again. A missing, forged, stale, spent or mismatched state is not
an error: the question is asked again, and nothing runs.

It is plain JavaScript with no dependencies beyond `client.mjs`, `tools.mjs` and `protocol.mjs`.
The build copies `src/mcp/*.mjs` verbatim into `dist/mcp/`. Every adapter
launches it as `node $MULLION_HOME/current/dist/mcp/server.mjs`
(`resolveMcpServerPath()`, `src/services/hook-adapters/shared.ts`), on the
primary and on every agent host. Five CLIs launch it: Claude Code
(`--mcp-config`), Codex (`-c mcp_servers.mullion.*`), opencode
(`OPENCODE_CONFIG_CONTENT`), agy (host-wide `~/.gemini/config/mcp_config.json`)
and mcode (a host-global plugin). See [`agent-hooks.md`](agent-hooks.md).

2025-11-25 was the latest revision when the server was written. It is still
the revision every one of those five CLIs can speak.

### A large, untrusted argument: `show_html`

`show_html {title, html}` is an ordinary `tools/call` whose `html` argument can be
up to 512 KiB (checked in bytes of UTF-8, in the tool, the CLI and the op). It needs
neither elicitation nor a task: the call returns once the primary has stored the item
(`sessions.show_html` on the control socket, full or session scope, always the calling
session). The text is stored, never interpreted or served as a document; the dashboard
renders it in an `<iframe sandbox="" srcDoc>`, so the tool description tells the agent
to send static HTML, CSS and inline SVG only. The control socket's 2 MiB line cap
leaves room for a 512 KiB body after JSON escaping.

## The 2026-07-28 revision in one paragraph

Revision 2026-07-28 ([lifecycle](https://modelcontextprotocol.io/specification/2026-07-28/basic/lifecycle),
[changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog))
removes the `initialize` handshake. Instead:

- Every request carries `_meta["io.modelcontextprotocol/protocolVersion"]`,
  `…/clientCapabilities` and `…/clientInfo`.
- Servers MUST implement `server/discover`. It returns `supportedVersions`,
  `capabilities`, `ttlMs` and `cacheScope`.
- Every result carries `resultType`, which has three values: `complete`,
  `input_required`, and `task` (the tasks extension's `CreateTaskResult`).
  A task handle is `resultType: "task"`, not `complete` with a task field.
- An unsupported version is answered with `-32022`, with
  `data: {supported, requested}`.
- Server-to-client requests are gone. Elicitation, sampling and roots ride
  `InputRequiredResult` (`inputRequests`) plus a client retry carrying
  `inputResponses` (MRTR).
- `ping`, `logging/setLevel` and `notifications/roots/list_changed` are
  removed.

A stdio client that speaks both revisions SHOULD probe with `server/discover`
first, and fall back to `initialize` on any error or silence. On stdio, the
era is selected **per process**: an `initialize` selects legacy semantics for
the whole process, and a modern opening pins the process to the modern era.

## Findings

### Q1: Can SDK v2 serve both eras from one stdio process? Yes, chosen per connection

`@modelcontextprotocol/server@2.4.0` ships
`serveStdio(factory, { legacy: "serve" })`, and it chooses the era for the
connection from the opening exchange:

- An `initialize` request, or any message with no `_meta` claim, pins a
  legacy instance from the factory (`factory({ era: "legacy" })`).
- A request carrying a valid 2026-07-28 claim pins a modern instance.
- A `server/discover` probe creates a modern instance in a "probe" phase.
  If the client then sends `initialize`, the probe instance is discarded
  and a legacy instance takes over, which is the spec's fallback path. A
  probe followed by any other modern request pins modern.
- After a modern pin, a later `initialize` is answered `-32022` with
  `supported: ["2026-07-28"]`.

So the era is chosen when the connection opens, not on every request. That
matches what the spec allows on stdio. It is enough for Mullion, because
each CLI spawns its own server process. A scripted raw-wire client exercised
all four openings against a tiny SDK-v2 server: legacy, modern, probe then
legacy fallback, and an unsupported version (`2099-01-01` → `-32022`).
Transcripts A to D are in the appendix.

### Q2: Does SDK v2 implement the tasks extension server-side? No

- `@modelcontextprotocol/server@2.4.0` has no task store and no task
  lifecycle. The v2 changelog says the 2025-11 experimental tasks feature
  (`TaskManager`, `taskStore`) was removed, because "Tasks are now
  Extensions Track". The migration guide
  (`docs/migration/support-2026-07-28.md`) lists the task wire types as
  deprecated vocabulary only.
- SDK PR #2599 added one hook: a server may register `tasks/get` and
  `tasks/cancel` on a 2026-07-28 connection **if it passes explicit
  schemas** (`setRequestHandler("tasks/get", { params }, handler)`).
  Registered the two-argument way, both answer `-32601` on the modern era,
  which the spike observed. `tasks/update` is not a spec method in either
  era, so it always needs the schema form.
- `@modelcontextprotocol/ext-tasks@0.2.3` (the extension's reference
  package) is requester-side: a client session API for calling tools that
  may become tasks. Its `./receiver` export is a **client-side** receiver
  for the 2025-11-25 server-to-client task flow (sampling and elicitation).
  Neither gives a tool server a task store.

**What does work:** hand-wired `tasks/get`, `tasks/update` and
`tasks/cancel`, plus a `tools/call` handler that returns
`{ resultType: "task", taskId, status: "working", createdAt, lastUpdatedAt,
ttlMs: null, pollIntervalMs: 10000 }`, worked through SDK v2 on the modern
era (transcript B). All four results (`CreateTaskResult`, `GetTaskResult`
working and completed, `CancelTaskResult`) validated against `ext-tasks`'
own `core/v2` Zod schemas. SDK v2 inserted an extra `content: []` into the
`CreateTaskResult`, which the schema tolerates.

**External state and stateless ids.** The spec only says `taskId` is "a
unique taskId" and "a durable handle", with no format. In the spike the
task id was `base64url(JSON.stringify({k: "review", id: "pr-42"}))`, and
`tasks/get` decoded it and read the (fake) backend. The stdio process kept
no task state at all, which is what Mullion needs, because that process dies
with the CLI. Since the SDK supplies none of the tasks logic, a stateless
id is equally easy to do without it.

### Q3: Elicitation in both eras. One SDK handler covers both; Mullion adds it in #3647 and its modern branch in #3640

In SDK v2, a tool handler returns
`inputRequired({ inputRequests: { confirm: inputRequired.elicit({...}) } })`
and reads the answer on re-entry with
`acceptedContent(ctx.mcpReq.inputResponses, "confirm", schema)`.

- **Modern era:** this goes out as an `InputRequiredResult`
  (`resultType: "input_required"`, `inputRequests.confirm.method:
"elicitation/create"`). The client retries the `tools/call` with
  `inputResponses`, and the handler completes.
- **Legacy era:** the SDK's default-on "legacy shim" turns the same return
  value into a real server-to-client `elicitation/create` request on the
  open connection, waits for the response, and re-invokes the handler.

The spike observed both paths (transcripts A and B). The push-style
`server.elicitInput()` throws on a modern-era instance and points to
`inputRequired`. So one handler API covers both eras, but only if it is
written in the MRTR style.

Mullion's tools did not elicit when the spike ran. Two open PRs change that:

- #3643 (branch `feat-mcp-request-context`) gives each tool call a per-call
  context. Its `ctx.request()` sends server-to-client requests.
- #3647, stacked on #3643, uses that context: `confirmWithHuman` in
  `src/mcp/confirm.mjs` asks the human to confirm destructive tools with
  `elicitation/create`.

Both are legacy-era paths. On the modern era a server MUST NOT write
requests to stdout, so `ctx.request()` stays legacy-only. #3640 adds the
modern branch in `confirm.mjs`: return `input_required` with an
`elicitation/create` input request, and finish the tool when the client
retries with `inputResponses`. That is the hand-rolled equivalent of the
SDK's shim, and it is small.

### Q4: Packaging. It resolves everywhere, but adds ~17 MB per install

**Resolution.** `dist/mcp/server.mjs` runs from
`$MULLION_HOME/current/dist/mcp/`, and Node walks up to the release
directory's `node_modules`. Every install path runs `npm ci --omit=dev` in
that directory (`deploy/install.sh`), including agent hosts (the same
package in `MULLION_ROLE=agent`, see [`multi-host.md`](multi-host.md)) and
Windows agents (`mullion-install.ps1` → `install.sh` under Git Bash). So a
new **runtime** dependency would resolve on the primary, on remote agents
and on Windows. The SDK is pure JavaScript with no native modules.

**Size.**

- `@modelcontextprotocol/server` plus `@modelcontextprotocol/core` add
  about 8.4 MB unpacked (2 packages, a 1.7 MB tarball).
- `zod` is only a **devDependency** in this repo, so
  `npm ls zod --omit=dev` is empty. A production install would pull zod
  too, another 8.2 MB.
- That makes about 17 MB per install, on every host.

**Compatibility.** There is no conflict: the SDK wants `zod ^4.2.0` and the
repo pins `^4.6.7`, which dedupes in a dev install. The SDK needs Node
`>=20`, and Mullion requires `>=26`.

**Startup.** The median time to the first `initialize` result was 112 ms
for an idle SDK-v2 server, against 34 ms for today's hand-rolled server
(5 runs each, Node 26.5). That cost is paid on every session launch, for
every CLI.

### Q5: What each CLI sends, and who negotiates 2026-07-28

Each CLI was pointed at a logging stub server under a **throwaway** `HOME`
and config directory (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, opencode's
`XDG_*`), a throwaway project directory and `env -i`. The runs used commands
that need no login (`claude mcp list`, `opencode mcp list`) or ones that
connect MCP before failing auth (`codex exec`, `agy -p`). No real config or
session was used. mcode was **not launched**, per the AGENTS.md isolation
rule (mcode is the CLI that rule was written about), so its row is read from
its installed bundle, not observed. The stub answered `server/discover` in one run
(`dual`) and `-32601` in another (`legacy`).

| CLI (version)       | Probes `server/discover`?                               | `clientInfo` (name / version)                         | Legacy `initialize` version | Declared capabilities (observed)                                       |
| ------------------- | ------------------------------------------------------- | ----------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------- |
| Claude Code 2.1.331 | yes → modern if offered                                 | `claude-code` / `2.1.331` (title `Claude Code`)       | `2025-11-25`                | `roots{listChanged}`, `elicitation{form,url}`                          |
| opencode 2.4.1      | yes → modern if offered                                 | `opencode` / `2.4.1`                                  | `2025-11-25`                | `elicitation{form,url}`, `roots`, ext `io.modelcontextprotocol/events` |
| agy 1.5.20          | yes → modern if offered                                 | `antigravity-client` / `v1.0.0`                       | `2025-11-25`                | `elicitation{form,url}`, `roots{listChanged}`                          |
| Codex 0.172.0       | no                                                      | `codex-mcp-client` / `0.172.0` (title `Codex`)        | **`2025-06-18`**            | `elicitation{form,url}`, experimental `codex/auth-change`              |
| mcode 0.7.6         | no (bundled SDK v1, newest version string `2025-11-25`) | `mavis-local-runtime-mcp` / `1.0.0` (from its bundle) | (v1 SDK default)            | `roots{listChanged:false}` (from its bundle)                           |

What this means for Mullion:

- **The premise "Codex/opencode/agy stay legacy" is mostly wrong.** Only
  Codex (with mcode) is legacy-only. opencode and agy go modern as soon as the
  server answers `server/discover`, so shipping dual-era moves **three**
  CLIs onto the new path at once.
- **Modern clients validate strictly.** opencode 2.4.1 rejected a
  `tools/list` result that lacked `ttlMs`/`cacheScope` with
  `Invalid result for tools/list`, and reported the server as failed. SDK v2 fills in
  `ttlMs: 0, cacheScope: "private"` on its own. A hand-rolled server must
  do the same on every result whose 2026-07-28 type carries them.
- **agy sends `notifications/roots/list_changed` on a modern connection**,
  although that notification was removed in 2026-07-28. The server must
  silently ignore unknown notifications, which it already does.
- **Codex asks for `2025-06-18`.** Mullion answers `2025-11-25` anyway, and
  that works in production today. The spike's stub echoed `2025-06-18`, so
  it did not observe the mismatch itself. A spec-correct dual-era server should answer with the
  requested version when it supports it.
- **Claude Code negotiates 2026-07-28 over stdio.** Its docs add that it
  "can skip asking a stdio server for 7 days" unless
  `MCP_PROTOCOL_NEGOTIATION` is set. After the dual-era server ships, a
  host's Claude Code may keep using legacy for up to a week, unless the
  adapter sets `MCP_PROTOCOL_NEGOTIATION=auto`.
- **Tasks are not declared by any probed client.** That includes Claude
  Code, which is documented to support them (v2.1.304+, revision
  2026-07-28, stdio included, "Anthropic has turned MCP tasks on for your
  kind of session", and "a one-shot `claude -p` run doesn't get MCP
  tasks"). The probe was an unauthenticated health check, so this is
  **inconclusive**, not negative. The tasks follow-up therefore gates on the
  per-request `clientCapabilities.extensions["io.modelcontextprotocol/tasks"]`
  and opens with a check in a real, logged-in interactive session. **That
  check is now done, and it is positive: see
  [Dual-era, verified against the real CLIs](#dual-era-verified-against-the-real-clis).** Its
  `pollIntervalMs` of 10000 is inside Claude Code's documented clamp
  (250 to 30000 ms). Claude Code sends `tasks/cancel` when Claude or the
  person stops a task, but not on exit.
- **What tasks add over Claude Code's own backgrounding.** Claude Code
  already moves a main-conversation MCP call that runs past two minutes into
  a background task, and #3643 raises the Claude Code wait default to 900 s
  to use that. Tasks add three things on
  top: the wait no longer holds a JSON-RPC call open (and with it the
  control-socket connection) for up to 15 minutes, there is an explicit
  cancel that stops only the waiting, and the poll is driven by the server's
  `pollIntervalMs`. The spike did not establish whether Claude Code's
  two-minute backgrounding still applies on a 2026-07-28 connection. #3640
  checked it, and it does.

## Dual-era, verified against the real CLIs

Run when #3640 landed, against the real `server.mjs` (through a thin wrapper
that logs every wire line), each CLI under a throwaway `HOME` and config
directory. The unit and subprocess tests also drive the server with the
SDK's own client (a devDependency), but a green SDK client is not a green
opencode, so the real CLIs were run too.

| CLI (version)       | Observed against the new server                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code 2.1.331 | `server/discover` answered, then `tools/list` with the 2026-07-28 claim; `claude mcp list` reports Connected. **Modern.**                                                                                                                                                                                                                                                                                                                           |
| agy 1.5.22          | `server/discover` answered, `notifications/roots/list_changed` ignored, `tools/list` with the claim returned the full tool list. **Modern.**                                                                                                                                                                                                                                                                                                        |
| Codex 0.172.0       | `initialize` with `2025-06-18` is now answered `2025-06-18` (it was forced to `2025-11-25`), then `tools/list`. **Legacy.**                                                                                                                                                                                                                                                                                                                         |
| opencode 2.4.1      | `server/discover` answered (with the tasks extension advertised), then `tools/list` with the 2026-07-28 claim; opencode accepted the stamped list and its server reports `mullion` `connected` with 52 tools. **Modern.** Run later than the others, on `main` at `79d108a8` (with #3716's tasks extension), in isolation, never against the background service ([#3709](https://github.com/s3ntin3l8/mullion-session-manager/issues/3709), below). |
| mcode 0.7.6         | Not launched (AGENTS.md isolation rule). Legacy-only, so unaffected.                                                                                                                                                                                                                                                                                                                                                                                |

**opencode, isolated (#3709).** `opencode mcp list` talks to the user's
background opencode service by default, and `--standalone` answered "No MCP
servers configured". What worked: a **private** `opencode serve` under a
throwaway environment, and the CLI pointed at it.

```sh
T=$(mktemp -d) && mkdir -p $T/home $T/xdg/config/opencode $T/run $T/tmp
iso() { env -i PATH="$PATH" HOME=$T/home XDG_CONFIG_HOME=$T/xdg/config \
  XDG_DATA_HOME=$T/xdg/data XDG_STATE_HOME=$T/xdg/state XDG_CACHE_HOME=$T/xdg/cache \
  XDG_RUNTIME_DIR=$T/run TMPDIR=$T/tmp "$@"; }
# $T/xdg/config/opencode/opencode.json: {"mcp": {"mullion": {"type": "local",
#   "command": ["node", "<wire logger>"], "environment": {...}, "enabled": true}}}
iso opencode serve --hostname 127.0.0.1 --port 47123 --print-logs   # prints its password
iso env OPENCODE_PASSWORD=<password> opencode mcp list --server http://127.0.0.1:47123
iso env OPENCODE_PASSWORD=<password> opencode api --server http://127.0.0.1:47123 mcp.list
```

`opencode debug paths` under `iso` confirms every data, config, state, cache
and log path is inside `$T`. The `mcp list` call starts the connection:
the wire log shows `server/discover`, then `tools/list` with the claim, and
the private server logs `mcp connected server=mullion tools=52`. Its API
(`mcp.list`) then reports `{"name": "mullion", "status": {"status":
"connected"}}`. The `opencode mcp list` CLI itself still printed "No MCP
servers configured": in 2.4.1 that command does not show a server the
`mcp.list` API reports connected (`opencode debug config` shows the entry
resolved as `mcp.servers.mullion`), so read the API, not the CLI. No
`tools/call` was made: opencode only calls a tool for a model, and the
throwaway environment has no login. A call result is stamped by the same
`respondResult` path as `tools/list`, which the subprocess tests cover.

**Claude Code still backgrounds a long call on the new era.** An
authenticated, interactive Claude Code 2.1.331 (Haiku 5.5, Claude Max, run in
tmux, `--strict-mcp-config`, the real server with `MULLION_MCP_HOST=claude-code`
and a fake control socket that held a `sessions.wait` for 200 s) called
`wait_for_session`. The connection had negotiated 2026-07-28 (the log shows
`server/discover`, then every request carrying the claim). At 2 min 4 s the
UI read "The wait on session 5 is still running in the background" with "1
MCP task still running"; when the socket answered, Claude Code reported
"MCP task … (mullion/wait_for_session) completed" and the agent went on to its
final reply. So #3643's design, one long wait that Claude Code backgrounds,
holds on the new era.

**That same interactive session declares the tasks extension.** Its
`tools/call` carried
`clientCapabilities: {roots, elicitation: {form, url}, extensions: {"io.modelcontextprotocol/tasks": {}}}`.
The spike's unauthenticated `claude mcp list` did not, which is why the
result was inconclusive. This answers the first item of
[#3641](https://github.com/s3ntin3l8/mullion-session-manager/issues/3641)
for Claude Code. It is one interactive session on one account, so the tasks
path keeps its per-request capability gate.

**`MCP_PROTOCOL_NEGOTIATION`: Mullion does not set it.** It is Claude Code's
own client setting, read by the CLI, not by the MCP server, so the adapter's
server `env` block is the wrong place for it. Setting it would mean putting
it in the launched CLI's environment, which nothing does for any other
Claude Code variable. And it was not needed to get the new era here: with it
unset, the first `claude mcp list` against the new server negotiated
2026-07-28. (The Claude Code binary also appears to gate stdio negotiation
behind its own feature flag, judging by the strings in it; that was not
tested.) Claude Code's docs say it "can skip asking a stdio server for 7
days" after seeing a legacy-only answer, so a host that upgraded Mullion
within the last week may stay on the legacy handshake until that lapses. That
is harmless, since both eras work, and this was not observed either way.
Revisit if a host is seen staying on legacy for good.

## Tasks, as shipped

`src/mcp/tasks.mjs` (pure, unit-tested) and the `tasks/*` cases in
`server.mjs`. Only `wait_for_session` and `wait_for_review` are
task-eligible.

- **When.** A modern request whose `clientCapabilities.extensions` carries
  `io.modelcontextprotocol/tasks`, for an eligible tool, while the process
  holds fewer than 16 live tasks. Otherwise the call blocks, as before. The
  legacy era answers `tasks/*` with `-32601`. `server/discover` advertises
  `extensions: {"io.modelcontextprotocol/tasks": {}}`.
- **Grace first.** `tools/call` starts the wait and gives it 1.5 s. A bad
  argument, a refusal (403) or an answer that is already there (a landed
  review, a child already done) comes back as the plain result. Anything
  still waiting becomes `{resultType: "task", taskId, status: "working",
createdAt, lastUpdatedAt, ttlMs: null, pollIntervalMs: 10000}`.
- **The wait is held, not re-issued.** The task's tool call runs **once**,
  with the task's whole timeout (the long default, 900 s or 1500 s, on any
  host: a task holds no JSON-RPC call open, so a client's per-call cap does
  not apply). `tasks/get` waits at most 5 s on that call's outcome, then
  answers `working`. This departs from #3641's first sketch (a short
  `reviews.wait` per poll) on purpose: every `reviews.wait` starts by
  resolving its target, which is a GitHub/Hermes read unless the caller names
  a run this Mullion dispatched, and a run adopted from the repository's own
  workflow lives only while something waits on it. One held wait reads
  GitHub once, at the start, and its ticks are in memory, exactly as the
  blocking tool's are.
- **Stateless ids, the held wait as a cache.** `taskId` is
  `mt1.<base64url JSON>`: a tool code, the creation time and deadline (to
  the second), a nonce, and the wait's arguments positionally. A `tasks/get`
  for an id the process does not hold (the CLI restarted the server) rebuilds
  the wait from the id, with what is left of the deadline, and at least one
  second to read the status once. The id is **not signed**: the stdio
  process only ever acts with its own session's token, and the backend
  scope-checks every op (session scope waits only on its own children and on
  review runs it may ask about), so a forged id buys nothing a direct tool
  call would not. An id the server cannot read is `-32602`.
- **128 characters.** Claude Code refuses a longer `taskId`: it rejects the
  whole handle as malformed and cancels the task (observed: zod
  `too_big, maximum 128` in its MCP log). A call whose arguments would not
  fit (a `wait_for_review` naming a long repository and branch) gets a short
  `mt1h.<nonce>` id that only this process can answer; after a restart its
  poll answers `failed` with "call the tool again".
- **Outcomes.** A settled wait is `completed`, and its `result` is the
  `CallToolResult` the blocking call would have returned (with
  `resultType: "complete"`), including a tool error (`isError: true`) and a
  timeout (`timedOut: true`). `failed` is kept for the lost held id. Settled
  outcomes and cancelled ids are kept for an hour (at most 64), so a repeated
  `tasks/get` gets the same answer; after that a self-describing id rebuilds.
  A held wait's rejection is caught when the wait starts, never left
  unhandled.
- **`tasks/cancel`** aborts the held call, which closes its one-shot
  control-socket connection and ends the backend wait. It never stops the
  child session or the review. The answer is `{resultType: "complete"}`,
  and the next `tasks/get` says `cancelled`; a late outcome does not revive
  it. Cancelling a completed task leaves it completed. **`tasks/update`**
  acks: these tasks never ask for input.
- **Bounds and races.** A `notifications/cancelled` for the `tools/call`
  during the grace period stops the wait, and the call gets no answer. A
  rebuild past the 16-task cap answers `failed` ("call the tool again")
  instead of opening another backend wait. A `tasks/get` that a
  `tasks/cancel` overtook answers `cancelled`, not the abort's error. The
  held wait passes `task: true` to the tool's handler, so its own
  normalisation keeps the task's timeout and skips a client per-call cap
  (`MCP_TOOL_TIMEOUT`).
- **A pruned outcome is not remembered.** Polling an `mt1.` id again after
  its outcome was dropped (an hour, or 64 newer ones) rebuilds a wait whose
  deadline has passed: one short read, which may say something different
  from the original result. A client does not poll a completed task again.
- **A restarted rebuild of a review wait without `run_id`** re-resolves "the
  latest review of the PR", so it could attach to a newer run than the
  original. It only happens when a new process polls an old id.

**Against the real Claude Code** (2.1.331, interactive, logged in, Haiku 5.5,
`--strict-mcp-config`, the real server behind a wire-logging wrapper, a fake
control socket holding `sessions.wait`):

- The first run failed: the id was ~150 characters, and Claude Code reported
  "returned a malformed task handle" and sent `tasks/cancel` at once. Hence
  the compact id and the 128 limit above. The schema tests had passed:
  `ext-tasks`' schemas do not bound the id.
- With the compact id (64 characters), `tools/call` answered a task after
  the 1.5 s grace. Claude Code showed it as a background "MCP task" at once,
  polled `tasks/get` every 10 s, and the backend saw one `sessions.wait`
  (`timeoutMs: 900000`) for the whole run. When the socket answered, Claude
  Code printed "MCP task … (mullion/wait_for_session) completed" and the
  model replied with the marker from the result.
- Stopping the task from Claude Code's task view (`x`) sent `tasks/cancel`;
  the held control-socket connection closed, and no other op ran.
- A refusal inside the grace period (the control socket unreachable) came
  back as a plain tool error, not a task.
- Claude Code's task view says the task "keeps running after you exit this
  session". Here it does not: the wait dies with the stdio process. Nothing
  is lost by that, because the child session and the review run on, and
  the task's result is only a status read.

opencode and agy also negotiate the modern era, but neither declares the
extension (opencode 2.4.1 declares `elicitation {form, url}`, `roots` and its
own `io.modelcontextprotocol/events` extension), so they keep the blocking
wait.

## Decision: hand-rolled, dual-era, tasks gated per request

**Hand-roll** under the spike's rule: Q2 fails, because the SDK provides
nothing server-side for tasks. The rule aside, SDK v2's real value would be
era routing and conformance details, such as `ttlMs`/`cacheScope`,
`serverInfo` stamping, `-32022` and the legacy elicitation shim. Each of
those is a few lines, and this spike has now listed them. Against that sit
~17 MB on every host, +80 ms on every session launch, and an SDK whose
dispatch rules for `tasks/*` are still shifting between minor versions
(PR #2599 and the `Mcp-Name` change landed in recent releases).

To keep the conformance benefit without the runtime cost, the follow-ups use
`@modelcontextprotocol/client` and `@modelcontextprotocol/ext-tasks` as
**devDependencies only**. Tests drive the hand-rolled server through both
eras with the SDK's own client, and validate task results against
`ext-tasks`' schemas, the way this spike did.

Revisit the SDK if Mullion needs Streamable HTTP (the SDK's
`createMcpHandler` does the HTTP era-routing ladder, which is far bigger
than stdio's), or if the modern surface grows past tools and tasks.

## Skills over MCP: not now

The recommendation is confirmed.

- **Mullion's filesystem skills are installed host-wide.**
  `src/services/bundle-sync.ts` syncs the bundle once at boot
  (`syncBundleContent()`, line 459) into each CLI's **global** skills root
  (`SKILL_TARGETS`, line 233: `<claude config dir>/skills`, Codex's agents
  dir, agy's and opencode's global roots, mcode's data dir). Every session
  on the host sees them. Claude Code's per-launch permission deny rules
  (`Skill(mullion-host)`) might hide the filesystem copy in one session; the
  spike did not verify whether a deny rule hides a skill or only blocks
  invoking it. Even if it does, the binding problem is the next point.
- **MCP skills reach only some Claude Code sessions, and Mullion cannot tell
  which at launch.** Per the Claude Code docs, MCP skills need v2.1.331+, a
  `/login` on Pro/Max/Ultra (off for API keys, Console logins, cloud
  providers, a custom `ANTHROPIC_BASE_URL` or `apiKeyHelper`), a recent
  model, and feature-flag fetching. They are **not** available in
  `claude -p`, the Agent SDK or GitHub Actions. Mullion chooses the launch
  flags before any of that is known, so it cannot decide at launch which
  copy to suppress. No probed CLI declared the skills extension, Claude
  Code's unauthenticated health check included.
- **Duplicates.** The same skill would appear twice: as `mullion:host`
  (MCP, named `<server>:<skill>`) and as `mullion-host` (filesystem,
  `INSTALLED_SKILL_PREFIX = "mullion-"`). Each would carry a different
  description budget and a different approval state.
- **Approval churn.** In manual or `acceptEdits` mode, "Allow this version"
  lasts only "until the server changes the skill's files". Mullion's
  bundle changes on most releases, so users would be re-prompted after
  upgrades for content the filesystem path delivers silently.

**Revisit when** any of these holds:

1. A per-session filesystem-skill switch exists, for example Claude Code
   honours a per-launch skills directory again, so Mullion can deliver
   through MCP only to sessions that declare the skills extension and skip
   the filesystem copy there.
2. The skills extension reaches API-key, `-p` and non-Claude CLIs, so MCP
   could **replace** the filesystem sync instead of duplicating it.
3. Mullion wants skills that vary per session or per project (task-specific
   or project-authored skills). The filesystem sync cannot express that,
   and an MCP server can.

## Follow-up PRs

Both are filed under the agent-control-surface epic (#2182). The tasks issue
is `blocked_by` the dual-era issue. Each also builds on pull requests from this
wave, which GitHub's issue dependencies cannot express, so they are named here:
#3640 needs #3643 (the per-call handler context) and #3647 (`confirm.mjs`,
where its modern elicitation branch goes); #3641 needs #3649 and #3650 (the
`reviews.wait` read its `tasks/get` reuses).

1. **[#3640](https://github.com/s3ntin3l8/mullion-session-manager/issues/3640): feat(hooks): serve MCP 2026-07-28 next to 2025-11-25 from
   the hand-rolled stdio server. Delivered; the scope below is what it did.**
   - Opening classification per the spec. `initialize` pins legacy. A
     message with a valid `_meta` claim pins modern. `server/discover`
     followed by `initialize` falls back to legacy. A later `initialize`
     on a modern pin gets `-32022`. An unsupported claimed version gets
     `-32022` with `{supported, requested}`.
   - `server/discover` returns `supportedVersions`, `capabilities`
     (`tools`, plus the tasks extension once it exists), `instructions`,
     `ttlMs` and `cacheScope`.
   - Every modern result gets `resultType`, plus
     `_meta["io.modelcontextprotocol/serverInfo"]`, plus `ttlMs`/`cacheScope`
     where the result type has them (`tools/list`).
   - Legacy `initialize` answers with the requested version when it is one
     of `2025-11-25` or `2025-06-18` (Codex asks for the latter).
   - Modern requests read per-request `clientCapabilities`/`clientInfo`
     into #3643's per-call context. `ctx.request()` (server-to-client
     requests) stays legacy-only.
   - `confirmWithHuman` (`src/mcp/confirm.mjs`, #3647) gets its modern
     branch: on a modern request whose envelope declares form elicitation,
     return `input_required` and read the answer from `inputResponses` on
     the retry.
   - Check whether Claude Code's two-minute backgrounding of long MCP calls
     still applies on a 2026-07-28 connection.
   - Unknown or removed notifications (agy's `roots/list_changed`) are
     ignored.
   - Decide whether the Claude Code adapter sets
     `MCP_PROTOCOL_NEGOTIATION=auto`, to avoid the 7-day legacy cache.
   - Tests use `@modelcontextprotocol/client` (devDependency) in both eras,
     plus transcript fixtures for opencode's strict validation.
2. **[#3641](https://github.com/s3ntin3l8/mullion-session-manager/issues/3641): feat(hooks): MCP tasks for wait_for_session and a new
   wait_for_review, with stateless task ids.** Delivered; what shipped, and
   where it departs from the sketch below, is
   [Tasks, as shipped](#tasks-as-shipped). The `wait_for_review` tool
   itself is now #3649 (the `reviews.wait` control-socket op, with a wait
   tick that reads only the relay's in-memory run index), plus #3650 (it also
   waits on a review the repository's own workflow started). What remains
   of #3641 is the tasks extension on top of `wait_for_session` and
   `wait_for_review`.
   - Modern era only, and only when the request declares
     `io.modelcontextprotocol/tasks`. Otherwise the tool keeps today's
     blocking wait.
   - `taskId` is an opaque encoding of existing backend
     ids: `{kind: "session", sessionId, afterSeq, until}` or
     `{kind: "review", runId}`. There is no task table in the stdio
     process. The stdio process has no durable key to sign ids with, so
     either the backend mints and verifies them, or the backend's existing
     scope check on the decoded ids is the protection.
   - `tasks/get` is a **short server-side wait** (a few seconds) on the
     backend's local state: the session-status event stream, and the
     review-relay run record. It **never calls Hermes or GitHub**.
     `review_status` does both (`GET /api/sessions/:id/review-request`
     walks PR reviews). #3649's `reviews.wait` tick reads only memory, so
     `tasks/get` for a review reuses that read.
   - `pollIntervalMs: 10000`, `ttlMs: null`.
   - `tasks/cancel` stops the **waiting**, not the review or the child
     session, and returns `cancelled`.
   - Starts by confirming, in an authenticated interactive Claude Code
     session, that the client declares the extension.

## Appendix: trimmed transcripts

The spike client is a raw-wire stdio driver, so these are exact JSON-RPC
lines. They are trimmed with `…`. Task ids are shown as
`<b64url {k,id}>`, and `_meta` envelopes as `<modern meta>`
(`protocolVersion: "2026-07-28"`, `clientCapabilities`, `clientInfo`).

**A. Legacy client, SDK-v2 `serveStdio`** (a single factory, pinned
`era=legacy`):

```text
C->S {"id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"elicitation":{}},"clientInfo":{"name":"legacy-client",…}}}
S->C {"id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"spike",…}}}
C->S {"id":4,"method":"tools/call","params":{"name":"confirm","arguments":{"what":"deploy"}}}
S->C {"id":0,"method":"elicitation/create","params":{"message":"Really deploy?","requestedSchema":{…},"mode":"form",…}}
C->S {"id":0,"result":{"action":"accept","content":{"confirm":true}}}
S->C {"id":4,"result":{"content":[{"type":"text","text":"confirmed=true"}]}}
```

**B. Modern client, the same server process code** (pinned `era=modern`):

```text
C->S {"id":1,"method":"server/discover","params":{"_meta":<modern meta, tasks ext declared>}}
S->C {"id":1,"result":{"supportedVersions":["2026-07-28"],"capabilities":{"tools":{…},"extensions":{"io.modelcontextprotocol/tasks":{}}},"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":{"io.modelcontextprotocol/serverInfo":{…}}}}
C->S {"id":4,"method":"tools/call","params":{"name":"confirm","arguments":{"what":"deploy"},"_meta":<modern meta>}}
S->C {"id":4,"result":{"resultType":"input_required","inputRequests":{"confirm":{"method":"elicitation/create","params":{"message":"Really deploy?",…,"mode":"form"}}},…}}
C->S {"id":5,"method":"tools/call","params":{"name":"confirm",…,"inputResponses":{"confirm":{"action":"accept","content":{"confirm":true}}},"_meta":<modern meta>}}
S->C {"id":5,"result":{"content":[{"type":"text","text":"confirmed=true"}],"resultType":"complete",…}}
C->S {"id":6,"method":"tools/call","params":{"name":"wait_for_thing","arguments":{"id":"pr-42"},"_meta":<modern meta>}}
S->C {"id":6,"result":{"content":[],"resultType":"task","taskId":"<b64url {k,id}>","status":"working","createdAt":"…","lastUpdatedAt":"…","ttlMs":null,"pollIntervalMs":10000,…}}
C->S {"id":7,"method":"tasks/get","params":{"taskId":"<b64url {k,id}>","_meta":<modern meta>}}
S->C {"id":7,"result":{"resultType":"complete","taskId":"<b64url {k,id}>","status":"working",…,"pollIntervalMs":10000}}
C->S {"id":8,"method":"tasks/cancel","params":{"taskId":"<b64url {k,id}>","_meta":<modern meta>}}
S->C {"id":8,"result":{"resultType":"complete",…}}
C->S {"id":9,"method":"tasks/get","params":{"taskId":"<b64url {k,id} of a finished id>","_meta":<modern meta>}}
S->C {"id":9,"result":{"resultType":"complete","status":"completed","result":{"content":[{"type":"text","text":"review pr-42-done finished"}]},…}}
C->S {"id":10,"method":"tools/call","params":{"name":"wait_for_thing",…,"_meta":<modern meta, NO tasks ext>}}
S->C {"id":10,"result":{"content":[{"type":"text","text":"blocked-then-done:pr-7"}],"resultType":"complete",…}}
C->S {"id":11,"method":"initialize","params":{"protocolVersion":"2025-11-25",…}}
S->C {"id":11,"error":{"code":-32022,"message":"Unsupported protocol version: 2025-11-25","data":{"supported":["2026-07-28"],"requested":"2025-11-25"}}}
```

With the two-argument `setRequestHandler("tasks/get", handler)`, ids 7 to 9
were answered `{"code":-32601,"message":"Method not found"}`. The
explicit-schema form above is required on the modern era.

**C. Probe, then legacy fallback** (the modern probe instance is discarded):

```text
C->S {"id":1,"method":"server/discover","params":{"_meta":<modern meta>}}
S->C {"id":1,"result":{"supportedVersions":["2026-07-28"],…}}          # factory era=modern
C->S {"id":2,"method":"initialize","params":{"protocolVersion":"2025-11-25",…}}
S->C {"id":2,"result":{"protocolVersion":"2025-11-25",…}}              # factory era=legacy
C->S {"id":3,"method":"tools/call","params":{"name":"echo","arguments":{"text":"after-probe"}}}
S->C {"id":3,"result":{"content":[{"type":"text","text":"echo:after-probe"}]}}
```

**D. Unsupported version:**

```text
C->S {"id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2099-01-01",…}}}
S->C {"id":1,"error":{"code":-32022,"message":"Unsupported protocol version: 2099-01-01","data":{"supported":["2026-07-28"],"requested":"2099-01-01"}}}
```

**E. Claude Code 2.1.331 against the logging stub** (isolated config;
`claude mcp list`):

```text
# stub answers server/discover
C->S {"id":"server-discover-probe-1","method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"claude-code","title":"Claude Code","version":"2.1.331",…},"io.modelcontextprotocol/clientCapabilities":{"roots":{"listChanged":true},"elicitation":{"form":{},"url":{}}}}}}
C->S {"id":0,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",…}}}
# stub answers server/discover with -32601
C->S {"id":0,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"roots":{"listChanged":true},"elicitation":{"form":{},"url":{}}},"clientInfo":{"name":"claude-code",…,"version":"2.1.331"}}}
```

**F. The other CLIs' openings:**

```text
opencode 2.4.1  C->S {"id":"server-discover-probe-1","method":"server/discover","params":{"_meta":{…"clientInfo":{"name":"opencode","version":"2.4.1"},"clientCapabilities":{…,"extensions":{"io.modelcontextprotocol/events":{}}}}}}
agy 1.5.20      C->S {"id":1,"method":"server/discover","params":{"_meta":{…"clientInfo":{"name":"antigravity-client","version":"v1.0.0"},…}}}
agy 1.5.20      C->S {"method":"notifications/roots/list_changed","params":{}}        # sent on the modern connection too
Codex 0.172.0   C->S {"id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{"experimental":{"codex/auth-change":{}},"elicitation":{"form":{},"url":{}}},"clientInfo":{"name":"codex-mcp-client","title":"Codex","version":"0.172.0"}}}
```
