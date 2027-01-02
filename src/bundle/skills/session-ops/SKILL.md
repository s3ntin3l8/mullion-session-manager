---
name: session-ops
description: "Spawning a child session, notifying the human, and what you can and can't do with a dev server/dock from inside a Mullion-hosted session. Read this if you're an agent CLI running inside a Mullion-hosted session and need to fan out work, surface progress, or check on a dev server, in ANY repo."
---

# Mullion session ops

Check for `$MULLION_SESSION_ID` before following anything below — if it's
unset, you're not inside a Mullion-hosted session and none of this applies.

## Spawning a child session

`spawn_child_session` (MCP) / `mullion session spawn-child --command <cmd>`
(CLI) is reachable at session scope — it spawns a real child session (its
own PTY, own terminal) of the session you're running inside, in the same
project by default. You never need to name your own session id, and normally
not a project either; both are derived automatically. A hard cap on live children applies (ask a human to
raise `settings.sessions.maxChildSessionsPerParent` if you hit it); `cwd`,
if overridden, must stay inside the project directory or be another registered
git worktree of the project's repo (`git worktree list`, e.g. a sibling
`repo-pr408` checkout); any other outside path is rejected.

Your children run at **lower priority** than you: a child gets a reduced CPU and IO
weight and a CPU quota (45% of its host's cores, at least two; less if the host
sets a lower manual quota). Expect a child's builds and test suites to run slower,
and allow for that in your timeouts.

A feature build's child given a `part` starts on the model the stored plan
names: pass no `model` and no model flag, or the spawn is refused.

A spawn reply may carry `quotaWarning`: you now have two or more live children
on one agent and its provider quota is nearly used (`windows` gives each
window's `pctUsed` and `resetAt`). The child was still created. Treat it as a
reason to spawn fewer children, or to stagger them until the window resets. No
field does not mean there is quota to spare: it needs Runway to be configured.

To retry a spawn safely, set `requestId` (CLI `--request-id`; 1-128 characters)
and reuse it on the retry: within 10 minutes you get the first child back with
`reused: true` instead of a second child, and an outcome-unknown 503 replays with its
`sessionId`. The same id with a different `command` or `initialPrompt` is a 409.

To spawn in a **different project**, your own project has to be a coordinator
(a human turns on "This project coordinates" in Edit project; it is off by
default). Then `mullion project targets` (MCP `list_spawn_targets`) lists the
projects you may name, and `--project <id|name>` (MCP `project`) spawns the
child there. `cwd`, `isolate` and `host`/`platform` then refer to that project
and its checkouts, the child still counts as your child (`session children`,
`wait`, `prompt`, `kill`), and your unattended posture still caps the child's.
Without the coordinator setting you get a 403 that names it. The coordinator may also be
limited to a list of projects, and a project can refuse children from other projects; a
project you may not use gets the same 403 as one that does not exist, so list what you can
name with `project targets` instead of guessing.
To run the child on a **different machine** — e.g. a Mac for Xcode/iOS work or a
macOS-only spike — pass `host: "<hostId>"` or `platform: "darwin"` (CLI
`--host`/`--platform`) and usually `isolate: true` (`--isolate`): the child
gets its own fresh worktree on that host and should commit and push its
branch for you to fetch — with `git push -u origin <branch>`: Mullion removes
the worktree directory itself when the child ends, once the branch is pushed
(it has an upstream) or merged and the tree is clean; the branch stays. A target is a hard requirement — if no eligible host
has the project you get a 409, not a silent fallback. If the project has no checkout on
the chosen host yet, the first spawn there takes longer (up to about 10 minutes) while Mullion
clones it; the call still returns the session, with a `note` saying the checkout was prepared first.
A failed clone is an error naming the host; a clone still running at the deadline is an error to
retry with the same `requestId`. `session wait`, `children`,
`logs`, `kill`, `interrupt_child_session` (CLI `session interrupt`: cancels its current turn, Claude Code/Codex only), `prompt_session` (CLI `session prompt`) and `wait_for_output` (CLI
`session wait-output`) work on a remote child, including `prompt_session` with
`wait: true` (the wait polls the child's host about once a second). You can also
send the prompt without `wait`, then `wait_for_output` with its `outputOffset` as
`afterOffset`.
These ops also work when YOU run on an agent host (any platform): the agent relays
them to the primary at your session scope, including the streaming ones (`events tail`,
`attach`).
Pass `open: "right"|"below"` (CLI `--open right|below`) to have the dashboard
open the child's panel beside yours, so the human sees it without hunting —
only a hint: dropped if your panel isn't open in their current workspace within about a minute of the spawn.

`detach_child_session` (CLI `session detach-child <id>`) makes a child an ordinary session of its
own, for when the human takes it over: it keeps running, but you no longer hear from it and can
no longer control it.

A session that a reboot of its host killed can be brought back with `restore_session` (CLI
`session restore <id>`), in your own project or one it coordinates. It gets a new id and is the
human's session, not your child. Without a saved conversation the agent starts empty: ask first.

Once spawned, you can supervise your children without full scope:
`mullion session children` / `list_child_sessions` shows each child's derived
status (`working`, `finished`, `awaiting_permission`, `exited`, ...) — filter with
`alive: true` (`--alive`) or `sessionStatus` (MCP and control socket only; the CLI has no flag for it); the MCP tool returns compact rows unless
you pass `view: "full"` (the CLI is full unless `--compact`), and a subagent's summary is
only in the full view or its transcript;
`mullion session transcript <childId>` / `get_session_transcript` reads what the
child actually said — the ordered conversation, user turns, replies and a line per tool
call — from the agent's own transcript, and `--after <cursor>` (the cursor the previous
page printed) returns only what came since your last look, so after `prompt` + `wait` you
read the child's reply and anything earlier you missed. Prefer it over scrollback for
Claude Code and Codex children: a full-screen agent CLI runs on the alternate screen, which
keeps no history, so scrollback only shows its last screen and earlier output (tool results
included) is not recoverable from the terminal. The transcript needs the child still tracked
on its host and the hook-reported `transcript_path` (`409` until its first hook, `404` if
untracked, `501` for any CLI but Claude Code and Codex). `mullion session logs <childId> --text` / `get_scrollback`
(with `sessionId`) is for plain shells and "what is on screen now": it reads the terminal output as plain text — the terminal replayed through an emulator, so a
full-screen agent CLI reads as its final screen rather than as cursor-movement
escapes (`mode: "raw"` / no `--text` gives the raw byte stream); `mullion session interrupt <childId>` / `interrupt_child_session` cancels just its current turn (keeps its context); `mullion session kill <childId>` / `kill_child_session` stops it. `kill_child_session` may first
show the human a confirmation dialog (Settings → Sessions, "Agents ask before irreversible
actions"); if it fails with "The human declined …", leave the child running and ask them — do
not retry it or kill it another way.

To hand a note to a session that is **already running in another project** (not your child),
a coordinator project can use `mullion session message <id> "<text>"` / `message_session`, if that
project accepts messages (an operator setting, off by default). It is queued and typed into that
session when it is idle, framed as coming from you, so write it as a note ("CI on #123 is green, go
ahead and merge"), not as a command it cannot refuse. A 403 means "no such session or not allowed",
deliberately without saying which. `get_message_status` / `session message-status` tells you whether
it was delivered, refused or expired; it cannot read the reply (use the shared issue or PR for that).

To block until a child needs you — instead of polling — use
`mullion session wait <childId>` / `wait_for_session`: it returns when the
child finishes its turn, asks for permission/a plan decision/an answer, errors,
or exits (or on timeout, `timedOut: true` — just call it again). Without
`until`, a child with hooks that merely went quiet (`needs_input`, detail
`silence`) does not end the wait; name `waiting` in `until` if it should. Pass the
previous result's `eventSeq` as `--after-seq`/`afterSeq` to ignore a status
you've already seen. When the child is done or gone, the result also carries
`lastAssistantMessage` (its final message of the turn, capped at 8 KiB, with
`truncated: true` if cut; absent when the new turn ended without text), so for
a short answer you need no transcript read. In Claude Code, prefer one long wait (the MCP tool's
default there is 15 minutes): a tool call still running after two minutes
moves to the background and you are told when it settles, so you can keep
working meanwhile. Where Claude Code runs the wait as an MCP task, it moves to
the background at once, and stopping that task stops only the waiting, never
the child. The other CLIs block on the call, so their default stays
short (50 s) and you call again on a timeout.

A `rate_limited` child (severity `waiting`) has not failed: it is alive and hit its
provider's usage limit. Do not treat it as an error, kill it or spawn a replacement. If
the result says `autoResume: "scheduled"`, Mullion continues it after `rateLimitResetAt`;
wait again with that reply's `eventSeq` as `afterSeq`. Otherwise (`"off"`,
`"exhausted"` or absent) wait for the reset and prompt it to continue. The status is
shown while the error latch is live (about 30 minutes) and then reads `finished` or
`idle`, so check `rateLimitResetAt` with `list_child_sessions` before you take such a
child as done.

To block until a child _prints_ something (a test summary, a marker you asked
it to emit) use `mullion session wait-output <childId> "<text>"` /
`wait_for_output`. It matches ANSI-stripped output and only counts output
printed from now on — so to catch what a prompt just provoked, pass the
`outputOffset` that `session prompt` / `prompt_session` returned as
`--after-offset` / `afterOffset` (it is taken after the prompt was typed and
submitted, so the typed echo is excluded; a prompt sent with `submit: false` is
not yet submitted, so its echo is still inside the window). Also pass the
reply's `afterSeq` (`--after-seq` / `afterSeq`): for a CLI that emits hook
events (Claude Code) the window then starts where the child began answering, so
a TUI redrawing the submitted prompt cannot satisfy a marker the prompt contains.
Without `afterSeq`, for a CLI with no hook events, or before its first hook
arrived, a TUI may still redraw the prompt into its transcript: ask for a
derived marker (e.g. "print DONE reversed") and match that. `--regex` / `regex: true` is available but
guarded (no backreferences, lookarounds or nested quantifiers).

To give a running child a follow-up, use `mullion session prompt <childId>
"<text>" --wait` / `prompt_session` (`wait: true`): it types the prompt into the
child's terminal, submits it, and waits for the turn to end. It works for
Claude Code, Codex, opencode and agy children. It is refused with `409
agent_blocked` while the child is stuck on a permission/plan/question dialog
(typing would answer it — resolve that first, e.g. by telling the human), `409
agent_busy` if you ask to `wait` while the child is mid-turn (prompt without
`wait` to queue the message, or `wait_for_session` with `until: ["done",
"dormant"]` first — a child with background tasks stays busy), and `501` for a
shell child. A prompt you send does
not clear the child's attention badge for the human.

Only your own children are reachable — a sibling or unrelated session is `403` (except that a session started via handoff may read its source session's transcript with `get_session_transcript` / `session transcript`, read-only).

This is a genuine child session — it survives if you're later killed, not a
`Task`-tool subagent (no session, no PTY). A spawned child always starts as
an ordinary, visible `terminal` session; `kind` is silently ignored from
inside a session even if you pass it (only a full-scope operator can set it
— unless this host has auth disabled entirely, in which case you already
are one; see the Mullion host skill's scope caveat).

`skipPermissions` IS honoured from inside a session, but only as far as your
own session's posture allows: **a child can never be more permissive than
the session that spawned it.** Leave it out and the child inherits your
posture exactly; pass `true` and the child gets it only if you already run
with permissions skipped; pass `false` and the child is narrowed to
prompts-on. For an opencode child an explicit `false` also turns auto-accept
off for that launch and makes shell and edit calls ask, whatever the user's
own config allows (their `deny` rules still deny); leaving it out keeps the
user's own opencode settings. So a child of an unattended session is
unattended too. If a child needs to act unattended (edit files, run tests,
commit) rather than wait on a human, pass `skipPermissions: true`. Its panel doesn't auto-open
unless a human turned that on separately — either way it shows in the
sidebar.

An opencode child given no `model` inherits yours. On a remote host, a spawn
whose model that host's opencode does not have is refused, naming the host and
the model: pass a `model` it does have, or ask the human to log in to the
provider there.

**Don't bake prompt text into `command`.** Use `initialPrompt` (MCP) /
`--initial-prompt` (CLI) instead — it's delivered via the target CLI's own
first-turn flag (Claude Code/Codex: `-- <prompt>`; agy: `-i=<prompt>`;
opencode: `--prompt <prompt>`), which actually submits a turn instead of
sitting unread. This matters most for **opencode**: its bare positional is
`[project]`, a start directory, not a prompt — `opencode "do the thing"`
silently tries to `cd` into a directory named that and exits immediately.
Keep `command` a bare invocation; only takes effect when it matches a known
agent CLI — check the result's `initialPromptApplied` field (or a
`warnings` entry) rather than assuming delivery.

## Notifying the human

```bash
mullion notify --message "..." [--title "..."]
```

Writes straight to the hook socket, bypassing the control socket entirely —
surfaces in the notification bell/desktop-notify, same as a terminal BEL.
Only works from inside a session, and can't target a different one. Use
this to surface progress on a long-running task rather than relying on the
human watching your scrollback live.

## Reporting your own status

If your CLI has no Mullion hook adapter (a plain shell script, an unsupported
agent), tell Mullion what you are doing so a parent's `wait_for_session` /
`session wait` and the dashboard can tell:

```bash
mullion status working                         # starting a task (clears a previous "done")
mullion status done --message "tests pass"     # finished (a waiting parent wakes up)
mullion status needs_input --message "approve the deploy?"
```

`--message` is ignored for `working` and cut at 200 chars. `needs_input` also clears an earlier `done`. The MCP equivalent is `report_status {state, message?}`. It writes the same
hook messages a real adapter would (`turn_start`, `progress: done`,
`notification`) to your own hook socket, so it only works from inside a
session. Agents with a hook adapter (Claude Code, Codex, opencode, agy) don't
need this.

## Dev servers and the dock — the honest, scope-limited version

Your **own project's** dock controls are session-reachable: `dock list/start/stop/logs/switch`
(MCP `list_dock_controls`, `start_dock_session`, `stop_dock_session`,
`get_dock_logs`, `wait_for_dock_output`, `switch_dock_branch`), and you can
edit the dock itself with `dock config get/set` (MCP `get_dock_config` /
`set_dock_config`). That includes the project's Docker log monitors
(`source: "docker"`); Compose stack actions (up, down, restart, rebuild) are not
available. Another project's dock and `project dock` (the merged operator view)
stay **full scope**.

Your **own project's files** are reachable too: `mullion file read|write|ls`
(MCP `read_project_file`, `write_project_file`, `list_project_files`,
`search_project_files`), paths relative to your session's working directory.
Dotenv files (`.env`, `.env.*`) are refused at session scope; `.env.example`
and `.env.sample` are allowed.

If a dev server or branch preview dies in a fresh worktree because its
dependencies are missing (`node_modules` absent), set your project's **setup
recipe** — the command Mullion runs in every new worktree and checkout — with
`mullion project setup --set '<cmd>'` (MCP `set_setup_recipe`, read it with
`get_setup_recipe`; `--clear` / `recipe: null` removes it). Add `--run` /
`run: true` to run it once in your session's directory and get the exit code
and log tail back before you rely on it.

Where the project has a recipe, Mullion runs it in your fresh worktree while you
work. Do not install dependencies in parallel: before the first command that
needs them, run `mullion project setup --wait [--timeout <seconds>]` (MCP
`wait_for_setup`). On `ok`, do not reinstall; on `failed`, `timeout` or `none`,
check whether they are there and install them if not; on `running` (the wait's
own limit passed), wait again.

What you _can_ do for a dev-server-shaped task, at session scope:

- Read your own scrollback (`mullion session logs`, or `get_scrollback`) —
  including a dev server's startup banner, if you started it yourself as a
  plain foreground/background process in your own shell.
- `mullion project actions` — whatever the project's own launcher config
  exposes as a one-shot action, distinct from a persistent dock monitor.
- `mullion review` (or the `request_review` MCP tool) — ask the Mullion
  server to relay an automated Hermes review of your PR. It posts to the PR
  within a few minutes; wait for it instead of requesting again —
  `mullion review wait <runId>` (or `wait_for_review`) blocks until it lands
  and returns the verdict and text (on Claude Code one call runs in the
  background and you are told when it settles). Only works
  once an operator has configured the review relay in Mullion's Settings.
  A re-review of a **new** commit (after pushing fixes to a changes-requested
  review) goes through right away — a repeat request for the same commit
  is refused by the cooldown, unless the last run on it failed, was cancelled
  or was interrupted without posting a review (then ask again). Once the review bot has approved, don't
  re-request for its remaining suggestions: apply them and push (the relay
  refuses with a 409; `--force` / `force` is only for a change that grew
  beyond them or a human's ask). If a requested review never appears, `mullion review status` (or
  `review_status`) shows the run's state, the bot's reply, whether its
  review landed and the review's own text — and `stuck` when the review
  will not finish on its own (tell the human, or stop it if it is yours; never @mention the review
  bot, which queues another run behind the stuck one); `mullion review stop <runId>` (or
  `stop_review`) cancels a run you started. If the PR is in a **different
  repository** than the session's project (you are also changing a sibling
  repo such as `.github`), run `mullion review` from that checkout — the CLI
  reads the repo and branch from its working directory — or pass `--repo
owner/name` with `--pr` (MCP: `repo` + `pr_number`). The repository must be
  registered as a Mullion project; without it the request is about the
  session's own project's repository.
- `mullion triage --issue <n>` (or the `request_triage` MCP tool) — the same
  relay, pointed at an issue instead of a PR: Hermes triages it and posts
  its findings as a comment on the issue. The issue number is required —
  there is no "current issue" to infer. `mullion triage status --issue <n>`
  (or `triage_status`) shows the run's state and whether the comment
  landed.
- Drive the browser (see the Mullion browser skill) against whatever's
  already listening, dock-managed or started in your own shell.
- Task Master reads (`task list|get`, `list_tasks`/`get_task`) work read-only: your
  own project's tasks, and other projects' only if yours is a coordinator they accept.
  Task Master writes (`task retry|start|close|archive|unarchive`, or `retry_task`/
  `start_task`/`close_task`/`archive_task`) are **full scope only** — only `mullion task push` /
  `push_task_branch` is reachable at session scope (for your own task), and in a feature
  build `mullion task stop|done|parts|part-push`.
