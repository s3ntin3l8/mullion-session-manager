# Agent hook socket

Mullion's Phase 1 notifications are inferred from raw terminal bytes (BEL,
OSC sequences, title changes) — a channel every agent gets automatically,
with zero integration work. Phase 2 adds a second, **structured** channel on
top of that, for agents that want to report richer, machine-readable events
(file changes, review-gate requests, progress) than terminal escape sequences
can carry.

An agent that never uses this channel is completely unaffected: the socket
exists (like the per-session dtach sockets already do) but nothing connects
to it, and every existing PTY-parsed notification keeps working exactly as
before.

## Capability matrix

The five integrations below are independently wired per CLI and drift
independently — this table is the single summary (grok, the newest, has only
its own section, [Grok Build](#grok-build)); "Auto-injected agents"
further down carries the full per-CLI detail each row links back to.

| Capability                  | Claude Code                                                                                                                                                       | opencode                                                                                                                                                           | codex                                                                                                                                          | agy                                                                                                                                         | mcode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hook/event surface          | 22 wire-protocol kinds (`CLAUDE_CODE_EMITS`), from 18 registered Claude Code hooks (see "What's injected" below); `PermissionRequest` is the one blocking hook    | 17 hook kinds (`OPENCODE_EMITS`); no blocking hook — a `review_gate` opens beside opencode's own permission dock and answers it via `ctx.permission.reply` (#1594) | 10 hook events (`CODEX_EMITS`); `PermissionRequest` is the one blocking hook                                                                   | 6 hook events (`AGY_EMITS`); no blocking hook — no `PermissionRequest` equivalent                                                           | 13 hook-protocol kinds (`MCODE_EMITS`); `PermissionRequest` is the one blocking hook — registered through a host-global mcode **plugin** (mcode retired standalone user hooks) and read via a per-session handoff file (mcode's hook child env is a whitelist that drops `MULLION_*`). `PermissionRequest` lives in a SECOND, CODEX-format plugin so mcode applies Mullion's allow unconditionally (#1814)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| MCP server (`mullion`)      | ephemeral `--mcp-config` file, per session                                                                                                                        | ephemeral `OPENCODE_CONFIG_CONTENT.mcp.mullion`, per session                                                                                                       | ephemeral `-c mcp_servers.mullion.*` flags, per session                                                                                        | **managed, persistent** merge into `~/.gemini/config/mcp_config.json`, with no session value in it (see the agy section)                    | **wired** — declared by Mullion's own host-global mcode **plugin** (a `.mcp.json` inside `~/.minimax/plugins/mullion/`), with **no Mullion secret in it** (it also carries the user's shared MCP servers, 0600 when they hold `env`/`headers`): mcode hands the mcode **process's whole environment** down to the MCP server it starts (its own MCP client's `Ubr`/`Fbr` copy every string entry of `process.env`), and Mullion already puts `MULLION_HOOK_SOCKET` / `MULLION_HOOK_TOKEN` / `MULLION_SOCKET_PATH` in every session's env — so the credentials ride the mcode process and no per-session token is ever written to a host-global file. The user's own `~/.minimax/mcp.json` is never read or written (unless it declares a server _named_ `mullion` too: mcode then reports `MCP_SERVER_DUPLICATE` and keeps the first source it saw, so the winner depends on source order) |
| Bundle skill/agent delivery | boot-time global sync (`bundle-sync.ts`) into `resolveClaudeConfigDir()/skills`, plus a per-session `--plugin-dir` composed bundle for project-specific overrides | boot-time global sync into `resolveOpenCodeConfigHome()/skills`, plus a per-session `skills` pointer for project-specific overrides                                | boot-time global sync into `resolveCodexAgentsSkillsDir()`, plus a fire-and-forget per-launch `installBundleSkills` fallback                   | boot-time global sync into `resolveAgyGlobalSkillsDir()`/`resolveAgyGlobalAgentsDir()`, plus the same per-launch fallback as codex          | boot-time global sync (`bundle-sync.ts`) into `<mcode data dir>/skills` (no per-launch fallback — mcode's adapter has no `managedInstall`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--model` injection         | `buildModelFlag(command, ctx.model)` via `commandTransform`                                                                                                       | `OPENCODE_CONFIG_CONTENT.model` (not `buildModelFlag` — a config key, not a CLI flag); the small model rides `agents.title.model` — v2 has no `small_model` key    | `buildModelFlag(command, ctx.model, "-m")` via `commandTransform`                                                                              | `buildModelFlag(command, ctx.model)` via `commandTransform`                                                                                 | `buildModelFlag(command, ctx.model, "-m")` via `commandTransform`; the offered catalog is read from mcode's own `config.yaml`, read-only (issue #1784)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Task Master skill deny      | none                                                                                                                                                              | `permission.skill.<name>: "deny"` for `brainstorming`/`writing-plans`/`finishing-a-development-branch`, gated on a task spawn                                      | `-c skills.config=[{name,enabled=false}, ...]` for the same three skills (`buildCodexSkillDenyFlag`, issues #965/#1282), gated on a task spawn | not possible — agy's skill data model has no per-skill disable bit at all (see "Skills Manager" below)                                      | not possible — mcode's skill data model has no per-skill disable bit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Removal on uninstall        | nothing persistent to remove (hooks/MCP are ephemeral); bundle skills removable via `mullion bundle remove`                                                       | same as Claude Code — ephemeral hooks/MCP, bundle skills removable via `bundle remove`                                                                             | hand-edit `~/.codex/hooks.json` (see "Removing managed hooks" below); MCP is ephemeral; bundle skills removable via `bundle remove`            | hand-edit `~/.gemini/config/hooks.json`; `bundle remove` also auto-removes the `mullion` entry from `mcp_config.json` and the bundle skills | hand-edit `~/.minimax/plugins/mullion/` AND `~/.minimax/plugins/mullion-permission/` (mullion's plugin dirs are host-global and carry a `.mullion-managed` marker); `bundle remove` removes the bundle skills                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## What's injected

Every session's shell gets several extra environment variables at spawn
time, alongside whatever its launcher command already sets. The two this
doc is about:

| Variable              | Meaning                                                                        |
| --------------------- | ------------------------------------------------------------------------------ |
| `MULLION_HOOK_SOCKET` | Absolute path to a Unix domain socket, shared by every session on this host.   |
| `MULLION_HOOK_TOKEN`  | A per-session secret, unique to this one session, used in the handshake below. |

(`MULLION_SOCKET_PATH`/`MULLION_SESSION_ID` — the control-socket path and
this session's id — are injected the same way but belong to the `mullion`
CLI/MCP surface, not this hook channel; see `docs/agent-guide.md`.)

All are stripped from a session's env if that session itself starts a
nested Mullion (e.g. running `make dev` from inside a Mullion-managed
terminal) — the same env-leak protection `session-env.ts`'s
`SERVER_ENV_KEYS` already applies to every other Mullion-owned config value
(issue #70).

Separately from the session env above, the MCP server's own config carries a constant `MULLION_MCP_HOST`
(`claude-code`, `codex`, `opencode`, `agy`, `grok`; unset for mcode) naming the CLI
that launched it. `src/mcp/request-context.mjs` hands it to every tool call:
Claude Code moves a main-conversation MCP call that is still running after two
minutes to a background task and tells the agent when it settles, so there the
wait tools default to one long wait (15 minutes) instead of a 50-second poll
loop, and their descriptions say so. Where the client declares the MCP tasks
extension (an interactive, logged-in Claude Code does), `wait_for_session` and
`wait_for_review` answer with a task handle the client polls instead
(`src/mcp/tasks.mjs`, [`mcp-protocol.md`](mcp-protocol.md)). The server also honours
`notifications/cancelled`: a cancelled wait closes its control-socket
connection, which ends the server-side wait.

`MULLION_MCP_CONFIRM=1` rides in the same per-session MCP config (Claude Code's
`<id>.mcp.json`, Codex's `-c mcp_servers.mullion.env.*`, opencode's
`OPENCODE_CONFIG_CONTENT`), not in the session env, when the primary resolved
`HookAdapterContext.mcpConfirm` on: the `sessions.confirmDestructiveMcpTools`
setting is on and the session is neither a Task Master session nor an
agent-spawned child. Then `src/mcp/confirm.mjs` asks the human through MCP
elicitation (a form with one `confirm` boolean: a server-to-client
`elicitation/create` request on the 2025 protocol, an `input_required` result
the client answers on a retry on 2026-07-28; see
[`mcp-protocol.md`](mcp-protocol.md)) before `kill_child_session`, a `remove` or whole-list
`set_dock_config`, and, on a full-scope connection (the `connection.info` op),
`close_task` and `delete_device`. It asks only when the client declared form
elicitation (in `initialize`, or in the request's `_meta` on 2026-07-28); anything but an accepted, ticked confirm (decline,
cancel, a 10-minute timeout, an error) fails the tool call and the op never
runs. A skip-permissions session gets no `MULLION_MCP_CONFIRM`, in any CLI:
the human launched it so as not to be asked. For Codex it would not work
anyway: Codex auto-rejects MCP elicitations whenever its approval policy does
not prompt (`--dangerously-bypass-approvals-and-sandbox` is policy "never"), so
every confirm would read as a decline. This follows Mullion's skip-permissions
spawn option, fixed at launch: bypass mode typed into the command by hand, or
switched on mid-session, still asks. agy is left out (its MCP config is one host-wide file, which carries no
per-session setting) and so is mcode (no per-session MCP
env). grok is the exception to the first sentence: its flag is set in the session
env, and the shared `config.toml` entry expands `${MULLION_MCP_CONFIRM:-}` from
it. In Claude Code the dashboard already shows a session waiting on the
dialog as blocked on a human, through the `Elicitation` hook; no other adapter
registers an elicitation hook, so a Codex or opencode session waiting on it
still reads as running. It is a guardrail, not a security
boundary: the `mullion` CLI reaches the same ops without asking. The
2026-07-28 protocol forbids server-to-client requests; the dual-era work
(#3640) adds the `inputRequests` path inside `confirmWithHuman`.

### How a hook command finds the forwarder

`forwarder.mjs` is the actual per-agent JSON shim that speaks this socket's
wire protocol (below) — but the command Mullion registers in agy's and
Codex's own hook configs never invokes it directly. Both `~/.gemini/config/
hooks.json` and `~/.codex/hooks.json` are **host-global, persistent** files
shared by every Mullion instance on the host (a production install and any
number of `.wt/<slug>` dev worktrees running `make dev`), so the command
string those files carry can never embed a checkout-specific, possibly
worktree-relative path to `forwarder.mjs` — the moment such a worktree is
removed, that path would dangle, and agy treats a non-zero PreToolUse exit
as a hard tool-call abort, breaking `run_command` for every agy session on
the host, not just this repo's.

Instead, both configs invoke a small, dependency-free POSIX `sh` script —
`src/hooks/forwarder-shim.sh`, installed at a fixed, host-stable, per-user
location (`~/.mullion/hooks/mullion-forwarder-shim.sh`, see
`src/services/hook-adapters/forwarder-shim.ts`) that is identical no matter
which Mullion instance last wrote it. At run time the shim resolves the
REAL, per-session forwarder from two more injected env vars:

| Variable                 | Meaning                                          |
| ------------------------ | ------------------------------------------------ |
| `MULLION_FORWARDER_PATH` | Absolute path to THIS session's `forwarder.mjs`. |
| `MULLION_FORWARDER_NODE` | Absolute path to the node binary to run it with. |

so a dev instance and the production install can run agy/Codex sessions
concurrently without clobbering each other's hook config, and a removed
worktree can never dangle it again.

Three layers of fail-open protect every hook invocation, so a missing
forwarder degrades to a silent no-op rather than a failed tool call:

1. `forwarder.mjs` itself — no `MULLION_HOOK_SOCKET`/`_TOKEN`, an unmapped
   payload, or a gate timeout all fall through to printing the correct JSON
   and exiting 0 (see "Wire protocol" below).
2. The shim — `MULLION_FORWARDER_PATH` unset, pointing at a removed
   worktree, or `MULLION_FORWARDER_NODE` missing all print the same
   fail-open JSON and exit 0.
3. The hook command string itself — a guard that prints the fallback covers
   the shim file being missing/not executable, the one case the shim can't
   cover for itself.

The command string is written for the shell that reads it:

| Host, CLI      | Shell                    | Command form                                                                                     |
| -------------- | ------------------------ | ------------------------------------------------------------------------------------------------ |
| Linux, macOS   | a POSIX shell            | `'<shim>' <agent> <kind>`, guarded by `printf` of the fallback                                   |
| Windows, agy   | `cmd /s /c "<command>"`  | `"<sh.exe>" "<shim>" agy <kind>`, guarded by `echo` of the fallback                              |
| Windows, Codex | `pwsh` (or `powershell`) | `& '<sh.exe>' '<shim>' codex <kind>` in `try`/`catch`, with a `$LASTEXITCODE` check and `exit 0` |

On Windows, `<sh.exe>` is Git for Windows' own (next to the `bash.exe` sessions
run in) and `<shim>` is written with forward slashes. agy passes its string to
`cmd` unchanged, so double quotes work; `cmd` has no single quotes, cannot run
a `.sh` file and has no `printf`. Codex runs its string in PowerShell, and
Windows PowerShell 5.1 has no `||`. Codex ties its `/hooks` trust to the command
text, so a Windows host that had trusted the POSIX string has to review
Mullion's hooks again after upgrading.

## Wire protocol

Connect to `$MULLION_HOOK_SOCKET` and write newline-delimited JSON, UTF-8
encoded. The **first line** on every connection must be a handshake
identifying which session you're speaking for:

```json
{ "token": "<the value of $MULLION_HOOK_TOKEN>" }
```

An unknown, forged, or malformed token closes the connection immediately —
there is no error reply for a failed handshake, only a closed socket (the one
exception is a _delivery_ handshake, below, which is told it was refused). A
successful handshake attributes every subsequent line on that connection to
this session; you don't need to repeat the token.

A token is minted per session and persisted next to the session's socket
(`<sessionsDir>/<id>.token`), so it survives a restart of the Mullion
process that created the session. After such a restart the token is
re-registered at boot on an agent host (issue #3166) whenever the session's
scope is still alive — so a surviving session's hook connections are
accepted again instead of being refused with "unknown or invalid token". A
session whose scope is gone (or whose token file is missing or malformed) is
not re-registered, and its token stays refused.

That registration is a snapshot, so the agent host keeps re-checking it
(issue #3206): every 30 seconds it asks the host's scope backend which of the
scopes it adopted are still alive, and forgets the token of an id whose scope
is confirmed dead — so a session that dies long after the restart stops
resolving its token instead of holding it until the process exits. Only a
confident "dead" drops a token: a scope whose liveness cannot be confirmed
keeps it, and a session this host has since re-opened keeps the token the
manager registered for it.

### Delivery handshakes (a retried `Stop`)

Most hooks are fire-and-forget: connect, write, close, and the socket says
nothing back. A `Stop` is the one exception (issue #3174), because a lost
`Stop` leaves a finished headless Task Master worker looking unfinished until
its budget expires — and a `Stop` is refused whenever Mullion (or an agent
host) is restarting, or before the session's token has been registered again.

A client that wants its `Stop` to survive that window names the delivery in
its handshake:

```json
{ "token": "<the value of $MULLION_HOOK_TOKEN>", "deliveryId": "<an id, stable across retries>" }
```

and the socket then answers on that connection:

| Reply                  | Meaning                                                             |
| ---------------------- | ------------------------------------------------------------------- |
| `{"ack": "accepted"}`  | the handshake resolved — the delivery's messages may follow         |
| `{"ack": "delivered"}` | one message of this delivery was dispatched — one reply per message |
| `{"ack": "refused"}`   | the handshake was refused — NOTHING was dispatched                  |

A delivery is delivered **at most once**: the socket remembers the
`(deliveryId, message index)` pairs it dispatched for the session (see
`src/services/hook-deliveries.ts`), so a retry of a delivery that already
landed is acknowledged again but never dispatched a second time. A client
that gets no reply at all cannot know whether its first attempt landed, so
it must not retry against a socket that does not answer in this protocol.

The forwarder makes up to six attempts, with backoffs of 2, 5, 10, 20 and
30 seconds and a five-second timeout per attempt (at most about 97 seconds).
Claude Code, Codex, agy and grok declare a 120-second Stop hook timeout. mcode
clamps hook timeouts to ten seconds, so its Stop command replaces the hook
shell with `exec` and hands the complete delivery to a detached worker over
IPC before attempting it. The hook returns immediately; the worker inherits
no hook stdin/stdout/stderr pipes and reuses the handed-off delivery id for
every attempt. It remains in the session scope and checks the agent PID
every 250ms, exiting when the agent exits, on delivery, or at the retry bound.
Retries therefore survive the hook runner but do not hold up agent exit or
continue after session teardown (issue #3189). A Stop is still best-effort:
an outage beyond the bound, or agent exit before delivery, can lose it.
If starting the worker or sending the hand-off fails, the hook falls back to
foreground delivery with the same id, preserving deduplication even if the
worker received the hand-off before the send error. This fallback makes one
attempt with a five-second timeout, below mcode's ten-second hook ceiling.

opencode has no hook process, so its plugin (`src/hooks/opencode-plugin.js`)
uses the same protocol itself for the messages that end a turn (succeeded,
failed or interrupted); everything else stays fire-and-forget (issue #4445).
It retries in the background for about 160 seconds of backoff, also after a
connection that closed without any reply, since the plugin is only ever
launched by a server that speaks this protocol. A new turn, or the plugin's
teardown, drops the pending retries; messages of the new turn wait for an
attempt already in flight, so an old turn end cannot land after them.

Every message after the handshake is validated JSON, one object per line,
against a `kind`-discriminated shape. This table (rewritten against the
current code — issue: extend surfaced session statuses; the previous
revision predated PRs #300/#301 and had drifted to list only 5 of the 22
kinds the parser recognized at that point) is grouped by when each kind was
added — `src/services/hook-protocol.ts` recognizes **28** today: the 27 in this
table (six more than the 21 it used to stop at: `tool_done`, `question`, `todo`,
`session_diff`, `tool_start`, and `browser_action`) plus `github_token`:

| `kind`                  | Fields                                                                                                                                                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notification`          | `title: string`, `body: string`                                                                                                                          | Surfaces in the notification bell/desktop-notify, same as a BEL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `progress`              | `phase: "thinking" \| "generating" \| "done"`, `lastAssistantMessage?`, `backgroundTasks?`, `detail?`, `source?: "idle_prompt"`                          | Drives the sidebar status line; `done` is the authoritative "turn over" signal — see `backgroundTasks` below for why it doesn't unconditionally mean "idle now," and "Settle window" below for why its `agentIdle` attention ping doesn't fire immediately either. `lastAssistantMessage` (issue #1230) is forwarded by all three of Claude Code (`Stop`'s `last_assistant_message`), Codex (`Stop`'s own `last_assistant_message` field), and opencode (reconstructed from its v2 `session.text.ended` events, no dedicated field on its own) — agy's `Stop` payload carries no equivalent text field, so agy never sets it. |
| `file_change`           | `path: string`, `action: "modify" \| "create" \| "delete"`, `agentId?`, `agentType?`                                                                     | A file the agent touched (issue #177's sidebar strip). `agentId`/`agentType` (Phase 5, Track A) are present when the change happened inside a subagent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `review_gate`           | agent sends `state: "waiting"`, `prompt: string`, `gateId?: string`; Mullion resolves it with `state: "waiting" \| "approved" \| "denied" \| "lapsed"`   | A pending decision (issue #178's review gate — see below). `gateId` (issue: correlate concurrent permission gates) is forwarder-generated per blocked hook process, letting more than one gate be held per session at once — optional on the wire; a payload with none gets a server-synthesized fallback id. `"lapsed"` (issue #840/#844) is server-generated only — no agent ever sends it — meaning nobody ever answered, so the agent fell through to its own native prompt; distinct from a human `"denied"`.                                                                                                            |
| `promote_request`       | `summary: string`, `suggestedBaseRef?`                                                                                                                   | Issue #271 — a model-invoked "start work in a worktree" request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session_start`         | `source?: string`                                                                                                                                        | Issue #271 — answered inline with a stashed seed prompt, if any.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `notification_resolved` | —                                                                                                                                                        | Follow-up to #275 — a confirmed `notification` was resolved with no keystroke (an auto-approved permission).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `git_branch`            | `branch: string`, `worktree?: string`                                                                                                                    | Sidebar worktree detection — a `git worktree add`/checkout the agent ran.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `cwd_changed`           | `cwd: string`                                                                                                                                            | Sidebar worktree detection — the agent's shell changed directory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `permission_request`    | `tool: string`, `summary: string`                                                                                                                        | PR #300 — a tool-permission dialog is blocking the agent. Both this event and its attention ping now settle before notifying — see below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tool_start`            | `tool: string`, `summary?` (Bash command, at most 80 characters)                                                                                         | Issue #4197 — Claude Code only: a `Bash`, `WebFetch`, `WebSearch` or MCP call is about to run. Latches it as in flight, so its silence reads as `working`, not `needs_input`. Observational, never blocks. Not added to the timeline.                                                                                                                                                                                                                                                                                                                                                                                         |
| `tool_done`             | `tool: string`                                                                                                                                           | Fix: status-clearing-semantics — sent when a tool call finishes. Claude Code has no "permission granted" hook, so a completed tool is the release signal for a pending `permission_request`/`plan_ready` for that same tool.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `stop_failure`          | `error: string`, `errorDetails?`, `errorType?`, `transient?`                                                                                             | PR #300 — the turn ended on an API error (rate_limit, overloaded, ...). This event is still emitted immediately; only its attention ping settles — see below. opencode v2 reports the same thing as `session.execution.failed` (issue #1700), with opencode's own error classification as `errorType` (`provider.auth`, `provider.error`, ...) and `"rate_limit"` for a rate limit. An opencode error it cannot classify (type `unknown`) sends no `errorType`, so its message is the status detail, and sets `transient: true` (#4399).                                                                                      |
| `tool_failure`          | `tool: string`, `error: string`, `summary?`, `agentId?`, `agentType?`                                                                                    | PR #300 — a tool call itself failed. `agentId`/`agentType` (Phase 5, Track A) are present when the failure happened inside a subagent. This event is still emitted immediately; only its attention ping settles — see below. opencode v2 reports the same thing as `session.tool.failed` (issue #1700) — a non-zero shell exit is NOT a failure there, it is a `session.tool.success` with an `exit` code.                                                                                                                                                                                                                    |
| `session_end`           | `reason: string`, `exitCode?: number`                                                                                                                    | PR #300 — the session terminated, with why (and, when available, its exit code).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `plan_ready`            | `plan: string`, `filePath?`, `summary?`                                                                                                                  | PR #300 — Claude Code's `ExitPlanMode` produced a plan awaiting review.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `turn_start`            | —                                                                                                                                                        | Issue: extend surfaced session statuses — a deterministic "a new turn just started" signal (Claude Code/Codex `UserPromptSubmit`); releases every pending `awaiting_*` status.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `compact`               | `state: "started" \| "finished"`, `trigger?: "manual" \| "auto"`                                                                                         | Claude Code's `PreCompact`/`PostCompact` — context compaction in progress.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `subagent`              | `state: "started" \| "finished"`, `agentType?`, `agentId?`, `summary?`, `transcriptPath?`, `backgroundTasks?`                                            | Claude Code's `SubagentStart`/`SubagentStop` — tracked as a running count, not a boolean. `agentId` (Phase 5, Track A) correlates a started/finished pair; `summary` is `SubagentStop`'s `last_assistant_message`. `backgroundTasks` (issue #428) rides on `SubagentStop` too — see below.                                                                                                                                                                                                                                                                                                                                    |
| `elicitation`           | `state: "started" \| "finished"`, `server?`                                                                                                              | Claude Code's `Elicitation`/`ElicitationResult` — an MCP server is asking the human a question.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `question`              | `state: "started" \| "finished"`, `header?`, `summary?`, `tool?`                                                                                         | opencode v2 — the model's own `question` tool asking the user a multiple-choice question. Same "explicit, needs-the-user-now" shape as `permission_request`/`plan_ready`, for opencode's own question mechanism rather than an MCP elicitation.                                                                                                                                                                                                                                                                                                                                                                               |
| `todo`                  | `content: string`, `status: "pending" \| "in_progress" \| "completed" \| "cancelled"`, `priority: "high" \| "medium" \| "low"`                           | Claude Code's `TodoWrite` — one message per TodoWrite call. Timeline-only; no session-status impact. **Not** an opencode kind: opencode v2 has no todo tool and no `todo.updated` event (issue #1592), so `todo` is unreachable for opencode.                                                                                                                                                                                                                                                                                                                                                                                 |
| `session_diff`          | `files: Array<{file, additions, deletions, patch?}>`                                                                                                     | opencode v2 — per-file change summaries at turn end. Timeline-only; no session-status impact. **Derived**, not forwarded: v2 publishes no `session.diff` event (issue #1592), so the plugin reconstructs it from the turn's changed files plus `ctx.vcs.diff` (see "Derived instead of forwarded" below).                                                                                                                                                                                                                                                                                                                     |
| `permission_resolved`   | —                                                                                                                                                        | Claude Code's `PermissionDenied` — a possible extra release for a pending `permission_request`, never the only one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `plan_resolved`         | —                                                                                                                                                        | Reserved for an agent with a direct "plan decision made" signal; no current adapter sends it (Claude Code's `progress: done`/`turn_start` already release a pending plan).                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `agent_session`         | `sessionId: string`                                                                                                                                      | PR #696 — the agent's own conversation id, sent by opencode, Codex, agy and mcode. opencode re-reports it on every finished turn (v2's `session.execution.succeeded`), so a later promote can export/import the full conversation history into the new worktree session. Codex sends it on `SessionStart` (`session_id`), for restoring after a host reboot; agy on `SessionStart` and `Stop` (`conversationId`); mcode on `SessionStart`, `UserPromptSubmit` and `Stop` (`session_id`), skipping subagent payloads (those carrying `agent_id`/`agent_type`).                                                                 |
| `browser_action`        | an `AgentAction` body (`action`, plus whichever of `url`/`selector`/`ref`/`value`/`script`/`x`/`y`/`text`/`by`/`name`/`limit`/`frame` that action needs) | Sent client→server only — this is what the `use_browser`/`browser_action` MCP tools (hook socket, not control socket — see `src/mcp/client.mjs`'s `browserAction`) actually write on the wire to drive a browser action for the calling session, mirroring the same `AgentAction` schema [`docs/socket-api.md`](socket-api.md#browser-automation-ops-browseractionfindbindings) documents for the control socket's `browser.action` op.                                                                                                                                                                                       |

A `kind` this list hasn't been taught yet is accepted and stored verbatim
rather than rejected — this is what lets a newer hook author add a message
kind an older Mullion doesn't recognize without breaking the connection. A
malformed message (missing/wrong-typed fields for a _recognized_ kind, or
invalid JSON) gets a `{"error": "..."}` reply on the same connection, which
stays open — only a failed handshake or an oversized/unterminated line
closes it. See `src/services/hook-protocol.ts` for the authoritative parser.

**Size limits.** A line may be 64 KiB before the handshake and 1 MiB
(1,048,576 characters) after it. The senders (`forwarder-core.mjs` and the
opencode plugin) shorten each string in a message to 128 KiB, and each string
of a background task to 2 KiB, counted in bytes of the serialized JSON. A
shortened text keeps its start and end around
`[… shortened by Mullion …]`; the agent's transcript still holds all of it.

### Settle window before notifying (making notifications relevant/scannable)

Four attention signals no longer notify the instant their triggering hook
message arrives: `permissionRequest` (2s), `toolFailure`/`apiError` (2s
each), and `agentIdle` (3s) — see `src/services/attention-tracker.ts`'s
`ATTENTION_SETTLE_MS`. This is deliberately a separate mechanism from
`attention-detect.ts`'s existing `ATTENTION_CONFIRM_MS` debounce (which
stays at 0 for all four and is otherwise unchanged) — that debounce answers
"is this raw byte noise?", this settle window answers "did a human ever
actually need to see this?" Measured against 7 days of real
`session_events`: 537 of 538 `permission_request`s were auto-approved by the
agent's own trust config in a mean of 26ms (mostly opencode's
`external_directory` glob prompts), 140 of 140 tool/API failures recovered
on the agent's own very next output chunk, and 465 of 517 `agentIdle`
"turn finished" pings were flaps where a background `Agent`/`Task` call
reopened the same turn within a few seconds.

Each of the four is cancelled — meaning nothing is ever emitted at all, not
even to the timeline — by a specific resolution, not a generic timeout:

- `permissionRequest` — a `permission_resolved` message, a `tool_done`
  matching the pending tool, or `progress: done`'s own unconditional latch
  clears (all already release a confirmed `permissionRequest`; they now also
  cancel a merely-pending one).
- `toolFailure`/`apiError` — the agent's own next real PTY output chunk (NOT
  a hook message — the state machine treats byte-level output as the
  resolution for these two specifically, unlike the other three).
- `agentIdle` — a `progress` message reporting any phase other than `"done"`
  (i.e. the agent resumed generating before the turn-complete ping fired).

All four are also cancelled by `turn_start` or a genuine keystroke, same as
an already-confirmed flag would be. If a hook author is testing against
Mullion, expect these four notifications to lag their triggering message by
up to the windows above when nothing intervenes, and to sometimes not appear
at all when something does — that's the fix working as intended, not a
delivery bug.

### This channel's effect on the raw-silence fallback signal

A session with hooks active isn't only judged by this channel — `PtyManager`
also still watches for raw PTY silence as a belt-and-suspenders idle
signal, independent of whether any hook ever fires (`SUSTAINED_SILENCE_MS`,
10s). Once this channel is confirmed live for a session (`hooksActive`),
that raw-silence threshold widens to `HOOK_FALLBACK_SILENCE_MS` (60s)
instead: the hook channel is trusted as the primary "turn ended" signal, so
the raw-silence path only needs to catch a genuinely hook-silent gap (a
crashed forwarder, an agent that stopped emitting), not race the settle
windows above on ordinary idle time. When the silence signal does fire, it
attaches a short context snippet (`SILENCE_CONTEXT_MAX_CHARS`, 120
characters) scraped from the tail of the session's own scrollback
(`SILENCE_SCAN_TAIL_BYTES`, 8 KiB) — this is display-only sidebar context,
not a hook-protocol message of its own, and exists precisely because a
silence-only idle detection (unlike a real `progress: done` hook message)
has no `lastAssistantMessage` to show instead.

The signal is not raised at all while a tool call is in flight (`tool_start`,
Claude Code only) or a background task is running: a command can print nothing
for minutes. For a CLI that reports `turn_start` it is also off between a
reported turn end and the next turn, so a forwarder that dies in that window
goes unnoticed until the next hook or input. See
[`sessions.md`](sessions.md#a-long-tool-call-reads-as-working).

### `backgroundTasks` and the `background` status (issue #428)

Claude Code's `Stop` and `SubagentStop` hooks both carry an optional
`background_tasks` array (`{id, type, status, description, command?,
agent_type?, server?, tool?, name?}`) — outstanding background Bash jobs,
MCP-backed tasks, or `Agent`/`Task` calls launched with `run_in_background`.
Its presence is what lets Mullion tell "the turn ended, and everything it
started is done" apart from "the turn ended, but a background `Agent` call
from this same turn hasn't returned yet."

`Stop`'s `phase: "done"` still unconditionally latches `lastTurnEndedAt`
(`src/services/pty-manager.ts`'s `emitHookEvent`) — that stays an honest "the
hook fired" signal. What's gated is the `agentIdle` attention ping: it's
suppressed while `backgroundTasks` reports anything non-terminal
(`src/shared/background-tasks.ts`'s `isBackgroundTaskOutstanding` — a
missing or unrecognized `status` counts as outstanding, by design), and fires
_late_ once the list drains rather than never. The drain signal in practice
is almost always `SubagentStop`, not a further `progress` message: the
parent's turn has already ended by the time a background subagent finishes,
so `SubagentStop`'s own `backgroundTasks` field (forwarded by
`mapClaudeCodeSubagentStop` in `src/hooks/forwarder-core.mjs`) is the only
place that drain is ever reported.

`session-status.ts`'s `deriveSessionStatus` reads the same filtered list
(`SessionInfo.outstandingBackgroundTasks`, computed once in `toInfo()`) to
gate `finished` and, when something is still outstanding once every
higher-precedence status has been checked, to report the `background` status
instead — outranked by `subagent` (a Task-tool subagent already has a more
specific status of its own), but above plain `working`/`idle`. Sidebar Row 6
renders each outstanding task as a chip, gated the same `hookEmits`-reachable
way Row 5's subagent chips are.

`Stop`/`SubagentStop` also carry a `session_crons` field (scheduled prompts
active in the session) that Mullion does not currently read or forward.

### Agent-attribution envelope (Phase 5, Track A)

`file_change`, `tool_failure`, and `subagent` may additionally carry
`agentId`/`agentType` — present when the underlying hook fired **inside a
subagent** rather than the main agent. Claude Code's own hook payloads carry
`agent_id`/`agent_type` on every hook fired during a `SubagentStart`/
`SubagentStop`-bracketed tool call (verified empirically against a live
subagent invocation, not just Claude Code's own docs); a main-agent-caused
hook never carries them. Codex's own embedded hook I/O schemas confirm the
same pair on `PostToolUse`/`SubagentStart`/`SubagentStop` (required on the
latter two, optional — present only inside a subagent — on `PostToolUse`),
so this applies to Codex too. The forwarder (`src/hooks/forwarder-core.mjs`)
stamps these onto every attributable message from the payload's common
fields in one place (`applyAgentEnvelope`, called from both
`mapClaudeCodeEvent` and `mapCodexEvent`), rather than in each individual
mapper. This is what lets Mullion attribute a file change or tool failure to
the subagent that actually caused it, instead of just the parent session —
see the subagent registry design in `docs/roadmap.md`'s Phase 5 section.

**A subagent's own transcript (issue #3996).** Claude Code's `SubagentStop` input
carries `agent_transcript_path`, the subagent's own JSONL file (a different file from
the session's `transcript_path`); `mapClaudeCodeSubagentStart`/`Stop` forward it as
the `subagent` message's `transcriptPath` (read on `SubagentStart` too, in case a
build sends it there). It is **untrusted** like every path on this channel. The
session keeps it server-side with the tracked subagent, persisted in the state file
with the rest of the registry, but `SessionInfo.subagents` carries only the boolean
`hasTranscript` (a path was reported, not a promise it is readable), never the path. `GET /api/sessions/:id/subagents/:agentId/transcript`
(`src/services/subagent-transcripts.ts`) reads it through the same
root-confined `openInsideRoots` as the session's own transcript, so a path outside
the session's Claude project directories, or a symlink out of it, answers `404`.
The Codex `SubagentStart`/`SubagentStop` schemas recorded above list no per-subagent transcript path,
so only Claude Code is supported; other CLIs answer `501`. See `docs/socket-api.md`.

## Auto-injected agents

For a recognized agent, Mullion wires the hook connection up for you — no
manual configuration needed. The spawn seam (`Session.bootstrapMaster()`)
checks the launch command against a small registry of per-agent adapters
(`src/services/hook-adapters/`) and, on a match, augments **this launch
only**: it never edits the agent's own real config, and a session whose
command doesn't match any known agent launches completely unchanged.

**Claude Code** is the first adapter. When the launch command is a simple,
unchained `claude ...` invocation (no `&&`/`|`/`;`/redirection — those are
left untouched, since rewriting one piece of a chained command could attach
a flag to the wrong part of it), Mullion:

1. Writes an ephemeral `<sessionId>.hooks.json` under the sessions directory
   (never `~/.claude` or the repo) registering hooks — each one invokes a
   small shared forwarder script (`src/hooks/forwarder.mjs`) that maps the
   hook's own JSON to the wire protocol above and writes it to
   `$MULLION_HOOK_SOCKET`. Every hook below is always registered
   unconditionally — there is no longer a flag gating any of them (see the
   review-gate section below for why the one that used to be conditional,
   `PreToolUse` on `Bash`, was removed rather than kept opt-in).
2. Appends `--settings <that file>` to the command actually spawned.
3. Writes a second ephemeral file, `<sessionId>.mcp.json`, registering
   Mullion's own MCP server (`src/mcp/server.mjs`) as `mullion`, and appends
   `--mcp-config <that file>` alongside `--settings` above
   (`hook-adapters/claude-code.ts`'s `buildClaudeMcpConfig`). This is what
   makes the `mcp__mullion__*` tools (session/project/preview control, see
   `src/mcp/tools.mjs`) available inside the session — unconditional, not
   gated on any setting, since it's core Mullion functionality rather than an
   optional nudge. The config file carries only the session-scoped hook
   token, never the operator's own credential, so those tools stay
   session-scoped for an in-session agent (full-scope-only ops correctly
   403). User-configured extra MCP servers (`mcpServers` setting) sit beside
   `mullion` in the same 0600 file with their `${VAR}` env/header values
   already resolved, so those values are on disk there.
4. With the `sessions.claudeNoChrome` setting on (Settings → Sessions, off by
   default), also appends `--no-chrome`, which keeps Claude in Chrome from
   loading so the agent uses Mullion's browser — at the cost of the user's
   logged-in Chrome. A command that already says `--chrome` or `--no-chrome`
   is left as it is. The primary resolves the setting and forwards it to a
   remote host; a host build that predates it launches without the flag (the
   primary logs a warning).
5. For a task session (worker or reviewer), also appends
   `--strict-mcp-config`, so Claude Code loads only the servers in that
   `--mcp-config` file: `mullion` and the extra `mcpServers`. The
   `taskMaster.leanLaunch` setting (Settings → Task Master, on by default)
   turns it off. It is resolved and forwarded to a remote host the same way as
   `--no-chrome` above.

As of this writing (issue #264 rescope — rewritten here since the previous
revision described a conditionally-registered `PreToolUse`/`Bash` gate that
no longer exists), the full set is 18 hook events: `Notification`, `Stop`,
`SessionStart`, `CwdChanged`, `PostToolUse` (four separate matcher groups —
`Write|Edit|MultiEdit|NotebookEdit` for `file_change`+`tool_done`; `Bash` for
`git_branch`/`cwd_changed` detection+`tool_done`; `AskUserQuestion|WebFetch|
WebSearch|ExitPlanMode|mcp__.*` for the remaining tools that can raise a
permission/plan dialog, `tool_done`-only; and `TodoWrite` for the `todo`
message, issue #903), `PermissionRequest`, `StopFailure`,
`PostToolUseFailure`, `SessionEnd`, `PreToolUse` (two observational matcher
groups: `ExitPlanMode` maps to `plan_ready`; `Bash|WebFetch|WebSearch|mcp__.*`
maps to `tool_start`), `UserPromptSubmit`,
`PreCompact`/`PostCompact`, `SubagentStart`/`SubagentStop`,
`PermissionDenied`, and `Elicitation`/`ElicitationResult`. See
`hook-adapters/claude-code.ts`'s `buildClaudeHookSettings` for the
authoritative, always-current list, and its exported `CLAUDE_CODE_EMITS` for
exactly which wire-protocol `kind`s this
adapter can produce (also surfaced to the frontend via `GET /api/agents`, so
the UI never offers a status legend entry an agent can't reach).

**`idle_prompt` is the fallback turn end.** A `Notification` with
`notification_type: "idle_prompt"` maps to `progress: done` marked
`source: "idle_prompt"`, not to a `notification`. When a turn's `Stop` never
arrived, it ends the turn like a `Stop` without a final message. Claude Code also
sends it about a minute after a normal `Stop`: that turn has already ended, so its
end time stays and no second `agentIdle` or `turnCompleted` follows. While the session is on an API error it does not: `StopFailure` already
ended that turn, so the error stays, no `agentIdle` follows and the event carries
no `turnCompleted` (a pending automatic continue survives it). A real `Stop`, a
new turn, tool activity or your own input still clear the error.

**Informational notifications are dropped.** `auth_success`,
`elicitation_complete`, `elicitation_response` and `quota_auto_resume_fired`
report something already settled, so they raise no attention. Every other type,
an unknown one included, maps to a `notification`.

`PermissionRequest` is the one **blocking** hook — see "The review gate"
below for why it replaced the old `PreToolUse`/`Bash` gate, and why that
means it's safe to register unconditionally rather than behind a flag.
Every other hook above is fire-and-forget (never blocks the tool call).

**Rate-limit `StopFailure` payload (captured live on Claude Code 2.1.326,
issue #3265):** on an exhausted 5-hour usage limit, `claude -p ... --output-format json`
emits `terminal_reason: "api_error"`, `is_error: true`, `api_error_status: 429`,
`api_error_type: "rate_limit_error"`, `api_error: "usage_limit_reached"`, and
`result: "You've hit your 5-hour limit · resets 6:30pm (Europe/Berlin)"`, and
fires `StopFailure` with:

```json
{
  "session_id": "a0ce1358-876e-4739-8237-ca52f8b02bdf",
  "transcript_path": "/tmp/claude-spike/config/projects/-tmp-claude-spike-workdir/a0ce1358-876e-4739-8237-ca52f8b02bdf.jsonl",
  "cwd": "/tmp/claude-spike/workdir",
  "prompt_id": "d9776663-1538-4f6f-b058-b8e23eca9c64",
  "effort": { "level": "medium" },
  "hook_event_name": "StopFailure",
  "error": "rate_limit",
  "last_assistant_message": "You've hit your 5-hour limit · resets 6:30pm (Europe/Berlin)"
}
```

Notably, the hook payload carries no `error_type`, `error_details`, or
`retryable` field: the classification (`"rate_limit"`) arrives in `error`, and
the human-readable reset message arrives in `last_assistant_message` (the
transcript's synthetic assistant entry also carries
`apiErrorParams.rate_limit_info.resetsAt` / `quotaLimits.resetsAt` as Unix
seconds). `mapClaudeCodeStopFailure` uses `error_type` as
`errorType` when present, and otherwise copies `error` there when it is one of
Claude Code's classification tokens (`rate_limit`, `server_error`,
`overloaded`, `billing_error`, ...). The label therefore wins over free-text
`error_details` for every one of them, which is what lets Task Master tell a
transient failure from a lasting one. It also forwards `last_assistant_message` as
`errorDetails` when `errorType === "rate_limit"` (and `error_details` is
absent); `parseClaudeCodeResetTime` (`src/services/claude-reset-time.ts`)
parses the prose reset time and IANA timezone into a `Date`.

`readRateLimitReset` (`src/services/rate-limit-reset.ts`) reads those persisted
payloads through `recentStopFailures`: when `error` is a classification token
(`"rate_limit"`) it uses the human `errorDetails` text, so the reset parsers see
`"You've hit your 5-hour limit · resets 1:40pm (Europe/Berlin)"` rather than
the literal `"rate_limit"`. Codex's synthesized event and agy keep their
sentence in `error`, so the fallback is unchanged.

**The soft usage limit fires no hook (issue #3806).** While a short grace
allowance remains, Claude Code injects this sentence into the conversation as
a user turn:

```
Usage limit reached; a short grace allowance remains, then this turn is cut off without warning.
```

No `StopFailure` arrives for it, so the session's error state and
`lastRateLimitAt` would stay untouched. `detectClaudeUsageLimits`
(`src/services/claude-usage-limit.ts`) reads a bounded tail of the session's
own transcript on the reconcile timer, matches that exact sentence in a user
turn, and emits a synthesized `stop_failure` with `error`, `errorDetails` and
`errorType: "rate_limit"`. That records `lastRateLimitAt` so the normal grace
window applies. The sentence states no reset, so the task is never parked on
it — only the hard-limit `StopFailure` above supplies a park time. The sweep
touches only sessions whose adapter reports the `claude-code` transcript
format, dedupes the matched line exactly like the Codex sweep dedupes its
`turn_id`, and never latches `hooksProven` from its own synthesized event.
Like the Codex rollout sweep it only sees sessions live in this process's
`PtyManager`; the hard-limit read is central `session_events`, so a remote-host
Claude worker still gets the hard-limit park but not the soft-triggered grace.

**The `--bare` caveat:** Claude Code's `--bare` flag ("Minimal mode: skip
hooks, LSP, plugin credentials") disables every integration described above.
If a user-authored launcher command includes `--bare` — e.g.
`claude --bare --dangerously-skip-permissions` — Mullion's hooks and
plugin-dir bundle are silently ignored: no notifications, no review gate,
no tooling bundle. MCP config (`--mcp-config`) is also likely dropped
under `--bare`, though this is an external-CLI behavior not yet confirmed
empirically. The `commandTransform` function appends
`--settings`/`--mcp-config`/`--plugin-dir` (and `--no-chrome`/`--strict-mcp-config`) to the end of the command, but
`--bare` causes Claude to discard them before they take effect. Avoid
`--bare` in launcher commands unless you deliberately want a stripped-down
session with no Mullion integration.

**OpenCode** (v2 — **minimum 2.0.29**; 1.x is no longer supported — `GET /api/agents` reports every detected CLI's installed version via its own `--version` probe, and Settings → Agents shows an "update needed" badge with the upgrade hint when opencode is older, issue #1593) has no
shell-command hooks at all — only a JS plugin API. Three v2 facts, each
verified against the installed 2.0.29 binary and its source, shape the whole
adapter (`hook-adapters/opencode.ts`'s header carries the same list):

1. **A shared background service.** By default the v2 TUI attaches to ONE
   background server per user, spawned (detached, inheriting its env) by
   whichever client started first, with `cwd` set to `$HOME`. Mullion's
   per-session env (`MULLION_HOOK_SOCKET`/`MULLION_HOOK_TOKEN`, the config
   content) would then belong to whichever session happened to spawn it first
   — wrong for every other session, and leaking into the user's own
   opencode. So the adapter's `commandTransform` inserts `--standalone`
   right after the `opencode` token (a private `serve --stdio` server per
   TUI, started in the TUI's directory with its env, dying with it), and
   every opencode subprocess Mullion itself runs (`opencode-models.ts`,
   `opencode-session-transfer.ts`) passes it too. A launcher command that
   attaches to an existing server (`--server <url>`) bypasses all of what
   follows — the plugin and config live in whatever server it connects to.
2. **`OPENCODE_CONFIG_DIR` _replaces_ the user's global config root** (1.x
   loaded it additively). Setting it would silently drop the user's own
   `opencode.json` (MCP servers, `permission.skill` rules), global
   `AGENTS.md`, skills and agents inside every Mullion session — so Mullion
   **no longer sets it**. Everything rides `OPENCODE_CONFIG_CONTENT`
   instead; config entries are **additive** across layers (verified: the
   user's MCP servers and Mullion's both connect, and both sets of
   permission rules apply).
3. **The `instructions` config key is inert** in 2.0.29 (parsed, never
   read).

When the launch command is a simple `opencode ...` invocation, Mullion:

1. Writes the shared plugin file (`src/hooks/opencode-plugin.js`) as
   `server.js` into an ephemeral, per-session
   `<sessionId>.opencode-config/plugin/` directory under the sessions
   directory, and references that **directory** from
   `OPENCODE_CONFIG_CONTENT`'s `plugins` (a bare file path is rejected:
   "configured plugin path must be a directory"). v2's loader requires
   exactly `export default { id, setup }`; it provides `effect` and
   `@opencode/plugin` to plugins but not `zod`, so the plugin imports only
   `node:*` and declares its tool's `input` as plain JSON Schema.
2. Adds `--standalone` (above).

No write to opencode's resolved global config dir (`$XDG_CONFIG_HOME/opencode`
when set, else `~/.config/opencode` — see `resolveOpenCodeConfigHome()`,
`hook-adapters/opencode-skills.ts`) or a project's `.opencode/` happens at
all — fully ephemeral, same posture as Claude Code's `--settings` file.

**The rest of `OPENCODE_CONFIG_CONTENT`:** `mcp` (below), `skills` (v2's
spelling of 1.x's `skills.paths`: the shipped bundle's skills dir unless
`bundle-sync` already installed it globally, plus a project's own skill),
`model`, `agents.title.model` (v2 has no `small_model`; its 1.x value only
migrates to the title agent), a project's reviewer subagent as an inline
`agents.<name>` entry (v2's `agent/<name>.md` discovery depended on the
config-dir redirect; `deriveOpenCodeReviewerAgentConfig` drops the
Claude-Code-only `tools`/`model` keys that would hard-fail opencode's config
loader), and — Task Master sessions only — skill denies for the three
superpowers skills that gate on a human in the loop. v2 resolves a skill rule
by last-match over every document's top-level `permission`, then each agent's
own rules, so the denies are emitted both top-level (beats a user's top-level
allow) and on the `build`/`plan` agents (beats a user's agent-level allow);
a user's custom agent that allows the skill is not covered (issue #1595).

**The agent-guide tier-0 push** (issue #437c, redesigned by #949) and the
other per-session instruction files — workflow conventions (#937), the
project briefing, and the promote-flow seed (#678) — are written by the
adapter with the same gating as ever, but delivered differently: their
absolute paths go to the plugin as a JSON array in
`MULLION_OPENCODE_INSTRUCTIONS`, and the plugin appends each file's text as
a system part from its `ctx.session.hook("context", …)` hook (primary agent
requests only; idempotent, since `setup` can run once per Location). **Verified live**
(opencode 2.0.29, `opencode-go/minimax-m3`): a model asked for a codeword that
existed only in an injected instruction file answered it correctly, both via
`opencode run --standalone` and in the bare TUI in a pty. The
order is `[tier-0, workflow-conventions, briefing, seed]`, matching
`hooks.ts`'s ordering for the other three agents. The tier-0 CONTENT is the
same short block every other agent's SessionStart reply carries
(`buildAgentGuideBlock`, `src/services/agent-guide.ts`): session identity,
the host-dependent auth-scope sentence, and a pointer to load the `host`
skill for the rest. It is gated on the resolved `sessions.injectAgentGuide`
value — possibly per-project-overridden, issue #884 — _at this session's own
spawn time_ (`HookAdapterContext.injectAgentGuide`) — necessarily a
spawn-time snapshot, since there is no later moment for OpenCode to re-check
the setting against.

**MCP** (issue #881): `OPENCODE_CONFIG_CONTENT` also carries an
`mcp.mullion` entry, registering Mullion's own MCP server
(`src/mcp/server.mjs`) so the `mcp__mullion__*` tools are available inside
an OpenCode session too — unconditional, like Claude Code's `--mcp-config`
above, not gated on any setting. Emitted in 1.x's `mcp.<name>` shape, which
v2 still reads and migrates to `mcp.servers.<name>`; it differs from Claude
Code's `mcpServers.<name>` in two ways: `command` is a single array
**including** the executable (Claude Code splits `command`/`args`), and the
env key is `environment`, not `env`. Same session-scoped-token-only posture
as everything else on this channel — see `hook-adapters/opencode.ts`'s
`buildOpenCodeMcpConfig`.

**Events.** The plugin consumes `ctx.event.subscribe()` (an async iterable;
the payload is under `event.data`, 1.x: `event.properties`) and forwards
these non-blocking events (see `opencode-plugin.js`'s `mapOpenCodeEvent` for
the authoritative mapping and `hook-adapters/opencode.ts`'s `OPENCODE_EMITS`
for the capability list): `session.execution.started` (→ `turn_start` +
`progress: generating`), `session.execution.succeeded` (→ `progress: done`,
carrying the turn's reconstructed assistant text, plus `agent_session` with
opencode's own session id for a later promote's history transfer),
`session.execution.failed` (→ `stop_failure`, the same kind Claude Code's
`StopFailure` produces — a failed TURN, with opencode's own error
classification as `errorType` and `"rate_limit"` for a rate limit; a user
abort is the separate `session.execution.interrupted` and is deliberately not
mapped, and so is opencode's own `"aborted"` classification),
`session.tool.failed` (→ `tool_failure`, one tool call failed while the turn
carries on — `error` is the error text and `summary` the call description, the
same convention Claude Code's mapper uses; the tool's name and input come
from the call's own `session.tool.input.*` events, since v2's failure event
carries neither — and a non-zero shell exit is NOT a failure there, it is a
`session.tool.success` with an `exit` code),
`session.retry.scheduled` (→ `progress: generating`), `session.step.ended`
(→ `file_change`, from its `files`), `permission.asked` (→
`permission_request`, plus the review gate below) and `permission.replied` (→ `permission_resolved`, not
`notification_resolved` — that only clears a confirmed `hookNotification`,
not `permissionState`), question forms — `form.created` with
`metadata.kind: "question"` — and their `form.replied`/`form.cancelled`
(→ `question`, started/finished), `vcs.branch.updated` (→ `cwd_changed` +
`git_branch`, the directory taken from the event's own `location`, never
`process.cwd()`), `session.compaction.*` (→ `compact`), and `session.created`
with a `parentID` (→ `subagent`). **A subagent is a child session**, so the
plugin remembers child session ids: a child's execution events become
`subagent: finished`, and must not be mistaken for the main session's turn
boundaries. Its `tool.execute.after` hook watches the **`shell`** tool
(1.x: `bash`) for `git worktree add`/`checkout`/`switch`, resolving paths
against the call's own `workdir`. It also exposes its own
`promote_to_worktree` tool (→ `promote_request`, the same blocking flow
issue #271 gives Claude Code via the `mullion` MCP server), whose wait is
cancelled by the call's abort signal.

**Derived instead of forwarded** (issue #1592; v2 publishes none of 1.x's
`session.diff`, `tui.toast.show` or `todo.updated`): `session_diff` is built
by the plugin — it collects `session.step.ended`'s `files` over a turn and, on
`session.execution.succeeded`, calls `ctx.vcs.diff({ mode: "working" })` and
forwards the entries for exactly those files (counts only, no patch text;
best-effort, never affects the turn; subagent sessions are ignored).
`notification` now comes from the failures v2 does publish: `worktree.failed`,
`workspace.failed` and `session.compaction.failed` (title "opencode … failed",
body = the error message).

**No longer emitted:** `todo` — v2 has no todo tool or event, so there is
nothing to forward (tracked upstream-blocked in issue #1592); the frontend
still renders it for Claude Code. The 1.x file-watcher `file.edited` is
replaced by `session.step.ended`'s `files`; the noisier `filesystem.changed`
is deliberately not used.

**Failures** (issue #1700). v2 splits a failure in two: a failed **turn**
(`session.execution.failed`) and a failed **tool call**
(`session.tool.failed`), which is why opencode now emits both `stop_failure`
and `tool_failure` — 1.x had a single `session.error` event, mapped to
`tool_failure`, which is why an opencode session could never reach the
`api_error` status and Task Master's rate-limit grace (keyed off a
`stop_failure`'s `errorType`) could never fire for an opencode worker. v2
reports a turn failure as a `StructuredError` `{ type, message, status?,
response? }` whose `type` is opencode's own short classification
(`provider.auth`, `provider.error`, `provider.no-route`,
`provider.content-filter`, `provider.invalid-request`, `provider.invalid-output`,
`provider.unknown`) — there is **no** first-class `error_type` field like
Claude Code's `StopFailure` payload carries, and v2 does not populate
`status` on this path, so the rate-limit classification comes from a
deliberately narrow message-token list: the HTTP status `429`, "rate limit",
"too many requests", the provider's own `insufficient_quota` code, and a
plan's "usage limit reached/exceeded" (MiniMax's Token Plan). A bare
"quota" is **not** matched — a disk/storage quota error is not a provider
rate limit, and Task Master treats the exact label `rate_limit` as
"recoverable — defer this task", so a loose match would defer tasks that are
genuinely broken.

**No reset time for a MiniMax Token Plan quota** (captured live against
opencode 2.4.1, `minimax-coding-plan/MiniMax-M3.1-Flash`, 2026-12-02, #3266).
The failed turn shows `Error: Token Plan usage limit reached: Upgrade your
Token Plan or purchase Credits for more usage. (2056)`, and that text is the
`stop_failure`'s `error`, classified `rate_limit`. It carries no reset time,
no duration and no `retryable` flag. The park reads the reset from MiniMax's
plan instead, with mcode's sign-in (described under mcode below); the same
plan backs both CLIs on a host that runs both.

**Kinds opencode cannot reach in v2** (so the frontend hides them for
opencode sessions): `todo` (no todo tool/event), `plan_ready` (no
plan-approval dialog), `elicitation` (MCP elicitation is Claude Code's alone),
`tool_done` (opencode answers with `permission_resolved` instead),
`session_start`/`session_end` (no live hook round trip; the session's exit
code still reaches the UI through the PTY exit path), and `backgroundTasks`
(Claude Code's alone — the `background` status rides on `progress` for every
agent, but only Claude Code's forwarder ever populates the list).

**Promote.** `--prompt <text>` on the default `opencode [directory]`
command submits the first turn (verified against 2.0.29's TUI source). For
a **local** opencode session whose live session id is known (the
`agent_session` hook, above), Mullion first attempts to carry the **full
conversation history** into the new worktree session via
`opencode session export <id> --standalone` /
`opencode session import <file> --directory <worktree> --standalone`
(`opencode-session-transfer.ts`): v2's export is flat
`{ info, messages }`, every id is rewritten before import (the importer
returns 409 on an existing id instead of upserting), and the importer
re-keys the session's location to the worktree — precisely the thing a
`--fork` resume gets wrong. v2's HTTP `session.move`/`fork` routes would be
the natural fit but are unreachable under `--standalone`'s private stdio
server, so CLI export/import is the only mechanism. The promoted session
launches with `--session <id>` (v2: "continue, **or create** if it doesn't
exist"). v2's TUI does now auto-submit `--prompt` on a resumed session too
(1.18 silently never did), but Mullion deliberately still sends none on a
resume: the imported transcript is already visible and the transfer
surfaces a `warnings[]` note that the session is picking up where it left
off, waiting for your next message. A caller-supplied seed still reaches the
model as context via `MULLION_OPENCODE_INSTRUCTIONS`.

**Why not `--fork`:** a `--session <id> --fork` resume was investigated and
dropped — opencode's `--fork` pins the forked session's `directory` to the
_original_ session's stored directory even with an explicit `--dir`
pointing at the worktree, and a live tool call inside the forked session
actually ran with the wrong `cwd` (back in the main checkout, defeating
worktree isolation). `session export`/`import` was chosen instead because
the importer re-keys to the target directory.

The transfer is a capability probe, never a promote-blocking dependency:
`opencode-session-transfer.ts` resolves `{ transferred: false, reason }` on
every failure mode rather than throwing, and the promote handler falls
through to the ordinary seed path unchanged — an argv `--prompt` first turn
when a seed was supplied, else a cold start — each with its own
`warnings[]` entry. **Local host only:** `session-backend.ts`'s
`RemoteBackend.spawn()` deliberately drops `resumeAgentSessionId` rather
than forwarding it; remote-host carryover is an explicit follow-up, not
silently half-implemented.

**Gating (issues #264 / #1594).** The plugin never blocks opencode: nothing
waits inside `ctx.permission.hook("evaluate", …)` (it has no timeout, so every
gated action would hang). Instead, when opencode itself asks —
`permission.asked`, i.e. a permission rule resolved to `ask` — the native
permission dock stays up **and** the plugin opens a `review_gate` on its own
one-shot hook-socket connection (`gateId` = opencode's request id, `prompt` =
action + first resource). Approve/Deny in Mullion's notification bell then
answers the pending request through `ctx.permission.reply({ sessionID,
requestID, decision: "once" | "reject", message? })` (a denial's reason rides
along as the model-visible feedback); `no_response` (gate timeout) does
nothing, leaving opencode's own dock in charge. An answer given in the TUI
(`permission.replied`) closes the gate connection, which the backend lapses.
Except for a prompting child (below), nothing is gated unless the user's own
opencode config makes a rule `ask` — opencode's default `build` agent allows
`shell` outright, so a first-encounter command is not intercepted. (The 1.x `permission.ask` hook — confirmed
upstream to never fire for a first-encounter command, opencode issues
#7006/#19927 — no longer exists.) Codex's own dialect shipped (see below); agy
has no `PermissionRequest`-equivalent hook to build one on at all.

**Prompting children (issue #2211).** A child spawned with an explicit
`skipPermissions: false` is stored as `sessions.prompts_on`. For it the adapter
sets `OPENCODE_CLI_CONFIG_CONTENT` (`session.permissions: "prompt"`, so a
user's `autoaccept` does not answer) and `MULLION_OPENCODE_PROMPTS_ON=1`, which
makes the plugin's `evaluate` hook turn `allow` into `ask` for `shell` and
`edit`. The hook only sets the value and returns, and runs after opencode's own
rules, so a user's `deny` stays a deny. An omitted value inherits the parent's
posture and leaves the user's opencode settings alone, as does a human-started
session. A `--auto` in the command itself still wins.

**Contract test:** `test/e2e/opencode-v2-contract.e2e.test.ts` (opt-in
`make test-e2e`, CI installs the lockfile-pinned `@opencode/cli`) guards the
facts above against a real binary — `--standalone`, additive
`OPENCODE_CONFIG_CONTENT` layering, directory-plugin loading with events
reaching a real hook socket, and the `session export/import` subcommands —
in an isolated XDG sandbox with a private service port, so it never touches a
developer's own opencode service.

**Codex** reuses the same shared forwarder as Claude Code (`src/hooks/
forwarder.mjs`, `codex` as its agent argv). As of this writing (rewritten
here — a previous revision of this doc listed only two of these six),
`mergeCodexHooks` registers `Stop` (→ `progress: done`), `SessionStart` (→
`session_start`), `SessionEnd` (→ `session_end`), `PermissionRequest` (→
`review_gate` — issue #264's blocking permission-approval channel, no
matcher — every tool that can trigger a permission dialog, registered with a
300s timeout rather than the fire-and-forget default), `UserPromptSubmit`
(→ `turn_start`), `PostToolUse` (matchers
`apply_patch` → `file_change`, and `Bash` → `git_branch`/`cwd_changed` for
worktree/branch detection), and — confirmed live against installed
codex-cli 0.149.0's own embedded hook I/O schemas, contradicting an earlier
"hasn't been verified to have them" caveat — `PreCompact`/`PostCompact` (→
`compact: {state, trigger}`, both carrying a required `trigger` unlike
Claude Code's own PostCompact, which carries none) and `SubagentStart`/
`SubagentStop` (→ `subagent: {state, agentType, agentId}`). No elicitation
equivalent is registered — Codex's hook surface still hasn't been verified
to have one. Codex has no `Notification` event at all. See
`hook-adapters/codex.ts`'s `CODEX_EMITS` for the capability list this
adapter reports. Unlike every other adapter, its HOOKS wiring is **not
ephemeral** — two facts verified against the real installed Codex CLI during
the original PR contradict what the plan before that assumed (the MCP
server, added later, is a deliberate exception — see below):

1. **`CODEX_HOME` is not a surgical knob.** Like OpenCode v2's
   `OPENCODE_CONFIG_DIR` (which Mullion therefore no longer sets), it
   relocates auth, model config, MCP servers,
   trusted-project state, and history — pointing it at a fresh per-session
   scratch directory doesn't add hooks, it breaks Codex outright (its own
   diagnostics tool reports no credentials found against an empty one).
2. **Codex requires an explicit, interactive, one-time trust decision**
   (`/hooks` inside the TUI) before ANY non-managed command hook — including
   one Mullion generates — is allowed to run. The only non-interactive
   bypass, `--dangerously-bypass-hook-trust`, disables that review
   **globally for the whole invocation**, including whatever hooks a
   cloned/opened repo's own `.codex/hooks.json` ships — a real
   unreviewed-code-execution risk for a tool whose job is running agents
   against arbitrary repositories. Not used here.

Given both, Mullion instead does an idempotent, Mullion-owned **merge into
the user's real `~/.codex/hooks.json`** (or `$CODEX_HOME/hooks.json` if the
user has their own override set) — the same "managed, reversible install"
posture as agy below, not the plan's original "no argv edit, no managed
install" assumption for Codex. The merge is keyed off the fixed forwarder
shim's install path (see "How a hook command finds the forwarder" above),
so re-running it on every launch only ever replaces Mullion's own hook
group; any hooks the user configured themselves are left untouched, and a
file Mullion can't safely parse is left untouched too (never blindly
overwritten). Because trust is recorded against the real, stable
`~/.codex` rather than a fresh-per-session directory, **a one-time `/hooks`
trust grant persists across every future Mullion-launched Codex session**
— it just isn't automatic. Until granted, these hooks are silently skipped
and Codex works exactly as it does today.

**MCP** (issue #880): unlike hooks above, this half of the adapter IS
ephemeral — `-c mcp_servers.mullion.command/args/env_vars` overrides are
appended to the launch command itself (`commandTransform`, this adapter's
first-ever argv edit), registering Mullion's own MCP server
(`src/mcp/server.mjs`) so the `mcp__mullion__*` tools are available in a
Codex session too. Unconditional, like Claude Code's `--mcp-config` and
agy's managed `mcp_config.json` merge, not gated on any setting. Two reasons
this is ephemeral rather than a managed write into `~/.codex/config.toml`
(`codex-skills.ts` is the precedent for writing that file, but for a
different key): a managed write goes through `managedInstall`, which
`applyHookAdapters` runs fire-and-forget — Codex reads `config.toml` at
process **startup**, so a write landing after boot would silently no-op for
that launch, a race `hooks.json` never has to worry about since Codex
re-reads it live when a hook actually fires; and it avoids putting a
per-session hook token into the user's persistent, hand-edited config file
on every launch. Verified two ways, not one: `codex mcp list --json` proved
the TOML shape resolves correctly, and — the stronger check, matching this
repo's "verify the actual invocation, not a sibling subcommand" bar — a real
interactive `codex` (bare, no subcommand) launched in a PTY against a stdio
probe server logged the full `initialize` → `notifications/initialized` →
`tools/list` handshake during ordinary startup, with **no** trust/consent
dialog analogous to `/hooks`'s gate. That last point is also why "Removing
managed hooks" below has no Codex-MCP entry: `-c` persists nothing to
`config.toml`, so there is nothing to grant and nothing to remove.

**Mullion's own secret never appears in this session's argv (Hermes review, PR
#930).** (User-configured extra servers are the exception: their resolved
`env`/`headers` values are passed as `-c` flags and so are visible in argv.) An earlier revision of this feature put the hook token's actual
value inline in an `env={...}` TOML table — that stayed readable in this
session's own long-lived `/proc/<dtach|shell>/cmdline` for the whole
session. The launch plan passes the first-attach wrapper and the login
shell argv, including `finalCommand`, to dtach. Claude Code's and agy's
MCP config keeps secrets out of argv. Fixed with `env_vars`, an array of env var **NAMES**
(confirmed empirically to forward the current value of each named var from
Codex's own process environment into the spawned MCP server — distinct from
`env`, which sets literal inline values). Only three constant, non-secret
name strings (`MULLION_HOOK_SOCKET`/`MULLION_HOOK_TOKEN`/
`MULLION_SOCKET_PATH`) ever appear in the `-c` flags; the actual values are
already present in Codex's own environment before it even starts (every
session's env carries them unconditionally, `launch-plan.ts`), and never
touch argv at all. This covers the `mullion` entry only.

**Upgrading from a pre-shim release (one-time cost):** Codex's `/hooks`
trust is granted per hook-group command string — `trusted_hash` in
`~/.codex/config.toml` (see `codex-trust.ts`'s own doc comment). Migrating
an already-trusted host to the forwarder-shim command shape changes that
string once, which re-triggers Codex's interactive `/hooks` review exactly
once per host, the same way any prior forwarder-path change already did
before the `current`-symlink stable-path fix (issue #259). Grant that
review **before** running any unattended Codex session on the upgraded
host, or it silently sits with no Mullion hooks (same as any other
not-yet-trusted host) until someone notices and completes it — see
"Removing managed hooks" below for how to confirm what's currently
installed. After this one-time migration, the command string stays the same
across releases on Linux and macOS, so this specific cost does not recur there.
On Windows the string changed once more, from the POSIX form to the PowerShell
one, so a host that had trusted the old one has to review the hooks again. It
also carries the path of Git's `sh.exe`, so moving the Git install changes it.
`SHELL` and `CLAUDE_CODE_GIT_BASH_PATH` change it only on a host where neither
the standard install locations nor `git` on `PATH` lead to Git Bash.

**Live-verified (issue #846):** the `apply_patch` patch-header format the
file-change extractor parses was confirmed against two real hook firings
(codex-cli 0.149.0, a throwaway `$CODEX_HOME` + `--dangerously-bypass-hook-trust`,
never shipped). Two things settled: `tool_input.command` is a plain string —
NOT the argv-array shape (`{"command":["apply_patch", "..."]}`) the model's
own tool-call instructions (embedded in the binary) describe; that shape is
how the model _invokes_ the tool, not what `PostToolUse` delivers to the
hook. And a rename is `*** Update File: <old path>` immediately followed by
`*** Move to: <new path>` — not a dedicated verb — which the extractor now
handles by rewriting that entry's path to the rename target, rather than
silently reporting a `modify` on the old path with the new one never
surfacing at all (the pre-fix behavior). The path itself can be either
relative or absolute depending on what the model already knows about its
cwd when it writes the patch — `isPathGitIgnoredCached` (`git-ignore.ts`)
already handled both before this fix; nothing needed to change there. The
extractor stays defensive for anything it doesn't recognize (yields no
messages, never throws).

**SessionStart's reply** (issue #437a) uses the identical
`hookSpecificOutput.additionalContext` shape Claude Code's does — verified
against Codex's own embedded hook I/O schema
(`formatSessionStartOutput("codex", ...)` in `forwarder-core.mjs`). This is
what carries the agent-guide pointer described in `docs/agent-guide.md`'s
[Auto-injection](agent-guide.md#auto-injection)
section — subject to the same `/hooks` trust gate as every other Codex hook
above.

**Sandbox `.git` writability (issue #906):** Codex's `workspace-write` sandbox
marks `.git` as read-only by default, causing every `git worktree add/remove`
and `git stash push` to require an escalated permission. Mullion's Codex
adapter injects `--add-dir .git` via `commandTransform` to grant `.git` write
access inside the sandbox, reducing permission escalations at the source.
Verified against installed `codex-cli 0.151.0`'s own `--help` output. This
flag is appended before the skip-permissions flag, so it's harmless when
`--dangerously-bypass-approvals-and-sandbox` bypasses the sandbox entirely.
Guarded against double-append if the user already supplies `--add-dir .git`.
**Worktree caveat:** in a git worktree, `.git` is a plain `gitdir:` pointer
file, not a directory — `--add-dir .git` makes that pointer writable but does
not grant write access to the real object store under the main repo's
`.git/worktrees`. This still helps normal checkouts but may not fully resolve
escalations for worktree sessions.

**mcode** (MiniMax Code — the `@minimax-ai/code` CLI, binary `mcode`) reuses
the shared forwarder too, but its plumbing differs from the other four in two
ways that both follow from mcode's own design.

First, mcode **retired standalone user hooks** — custom hooks must belong to a
Plugin (mcode's own wording: "Standalone user hooks are no longer supported.
Custom hooks belong to Plugins."). Mullion therefore installs **two
host-global plugins** — `~/.minimax/plugins/mullion/` (a `.claude-plugin/
plugin.json`, `hooks/hooks.json` and a `.mcp.json`) and
`~/.minimax/plugins/mullion-permission/` (a `.codex-plugin/plugin.json` plus
`hooks/hooks.json`) — because mcode reads **two plugin formats**, and which one
decides whether mcode applies Mullion's answer at all (see the permission
paragraph below). Only the first declares the MCP server; see the MCP
paragraph below.

The **Claude Code format** carries every event except one: `SessionStart`,
`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SessionEnd`. The
event names and the payload shape
(`hook_event_name`, `tool_name`, `tool_input`, `cwd`, `session_id`) are
Claude Code's. The registered events map through `mapMcodeEvent`
(`forwarder-core.mjs`), which is the Claude Code mapping — reused rather than
reimplemented, since the dialect is identical. `PostToolUse` is registered
twice: once with a `Write|Edit|MultiEdit|NotebookEdit` matcher (→
`file_change`) and once on `Bash` (→ `git_branch`/`cwd_changed`).

The **CODEX format** carries `PermissionRequest` and nothing else. It is the
blocking hook — the one that carries both the review gate and the
skip-permissions auto-approve — and it is registered with **no matcher**, so it
only fires for the tool call that actually needs a decision. It lives in its own
directory, and in its own format, because mcode's hook-result parser only
auto-applies an "allow" unconditionally for a CODEX-format plugin (the
permission paragraph below has the detail).

**On Windows the hook command names Git for Windows' `sh.exe` itself** (issue
#4897). mcode runs a `CLAUDE`-format plugin's command through Git Bash's
`bash -c` (PowerShell when there is no Git Bash), and a CODEX-format one, which
is where `PermissionRequest` lives, through `{shell: true}`, so `cmd.exe`. Both
read the same `"<sh.exe>" "<shim>" mcode <Event> || echo {}`, the command agy
gets; on POSIX the command is the shim's quoted path, run through its shebang.
The handoff is JSON, so the shim undoes the backslash escapes of the named pipe
and the `C:\` paths, and it adds `/usr/bin` to `PATH` because `sh.exe` started
from `cmd.exe` does not have it. The detached `Stop` worker does not watch its
parent on Windows, where that is the hook's own `sh`; its retry bound is the
limit. Git for Windows is required: without it no mcode hook is delivered.

What was verified: the generated commands run through `sh -c` and `cmd.exe`
against a test named pipe (`test/hooks/mcode-hook-shim.test.ts`). The shell
mcode picks was read from mcode 0.9.4's bundle. **A live mcode run on Windows
is still to be done by a person.**

**That makes mcode 0.6.12 the floor.** The CODEX plugin format and the
format-aware auto-approval mapping are both present in **0.6.12**'s own bundle
— verified by reading its chunks, not only 0.6.13's — so the floor is the
version Mullion's mcode support was already live-verified against. Below it the
CODEX plugin is not loaded at all, and since the Claude-format plugin no longer
carries `PermissionRequest`, the hook would be registered **nowhere** and
skip-permissions would silently stop working. So the install resolves the host's
mcode version and says so out loud rather than failing quietly.

The version is probed **in a login shell** — the same shape `agent-detect.ts`
uses to find the agent binaries — because a spawned session's shell is a login
shell and sees the PATH the user's profile builds (nvm, direnv, Homebrew…),
while the Mullion server runs under systemd --user with a minimal PATH.
Asking the server's own PATH would report "not installed" for an mcode every
session runs perfectly well, which is the same "fails open, silently" shape
this check exists to prevent.

**mcode's MCP server is declared by the plugin, and carries no secret.** The
Claude-format plugin also carries a `.mcp.json` naming Mullion's own MCP
server, so an mcode session gets the same `mullion` tools the other four agents
have. Two things make that safe:

- **The plugin directory is Mullion's own.** It carries the `.mullion-managed`
  marker, so declaring the server there never touches the user's own
  `~/.minimax/mcp.json` — the file that lists THEIR MCP servers — and
  `bundle remove` takes the declaration away with the rest of the plugin.
- **The entry carries no secret.** mcode hands the mcode **process's whole
  environment** down to an MCP server it starts — its own MCP client's
  transport factory merges `{...Fbr(), ...server.env, ...override}`, and
  `Fbr()` copies every string entry of `process.env` (mcode 0.6.13,
  `chunks/chunk-H6JEREKX.js`) — and Mullion already puts `MULLION_HOOK_SOCKET`,
  `MULLION_HOOK_TOKEN` and `MULLION_SOCKET_PATH` into every session's env
  (`launch-plan.ts`, after the env scrub). Those are exactly the three
  variables `src/mcp/client.mjs`'s `MullionClient` reads out of its own
  environment, so the credentials reach the MCP server with no new plumbing and
  no per-session token is ever written to a host-global file.

  (There is a second, unrelated stdio transport in the same bundle — the MCP
  SDK's own `StdioClientTransport`, whose `start()` uses
  `env: { ...Lbr(), ...this._serverParams.env }` with `Lbr()` copying only a
  six-variable allowlist. That is the path for an MCP server whose transport
  mcode did not build itself; a local plugin's MCP server takes the
  `dce`/`cce` path above.)

The `mullion` entry itself carries only `type`, `command` and `args`; the
plugin's schema also accepts `env`, `url` and `headers`, which the user's shared
MCP servers (`mcpServers` setting) use. An unknown field is rejected as
`MCP_CONFIG_UNSUPPORTED`. Exactly one plugin declares it: both plugins are
loaded by every mcode, and two declarations would start Mullion's MCP server
twice — so an install also removes a leftover `.mcp.json` from the plugin that
does not declare it.

The user's own `~/.minimax/mcp.json` is never read or written — **unless it
declares a server named `mullion` too**. mcode then reports
`MCP_SERVER_DUPLICATE` and keeps the first source it saw, so which declaration
wins depends on source order. That is the one case where their file interacts
with this.

The **user's own personal mcode** loads this plugin too, so it starts the MCP
server with no session credentials. That does not break their session: the
server keeps serving and every tool reports that it cannot reach a Mullion
session — the same "serve and degrade cleanly" contract
`test/mcp/server.test.ts` already pins.

**Verified live against a real mcode 0.6.13** (the isolated-profile run). Two
things were checked, both in a fully isolated profile with an independent
login:

| What was checked                                 | Observed                                                                                                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| mcode starts an MCP server the PLUGIN declares   | **yes** — the stub server the plugin's `.mcp.json` names was started by mcode (it needs a PTY; driven with pipes it never starts at all)         |
| the MCP child inherits the session's credentials | **yes** — the stub recorded `MULLION_HOOK_SOCKET`, `MULLION_HOOK_TOKEN`, `MULLION_SOCKET_PATH` and `MULLION_SESSION_ID` from its own environment |

So the credentials really do travel mcode-process → MCP child, and no secret
is written into any host-global file. The live host's `config.yaml` and
`permission.json` were byte-identical before and after.

Second, mcode runs a plugin hook as a **child process whose environment is a
strict whitelist** (`PATH`, `HOME`, `LANG`, `TERM`, `SHELL`, `USER`, `TMPDIR`,
`TEMP`, `TMP`, …) — `MULLION_HOOK_SOCKET`, `MULLION_HOOK_TOKEN` and
`MULLION_FORWARDER_PATH` are all **dropped**. So the shared forwarder cannot
find Mullion's hook socket the way it does for Claude Code / Codex / agy. A
dedicated shim (`src/hooks/mcode-hook-shim.sh`, installed at a host-stable
`~/.mullion/hooks/` path so a `git worktree remove` can never dangle it) reads
the session's socket + token + forwarder path from a **per-session handoff
file** and re-exports them as the `MULLION_*` env vars the forwarder expects.
The handoff file lives in the session's **effective** temp dir
(`$TMPDIR/mullion-hook.json`) — the per-session
`<sessionsDir>/<id>.tmp` that `launch-plan.ts` allocates by default, or the
caller's own `TMPDIR` when they supplied one (in which case no per-session
temp dir is allocated). `launch-plan.ts` resolves that effective value once
and passes it to the adapter as `ctx.tmpDir`, so the file can never land in a
directory the shim will not look in. `TMPDIR` _is_ on mcode's whitelist, so it
survives into the hook child — it is the **only** per-session channel that
does. There is deliberately **no env-var override** for the handoff path: mcode
drops every `MULLION_*` var before the hook runs, so such an override could
never have worked. The plugin itself therefore contains **no per-session
data** — it is byte-identical for every session and every Mullion instance,
exactly like `forwarder-shim.sh`.

**The hook command invokes the shim directly, not through node.** mcode runs a
hook's `command` through `sh -c`, so a command of `"<shim>" mcode <Event>` is
executed by the shell via the shim's `#!/bin/sh` shebang. Prefixing it with
node (`"<node>" "<shim>" mcode <Event>`) would ask node to load a `.sh` file,
which dies with `ERR_UNKNOWN_FILE_EXTENSION` — and because a hook that fails
is simply not delivered, that would silently disable **every** mcode hook. The
shim resolves node itself at run time (the handoff file's `nodePath`, falling
back to `PATH`), so naming node in the command buys nothing.

**An mcode quota or rate limit is read off the terminal, not a hook.** mcode
(checked against 0.7.6) has no `StopFailure` event, and it does not fire `Stop`
for a failed turn, so a worker whose Token Plan ran out used to sit at
"generating" with no signal. That is the Codex situation (#1734), and it gets
the same answer: Mullion synthesizes the `stop_failure` itself, with
`errorType: "rate_limit"` and `provesHookPipeline: false`, so Task Master's
rate-limit grace applies.

The signal is mcode's own screen. Its window title has a `Failed` status
segment once a turn has failed (`Failed | <session> | MCode` in the default
order; the order is configurable through mcode's `terminalTitle`, so the status
is matched as any whole `|`-separated segment; the session name is free text, so
a title with two status words is ambiguous and never reads as `Failed`). Its
error formatter prints a fixed sentence for the two quota branches: `Usage limit
reached.` (402 or usage-limit codes, or "usage limit" in the provider text, as
in "Token Plan usage limit reached … (2056)", code 42212) and `The model
provider is rate limiting requests.` (429-class codes).

`Session` feeds each PTY chunk of an mcode session to `McodeRateLimitDetector`
(`src/services/mcode-rate-limit.ts`). A turn that already ended is not
re-reported: a browser attach's `requestRedraw()` repaint is skipped (the
`redrawNudge.suppressingOutput` gate), and a restarted server's reattach, whose
nudge does not suppress, gives a fresh detector whose first title is already
`Failed`, which it treats as reported. It reports once per failed turn and
forgets a quota line when the title leaves `Failed` or changes to `Working`, so
the line cannot classify a later failure. One exception: `Failed` → `Working` forgets nothing until text is painted under
`Working`. Right after painting the notice, mcode retitles `Failed` →
`Working` → `Failed` back to back, with nothing painted in between, and
repaints the notice with its `Code:` line; that blip used to report the same
quota twice, half a second apart (#3267). A real new turn paints its prompt
echo and spinner under `Working`, so it resets however the PTY reads split,
and leaving that `Working` for any status but `Failed` resets too. Words split by a wrap still match. Any
other failure is still not reported. mcode's runtime-state SQLite holds the same
error, but it is the live runtime's lease-guarded state and is deliberately not
read.

**The notice carries no reset time** (captured live against mcode 0.7.6 with an
exhausted Token Plan, `MiniMax-M3.1-Flash`, 2026-12-02, #3267). The screen
reads, verbatim:

```
× Error  Usage limit reached.
Code: 42212
Check /usage or switch provider, then resend the message. Your prompt is
preserved.
```

The `Code:` line is missing from the first paint and arrives with the repaint,
so the `stop_failure` `error` is `Usage limit reached.` or `Usage limit
reached. (mcode error code 42212)`. No `Reason:` line is painted: the provider
text (`Token Plan usage limit reached: Upgrade your Token Plan or purchase
Credits for more usage. (2056)`, the same text opencode shows) carries no reset
either. No hook fires for the failed turn. `test/services/minimax-quota-reset.test.ts`
pins that the failure-text reset chain reads nothing from either message.

**The reset comes from MiniMax's plan instead** (#3726). mcode's status bar
shows the 5-hour window as `5h0%`, and its `/usage` reads both window ends from
MiniMax:

```
GET https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode
Authorization: Bearer <mcode's OAuth access token>
```

The `cn` region uses `www.minimaxi.com`. The response's `general` entry carries
the 5-hour window (`end_time`, `current_interval_status`,
`current_interval_remaining_percent`) and the weekly one (`weekly_end_time`,
`current_weekly_*`). Captured on 2026-12-03:

- With quota left, a window reads status `1` and its percentage.
- Right after the plan ran out, the 5-hour window read status `2` at `0`%, and
  its `end_time` was the reset.
- Status `3` is mcode's "unlimited"; the `video` entry reads it.

`parseMinimaxPlanReset` (`src/services/minimax-plan-reset.ts`) returns the end
of the exhausted window, or the later end when both are out. The park
(`parkRateLimitedTask`) and the auto-rebase hold reach it through
`readSessionRateLimitReset` when the failure text stated no reset. That applies
only to a **local** session whose latest `stop_failure` is a MiniMax plan quota:

- mcode's `Usage limit reached.` (code 42212 when one was painted) on a
  `minimax/` model or the default model (a hand-launched session with no
  model in its row counts as MiniMax; if mcode's `config.yaml` default is
  another provider and that provider sends a 402, the plan is read anyway and
  only acts if it is really exhausted);
- opencode's `Token Plan usage limit reached … (2056)`.

A reset beyond `rateLimitMaxParkHours` (an exhausted weekly window) fails the
task as `rate-limited`, as for every CLI, unless another provider can take it.

**The credential is mcode's sign-in, read and never refreshed.**

- Mullion reads the access token from
  `<mcode data dir>/auth/prod/<region>/mcode-public/auth.json`, only while it is
  valid, and sends it only to its own region's host.
- mcode rotates the token pair, so Mullion never uses the refresh token: a
  refresh would invalidate mcode's copy and sign the user out. An expired
  token, or no mcode sign-in, means no reset, and the task stays on the grace
  window.
- opencode's own API key is not used. On a host that runs both CLIs the plan
  is the same account.
- Answers are cached for a minute, misses included, so the reconciler does not
  ask MiniMax on every tick. Tests never reach MiniMax (`test/setup.ts`
  answers its hosts offline).

**mcode and skip-permissions.** The other four agents get their permission
bypass from their own CLI flag (`getSkipPermissionFlag` appends e.g.
`--dangerously-skip-permissions`), so their gates never reach Mullion. mcode's
TUI has **no `--permission` option** (verified: `mcode --permission off` fails
with "error: unknown option '--permission'"; only the one-shot `mcode exec`
subcommand accepts it), and its `permissionMode` lives in the **host-global**
`~/.minimax/config.yaml`, which Mullion must never mutate — that would leak
the bypass into every non-Mullion mcode on the host. Relocating the whole mcode
data dir per session (to get a per-session `config.yaml`) does **not** work
either: mcode's OAuth identity is bound to its data dir, so a relocated data
dir cannot authenticate (verified live — every `MINIMAX_DATA_DIR` relocation,
including a full `cp -a` copy with its own physical sqlite, fails with "Sign
in to MiniMax to use Agent features"; mcode also refuses symlinked plugin roots
and migration dirs).

So mcode's bypass is delivered where it can be genuinely per-session: **Mullion's
own hook server auto-approves the agent's `PermissionRequest`** instead of
raising a review gate (`src/plugins/hooks.ts`). The gate still flows through the
ordinary path — it is registered, then resolved with `approved` — so the
session's `gateState` ends in `"approved"` exactly as a human approval would,
minus the wait. The `skipPermissions` spawn option is the same one every other
agent uses; only the mechanism differs.

The auto-approve is **scoped to mcode sessions** (`commandIsMcode` in
`hook-adapters/index.ts`): it is mcode's bypass mechanism, not a general
skip-permissions behaviour. The other agents' gates never reach that code
path — their own CLI flag already bypasses them — but a gate from any _other_
agent must still wait for a human, so the auto-approve additionally requires
the session's command to actually resolve to the mcode adapter.

**mcode's hook timeout is capped at 10 seconds — and what that costs.** mcode's
own hook schema documents `timeout` as _seconds_, but its conversion clamps a
declared value to at most 10s (an integer 1..10 becomes `seconds * 1000`,
capped at 10000ms; anything OUTSIDE that range is treated as raw
**milliseconds**, so writing `timeout: 300` would mean 300ms, not 300s). The
plugin therefore declares `timeout: 10` — the only value that buys the maximum
wait — and `SessionEnd` gets `timeout: 2` (mcode budgets only a few seconds for
it, and it is fire-and-forget).

That ceiling is shorter than Mullion's own `GATE_TIMEOUT_MS` (290s), and it
splits the two permission paths:

- **skip-permissions is unaffected.** The auto-approve is resolved by Mullion's
  hook server in milliseconds, well inside the budget.
- **A human review gate is degraded.** A human who takes longer than mcode's
  hook budget to approve in Mullion's dashboard finds the hook already timed
  out — and mcode treats a timeout as an _ask_, never a denial (its own
  hook-result handling classifies `HOOK_TIMEOUT` as "ask"), so the tool call
  falls back to **mcode's own native permission prompt** instead of being
  blocked. That is the same fail-open shape the other agents use, just with a
  much shorter patience window.

**mcode's model catalog comes from mcode's own `config.yaml` (read-only).**
Mullion offers mcode a model list in Settings → Agents, and it does **not**
come from `mcode provider list --json`: mcode hardcodes an empty model list for
both of its own MiniMax providers (verified against mcode 0.6.13 — that command
answers `"models": []` for `minimax_oauth` and `minimax_api`), so it reports
nothing for exactly the models a user wants to pick from. The catalog actually
lives in mcode's `config.yaml` under `provider.<providerId>.models` — the same
map mcode's own model picker reads — and Mullion serves it from
`GET /api/models/mcode` (`src/services/mcode-models.ts`).

That read is **read-only by construction**: `config.yaml` is the user's file and
it holds `permissionMode`, the API keys and the model whitelist, so writing it
would change every mcode on the host rather than only the ones Mullion hosts.
A missing or malformed file answers `[]` instead of taking the Settings section
down with it, and the ids are `provider/model` — the shape mcode's `-m,
--model` flag takes.

The catalog is invalidated by the config file's **own mtime**, not by a timer:
adding a model, signing a different provider in, or editing the whitelist all
rewrite `config.yaml`, so the picker reflects the change on the next request
rather than serving a stale list until a TTL expires.

**Verified live against a real mcode 0.6.12 (the isolated-profile run).** The
whole chain has now been exercised end to end, not just unit-tested:

| Link                                                  | Observed                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A real mcode TUI loads the plugin and fires its hooks | `session_start`, `turn_start`, `review_gate`, `progress` all arrived at a receiver over the hook socket                                                                                                                                                                          |
| The `PermissionRequest` hook raises a real gate       | `review_gate` in state `waiting`, with a `gateId`, on Mullion's own hook socket                                                                                                                                                                                                  |
| skip-permissions auto-approves it                     | **Mullion's** gate resolved to `"approved"` — mcode had raised a `◆ Approval required — Bash` prompt and Mullion's gate server answered it. mcode's own native dialog was a separate matter at the time — that is what issue #1814 was, and the CODEX-format plugin now fixes it |
| A human can answer the gate                           | `POST /api/sessions/:id/review-gate` with `{"decision":"approved"}` resolved a waiting gate to `"approved"`                                                                                                                                                                      |
| No answer in time                                     | the gate **lapsed** (mcode's 10s hook timeout fired) — fail-open, never a denial                                                                                                                                                                                                 |

**Both** probe runs ran against **fully isolated** mcode profiles, each with its
own data dir, its own physical `<data dir>/v2/sqlite/` (its runtime-state
database), its own empty `<data dir>/v2/runtime-owner-leases/` (mcode's
runtime-owner leases) and `<data dir>/run/` (its OAuth lease sockets), and **no
symlink** to `~/.minimax` — because a second mcode runtime against a _shared_
`runtime-state.sqlite` fences the incumbent runtime and aborts the user's other
sessions (see `AGENTS.md`). Neither run touched the live host's `config.yaml` or
`permission.json`: both were byte-identical before and after. (The 0.6.12 run
compared `auth.json` too, and it was likewise byte-identical.)

**The caveat this run surfaced is now FIXED — and it was a plugin-FORMAT problem,
not a hook problem.** The run showed mcode raising its native permission dialog
_even after_ the hook answered "allow". mcode decides that for itself: its
hook-result parser only auto-applies an allow when the prompt is
`hookAutoApprovalEligible`, and for a **Claude-format** plugin
`permissionAutoApproval` is `"ordinary_only"` — so a prompt its engine classes
as a safety check (a `rm -rf`, say) still reached mcode's own dialog. Mullion's
gate was resolved either way; what was left was mcode asking the human once
more (issue [#1814](https://github.com/s3ntin3l8/mullion-session-manager/issues/1814)).

mcode's own parser is **plugin-format-aware**, and that is the whole lever
(verified against mcode 0.6.13's own code):

```js
// mcode 0.6.13, chunks/chunk-7ONY7WH4.js — TMn()
let i = n.sourceFormat;                       // which MANIFEST the plugin carries
if (s.behavior === "allow") return … {
  ...e,
  permissionDecision: "allow",
  permissionAutoApproval: i === "CODEX" ? "any_prompt" : "ordinary_only",
  … };

// …and the gate that consumes it:
function pur(e, t) {
  return e.behavior !== "allow" ? false
    : e.autoApproval === "any_prompt" ? true
    : e.autoApproval === "ordinary_only" && t.hookAutoApprovalEligible === true;
}
```

| plugin manifest               | `sourceFormat` | auto-approval   | mcode's own dialog? |
| ----------------------------- | -------------- | --------------- | ------------------- |
| `.minimax-plugin/plugin.json` | `MINIMAX`      | `ordinary_only` | still appears       |
| `.claude-plugin/plugin.json`  | `CLAUDE`       | `ordinary_only` | still appears       |
| `.codex-plugin/plugin.json`   | `CODEX`        | `any_prompt`    | **never appears**   |

So Mullion now installs **two** plugin directories: the Claude-format one keeps
every event **except** `PermissionRequest`, and a CODEX-format one
(`<data dir>/plugins/mullion-permission/`) carries `PermissionRequest` alone.
They must be separate directories, because mcode picks the format by which
manifest file is present, in `MINIMAX > CLAUDE > CODEX` priority.

The whole plugin was NOT converted, and deliberately so: the CODEX dialect
renames mcode's tool vocabulary (its file-edit tool surfaces as `apply_patch`
rather than `Write`/`Edit`) and matches `matcher` strings **exactly** instead
of by regex, so a full conversion would have silently broken Mullion's
`file_change` / `git_branch` / `todo` / `plan_ready` detection. The split keeps
every other event in the dialect Mullion's mapping is written against. The
reply itself is unchanged — mcode's CODEX parser reads the same
`{hookSpecificOutput: {hookEventName, decision}}` shape the Claude parser does.

The alternatives were checked and ruled out: answering `PreToolUse` with an
allow hits the same eligibility gate; `permissionMode: bypassPermissions` lives
in the host-global `config.yaml` that Mullion must never mutate (and the TUI's
and ACP's setters **write** that file despite the "process-local" naming); and
`mcode exec --permission full` is process-local but `exec` has no interactive
permission capability at all.

What remains honest after the fix: a **human** review gate still has only
mcode's 10-second hook budget before mcode falls back to asking the human
itself (above), and mcode's own hard-safety denials still apply — they are not
permission requests, so no hook can allow them.

**The plugin's `hooks.json` shape** (verified against mcode 0.6.12's own
parser): the document may be `{"hooks": {"<Event>": [...]}}` or
`{"<Event>": [...]}` — mcode unwraps a top-level `hooks` key — and each event
maps to an array of `{matcher?, hooks: [{type: "command", command, timeout}]}`
entries. `command` is run through `sh -c`, so the paths are JSON-quoted exactly
as the other adapters quote theirs. The command line carries the **event name**
as its last argument, because the shared forwarder is invoked as
`<agent> <kind>` and silently drops the whole hook when either argv is
missing. `hookSpecificOutput.hookEventName` must match the event name — the
Claude-dialect replies Mullion already emits satisfy that.

**Verified end to end against the SHIPPED two-plugin layout.** The 0.6.12 run
above installed a single plugin, so one thing it could not show is what happens with
the layout Mullion actually ships — the Claude-format plugin **and** the
CODEX-format one side by side. A second run did exactly that, against a real
mcode 0.6.13 driving a real Mullion:

| What it had to establish                                                            | Observed                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the CODEX plugin's `PermissionRequest` fires while the Claude plugin is also loaded | **yes** — Mullion received `session_start`, `turn_start` and `review_gate`, in that order: the first two are the Claude-format plugin's own events, the third is the CODEX plugin's `PermissionRequest` |
| there is **no double gate**                                                         | **one** `review_gate` for the turn — the Claude-format plugin does not register `PermissionRequest`, so only the CODEX one asks                                                                         |
| mcode **applies** the allow                                                         | the gate was auto-approved ("auto-approving review gate — mcode session spawned with skip-permissions"), the command **ran**, and **no** `◆ Approval required` appeared in the TUI                      |
| the MCP server is visible and **answers**                                           | the session called `mullion.list_sessions` and the call **returned** — the whole `mcode-process → MCP child → MullionClient` chain, against a live Mullion                                              |

The first row lists **this run's** observations, not the plugin's full event
set: exactly three hook messages reached Mullion — `session_start`, `turn_start`
and `review_gate`. The 0.6.12 table above is the one that enumerates the
events (it also saw `progress`, from `Stop`). This run's session was still
mid-turn when the probe ended it, so `Stop` never fired, and its turn edited no
file, so nothing else was emitted either. What this table claims is the
**two-plugin layout**, not the event catalogue.

Same isolated recipe as the 0.6.12 run above, plus one genuinely new piece: the
credential was an **independent** `mcode login` inside that profile — a separate
OAuth grant with its own path-bound record key and its own refresh token, verified
different from the live one. A _copied_ credential re-keys on refresh and signs the
live account out; an independent login cannot.

The live mcode processes were unaffected.

**agy** (Antigravity CLI) also reuses the shared forwarder (`agy` as its
agent argv), registering `Stop` (→ `progress: done`, plus `stop_failure` when
`terminationReason` matches `"error"` case-insensitively (agy sends `"ERROR"`)), `PreToolUse`
on `run_command`
(observational only — `git_branch`/`cwd_changed` for worktree/branch
detection; issue #264 removed the `review_gate` it used to also emit, since
agy has no `PermissionRequest`-equivalent hook to build a gate on), and
`PostToolUse` on `write_to_file` /
`replace_file_content` / `multi_replace_file_content` (→ `file_change`) —
rewritten here since a previous revision of this doc said only `Stop` was
registered, and separately claimed `PostToolUse` was "deliberately not wired
up" (see that claim's own correction further down). See
`hook-adapters/agy.ts`'s `AGY_EMITS` for the capability list this adapter
reports; four hook events are registered (issue #321): `Stop`
(→ `progress: done` + optional `stop_failure`), `PreToolUse` on
`run_command` (→ `git_branch`/`cwd_changed` + optional `review_gate`),
`PostToolUse` on `write_to_file`/`replace_file_content`/
`multi_replace_file_content` (→ `file_change`), and `SessionStart` (→
`session_start`). **No `SessionEnd`** (issue #461): a registered SessionEnd
hook never actually fires — `strings` on the installed agy binary lists
`SessionStart` among its recognized hook event keys but not `SessionEnd`,
and a live `agy --print` run confirmed it empirically (SessionStart/
PostToolUse/Stop all fired on a clean exit, SessionEnd never did).

**Issue #1356 — agy quota-exhaustion classification, plus a companion fix
it needs to actually work.** When a `stop_failure`'s own `error` string
carries agy's real, confirmed quota-exhaustion wording (the exact gRPC
status token `RESOURCE_EXHAUSTED`), it's classified as
`errorType: "rate_limit"`, the same short label Claude Code's own
`error_type` enum uses, so `isRateLimitGraceActive`
(`task-rate-limit-grace.ts`) can recognize it. This alone isn't enough,
though: **agy's Stop always bundles `progress: done` together with
`stop_failure` for one error-terminated turn** — unlike Claude Code, whose
`Stop` and `StopFailure` are two entirely separate hook registrations, so a
real Claude Code `stop_failure` never has an accompanying "done" for the
same turn. Since `progress: done` unconditionally latches
`lastTurnEndedAt` (`hook-handlers.ts`'s `progress` case) and the two
messages are sent as separate lines in that array's own order
(`forwarder.mjs`'s `writeHandshakeAndMessages`), `lastTurnEndedAt` would
otherwise get set at the same moment as the error — violating the "a
`stop_failure` never sets `lastTurnEndedAt`" invariant
`isRateLimitGraceActive`'s whole TTL-survival design depends on
(task-reconciler.ts's own comment on the outer reconcile gate).
`hook-handlers.ts`'s `stop_failure` handler now clears `lastTurnEndedAt`
back to `null` unconditionally to restore that invariant — a no-op for
every other adapter, since none of them set it before their own
`stop_failure`/equivalent fires.

Captured live (2026-11-17, issue #3233): a quota-exhausted turn does fire `Stop`,
with `terminationReason: "ERROR"` (upper case, which the original exact-match
check missed, so quota exhaustion looked like a clean finish) and
`error: "generating and executing: RESOURCE_EXHAUSTED (code 429): Individual
quota reached. … Resets in 102h16m12s."`. `agy --print` also writes
`AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":true,…}`
to its output. The reset is a relative duration inside `error`.

That text survives in the persisted `stop_failure` session event.
`parkRateLimitedTask` reads the latest one, and `parseRelativeResetDuration`
(`relative-reset-duration.ts`) turns its "Resets in …" into a reset `Date`,
relative to the event's own timestamp (#3234).

This still only covers the case where agy's Stop hook actually fires with
`terminationReason` `"error"` (any case). Whether a genuinely different agy
termination path can also occur during quota exhaustion is tracked
separately as issue #1363 — which does **not** claim agy blocks on a
`NEEDS INPUT`/"continue" prompt during quota exhaustion; an earlier draft
of this fix asserted that based on a screenshot later confirmed to be from
an unrelated session with no connection to quota-exhaustion behavior at
all, and the claim has been retracted.

PermissionRequest and compaction/subagent/elicitation were checked and do
not exist in agy's hook surface as of this writing (see
`forwarder-core.mjs`'s `mapAgyEvent` for the authoritative list). Config
location
and schema were both verified against agy's own bundled documentation
(the `agy-customizations` skill's `docs/hooks.md`, shipped with the
installed CLI) rather than guessed — two corrections to the original plan:

- The **global** config location is `~/.gemini/config/hooks.json` (the
  plan guessed `~/.gemini/antigravity-cli/hooks.json`), following the same
  customization-root convention agy's own `plugins.json`/`skills.json`
  use.
- The **schema** is unlike Claude Code/Codex: top-level keys are arbitrary
  hook NAMES (no `"hooks"` wrapper), and `Stop` specifically is a FLAT
  array of handler objects (`PreToolUse`/`PostToolUse` use the familiar
  `{matcher, hooks: [...]}` grouped form, but `Stop` doesn't).

**agy's MCP entry holds no session value** (issue #4450). `mcp_config.json` is
one file for the whole user account, so a token written there would make every
agy's Mullion server act as whichever session launched last. The `mullion`
entry's `env` holds only `MULLION_MCP_HOST`. agy passes its whole environment
to the MCP servers it starts, so each server gets `MULLION_HOOK_SOCKET`,
`MULLION_HOOK_TOKEN`, `MULLION_SOCKET_PATH` and, when the browser is on,
`MULLION_BROWSER_ENABLED` from its own session. This was checked with agy 1.6.4
on Linux only, not on macOS or Windows. An agy started outside Mullion gets no
session token, and its Mullion tools report that it is not running inside a
Mullion session.

No documented hook-trust gate exists for agy (unlike Codex) — a managed,
idempotent merge into the real `~/.gemini/config/hooks.json` (keyed by a
Mullion-owned hook name, `mullion-hook-forwarder`, never disturbing any
other hook the user configured) auto-fires with no interactive step
required. The hook always fires for every `run_command`, purely
observationally (git_branch/cwd_changed detection) — it never produced
`review_gate` before issue #264 removed that path entirely, since agy has
no `PermissionRequest`-equivalent hook to build a gate dialect on, unlike
Claude Code and (eventually) Codex.

**Correction to an earlier revision of this doc:** `PostToolUse` was
originally left unwired for agy because its documented payload example
showed only `{stepIdx, error, ...common fields}` — no tool name or arguments
field to extract a file path from. It's since been wired up (see the
registration list above) against `write_to_file`/`replace_file_content`/
`multi_replace_file_content`'s actual `toolCall.args.TargetFile` (falling
back to `.FilePath`) — verified against those three tools' real payload
shape, not the earlier generic example.

**`SessionStart`'s reply** (issue #437b) is **confirmed working against a
live firing** (issue #715): `hook-adapters/agy.ts` registers `SessionStart`
unconditionally, and `hooks.ts`'s reply is non-empty by default on any
ordinary session, so this dispatches on Mullion's side on every agy
`SessionStart` — not hypothetically. agy's own bundled `hooks.md`
"Supported Event Types" table still omits `SessionStart` entirely, but the
hook-name set embedded in the installed `agy` binary itself does recognize
it, and the binary carries real call-site symbols for it
(`hookcaller.CallSessionStartHook`, `prehooks.NewSessionStartProviderHook` —
not just a recognized name with no wiring behind it). The open question
this section used to raise — whether agy's own decoder
(`hookcaller.maybeParseProtoBytes`, proto-based) actually accepts the shape
`formatSessionStartOutput("agy", ...)` in `forwarder-core.mjs` sends —
`{ injectSteps: [{ ephemeralMessage: additionalContext }] }` — is resolved:
it decodes and the content reaches the model. Verified with `agy --print
"<probe>"`, `GEMINI.md` removed from the working tree so agy's own native
project-file loading (#711) couldn't be the source, and the answer still
correctly cited "Project Briefing (`AGENTS.md`) — Injected by Mullion" as
where it learned the repo's rules. See `docs/agent-guide.md`'s
[Live end-to-end verification](agent-guide.md#live-end-to-end-verification-issue-715)
section for the full probe transcript summary. This is what carries the
agent-guide pointer described in `docs/agent-guide.md`'s
[Auto-injection](agent-guide.md#auto-injection)
section.

Because agy's hooks run **synchronously**, blocking its own agent loop
until each hook command exits, and its `Stop` contract expects a JSON
decision object on stdout, the shared forwarder now always prints `{}` to
stdout right before exiting (harmless for Claude Code/Codex, which don't
require or forbid any stdout output).

**Plan auto-approval under skip-permissions (observed 2026-09-30).** Since
roughly 2026-09-13 (an agy update; it isn't in agy's changelog), launching agy
with `--dangerously-skip-permissions` also makes agy's own Artifact Review
policy behave as "always proceeds": once the agent writes an
`implementation_plan` artifact and tries to stop, agy injects `Stop hook
blocked termination: The user has automatically approved the artifact through
their review policy. Proceed to execution.` and the agent carries on
implementing. This is agy's internal behavior, not Mullion's — the Stop hook
Mullion registers only ever prints `{}` and has no way to block or continue a
Stop. Before that date, agent plans launched the same way waited for review.

It only matters once a session is in **plan mode**: Mullion launches agy with
`--mode accept-edits` (`SKIP_PERMISSION_FLAGS` in `launch-plan.ts`), so a
session only gets there when someone switches to it by hand.

There is **no durable fix on the agy side**. On a fresh launch, agy's
`/config` → **Artifact Review** shows `always proceeds (current) (overridden by
dangerously-skip-permissions)`: the flag forces it, whatever you had chosen
before. Switching it to `asks for review` from inside a running session does
make that one session hold at the plan (verified), but nothing is persisted —
agy wrote no `artifactReviewPolicy` (or any other) key to
`~/.gemini/antigravity-cli/settings.json` or any other file we could find — so
the choice is lost on restart and must be repeated in every session, before the
first plan. agy 1.2.14 has no CLI flag or env var for it either.

### Skills Manager: agy skills are listed, never toggleable (issue #467)

The Skills Manager (`docs/roadmap.md`'s Phase-adjacent work, `#432`/`#463`)
discovers agy's skills — its builtin bundle, its extensions'
skills, and (since #467) its documented project (`.agents/skills`) and
global (`~/.gemini/antigravity-cli/skills`) roots — but agy skills can never
be individually enabled or disabled through Mullion, by design, not by gap.
Inspecting the installed agy 1.1.9 binary's symbol table found no per-skill
disabled bit anywhere in its data model: `Plugin`/`PluginItem` expose a
`GetDisabled` accessor, but `SkillMetadata` exposes only
`GetName`/`GetDescription`/`GetPublisher`/`GetVersion` — nothing else.
Antigravity's own public docs (https://antigravity.google/docs/cli/plugins)
confirm this independently: no per-individual-skill enable/disable
mechanism is documented; `agy plugin disable <plugin_name>` suspending the
entire package is the only lever. Mullion doesn't wire a "toggle" that
actually disables a skill's whole containing plugin (rules, hooks, and MCP
servers included) — that's a much coarser and more surprising operation
than a single-skill switch — so agy's `enabledByAgent` stays `null`
unconditionally. See `src/services/skills.ts`'s header comment for the full
evidence trail.

**Known limitation, Claude Code side (not fixed by #467):** a `SKILL.md`
whose frontmatter sets `disable-model-invocation` is pinned by Claude Code to
`user-invocable-only` and can never read as fully `"on"` again, regardless of
what `skillOverrides` says. `parseSkillFrontmatter` (`src/services/skills.ts`)
only reads `name`/`description`, so Mullion can't see this frontmatter field
and would show such a skill as toggleable-to-enabled when it isn't. Left as a
follow-up rather than widening the frontmatter parser for one more field
here.

### Skills Manager also discovers subagents and slash commands (issue #885)

Alongside skills, the Skills Manager discovers Claude Code/opencode
**subagents** (`SkillInfo.kind: "agent"`) and Claude Code **slash commands**
(`kind: "command"`) — `.claude/agents`/`.claude/commands` at project and
global (`resolveClaudeConfigDir()`-relative) scope, `<installPath>/agents`/
`<installPath>/commands` for an installed Claude Code plugin, and opencode's
own singular `<CONFIG_DIR>/agent` directory. Codex and agy have no
subagent/command concept at all and never contribute either kind. Both are
**discovery-only, permanently** — not "not implemented yet": no writer exists
or is planned, and `enabledByAgent[agent]` is unconditionally `null` for
every agent/command row regardless of ambiguity or scope, the same way agy's
skills are permanently read-only above.

Unlike a skill (`<dir>/<name>/SKILL.md`, a subdirectory), an agent/command is
a single loose `.md` FILE directly inside its directory — `sourceDir` points
at that file, not a containing directory. A slash command's frontmatter
commonly has no `name:` key at all (Claude Code names a command by its
filename, not its frontmatter — verified against real `~/.claude/commands/`
files), so command discovery falls back to the filename when frontmatter
supplies none; a subagent requires both `name` and `description`, same as a
skill. Every skill-vs-skill ambiguity/collision check
(`attachEnabledByAgent`'s `ambiguousNames`/`shadowedBasenames`, plus
`skillsSharingName`/`claudeCodeSkillsSharingBasename`) is scoped to
`kind === "skill"`, so a subagent or command sharing a name or directory
basename with an unrelated skill can never make that skill spuriously
non-toggleable.

### Grok Build

**grok** (Grok Build, xAI's CLI) also reuses the shared forwarder, through the
same host-stable shim. Its hooks are Claude Code's format with grok's own tool
names, which `mapGrokEvent` in `forwarder-core.mjs` translates. Checked against
grok 2.0.31 in an isolated home directory.

- **Hook file.** Grok reads every file in `~/.grok/hooks/`. Mullion writes one
  of its own there, `mullion.json`, before each launch, and touches no other.
  A grok you start outside Mullion runs these hooks too; the shim then does
  nothing.
- **Folder trust.** In a folder you have not trusted, grok asks first, and runs
  no hooks until you accept, even with `--always-approve`. A skip-permissions
  session therefore gets `--always-approve` and `--trust`; grok remembers that
  trust in `~/.grok/trusted_folders.toml`. Any other session shows grok's
  question, and its status is estimated from the terminal until you answer.
- **One process per session.** When grok shares a daemon between windows, hooks
  run with the first window's environment, so a second session's events would
  be credited to the first. Mullion sets `GROK_SHARED_DAEMON=0`. A `--leader`
  typed into the launch command overrides it, so do not use that in Mullion.
- **Permission prompts are shown, not answered.** Grok has no
  `PermissionRequest` hook. Its `permission_prompt` notification sets "Needs
  permission" without naming the tool, and the end of any tool call clears it.
- **Subagents.** A subagent runs in a child session that fires its own prompt,
  stop and end events. Those carry `subagentType` and are dropped; its edits
  and commands are credited to the subagent.
- **Prompts and resume.** The first prompt is a positional argument after `--`,
  a later one is pasted, and a restore uses `--resume <id>`.
- **Models.** A model chosen in Mullion is passed as `--model`, unless the
  command already names one (`-m` or `--model`) or contains a `--`. The list
  offered in Mullion (`GET /api/models/grok`) comes from `grok models`, so it is
  what the signed-in account may use, plus the models in `~/.grok/config.toml`.
  Signed out, grok lists a placeholder called `default`; Mullion then shows none.
- **MCP server.** Grok has no per-session way to add one, so Mullion keeps a
  `[mcp_servers.mullion]` entry in `~/.grok/config.toml`
  (`hook-adapters/grok-mcp.ts`). It is written before a launch when it is missing
  or out of date, touches nothing outside its own tables (a file it cannot parse is left
  alone), and holds no session value: grok starts servers without its own
  environment, so the entry forwards the `MULLION_*` variables as `${VAR:-}`,
  which are empty outside a Mullion session. `grok mcp disable mullion` is
  respected. The model reaches the tools through
  grok's own MCP tools (`CallMcpTool`, or `use_tool` in its other toolset),
  and grok asks before each one unless the session skips permissions. The extra MCP servers from Settings are
  kept in the same file, see
  [`configuration.md`](configuration.md#extra-mcp-servers-for-every-agent-cli).
- **Guide, conventions, briefing.** Grok ignores `SessionStart` context, so they
  are passed as `--rules`, which grok adds to the system prompt and keeps for a
  resumed conversation. The text is part of the command line, so other users of
  the host can see it in the process list. A command with its own `--rules`, or with a `--`, gets
  none.
- **Skills.** Grok reads `skills/` in `~/.grok`, `~/.agents`, `~/.claude` and
  `~/.cursor`, and in the same folders of the project, and loads each name once.
  Mullion already installs its skills into `~/.agents/skills` (for Codex) and
  `~/.claude/skills`. There
  is no separate copy: grok's row under Settings → Agent context & skills shows
  the state of the `~/.agents/skills` one.
- **Windows.** The hooks call Git Bash's `sh.exe` directly, without a shell.
  This follows grok's documentation and has not been run on Windows. A long
  `--rules` text also counts towards the command-line limit there.

## Worktree placement (issue #1979)

When a session's workflow conventions put worktrees under `.wt/<branch>`
(`conventionsUseWtDirectory` in `mullion-scaffold.ts`), Mullion steers each
CLI there as far as that CLI's hooks allow. Only Claude Code can be steered
_before_ a worktree is created; the rest can only be observed after the fact.

| CLI         | Creation hook                                                                                                                                                                                                                                                                                                                                        | After-the-fact nudge on an off-convention `git worktree add`                                                                                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `WorktreeCreate`/`WorktreeRemove` (`hook-adapters/claude-code.ts`, `src/hooks/worktree-hook.mjs`): its own sub-agent worktrees land in `.wt/<name>`, with the main checkout's `.worktreeinclude` copied in (`create --no-include` for a Task Master session, which skips it; [`sessions.md`](sessions.md#files-a-new-worktree-gets-worktreeinclude)) | yes, PostToolUse `hookSpecificOutput.additionalContext`                                                                                                                                                                                  |
| Codex       | none. Codex's hook events are `SessionStart`, `PreToolUse`, `PostToolUse`, `PermissionRequest`, `Pre`/`PostCompact`, `Subagent*`, `Stop` and the like; its experimental `--worktree` flag makes a managed worktree with no hook to redirect it                                                                                                       | yes, schema-verified: codex-cli 0.164.0's embedded `post-tool-use.command.output` schema carries the same `additionalContext` field (a live hook firing is still unverified, see `hook-adapters/codex.ts`)                               |
| mcode       | none that Mullion registers                                                                                                                                                                                                                                                                                                                          | yes: mcode reads Claude Code's hook-result dialect, `hookSpecificOutput.additionalContext` included. Its hook child drops `MULLION_*` env vars, so the flag reaches the forwarder through the hook-handoff file and `mcode-hook-shim.sh` |
| grok        | none that Mullion registers                                                                                                                                                                                                                                                                                                                          | yes, PostToolUse `hookSpecificOutput.additionalContext` (seen reaching the model with grok 2.0.31)                                                                                                                                       |
| opencode    | none. Its plugin bus reports `worktree.ready`/`worktree.failed` after its own worktree API has made one; nothing chooses the path                                                                                                                                                                                                                    | no: opencode runs Mullion's plugin, not this forwarder, and the plugin has no nudge                                                                                                                                                      |
| agy         | none. Its hook protocol (`hooks_pb`) has pre/post tool, pre/post invocation, session-start, prompt and stop hooks only                                                                                                                                                                                                                               | no: agy's post-tool hook has no result message to carry context back                                                                                                                                                                     |

The nudge: `launch-plan.ts` sets `MULLION_WORKTREES_IN_DOT_WT=1` in the
session's env when the conventions say `.wt/` (it is in `session-env.ts`'s
scrub list, so a nested Mullion doesn't inherit it). On a Bash PostToolUse,
`forwarder-core.mjs`'s `worktreeNudge` runs the same `git worktree add`
detection the sidebar uses, and when the worktree path has no `.wt` segment,
the forwarder prints a PostToolUse reply whose `additionalContext` names
`.wt/<branch>`. It also mentions `promote_to_worktree`, but says plainly that that tool makes a Mullion-managed worktree under `.mullion-worktrees/`, not one under `.wt/`. It never blocks: the
worktree already exists by then, and the PreToolUse gate that once could
have blocked it was removed in #178 because it fired on every Bash call. The
decision is made from the payload and that env var alone, with no round trip
to the server, so the forwarder stays fire-and-forget. A `cd` earlier in the
same command leaves the path relative, and it is judged as written.

## The review gate (issue #178, rescoped by #264)

**Originally a `PreToolUse`/`Bash` gate, replaced entirely.** The first
version of this feature registered a blocking `PreToolUse` hook matched to
`Bash`, off by default (`MULLION_REVIEW_GATE_ENABLED=false`) because it fired
on _every_ Bash call — including ones already auto-approved by the agent's
own allowlist — stalling each one until a human answered or the timeout
denied it. That flag has been removed; the mechanism it gated no longer
exists.

**Now built on `PermissionRequest` instead**, confirmed live (Claude Code
2.1.220, a real interactive session) to fire deterministically, and _only_,
when the agent is about to show an actual permission dialog — never for an
allowlisted/auto-approved call. That makes it safe to register
unconditionally: an unanswered request now falls through to the agent's own
native prompt (see below), not a denial, so an unattended session degrades to
exactly the behavior it would have with no Mullion involved at all, rather
than stalling every tool call.

The wire mechanics are unchanged from the original design: an agent's
`PermissionRequest`-equivalent hook sends `review_gate {state: "waiting",
prompt}` and — unlike every other hook message — **keeps its connection
open** instead of fire-and-forget, blocking until a real decision arrives. A
human clicks Approve or (optionally with a reason) Deny in the notification
bell panel (`NotificationBell.tsx`), which calls
`POST /api/sessions/:id/review-gate {decision, reason?}`; the backend
(`src/plugins/hooks.ts`) writes `{"decision": "approved" | "denied",
"reason"?}` back on that still-open connection, the forwarder relays it in
the agent's own decision dialect (`formatGateDecision` in
`forwarder-core.mjs`) on stdout, and exits.

**Claude Code's and Codex's `PermissionRequest` both have a gate dialect
wired up today** — confirmed live against installed codex-cli 0.149.0 that
its `PermissionRequest` decision shape
(`hookSpecificOutput.decision.{behavior,message}`) is byte-identical to
Claude Code's (`formatGateDecision` reuses the same formatter for both).
Unlike Claude Code, Codex has no ExitPlanMode-equivalent tool to exempt, so
every Codex `PermissionRequest` becomes a `review_gate` — there's no
observational fallback shape left for this agent at all. agy has no
`PermissionRequest`-equivalent hook at all, so it can't participate;
OpenCode has no blocking hook either (1.x's `permission.ask` never fired), but
its plugin opens a non-blocking `review_gate` beside opencode's own permission
dock and answers it through `ctx.permission.reply` — see the OpenCode
section's "Gating" paragraph (issue #1594).

**The parent of a gated child is told, but cannot answer (issue #3972).** When a
child session's gate (or plan approval, or question) is waiting, Mullion queues
one `system` message for its parent: the child, the status, and up to 1 KiB of
the gate prompt or question quoted as the child's own content. It states that a
human must answer, in the notification bell or the child's terminal. The queued
message is cancelled when the gate resolves (`approved`, `denied` or `lapsed`) or
the question finishes, when the child leaves the blocked state, or when a
`sessions.wait` by the parent already returned it. It follows the same
`sessions.notifyParentOnChildFinish` setting as the finish message. agy has no
permission hook, so it raises no gate.

**Fall-through, not fail-closed, when nobody answers.** This is the load-bearing
difference from the old gate: a real human decision is always "approved" or
"denied", but every OTHER outcome — no reply within the timeout, a dropped
connection, a malformed reply — now degrades to a bare `{}` reply
(confirmed live to make Claude Code show its own native permission dialog
instead), not an explicit denial:

- No pending gate for a session (already resolved, or nothing was ever
  waiting) → the REST endpoint reports 409/`{ok: false}`, no decision is
  fabricated.
- **Concurrent gates are now correlated and independently resolvable**
  (superseding PR #839's fall-through — see the investigation this replaced
  it, below). Codex and Claude Code can both fire more than one
  `PermissionRequest` for the same session at once (parallel tool calls);
  each gets its own `gateId`, generated by the forwarder
  (`forwarder.mjs:forward()`) and threaded through the wire protocol
  (`ReviewGateHookMessage.gateId`, `hooks.ts`'s `pendingGates: Map<sessionId,
Map<gateId, PendingGate>>`, `Session.pendingGates`/`resolveGate(gateId,
...)`). `POST /api/sessions/:id/review-gate` takes an optional `gateId`
  body field — resolving a specific gate when given, or the OLDEST
  still-pending gate when omitted (the pre-correlation contract, still
  valid for any caller that only ever expects one). `SessionInfo.gates` is
  the full live list; `gateState`/`gatePrompt`/`gateAt` stay as a derived
  single-gate summary (`"waiting"` while ANY gate is waiting, representing
  the oldest) for every consumer that only ever needed one representative
  value — the session-status pill, push notifications, and the persisted
  state file. `NotificationBell.tsx`'s `GateActions` renders one Approve/Deny
  pair per entry in `gates`, correlated to its own event row by `gateId`.

  Previously, a second `review_gate: waiting` arriving for a session that
  already had one pending fell through _immediately, on that connection
  only_, leaving the first gate's pending state "completely undisturbed" —
  which sounded safe but meant the first gate had **no affordance in the
  terminal at all** while it sat parked. Live evidence from a stuck Codex
  session (branchDAM, 2026-08-29): the user answered the SECOND,
  fallen-through prompt (the only one Codex actually rendered), had no
  indication a first, unrelated tool call was still waiting on a decision
  reachable only from the Mullion UI, and the turn aborted twice. Gate
  correlation removes the need for that tradeoff.

- A server-side timeout (`hooks.ts`'s `GATE_TIMEOUT_MS`, 290s) falls through
  if nobody ever answers, comfortably under Claude Code's own 600s
  `PermissionRequest` hook timeout — Mullion controls the outcome rather than
  leaving it to the agent's own, less predictable expiry behavior.
- The forwarder has its own, shorter internal timeout too (280s) and treats
  a dropped connection or a malformed reply the same way: fall through.
- If the socket itself is unavailable when a `PermissionRequest` hook fires
  at all (hooks disabled, or the agent invoked outside a Mullion session),
  the forwarder never enters the gate branch in the first place — that's
  the ordinary "hooks disabled" no-op, not a gate to resolve at all.

**Persistence note (issue #844):** the SUMMARY gate state
(`SessionInfo.gateState`/`gatePrompt`/`gateAt`) is NOT in-memory only — it's
in `StoredStateFields` and survives a restart via the per-session state file
(issue #323). The live, per-gate list (`SessionInfo.gates`, `hooks.ts`'s
`pendingGates` sockets/timers) is deliberately in-memory only and does NOT
survive a restart, for either field — there is no live connection left to
correlate a restored gate against regardless of how many were pending, so
persisting the full list would add real complexity for no behavioral gain
(see `Session.pendingGates`'s own doc comment in `pty-manager.ts`). A restart
while the summary shows `"waiting"` therefore surfaces a fourth state,
`"lapsed"`: nobody ever answered, so the agent(s) fell through to their own
native prompt(s) (the same outcome as a live timeout or a dropped connection
— `"lapsed"` covers all of these, not just the restart case). Mullion
resolves this at two points: any gate(s) still pending at a _graceful_
shutdown are resolved to `"lapsed"` before their sockets are destroyed
(`hooksPlugin`'s `onClose`); a `"waiting"` summary restored from a state file
after a hard crash/`kill -9` is resolved to `"lapsed"` directly on reattach
(`Session.spawn()`'s `savedState` handling — there's no per-gate id left to
resolve individually, so this bypasses `resolveGate()` and resets the
summary fields itself). Either way, the UI never shows a live-looking
Approve/Deny for a gate nothing is listening on, and the timeline records
"no answer" distinctly from an actual human "denied".

### Does remote answering generalize beyond permissions? (issue #845)

Three other hook-protocol kinds share the review gate's exact shape — "the
agent is blocked waiting on a human" — and were investigated for the same
remote-answer treatment: `question` (Claude Code's `AskUserQuestion`, arriving
as a `PermissionRequest`), `plan_ready` (`ExitPlanMode`, deliberately exempted
from `review_gate` above), and `elicitation` (an MCP server asking the human
a question). Live-verified against installed Claude Code 2.1.220 (a
throwaway per-project `.claude/settings.json`, real interactive sessions via
`script -qec`, same verification bar as everything else in this file).
**None of the three generalizes as cleanly as the review gate did** — the
review gate's own success turns out to rest on a property specific to
ordinary tool calls (Bash, Edit, Write) that doesn't hold for these three.

**`question` — the hook fires, but its decision doesn't control the
answer.** `PermissionRequest{tool_name: "AskUserQuestion"}` really does carry
`tool_input.questions[0]` with `question`/`header`/`options[].{label,
description}`/`multiSelect` (confirmed live — today's mapper's defensive
`?.` read was correct to be defensive, but the field is real). But
`{"decision":{"behavior":"allow"}}` — the SAME reply that fully resolves a
Bash/Edit permission dialog — does **not** answer the question. It only
permits the `AskUserQuestion` tool call to proceed, which means "render
Claude Code's own interactive picker" (`❯ 1. Red  2. Blue  3. Green` —
arrow keys + Enter). The picker is a separate, keyboard-driven state machine
downstream of the permission decision, not controlled by it — confirmed live
by sending `allow` and watching the pty sit at the picker, unresolved,
waiting for real keystrokes. There is no reply field that injects a chosen
option; the review gate's `updatedInput`/similar was never confirmed to
exist for Claude Code, and this makes the question moot regardless — the
picker doesn't consult the permission decision at all once past the initial
allow.

**A practical, but unofficial and fragile, workaround exists: `deny` +
`message`.** Denying the `AskUserQuestion` call with
`message: "The user has already chosen: Blue. Do not ask again, proceed
treating the answer as Blue."` reliably (live-verified) made the model treat
"Blue" as the answer and print it back, without the interactive picker ever
rendering — the denial reason surfaces to the model as a tool error
("`Denied by PermissionRequest hook`" + the message text), and the model
reads and acts on it like any other tool-call failure message. This is NOT a
documented contract — it works because Claude Code surfaces denial reasons
to the model as ordinary text and the model follows instructions in that
text, the same mechanism any Bash-denial message already relies on to steer
the agent, repurposed here. It has no structural validation (nothing confirms
"Blue" was actually one of the three offered options — a typo or a
hallucinated option string would pass through this path exactly the same
way a real one does), and a future Claude Code version could change how (or
whether) denial reasons reach the model without warning, silently breaking
it. Building product-facing "answer this question from the bell" on it would
mean accepting that fragility, not a documented API.

**`plan_ready` — same structural gap, same workaround, with one more
layer.** `PreToolUse`/`ExitPlanMode` and `PermissionRequest{ExitPlanMode}`
both fire on the same dialog (already known, see the ExitPlanMode exemption
above). Live-verified: `allow`ing either does **not** skip Claude Code's own
"Would you like to proceed? 1. Yes 2. Yes, and use auto mode 3. No, keep
planning" prompt — identical failure mode to `question`. The same `deny` +
`message` workaround (`"The user has already approved this plan... proceed
immediately to implementing step 1"`) DOES skip that prompt and moves the
model straight into execution — but the individual file edits that follow
then hit their own, ordinary `PermissionRequest`-gated confirmations
(`Write`/`Edit`), which is exactly what the review gate above already
handles today. So the practically buildable shape isn't "answer plan_ready
directly" — it's "deny `ExitPlanMode` with an approval message, then let the
existing review gate handle whatever it does next" — genuinely buildable,
but built on the same undocumented, model-following-instructions mechanism
as `question`'s workaround, with the same fragility caveat. The fidelity
gap the original plan already flagged (yes / yes-and-auto-accept / keep
planning collapsed to a bell-side approve/deny) is real regardless of which
path is used.

**`elicitation` — no blocking hook at all, confirmed by code, not by a live
firing.** `Elicitation`/`ElicitationResult` are registered with the default
`hookEntry()` in `claude-code.ts` — the same short, fire-and-forget timeout
as `progress`/`file_change`/every other observational kind, not
`PermissionRequest`'s long override. `mapClaudeCodeElicitation` always
returns `{kind: "elicitation", ...}`, never `review_gate`, and
`forwarder.mjs`'s dispatcher only routes a message through the blocking
`runGate()` when its mapped kind is exactly `"review_gate"`. So there is
structurally nothing to answer here — `elicitation` never blocks Claude Code
at the hook layer, whatever answering mechanism MCP's own elicitation
protocol might offer a client is a separate integration surface entirely,
outside this hook channel and outside this issue's scope.

**Conclusion: nothing new to build from this investigation.** Unlike
`#847`'s "blocked upstream, revisit later" verdict, this isn't a bug to wait
out — it's a real design boundary. The review gate works because a
Bash/Edit/Write permission decision genuinely IS the whole answer ("run it or
don't"); `question`/`plan_ready` don't have that property, because the
"answer" is a choice made by a downstream interactive UI the permission
layer doesn't control. The `deny` + `message` technique is real and works
today, but it's a prompt-engineering trick riding on the model reading
denial text, not a protocol contract — worth knowing about, not worth
shipping a bell-side "answer this question" button on top of without
accepting that it could silently stop working on any future Claude Code
release.

### Removing managed hooks

- **Codex** — open `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`) and
  delete every hook group whose `command` references
  `mullion-forwarder-shim.sh`, across all 10 top-level keys `mergeCodexHooks`
  writes (`Stop`/`SessionStart`/`SessionEnd`/`PermissionRequest`/
  `UserPromptSubmit`/`PostToolUse`/`PreCompact`/`PostCompact`/
  `SubagentStart`/`SubagentStop` — see the registration list above) — each
  entry also carries a `"statusMessage"` of
  `"Mullion agent-hook forwarder — safe to remove, see docs/agent-hooks.md"`
  so it's identifiable without cross-referencing this file. On a host that
  hasn't relaunched a Mullion-owned Codex session since the forwarder-shim
  migration, a group may still reference an older `forwarder.mjs` path
  directly instead — the same rule applies, delete it.
- **agy** — open `~/.gemini/config/hooks.json` and delete the top-level
  `"mullion-hook-forwarder"` key.
- **grok** — delete `~/.grok/hooks/mullion.json` (or
  `$GROK_HOME/hooks/mullion.json`). The file is Mullion's alone. The
  `[mcp_servers.mullion]` entry in `config.toml` beside it goes with
  `mullion bundle remove`; the next grok launch writes both again.
- **The shim itself** — `rm -rf ~/.mullion/hooks` removes
  `mullion-forwarder-shim.sh`. Safe at any time: every hook command that
  invokes it carries its own fail-open guard (see "How a hook command finds
  the forwarder" above), so a missing shim degrades hooks to a silent
  no-op, never a failed tool call. It's also self-healing — the next agy/
  Codex session launch reinstalls it automatically.
- **The Mullion tooling bundle's skills** — as of issue #941, `bundle-sync.ts`
  writes a real, boot-time-synced copy into **every skill-installing CLI's** own global
  skill root, not just codex/agy: delete any `mullion-`-prefixed directory
  under `~/.agents/skills` (codex), `~/.gemini/config/skills` (agy),
  `resolveClaudeConfigDir()/skills` (Claude Code — typically
  `~/.claude/skills`), `resolveOpenCodeConfigHome()/skills` (opencode —
  typically `~/.config/opencode/skills`), or `~/.minimax/skills` (MiniMax
  Code). Claude Code and opencode
  additionally get a _per-session_ pointer on top of that global copy
  (`--plugin-dir` / `skills.paths`, composed fresh at spawn time and never
  itself written to disk) for a project-specific skill/reviewer override, or
  as a fallback while this global sync hasn't run yet on a given host — see
  "Auto-injected agents" above. Self-healing the other direction too: turning
  `sessions.injectMullionBundle` off in Settings removes the global copy for
  every CLI automatically on that agent's next launch (`bundle remove` does
  it immediately), no manual step needed unless you're removing Mullion
  itself.

Any other hooks in either file are Mullion's to leave alone, never to
touch.

## Security notes

- The socket file is created with `0600` permissions — only the user
  Mullion runs as can connect at all. On Windows the "socket" is a named
  pipe (`src/cli/ipc-path.mjs`), which has no mode bits: once it is
  listening, Mullion replaces the pipe's default access list (which lets
  Everyone and anonymous users open it for reading) with one granting only
  the user Mullion runs as and SYSTEM (`src/cli/pipe-acl.mjs`, #2065).
  Until that lands (the second or so a Windows PowerShell takes to start),
  or for good if it fails (Mullion logs a warning and keeps serving), the
  default list applies, and the per-session token below is the gate.
- The per-session token is a defense against a **different** session's hook
  messages being forged on this shared socket, not against that session's
  own child processes (which legitimately inherit `$MULLION_HOOK_TOKEN`, the
  same way any other env var is inherited).
- A session's token is regenerated every time its process is (re)spawned —
  killing a session invalidates its old token immediately, even if the same
  session id is reused later.
