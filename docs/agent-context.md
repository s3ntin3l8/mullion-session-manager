# Project briefing, skills, and reviewer subagents

Three related features let a project carry its own agent-facing tooling —
standing operating instructions, a project-specific skill, and a reviewer
subagent — into every session Mullion spawns against it, in every agent CLI
Mullion hosts (Claude Code, Codex, opencode, agy). None of this is specific
to Mullion's own repo: it's the general mechanism that makes "apply Mullion's
tooling to any other repo" actually work, whether that repo has ever heard of
Mullion or not.

This is the feature currently otherwise undocumented outside source comments
— this page is the missing doc the `hook-adapters/mullion-bundle.ts` and
`project-briefing.ts`/`project-tooling.ts` headers point at.

> Filename note (issue #1215): this file was renamed from
> `project-briefing.md` to `agent-context.md`, a broader name covering both
> the pinned note below (which still legitimately carries the "briefing"
> name — see "The pinned note") and the scaffold's own delivery paths (which
> don't; see "Two independent opt-outs" under "Workflow conventions" below).
> The rename is about the _filename_, not about renaming the pinned-note
> feature itself.

## AGENTS.md leads

Issue #942 made `AGENTS.md` a project's single source of truth for standing
operating instructions. There is no read-side "committed briefing" mechanism
in `project-briefing.ts` at all anymore (it was removed by #942, along with
the old `AGENTS.md` → `CLAUDE.md` → `.agents/briefing.md` fallback chain); a
project that wants standing instructions for agents just writes them into
`AGENTS.md` like it would for a human contributor.

**Not every CLI reads `AGENTS.md` natively.** Codex, opencode, and agy do —
Mullion never parses it, extracts a region, or re-injects a copy of its
content for those three. **Claude Code does not**: its own memory docs are
explicit — "Claude Code reads `CLAUDE.md`, not `AGENTS.md`" — confirmed
empirically (a session with both files present at a repo root loads only
`CLAUDE.md`). That's why `CLAUDE.md` is scaffolded as a short
`@AGENTS.md` **import**, not a prose pointer: a prose "read AGENTS.md" line
relies on the agent choosing to open the file (the exact failure this repo's
own `hooks.ts` documents for a different injection path), while `@AGENTS.md`
is expanded by Claude Code into the session's auto-loaded context at launch
— see "Scaffolding it into the repo instead" below.

`AGENTS.override.md` is the one file that can still silently shadow
`AGENTS.md` (Codex reads it _instead of_ `AGENTS.md` when it exists —
`src/services/agent-rules.ts`'s precedence table); the scaffold no longer
offers it as an option, though an existing, hand-authored one is left
untouched. `scripts/check-scaffold-region-sync.mjs` (wired into `make lint`/
pre-commit for this repo) fails loud if `CLAUDE.md`, `GEMINI.md`, or
`AGENTS.override.md` ever re-acquires a content-bearing copy of the old
`<!-- mullion:briefing:start/end -->` region.

There is no `GEMINI.md` in this repo: agy reads project-scope `AGENTS.md`
natively (verified empirically — `agy` in this repo, run with
`--new-project` to register it and answer a repo-specific question, cited
`AGENTS.md` as its source), so a `GEMINI.md` pointer to the same file would
be redundant. For the same reason, the scaffold (below) no longer offers a
`GEMINI.md` mirror option at all
([issue #978](https://github.com/s3ntin3l8/mullion-session-manager/issues/978));
an existing, hand-authored `GEMINI.md` in a target repo is left untouched,
same as `AGENTS.override.md` above.

## The pinned note

A project can additionally set a short, **always-additive** note from the
UI (see below) — never a competing alternate to `AGENTS.md`, never a file,
never anything with precedence rules. When set, it's pushed on top of
whatever `AGENTS.md` already told the agent, at the start of every session;
when unset, nothing extra is pushed. The resolved note is clamped to 512
bytes (`MAX_BRIEFING_BYTES`) and written to a per-session copy
(`<sessionsDir>/<id>.briefing.md`) at spawn time, which every hook
adapter's own injection mechanism reads from — a live model turn, not a
file an agent has to go looking for (see [`agent-hooks.md`](agent-hooks.md)
for the per-CLI injection channel).

## Authoring it from the UI instead

The **Mullion Briefing** section of the project's **Project settings**
dialog (the right sidebar's Project view → Mullion Briefing, or the Command
Palette → "Project › Mullion Briefing") lets you author a pinned
note, a skill, and a reviewer subagent per project, stored as one row in the
`project_tooling` table (`src/services/project-tooling.ts`), with **no repo
write**:

**For skill/reviewer specifically, prefer Scaffold Mullion instead**
(issue #1082(b)) — its **Write it with an agent** path runs agent-assisted
scaffold-content generation (#956: a real, sandboxed agent turn analyzing the
actual codebase; the **Starter template** path only writes placeholders), so free-text
authoring here produces lower-quality, generic content by comparison, and
the ProjectBriefingPanel UI itself now leads with a "use Scaffold Mullion"
recommendation on those two fields. These two fields remain fully
functional and are not deprecated — a manual override still has real uses
(a repo Scaffold Mullion can't reach, or content the generated version
doesn't quite get right) — they're just no longer the first thing to reach
for. See "Scaffolding it into the repo instead" below.

- **Pinned note** — a short, plain-text note, capped at 512 bytes
  (`MAX_PROJECT_BRIEFING_FIELD_BYTES`) — deliberately small: this is a
  live "pay attention to this" note, not a document. Deleting the row (not
  the same as saving an empty string — see `deleteProjectBriefing`'s own
  doc comment) simply stops the note from being pushed at all; there is no
  file to "fall back" to.
- **Skill** — a project-specific Claude Code/opencode skill (raw
  `SKILL.md` content: YAML frontmatter with `name`/`description`, then a
  Markdown body).
- **Reviewer agent** — a project-specific reviewer subagent, in the same
  frontmatter shape Claude Code's own subagent files use
  (`name`/`description`/`tools`/`model`, then the review-instructions body
  — `.claude/agents/mullion-reviewer.md` in this repo is the worked
  example the UI's starter template is derived from).

  One extra key is available for the opencode delivery of that agent:
  **`opencode-model:`**, the model the reviewer should run on under opencode,
  in opencode's own `provider/model` shape (optionally `provider/model#variant`):

  ```markdown
  ---
  name: my-reviewer
  description: Reviews diffs for this project's own invariants.
  opencode-model: anthropic/claude-sonnet-4-5
  ---

  You are reviewing a change in this project.
  ```

  It is a SEPARATE key from the plain `model:`, because the frontmatter blob
  is shared by all four CLIs and each CLI reads it in its own format:
  Claude Code's copy is that CLI's native agent format, where `model:` is a
  first-class key (`inherit` matches the spawning conversation), while
  opencode's `agents.<name>.model` accepts only `provider/model` — a bare
  Claude alias does not match. The `opencode-model:` key is stripped from
  Claude Code's copy, so it never reaches that CLI.

  A value that is not in opencode's shape is dropped with a warning rather
  than handed over, and that guard is load-bearing: on the opencode version
  this repo's CI pins (2.0.29), an invalid model does not just lose the
  key — opencode drops the **whole** `agents.<name>` entry, so the project's
  reviewer would disappear from the config entirely.

Each of the three fields is independent — clearing one leaves the other two
on the same row untouched. All three are resolved on the **primary** (where
the DB lives) at session-spawn time and threaded through the spawn request
body itself, the same channel `seedPrompt` already used — this matters on
multi-host: an **agent**-role process has no DB of its own, so anything
resolved from it would otherwise silently resolve to nothing on a
remote-hosted project.

## Authoring it from the CLI / MCP

For automation, the same per-project row is reachable from the CLI and MCP
servers without going through the UI. Both surfaces default to reading
(equivalent to the panel's initial fetch); passing one of `--briefing`,
`--skill`, or `--reviewer` switches each to an upsert, and any subset of
the three is independent — the same "clear one, leave the others" guarantee
the UI gives.

CLI:

```sh
# Read (all three fields; each is `null` if not authored yet — there is no
# separate "row exists" flag). Session-reachable: omit <projectId> from
# inside a session to default to that session's own project.
mullion project tooling <projectId>

# Write: any of --briefing / --skill / --reviewer, each takes a path
# or "-" for stdin. Only one flag may read from stdin per invocation.
# Full scope only (MULLION_AUTH_TOKEN) — unlike the read above.
mullion project tooling <projectId> \
  --briefing ./briefing.md \
  --skill ./SKILL.md \
  --reviewer ./reviewer.md
```

MCP tools — **`get_project_tooling` is reachable at session scope** (an
agent inside a session can read its own project's tooling with `projectId`
omitted, the same posture `list_actions` already takes); only
**`set_project_tooling` is full scope only**, since it's the operator-side
write path:

- `get_project_tooling(projectId)` — returns
  `{briefing?, skill?, reviewerAgent?}`, each a string or `null` (the same
  shape the REST `GET /api/projects/:id/tooling` returns — `null` is the
  ordinary "not authored yet" case per field, not a missing row).
- `set_project_tooling(projectId, briefing?, skill?, reviewerAgent?)` —
  upserts whichever fields are passed; the top-level `ok` is `false` if
  any individual field's upsert failed. The MCP tool surfaces that as a
  generic tool error — per-field diagnostics (which field rejected and
  why) are not exposed through this tool. If a partial-failure caller
  needs that detail, use the CLI: `mullion project tooling <id>
--briefing ... --skill ...` prints the full reply including each
  per-field result.

Both are thin wrappers over the matching control-socket ops — see
[`socket-api.md`](socket-api.md)'s `projects.get_tooling`/`projects.set_tooling`
entries.

## How the skill and reviewer actually reach a session

Delivery is per-CLI, since none of the four agents share a config format or
an ephemeral-overlay mechanism:

|                   | Claude Code                                       | opencode                                 | codex                                                       | agy                                                       |
| ----------------- | ------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------- |
| Project skill     | composed into a per-session `--plugin-dir` bundle | `skills` config entry, ephemeral         | committed scaffold mirror only, never live                  | committed scaffold mirror only, never live                |
| Reviewer subagent | same composed bundle, `agents/<name>.md`          | translated, inline `agents.<name>` entry | committed scaffold mirror, conditional (issue #943 — below) | none — no committed path exists for it (permanent, #1083) |

- **Claude Code**: `hook-adapters/mullion-bundle.ts`'s
  `composeClaudeSessionBundle` materializes a per-session plugin directory —
  the shipped bundle skills (see `agent-guide.md`) plus, when set,
  the project's own skill under `skills/<frontmatter-name>/SKILL.md` and
  reviewer under `agents/<frontmatter-name>.md` — and points `--plugin-dir`
  at it instead of the static shipped bundle. If this install hasn't shipped
  a bundle at all, a minimal manifest is synthesized so the project's own
  content still gets through.
- **opencode** (v2): the project skill rides the same `skills` config entry
  (set via `OPENCODE_CONFIG_CONTENT`) the shipped bundle already uses, just
  pointed at an extra, session-scoped directory. The reviewer subagent is
  **translated**, not passed through verbatim, into an inline `agents.<name>`
  entry (`description`/`mode: subagent`/`system`) — opencode's own
  agent config schema hard-rejects Claude Code's
  `tools:`/`model:` frontmatter fields at config-load time (verified
  empirically: a bare `tools: Read, Grep, ...` string throws
  `Configuration is invalid ... Expected object | undefined`, and the
  session never starts at all) — `deriveOpenCodeReviewerAgentConfig` strips
  it down to `description`/`mode: subagent` plus the body as `system`.
- **codex and agy**: neither has an ephemeral per-project overlay — their
  own project-scope skill discovery is a fixed, workspace-relative
  `.agents/skills/<name>/SKILL.md` path in the repo itself. Codex has no
  static per-agent config file at all (`bundle-sync.ts`'s own comment, spike
  #946); a live spike (issue #943, 2026-09-09) confirmed what it has
  instead: `spawn_agent` carries no skill-name argument of its own — the
  _calling_ model composes a free-text reference to a skill by name/path in
  its delegation prompt, and the sub-agent it spawns resolves and follows
  that skill on its own. agy _does_ have a static agent file — a single flat
  `<name>.md` file under its host-global agents directory
  (`resolveAgyGlobalAgentsDir()`, spike #950) — but that path only ever
  carries Mullion's own shipped bundle agent (`bundle-sync.ts`'s
  `AGENT_TARGETS`), never a project-specific one; nothing routes a project's
  own reviewer content there today, and #943's 2026-09-05 spike confirmed
  agy has no project-scope agent discovery path either, with or without
  `--add-dir`. There's no way to deliver a project skill to either without
  writing into the project's own repo — see the next section.
  **The absence of a _live_ DB delivery channel is a permanent, structural
  gap, not a "not implemented yet" one**
  ([issue #1083](https://github.com/s3ntin3l8/mullion-session-manager/issues/1083)):
  agy has no documented env var to relocate its config directory at all
  (unlike Codex's `CODEX_HOME`, itself an all-or-nothing relocation, not a
  surgical one — see `codex.ts`'s own comment), and the only writable
  target for agy content, its host-global directory, is shared across
  every project on the host — writing one project's live DB content there
  would leak it into every other repo a session on that host opens agy in.
  So for **skill** content specifically, the scaffold's committed
  `.agents/skills/<slug>/SKILL.md` mirror (see "Scaffolding it into the
  repo instead" below) is the _only_ path that ever reaches codex or agy —
  editing the `project_tooling.skill` DB row after scaffolding changes
  nothing those two CLIs actually see until the scaffold is re-run (or,
  once a diff-aware refresh path lands, until someone explicitly triggers
  one). For **reviewer** content, codex and agy now diverge: codex gains a
  committed path — the scaffold also emits a translated copy of the
  reviewer at `.agents/skills/<slug>-reviewer/SKILL.md` (two-field SKILL.md
  frontmatter; issue #943), which `spawn_agent` delegation can discover the
  same way it discovers the project skill **for reviewer content with flat
  (single-line) frontmatter whose `description` carries the delegation
  clause** — a preserved reviewer with a block-scalar (`|`/`>`) description
  emits no mirror at all (see `deriveCodexReviewerSkillContent`'s own
  comment in `mullion-scaffold.ts`), and a freshly generated reviewer whose
  description drops the clause fails the generation gate before it ever
  reaches the scaffold (see `parseGeneratedOutput`'s clause check in
  `scaffold-generate.ts`) — a preserved, hand-edited reviewer has no
  equivalent gate, so its mirror can still land undiscoverable if a human
  edit removes the clause. agy
  gets none: the project-scope agent-discovery gap above rules out both the
  live DB channel and any committed scaffold path for agy specifically, and
  #943 dropped agy reviewer delivery as won't-implement rather than leaving
  it open — there is no known agy mechanism this could target. Either way,
  the Mullion Briefing panel's reviewer field itself stays inert for both
  CLIs — it's the _live_ DB channel, and neither CLI has one; only a
  scaffold re-run reaches codex's committed mirror. This whole bullet is
  deliberately scoped as documentation only: no further code change to
  `agy.ts`/`mullion-bundle.ts` is implied here, and the live-channel gap is
  only worth revisiting if agy ever gains a real per-session config channel.

The Mullion Briefing panel shows codex/agy as "requires repo setup" for the
skill field for exactly this reason.

## Scaffolding it into the repo instead

For codex/agy (which need a real repo write regardless), or for any team
that would rather commit its Mullion tooling and share it via git than
author it per-project in Mullion's own UI, the **Scaffold Mullion**
section of Project settings (Command Palette → "Project › Scaffold Mullion") turns the same
three artifacts into a real, reviewable pull request:

**Skill and reviewer agent (issue #2473).** The panel's _Skill and reviewer
agent_ toggle (request field `includeSkillAndReviewer`, default on) is
independent of the repo's `.gitignore`. Off, the scaffold writes neither
`.claude/skills/<slug>/SKILL.md`, `.claude/agents/<slug>-reviewer.md`, the
`.agents/skills/<slug>` copy/symlink nor the `.agents/skills/<slug>-reviewer`
mirror, and the `AGENTS.md` region is the Workflow Conventions section alone —
no paragraph pointing at files that don't exist. A Generate turn is then asked
only for the instructions item, so it needs _report_ or _restructure_; with
_keep_ there is nothing for an agent to write and the server answers 409.

**Gitignored targets (issue #2473).** `git add` silently skips a path the
project's `.gitignore` matches (a project may ignore `.claude/` on purpose, as
a home for local agent state), which would commit an `AGENTS.md` pointer to a
skill that never reaches the repo. The preview therefore runs
`git check-ignore -v` over every path the scaffold writes (on the host that
owns the checkout, so remote hosts work too) and returns
`ignoredPaths: [{ path, rule }]`, present only when something is ignored. The
write step force-adds those paths (`git add -f`), so by default they are in the
diff and in the commit, and the panel shows a warning naming each path and
rule with two choices: _Commit them anyway (force-add)_ (the default) and
_Leave the skill and reviewer out_, which re-previews with the toggle above
off. The scaffold never edits the project's `.gitignore`. Only the skill and
reviewer can be left out this way; any other ignored target (say `AGENTS.md`
itself) is still force-added and listed in the warning.

**Agent vs. template.** A switch at the top of the panel picks one of two ways
to compute the file set below, and the instructions choice and the agent only
exist on the agent path. **Starter template** (button: Preview starter
template) writes placeholders (no agent). **Write it with an agent** (button:
Generate with `<agent>`, which names the project's default agent;
`POST /api/projects/:id/setup/generate/start` is the background-job
server route that the panel will call once its progress/reattach UI lands in
issue #2479; the panel still calls the synchronous
`POST /api/projects/:id/setup/generate`, which also remains for direct API
callers and tests) first runs one read-only, bwrap-sandboxed agent turn on your
default agent (up to ~5 minutes, 5 per 10 minutes) that reads the repo and
writes the skill, the reviewer and the `AGENTS.md` pointer paragraph; the
result goes through the same diff view and **Apply**. It warns when the turn
ran unsandboxed or looks generic, and when a skill and reviewer already exist
it asks which to regenerate rather than overwriting hand edits. Inside the bwrap sandbox
codex runs with its own sandbox switched off (`--sandbox danger-full-access`),
because codex's bwrap cannot start nested; Mullion's read-only root is the write
containment there. The turn can still read any file the server user can (the
real `~/.ssh`, `auth.json`, the app's `.env`) and codex's shell commands keep
network access; hiding the real home is tracked in #2489. A codex turn that
reports its own sandbox could not start is rejected instead of shown as a
preview.

**Background job lifecycle.** `POST /api/projects/:id/setup/generate/start`
validates the request, checks for the 409 "skill and reviewer already exist"
conflict and resolves the generating agent synchronously, then starts a
background job (`202 { jobId }`) with phases
`preparing` → `agent` → `composing` → `done` | `failed` | `cancelled` (a cancelled job is never overwritten by the aborted turn's failure; one in-flight job per
project — a second `generate/start` while one is running attaches to the
existing job rather than spawning a second turn). Progress and completion are
polled via `GET /api/projects/:id/setup/generate/jobs/:jobId` and
`GET /api/projects/:id/setup/generate/active` (which have their own 120/min
rate-limit bucket). Closing the Scaffold panel does not stop the turn: the
running job and its finished result (or error) survive in the server's
in-memory registry (`src/services/scaffold-generate-jobs.ts`) until claimed by
**Apply**, superseded by a newer preview for the same slug, or expired — 24 hours
(`GENERATED_PREVIEW_TTL_MS`) for a `done` job with a result and the preview
record it points at, 15 minutes (`PREVIEW_TTL_MS`) for a failed or cancelled
job and for template previews — so reopening the panel can reattach via
`generate/active`. A Mullion server restart loses the job (the registry is
in-memory only, and a restart also terminates the spawned agent child process).

**What happens to instructions the repo already has.** Generate also has an
"Instructions this repo already has" choice (`existingInstructions` in the
request; absent means `keep`). The committed conventions are what agents are
told to follow, but a repo's own rules outside Mullion's region win on a
conflict ("AGENTS.md wins"), so hand-written workflow rules that contradict
the conventions (say, re-requesting a review with an `@mention` the relay
forbids) keep being obeyed. Three modes:

- **Leave it** (`keep`) — today's behavior: Mullion's section is added and the
  rest of the file is untouched.
- **Tell me about conflicts** (`report`) — nothing is rewritten. The agent
  returns one JSON object per passage outside Mullion's markers that
  contradicts, repeats or misplaces a workflow rule (`kind`:
  `contradicts` / `duplicates` / `misplaced`); the panel lists them above the
  diff. Lines that are not valid objects are dropped and counted.
- **Restructure it** (`restructure`) — the agent returns a complete proposed
  `AGENTS.md` with a single `<<<MULLION_REGION>>>` line where Mullion's
  region goes, plus optionally procedural text moved to `CONTRIBUTING.md`.
  Layout: intro, region, `## Repo specifics`, the repo's own invariants and
  commands. The body is rejected (the turn fails, nothing is committed) unless
  it has exactly one placeholder, no Mullion markers and no
  `## Workflow Conventions` section of its own. The moved text goes into a
  `mullion:moved` region in `CONTRIBUTING.md`: a later run adds to that region
  (the same text twice is a no-op) and never replaces it or anything else
  already in the file. A `possiblyLossy` warning shows
  when the rewrite plus the moved text is under 30% of the original's size, or
  more than 60% of its `##` sections are gone from both. Dropping the workflow
  rules is the point, so one missing section is expected. A conflict whose
  `file` is `CLAUDE.md` keeps that file's body, unless its `disposition` is
  `dropped-obsolete` or `not-carried` (a passage the agent dropped on
  purpose; the panel shows the tag). No disposition, or one this build does
  not know, keeps the body. `possiblyLossy` keeps it regardless. A commands
  table or list (`make` targets, `npm run` scripts) in the original
  `AGENTS.md` or `CLAUDE.md` must survive in the rewritten `AGENTS.md`; if
  fewer than half of those commands do, the panel lists an `AGENTS.md`
  conflict with kind `commands` and no disposition. A table cell counts
  bare or backticked; a list item counts only when the command is
  backticked, so a prose bullet does not. CI internals may still
  move to `CONTRIBUTING.md`.

A `report`/`restructure` turn always starts from a clean checkout of the base
ref, and so does the next request after one, so switching the choice back to
**Leave it** never commits an earlier rewrite and the lossiness check compares
against the repo's real `AGENTS.md`; an earlier preview id for that slug stops
working.

Either non-`keep` mode counts as worth an agent turn even when the skill and
reviewer already exist, so it does not 409. In that case (and when neither is
being refreshed) the turn is an instructions-only pass: it is asked only for the
region paragraph and the report or rewrite, not for a skill or reviewer that
would be thrown away. Everything the agent returns still
flows through the same diff and **Apply** step, and the agent never writes to
the repo itself.

1. **Preview** computes the target file set — a scaffolded `AGENTS.md`
   scaffold region (created fresh, or upserted in place if the file
   already has one), a **`CLAUDE.md` `@AGENTS.md` import** (unconditional,
   same reasoning as `AGENTS.md` itself — without it, a Claude Code session
   in the target repo would never see `AGENTS.md`'s content at all), a
   starter `.claude/skills/<slug>/SKILL.md`, a starter
   `.claude/agents/<slug>-reviewer.md`, a `.agents/skills/<slug>` mirror for
   codex's/agy's own project-scope skill discovery, and (issue #943) a
   `.agents/skills/<slug>-reviewer/SKILL.md` mirror of the reviewer,
   translated into SKILL.md's two-field frontmatter shape, for codex's own
   `spawn_agent` delegation to discover — writes it into a scratch worktree
   under `.mullion-worktrees/`, and shows the diff. If the target repo
   already has its own `AGENTS.override.md`, the preview surfaces a warning
   rather than silently proceeding: codex reads that file **instead of**
   `AGENTS.md` entirely, so the Workflow Conventions section this scaffold
   is about to commit into `AGENTS.md` would never reach codex sessions on
   that project — the scaffold never writes to `AGENTS.override.md` itself,
   this is disclosure only, so a human can add the conventions there by
   hand if codex needs to see them. One more entry is opt-in: a short
   pointer paragraph upserted into `CONTRIBUTING.md`
   (created fresh if the project doesn't have one yet) pointing at
   `AGENTS.md`'s Workflow Conventions section, since that file's own
   process-rules section otherwise drifts from `AGENTS.md` the same way
   `CLAUDE.md` used to. **Never clobbers content that's already there**:
   only the `AGENTS.md`/`CLAUDE.md`/`CONTRIBUTING.md` marked regions are
   designed for repeated safe upserts (that's the whole point of the marker
   delimiters, and each pointer/import touches nothing outside its own
   marked region) — including a target repo that already has its own
   `CLAUDE.md`/`AGENTS.md` content with real overlap: a new `AGENTS.md` region
   is placed right after the file's title/intro (before its first `## `
   section, not at the end of the file, so the conventions are read before
   the rules they have to outrank — only for a file with no region yet: a
   repo scaffolded earlier keeps its region where it is and it is replaced in
   place, and a half-edited region has its orphan marker removed first), a hand-written bare `@AGENTS.md` line in
   `CLAUDE.md` (and the comment block directly above it) is replaced by the
   scaffold's own pointer region so there is exactly one import, and
   everything else in either file stays — so the agent still loads any
   workflow rules the repo wrote itself, and **those can contradict the
   committed conventions**: the preview diff is what lets a reviewer catch
   and drop them before merging; the skill, reviewer, and an optional starter `.crs/dock.json`
   (see [`dock.md`](dock.md)) are each "create once, never overwrite" — a
   re-scaffold over a repo that already committed or hand-edited them
   leaves that content alone. Every freshly-written skill/reviewer file
   also carries a one-line `<!-- mullion:scaffold:<slug> -->` stamp right
   after its frontmatter (issue #1123) — a different marker family from
   `mullion:pointer:`/`mullion:briefing:` above (the second literal frozen
   at the wire-format level — see `SCAFFOLD_REGION_START`'s own doc comment
   in `mullion-scaffold.ts`), since it identifies a
   whole FILE as Mullion's own scaffold output rather than delimiting a
   region within one. It's what lets `createSessionRecord`'s
   committed-scaffold gate (see "How the skill and reviewer actually reach
   a session" above) tell "this repo's own scaffold wrote this file" apart
   from an unrelated skill/reviewer pair that merely happens to sit at the
   same path — falling back to presence alone (any file at that path,
   stamped or not) only when no stamped candidate is found, since a repo
   scaffolded before this stamp existed never gains one retroactively on
   its own.
2. **Apply** commits the previewed worktree and either opens a pull
   request (reusing Task Master's own promote path — push the branch,
   `createPullRequest`, with the same 422-then-recover-the-existing-PR
   handling a re-applied promote already needs) or, if no GitHub
   remote/token is configured, leaves it as a local branch you push
   yourself.

**Previewing again.** A new preview for the same slug reuses or replaces the
`setup-<slug>` worktree, after the host that owns it has checked it:

- **Unpushed commits are kept.** If `mullion/setup-<slug>` holds commits that no
  `origin/*` ref, other local branch or the project checkout's `HEAD` contains
  (an apply without a remote or account, a failed push, commits you added), it
  is renamed to `mullion/setup-<slug>-previous-<n>` and the preview names it.
  Mullion never deletes a kept branch. A branch whose commits were squash-merged
  and whose remote branch is gone is kept too.
- **Hand edits refuse the preview**, with the worktree's path: any change that
  is neither committed nor what the last preview wrote (ignored files are not
  looked at), or commits on a detached `HEAD`. A live preview stays applicable,
  and Apply commits the edits. To start over, commit or discard them.
- **A check that fails or times out also refuses**, as does a remote host whose
  agent is too old for it (update the host). Nothing is deleted.

The scaffold does not emit a `check-scaffold-region-sync.mjs`-equivalent
guard script into the target repo at all — `scripts/check-scaffold-region-sync.mjs`
(the script that guards `CLAUDE.md`/`GEMINI.md`/`AGENTS.override.md`
against re-acquiring a content-bearing scaffold region — see "AGENTS.md
leads" above) is specific to this repo's own `make lint`/pre-commit
wiring, and `scaffoldableRelPaths` never reads/writes a target repo's own
`package.json` either way, so a copied-in script would be unwired there
regardless. A team that wants the same guard in its own repo can copy
`scripts/check-scaffold-region-sync.mjs` and wire it into its own lint/pre-commit
setup by hand.

The `.agents/skills/<slug>` mirror defaults to a **plain file copy** of the
skill content, not a symlink — a symlink is a review-hostile diff, breaks on
a Windows checkout without `core.symlinks`, and trips some CI file scanners.
Mullion's own repo symlinks itself deliberately; imposing that choice on
someone else's repo is a different decision, so it's offered as an explicit
opt-in in the Scaffold panel instead.

**Preview, apply, AND generate all work for both local and remote-hosted
projects.** Preview/apply (issue #895): `host-git.ts` gained
`resolveHostFileDiff`/`commitHostWipChanges`, and a new sibling
`host-files.ts` gained `readHostFiles`/`writeHostFiles` — the same
`(app, hostId, cwd, ...)` local-vs-remote dispatch shape as `host-git.ts`'s
existing status/base-ref/push/repo-ref primitives, routed to a remote host's
own filesystem via new `/internal/read-files`, `/internal/write-files`, and
`/internal/git-commit-wip` routes (mirroring the existing `/internal/git-push`
precedent). Worktree creation/removal/branch-deletion were already
host-dispatched via `SessionBackend` (issues #271/#484); #895 is what makes
the rest of this route's own read/write/diff/commit steps catch up to that.

`POST /api/projects/:id/setup/generate` (real agent-generated content)
needed a separate fix on top of #895 (issue #1101): unlike preview/apply, it
spawns a real agent CLI turn (`scaffold-generate.ts`'s
`generateScaffoldContent`), which used to always run on whichever host the
PRIMARY happens to be, not the project's own host — #895's
read/write/diff/commit primitives didn't cover that. `generateScaffoldContent`
now dispatches per host: for a local project it runs the sandboxed
create-scratch-worktree/spawn/teardown sequence
(`runGenerationTurnInScratchWorktree`) directly, in-process; for a
remote-hosted project it calls the same function via a new
`POST /internal/run-generation-turn` route (`RemoteHostClient.
sessions.runGenerationTurn`), which runs on the AGENT's own filesystem instead
— the identical sandboxing (`wrapWithSandbox`/`isSandboxCapable`) applies
either way, since both paths call the same underlying implementation. The
route always replies `200` with a discriminated `outcome` field
(`"ok" | "unsupported-agent" | "worktree-error" | "spawn-error"`) for an
application-level failure, rather than an HTTP status, so the primary can
reconstruct the exact same `UnsupportedGenerationAgentError`/
`GenerationWorktreeError`/`GenerationSpawnError` it would have thrown
locally.

## Workflow conventions (issue #937)

A fourth, related but structurally different feature: an install-wide "how
we work" policy (branch-vs-direct-commit, merge strategy, review process,
post-merge cleanup, ...), injected into every session's starting context
the same way the pinned note above is, unless a project has opted out.
Unlike the pinned note/skill/reviewer above, this is **not** a
`project_tooling` row and has **no per-project text** — a project that
wants to diverge from the install-wide convention already has `AGENTS.md`
for that (see "AGENTS.md leads" above), so a second, parallel per-project
text field would only duplicate what the file already does well. The only
per-project knob is a boolean: inject the global text, or don't.

- **The global text** lives at `settings.sessions.workflowConventionsText`
  (default in `src/shared/settings-defaults.ts`), authored in **Settings → Agent context & skills**. Empty
  by default — a fresh install has no opinion yet — and an empty value is
  its own independent "nothing to inject" gate, not just an uninteresting
  default.
- **Kickstarting and re-running it** uses a structured multiple-choice
  wizard ("Generate with wizard" in that same Settings row), not an agent
  turn and not a blank text box: workflow conventions are a small, finite
  set of well-known policy choices (`src/services/workflow-conventions.ts`'s
  `WORKFLOW_CONVENTION_QUESTIONS` — includes a `worktrees` question, whether
  to work in a dedicated git worktree per branch), a genuinely different
  shape of problem from the pinned note/skill/reviewer above, which need a
  human (or an agent, for #956's project-specific generation) because they
  require actual prose about a specific project. `buildWorkflowConventionsText`
  deterministically assembles the selected options' prose fragments — no
  agent, no network. The wizard's answers persist
  (`settings.sessions.workflowConventionAnswers`), so re-opening it after
  the first run starts on a review step of what's already answered instead
  of from scratch, and it detects when the stored text has since been
  hand-edited away from what those answers would generate — derived by
  comparing `buildWorkflowConventionsText(storedAnswers)` against the
  stored text, not a separate tracked flag — and warns before an apply
  would overwrite that edit. Applying still **overwrites** the text field
  in full; it's a "regenerate from these answers" action, not an ongoing
  synced mode.
- **The per-project toggle** is `projects.injectWorkflowConventions`
  (nullable boolean, `schema.ts`) — same shape as the two per-project
  overrides below: `null`/`true` = inject the global text, `false` =
  don't (this project's own `AGENTS.md` is authoritative instead). Set
  from the same "Session injection for this project" row the agent-guide/
  project-briefing toggles live in (`ProjectBriefingPanel.tsx`).
- **Delivery** rides the identical `[seed, tier-0, workflow-conventions,
pinned note]` `additionalContext` ordering `hooks.ts` composes for
  Claude Code/Codex/agy (see `agent-hooks.md`), and opencode's own
  `instructions[]` channel for the fourth CLI — see that adapter's own
  comment for why file presence alone (no separate ctx boolean) already
  encodes both the toggle and the "non-empty global text" gate. Like the
  pinned note above, the resolved text is written to a per-session copy
  (`<sessionsDir>/<id>.workflow-conventions.md`) at spawn time, which every
  hook adapter's injection mechanism reads from. `PtyManager`'s terminate
  path unlinks this file alongside the briefing/agent-guide per-session
  copies (issue #1275) — before that fix it leaked, and stale
  `*.workflow-conventions.md` files accumulated under `SESSIONS_DIR`
  indefinitely.
- **The scaffold reads the same text, not a separate copy.** "Scaffolding
  it into the repo instead" above commits a `## Workflow Conventions`
  section into the target `AGENTS.md`, resolved from this exact global text
  (respecting the project's own `injectWorkflowConventions` opt-out) —
  `mullion-scaffold.ts`'s `workflowConventionsSection`. When the text is
  empty (a fresh install with no opinion authored yet, or a project that
  opted out before ever being scaffolded), it falls back to
  `buildWorkflowConventionsText(SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS)` — a
  fixed answer set covering 6 of `WORKFLOW_CONVENTION_QUESTIONS`'s 12
  questions (the other 6, including `worktrees` and `issueFiling`, are deliberately left
  unanswered — see that constant's own doc comment for why) — rather than
  committing nothing, so a freshly scaffolded repo still gets a reasonable
  starter instead of a blank section.
- **Staying in sync** — `projects.conventionsHash` stamps, at apply time,
  the hash of exactly what was committed; `GET /api/projects` compares it
  against what the _current_ global text (or defaults) would produce right
  now and surfaces `conventionsDrifted` when they no longer match, with a
  banner in Scaffold Mullion's own panel prompting a re-scaffold. Three
  states only: never scaffolded (`null` hash), up to date, or drifted — an
  opted-out project is never considered drifted, since by definition its
  committed text is no longer tracking the install-wide one.
- **Rendered as a bullet list (issue #2534).** `buildWorkflowConventionsText`
  emits one `- ` bullet per fragment (continuation lines of a multi-line
  fragment indented two spaces), not blank-line-separated paragraphs, so the
  region reads like the rest of an `AGENTS.md`. Only text _generated from the
  answers_ changes: the stored setting is rewritten on read
  (`refreshGeneratedConventions`) only while it still equals the wizard's last
  output (`workflowConventionsAppliedText`); operator hand-edited text is left
  exactly as typed. **Side effect:** the conventions hash changes, so every
  project scaffolded earlier shows the drift banner once, until it re-applies
  the scaffold. `MAX_WORKFLOW_CONVENTIONS_BYTES` is unchanged — the prefix adds
  about two bytes per fragment, far below the cap's headroom.
- **Two independent opt-outs, not one (issue #1208).** It's tempting to
  read `injectWorkflowConventions` as covering "the committed `AGENTS.md`
  already has this text, stop injecting it too" — PR #1206 shipped exactly
  that as a post-apply checkbox, and Hermes review caught it as a data-loss
  bug before merge: that flag also gates text _resolution_ (the bullet
  above), so flipping it after a real scaffold made the drift check
  permanently false-positive and made its own drift
  banner (which tells the user to re-run the scaffold) silently overwrite
  the just-committed real text with the generic defaults on the next apply. The two questions are genuinely different and
  need genuinely different columns:
  - `injectWorkflowConventions === false` — **"my `AGENTS.md` is
    authoritative instead."** Feeds `resolveWorkflowConventionsText` /
    `resolveScaffoldWorkflowConventionsText`, which resolve to `""` (→ the
    scaffold defaults) for this project; `conventionsDrifted` is
    unconditionally `false`; a re-scaffold writes the generic defaults, not
    this install's real text.
  - `suppressConventionsInjectionAfterScaffold === true` — **"stop
    double-delivering, keep tracking."** Touches only
    `session-lifecycle.ts`'s per-session injection gate — it appears in
    neither resolver nor in the `conventionsDrifted` computation. Drift
    tracking keeps working exactly as before: if the install's global text
    later changes, this project still shows `conventionsDrifted: true`,
    and a re-scaffold still commits the real, current text. Deliberately
    **not** offered right after a successful apply — Hermes review caught
    that both apply modes land the scaffold on a scratch worktree branch
    (`git worktree add -b`, never `project.cwd`), so immediately after
    apply the project's real, checked-out `AGENTS.md` does not carry the
    text yet (PR mode's own notice says "before merging"); offering the
    toggle at that moment would let a user suppress injection for text that
    hasn't actually landed anywhere yet, silently delivering it neither way
    until the scaffold branch/PR is merged by hand. Instead it's toggleable
    only from the "Session injection for this project" row in
    `ProjectBriefingPanel.tsx` the other three toggles live in — a standing
    control the user reaches for once they know the merge has actually
    happened, not a one-time offer tied to the apply moment. That row also
    only renders while `injectWorkflowConventions` isn't `false` (opting out
    the other way makes this toggle meaningless); opting out clears this
    column back to `null` in the same PATCH, so a later re-enable of
    `injectWorkflowConventions` can't silently re-arm a suppression the user
    set before opting out and had no way to see while the row was hidden —
    Hermes review, round 2.

## Settings

Four related controls, all under **Settings → Agent context & skills**
(default **on** for the three boolean toggles, except workflow conventions'
own text default of ""):

- **Inject agent guide** — [`docs/agent-guide.md`](agent-guide.md)'s own
  injection, independent of the other three below.
- **Inject project briefing** — gates the pointer/injection only; the
  per-session file is always written regardless, so turning this off
  doesn't affect the file's own existence, just whether an agent's own
  SessionStart channel is told to look at it.
- **Inject Mullion tooling bundle** — gates the whole `--plugin-dir`/
  `skills` delivery mechanism for both the shipped bundle skills
  and any project skill/reviewer subagent, and — since issue #941 — the
  boot-time host-local sync that installs the shipped bundle skills into
  each CLI's own global skill directory (see
  [`agent-guide.md`](agent-guide.md#where-your-skills-actually-come-from)).
  Unlike the briefing toggle, there's no separate per-skill toggle to
  reconcile this with — a plugin-sourced Claude Code skill is invisible to
  Mullion's own Skills Manager, so this one setting really does govern the
  whole thing.
- **Workflow conventions** (issue #937, above) — a free-text field, not a
  boolean toggle: injection is gated on that text being non-empty (and the
  per-project toggle not being explicitly off), not on a separate on/off
  switch of its own.

Separately from these four, the **extra MCP servers** a user configures once for
every agent CLI (`mcpServers`, managed in **Settings → MCP servers** or via the settings
API, passed to Claude Code, Codex, opencode, agy, mcode and grok; see
[`configuration.md`](configuration.md#extra-mcp-servers-for-every-agent-cli))
are added next to the `mullion` server at launch. Changes apply to newly
started sessions, local commands run on the session's host (the remote agent
host for remote-hosted sessions), and `${VAR}` references are preferred over
literal secrets in `env` and `headers`. Where a CLI keeps them in a file you
also edit (agy's `mcp_config.json`, grok's `config.toml`), only entries Mullion added are updated or
removed, and a same-named entry of yours wins. They are not agent context a
session can change: the settings API at full scope is the only writer.

See `docs/configuration.md` for every `@fastify/env`-validated setting —
these four are DB-backed runtime Settings, not environment variables, so
they don't appear in that table.

**Per-project overrides (issue #884, extended by #937):** the agent-guide,
project-briefing, and workflow-conventions toggles — but not the
tooling-bundle one (issue #933 asked for it and its closing comment records
why not: codex/agy's managed installs write into one shared skill root per
CLI per host, not a root per project, so a per-project value has nothing
project-scoped to vary, and since #1079 a per-project OFF would delete that
host-global content for every other project on the host too) — can also be
set per project, from the project's own settings panel
(`ProjectBriefingPanel.tsx`'s "Session injection for this project" row).
`null` (the default) inherits `true` for all three (there is no separate
global BOOLEAN setting for workflow conventions to inherit from — the
global tier there is the text itself); an explicit true/false overrides it
for every session under that project. Resolved once, on the primary, at
session-creation time — a toggle flip (global or per-project) takes effect
on the session's _next_ spawn, not retroactively for one already running.
