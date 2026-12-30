// Phase 2 (issue #174) — the per-agent hook adapter framework. Different
// agents wire hook config in different ways (an ephemeral CLI flag, an
// ephemeral env var, a managed file write — see the plan's "Per-agent
// integration research" table), but the spawn seam in pty-manager.ts needs
// one uniform shape to call regardless of which agent it's launching. Each
// concrete adapter (claude-code.ts today; codex.ts/agy.ts/opencode.ts in
// follow-up PRs) implements this interface once and is registered in
// index.ts's ADAPTERS list — the spawn seam itself never special-cases an
// agent by name.

import type { AgentCliId } from "../../shared/agent-clis.js";
import type { McpServerEntry } from "../../shared/types.js";
import type { HookMessageKind } from "../hook-protocol.js";

export interface HookAdapterContext {
  /** The session this launch belongs to — adapters that write per-session
   * config files (e.g. Claude Code's `<id>.hooks.json`) key filenames on
   * this so concurrent sessions never collide. */
  sessionId: string;
  /** Directory ephemeral per-session hook config should be written under —
   * same directory as the dtach sockets and the shared hooks.sock listener
   * (PtyManager.sessionsDir), never the agent's own real config dir. */
  sessionsDir: string;
  /** This session's shared-socket connection path (MULLION_HOOK_SOCKET). */
  hookSocketPath: string;
  /** This session's handshake secret (MULLION_HOOK_TOKEN). */
  hookToken: string;
  /** This session's control-socket path (MULLION_SOCKET_PATH) — Claude
   * Code's adapter injects this into the auto-registered `mullion` MCP
   * server's config (buildClaudeMcpConfig) so its session/project/preview
   * tools (src/mcp/tools.mjs, #134 part 2) can find the socket. */
  controlSocketPath: string;
  /** Absolute path to the shared forwarder script every shell-command-hook
   * adapter's generated config invokes — see hook-adapters/shared.ts. */
  forwarderPath: string;
  /** The resolved value of `sessions.injectAgentGuide` (default on, see
   * settings.ts), possibly overridden per-project (issue #884), AT THE
   * MOMENT THIS SESSION IS SPAWNED — an adapter has no live hook round trip
   * to re-check against, so this is necessarily a spawn-time snapshot, a
   * toggle after this session starts won't retroactively affect it. Issue
   * #437c (opencode) is the first and, by construction, only ADAPTER that
   * can use this — every other agent's guide pointer is gated inside
   * hooks.ts itself, not here, because their SessionStart is a live hook
   * round trip this context has no equivalent of. Issue #884 WEAKENED, not
   * worsened, that distinction: hooks.ts's session_start branch used to
   * re-derive the (global-only) setting fresh on every hook fire; it now
   * reads this SAME spawn-time-resolved value straight off the Session
   * object (`app.pty.get(sessionId)?.injectAgentGuide`) instead, since only
   * a value resolved on the primary and threaded through the spawn body
   * can ever reflect a per-project override on a multi-host agent role
   * (which has no settings DB of its own to read at all). Every consumer of
   * this setting is now spawn-time-snapshotted, not just opencode's. */
  injectAgentGuide: boolean;
  /** True when this session's resolved workflow conventions put worktrees
   * under `.wt/` (mullion-scaffold.ts's conventionsUseWtDirectory). Claude
   * Code's adapter then redirects the agent's own built-in worktrees there
   * too, instead of `.claude/worktrees/`. Spawn-time snapshot, like the
   * inject* flags. */
  worktreesInDotWt?: boolean;
  /** Same spawn-time-snapshot posture and issue #884 history as
   * `injectAgentGuide` immediately above, for the independent
   * `sessions.injectProjectBriefing` setting. Mirrors that setting, not
   * `injectAgentGuide` — a project's own briefing and Mullion's guide are
   * gated independently (see settings.ts's own comment on why they're
   * separate keys). */
  injectProjectBriefing: boolean;
  /** Mirrors the live `sessions.injectMullionBundle` setting (default on,
   * see settings.ts) at the moment THIS session is spawned — same
   * spawn-time-snapshot posture as `injectAgentGuide`/`injectProjectBriefing`
   * above, and governed as its own independent key for the same reason: it
   * gates a fundamentally different mechanism (Claude Code's `--plugin-dir`,
   * not a SessionStart injection any adapter has a live round trip for).
   * Unlike those two settings, this one gates the WHOLE delivery mechanism,
   * not just a pointer — a plugin-sourced Claude Code skill is invisible to
   * Mullion's own Skills Manager (`skills.ts`'s `listInstalledClaudePluginDirs`
   * never sees a session-only `--plugin-dir` bundle, and plugin-sourced
   * skills are a hard no-op for `skillOverrides` — see that file's header),
   * so there is no separate per-skill toggle to reconcile this with.
   *
   * Issue #941 — this same flag NOW ALSO gates a second, HOST-LEVEL
   * mechanism that has nothing to do with any individual session:
   * bundle-sync.ts's boot-time sync, which installs (or, when this setting
   * is off, removes) the shipped bundle globally for all four CLIs. Read
   * directly off the settings row by plugins/bundle-sync.ts, not threaded
   * through this per-session context at all (there is no "session" at boot
   * time) — documented here anyway so a reader of this field doesn't
   * assume its scope is still purely per-session. See claude-code.ts's and
   * opencode.ts's own `isBundleSyncedFor` checks for how the two
   * mechanisms now compose: this field still gates whether a per-session
   * pointer to the shipped bundle is emitted at all, but when the
   * host-level sync already covers a given CLI, the per-session pointer
   * for the plain shipped-bundle case is skipped as redundant. */
  injectMullionBundle: boolean;
  /** Whether the `mullion` MCP server should ask the human (MCP elicitation)
   * before a destructive tool runs: the sessions.confirmDestructiveMcpTools
   * setting, resolved once on the primary and already off for Task Master
   * and agent-spawned child sessions (session-lifecycle.ts). Adapters that
   * own a per-session MCP server config (claude-code, codex, opencode), or
   * whose entry forwards the session's env (grok), turn
   * it into `MULLION_MCP_CONFIRM=1` there, via mcpConfirmOn (shared.ts),
   * which also re-checks `taskId` and is off under skipPermissions. agy
   * (one host-wide MCP config file, last writer wins) and mcode (no per-session MCP env) never set it. Optional,
   * absent = off. */
  mcpConfirm?: boolean;
  /** The sessions.claudeNoChrome setting, resolved once on the primary. Only
   * the claude-code adapter reads it (appends `--no-chrome`). Optional,
   * absent = off. */
  claudeNoChrome?: boolean;
  /** The taskMaster.leanLaunch setting, resolved once on the primary. Only the
   * claude-code adapter reads it, and only for a task session (`taskId` set):
   * it appends `--strict-mcp-config`. Optional, absent = off. */
  leanLaunch?: boolean;
  /** The user's extra MCP servers (`AppSettings.mcpServers`, enabled entries,
   * `${VAR}` unresolved), added beside the `mullion` one by the claude-code and
   * codex adapters (resolveMcpServers, shared/mcp-servers.ts, resolves them on
   * THIS host). Never set by a session: it comes from the full-scope settings
   * and is threaded through the spawn body like `mcpConfirm`. opencode, agy,
   * mcode and grok take them too (extra-mcp-servers.ts). Optional, absent = none. */
  mcpServers?: Record<string, McpServerEntry>;
  /** This session's effective temp directory — the value that ends up in
   * the session env's `TMPDIR`/`TEMP`/`TMP`.
   *
   * Normally `<sessionsDir>/<id>.tmp` (launch-plan.ts's per-session temp
   * dir), but a caller that supplies its own `TMPDIR`/`TEMP`/`TMP` in
   * `session.env` overrides all three, and NO per-session temp dir is
   * allocated in that case.
   *
   * Only mcode's adapter reads it today, and it needs it because mcode runs
   * a plugin hook as a child process whose environment is a strict
   * WHITELIST — `TMPDIR` survives it, but arbitrary `MULLION_*` vars do
   * NOT. So the per-session hook handoff file has to live at exactly the
   * path `$TMPDIR` points at, or the shim cannot find it. Optional for the
   * same reason `cwd` is: the other adapters' tests construct ctx literals
   * without it. */
  tmpDir?: string;
  /** This session's working directory. Optional — only agy's, codex's and
   * claude-code's adapters read it today (to pre-trust a fresh worktree, see
   * agy.ts's mergeAgyTrustedWorkspace, codex.ts's buildCodexTrustFlag and
   * claude-trust.ts's mergeClaudeTrustedPath), so it's
   * not required on every ctx literal the other two adapters' tests already
   * construct. */
  cwd?: string;
  /** Mirrors this session's own `skipPermissions` spawn option (the same
   * flag pty-manager.ts uses to decide whether to append
   * `--dangerously-skip-permissions`/`--auto`/etc — see
   * getSkipPermissionFlag()). Optional for the same reason as `cwd` above.
   * agy's, codex's and claude-code's adapters use this to decide whether pre-trusting
   * `cwd` is in scope: a caller that already asked to skip every
   * tool-permission prompt has opted into "unattended, don't stop me,"
   * which is exactly the posture a pre-trusted folder matches — a manual
   * launch with this off (the default) still sees the folder-trust prompt,
   * unchanged. claude-code's, codex's and opencode's adapters also read it
   * through mcpConfirmOn (shared.ts): a skip-permissions launch never gets
   * `MULLION_MCP_CONFIRM` (see `mcpConfirm` above). */
  skipPermissions?: boolean;
  /** #2211 — the spawner asked for a prompting session
   * (CreateSessionOptions.promptsOn). Read by opencode's adapter only. */
  promptsOn?: boolean;
  /** The session env's own `OPENCODE_CLI_CONFIG_CONTENT`, which opencode's
   * adapter merges into rather than replaces. */
  openCodeCliConfig?: string;
  /** Issue #949 — mirrors `isAuthEnabled(app.config)`, a boot-time constant
   * (same category as pty-manager.ts's own `sshAuthSock` field — read once
   * at process start, never re-derived per session) needed by opencode's
   * adapter to build its own tier-0 push (buildAgentGuideBlock,
   * agent-guide.ts) the same way hooks.ts's SessionStart reply already
   * does for Claude Code/Codex/agy. Optional for the same reason as `cwd`/
   * `skipPermissions` above: opencode's adapter is the only consumer, so
   * this isn't required on every ctx literal the other three adapters' own
   * tests already construct. */
  authEnabled?: boolean;
  /** Mirrors `app.config.BROWSER_ENABLED`, a boot-time constant like
   * `authEnabled` above. Gates the "use Mullion's browser, not Claude in
   * Chrome" steering: opencode's tier-0 push adds its line, and every
   * adapter's generated `mullion` MCP server entry gets
   * `MULLION_BROWSER_ENABLED=1` so `mullion mcp` only returns its server
   * `instructions` when the browser can actually answer. Optional (absent =
   * off) for the same reason as `authEnabled`: ctx literals in existing
   * adapter tests don't set it. */
  browserEnabled?: boolean;
  /** Issue #678 — the promote flow's seed prompt (POST
   * /api/sessions/:id/promote's `seedPrompt` body field), threaded all the
   * way from session-lifecycle.ts's createSessionRecord through spawn() so
   * an adapter with no live hook round trip (opencode — see that file's own
   * header) has a spawn-time channel to inject it, the same way
   * `injectAgentGuide` above exists for opencode's agent-guide pointer.
   * Every other adapter ignores this field entirely: their SessionStart is
   * a live hook round trip (hooks.ts's "session_start" branch,
   * app.pty.consumeSeed) that delivers the seed independently of this
   * context. Gated INDEPENDENTLY of `injectAgentGuide` wherever it's
   * consumed — a user-supplied promote seed must not vanish just because
   * someone disabled the unrelated guide-injection setting. */
  seedPrompt?: string;
  /** PR-5 (per-project skills/reviewer) — the project's own DB-authored
   * skill content (project_tooling.skill, schema.ts), resolved on the
   * primary and threaded through the spawn body exactly the way
   * `briefingOverride` already is (session-lifecycle.ts's createSessionRecord
   * is the producer for both, and PtyManager.getOrCreate/buildLaunchPlan the
   * same pass-through) — see briefingOverride's own multi-host reasoning,
   * which applies identically here. Raw SKILL.md content (YAML frontmatter +
   * body); consumed by claude-code.ts's prepareLaunch (composed into a
   * per-session --plugin-dir bundle, hook-adapters/mullion-bundle.ts's
   * composeClaudeSessionBundle) and opencode.ts's prepareLaunch (written
   * under the per-session ephemeral scratch dir and added to the `skills`
   * list in OPENCODE_CONFIG_CONTENT).
   * Undefined/absent for codex and agy — neither has an ephemeral overlay
   * for project-scoped skills (see the plan's per-CLI coverage table; PR-6
   * is the repo-write fallback for those two). For agy's SKILL.md content
   * specifically, this isn't a discovery failure — agy's project-scope
   * skill directory (`<cwd>/.agents/skills`, skills.ts's
   * `projectSkillDirs()`, issue #467) works fine and is exactly PR-6's
   * repo-write fallback above. The gap is that this DB-stored,
   * live-editable content has no ephemeral channel to reach agy, and no
   * host-global fallback fits it either: a host-global write would leak
   * one project's content into every other repo on the host and get
   * deleted by the next unrelated agy launch (`installBundleSkills`'s
   * prune pass) — see #1083. */
  projectSkill?: string;
  /** PR-5 — the project's own DB-authored reviewer subagent content
   * (project_tooling.reviewerAgent, schema.ts), same spawn-time-resolved,
   * multi-host-correct channel as `projectSkill` immediately above. Stored
   * and threaded in Claude Code's OWN subagent frontmatter shape (`name`/
   * `description`/`tools`/`model`); claude-code.ts writes it through
   * unchanged into the composed bundle's `agents/` dir, while opencode.ts
   * MUST translate it first into an inline `agents.<name>` config entry
   * (mullion-bundle.ts's deriveOpenCodeReviewerAgentConfig; its file-shaped
   * sibling deriveOpenCodeReviewerAgentFile documents why writing this shape
   * verbatim into opencode's config hard-fails the whole session, not just
   * that one skill). Undefined/absent for codex
   * and agy — for agy this is an empirically confirmed dead end (issue
   * #943's 2026-09-05 spike: agy discovers neither shape of a project-scope
   * agent file, with or without `--add-dir`), not an assumption pending
   * confirmation; `projectSkill`'s host-global-fallback reasoning above
   * (the `installBundleSkills` prune-pass argument, #1083) applies
   * identically here.
   *
   * Codex's absence from THIS field is scoped narrowly to the live,
   * ephemeral DB channel this field carries — codex has no per-session
   * overlay to receive it through, same as `projectSkill` above. That's a
   * DIFFERENT gap from "codex has no reviewer delivery path at all," which
   * was true until issue #943's 2026-09-09 spike confirmed codex resolves
   * a project-scoped skill by delegation (`spawn_agent`) via description
   * text, not a structured reference. `mullion-scaffold.ts`'s
   * `computeScaffold` now emits a codex-readable, always-mirrored
   * translation of the COMMITTED reviewer at
   * `.agents/skills/<slug>-reviewer/SKILL.md` (two-field SKILL.md
   * frontmatter, `deriveCodexReviewerSkillContent`) — a real path to codex,
   * just not through this field. Editing `project_tooling.reviewerAgent`
   * after scaffolding still reaches codex only once the scaffold is
   * re-run, same "seed, not a live channel" caveat `docs/agent-context.md`
   * already documents for `projectSkill`. */
  projectReviewerAgent?: string;
  /** The resolved model the session is configured to use, threaded from
   * createSessionRecord (where the model resolution has already run) to the
   * adapter's prepareLaunch. opencode lands it in
   * OPENCODE_CONFIG_CONTENT.model (issue #957); Claude Code, Codex, and agy
   * append `--model <value>` to argv. `undefined` when nothing resolved
   * (the CLI's own default then applies) or the command has its own
   * `--model`/`-m` flag. */
  model?: string;
  /** Issue #958 — same threading posture as `model` above, but for
   * opencode's `small_model` config key (used for lightweight tasks).
   * Lands in OPENCODE_CONFIG_CONTENT.small_model. */
  smallModel?: string;
  /** Set ONLY for sessions spawned by Mullion's Task Master (worker, review
   * agent, retry, reject/auto-return re-seed — see task-claim.ts and
   * task-reconciler.ts's spawn sites). A positive value signals "this
   * session is an unattended Task Master agent," which the opencode and
   * codex adapters use to deny the superpowers skills that gate on a human
   * in the loop (brainstorming / writing-plans / finishing-a-development-
   * branch — verified failing in #66/#67, branchdam-mobile). Spawn-time-
   * only: not persisted on the sessions row, so a `getOrCreate()` reattach
   * of a already-live session sees `undefined` here, which is correct (the
   * denial config was set when the session was first spawned; a reattach
   * never re-applies it). Absent for every other session kind — manual
   * launches, dock controls, the promote flow's resumed target.
   *
   * agy is a permanent exclusion from this denial, not a gap to fill in:
   * its data model has no per-skill disabled bit at all (binary inspection,
   * `skills.ts:57-72`), only a plugin-level toggle that would suspend all of
   * superpowers rather than the three skills that need denying. See #1283. */
  taskId?: number;
}

/** How to type a prompt into an already-running agent so it is submitted as
 * one turn (sessions.prompt). Written to the PTY as `body`, then — after
 * `submitDelayMs`, so a TUI that coalesces a paste with an immediately
 * following Enter doesn't swallow the Enter as part of the paste — `submit`. */
export interface PromptFraming {
  body: string;
  submit: string;
  submitDelayMs: number;
}

export interface HookLaunchPlan {
  /** Extra environment variables to merge into the session's env (e.g.
   * Codex's `CODEX_HOME` pointing at a scratch dir). Merged in addition to,
   * never in place of, MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN. */
  envAdditions?: Record<string, string>;
  /** Ephemeral per-session config files to write before spawn — `path` is
   * absolute, `contents` is written verbatim. Always written under
   * `ctx.sessionsDir`, never the agent's own real config location (that's
   * what `managedInstall` below is for, when there's no ephemeral option). */
  settingsFiles?: Array<{ path: string; contents: string }>;
  /** Rewrites the command line actually spawned, given the original command.
   * The ONE deliberate, narrow exception to "the backend never parses a
   * shell command line" (see CLAUDE.md and the plan's Context section) —
   * only Claude Code's adapter uses this, to append `--settings <path>`.
   * Absent for every other agent. */
  commandTransform?: (command: string) => string;
  /** An idempotent, Mullion-owned write into the agent's OWN real config
   * location. Originally added for agents with no ephemeral injection path
   * at all (agy, codex — installBundleSkills into their host-global skill
   * roots, mergeCodexHooks/mergeAgyHooks); #1079 also gave Claude Code and
   * opencode a managedInstall step, to REMOVE previously host-globally
   * installed content when their ephemeral path is what's active instead
   * (removeBundleContentForCli) — so this is no longer absent for any
   * adapter, just used for different things depending on whether that
   * adapter has an ephemeral overlay. Must be safe to call on every launch:
   * no-op if the content Mullion would write (or remove) already matches. */
  managedInstall?: () => Promise<void> | void;
}

/** How a CLI is asked for its version (issue #3812), for the host inventory's
 * per-agent version map. `args` is appended after the binary and must be a
 * pure version query — never a server start or a session. */
export interface AgentVersionProbe {
  /** The argv suffix after the binary, normally `--version`. */
  args: string;
  /** The `x.y.z` triple in the output, or null when there is none. A null
   * leaves the version unknown; it must never be read as "older". */
  parse(output: string): string | null;
}

export interface HookAgentAdapter {
  /** Short, stable identifier — also the `<agent>` argv the shared forwarder
   * receives (see src/hooks/forwarder.mjs), e.g. "claude-code". */
  name: AgentCliId;
  /** Conservative program-token match against the (untouched) command about
   * to be spawned — same posture as agent-detect.ts's KNOWN_AGENTS list:
   * anchored, no partial/substring matches, and (for adapters that go on to
   * rewrite the command) no shell metacharacters anywhere in it, so a
   * transform never misattaches to the wrong part of a chained command. */
  matches(command: string): boolean;
  /** How agent-detect asks this CLI for its version (issue #3812). Optional:
   * a binary with no adapter (pi) gets the default `--version` probe
   * with the shared dotted parser. Declare one here when the invocation or
   * output shape differs, so the parser lives beside the adapter that knows
   * the CLI. */
  versionProbe?: AgentVersionProbe;
  /** Builds this launch's plan. Pure aside from what it returns — actually
   * writing settingsFiles/running managedInstall is the caller's job (see
   * applyHookAdapters in index.ts), so this stays easy to unit test. */
  prepareLaunch(ctx: HookAdapterContext): HookLaunchPlan;
  /** Issue: extend surfaced session statuses — the hook-protocol `kind`s
   * this agent's registered hooks/plugin events can ever produce, for
   * whichever launch configuration is always active regardless of runtime
   * flags (a conditionally-registered hook like Claude Code's blocking
   * review gate is deliberately excluded — see CLAUDE_CODE_EMITS's own doc
   * comment). Exposed via GET /api/agents so the frontend can hide status
   * legend entries/filters a given agent can never reach. A parity test
   * (forwarder-core.test.ts for the three shell-hook adapters;
   * opencode-plugin.test.ts for OpenCode's own event-bus mapper) asserts
   * every event this adapter actually registers maps to a kind inside this
   * list. */
  emits: readonly HookMessageKind[];
  /** Builds the argv suffix that starts this agent with `prompt` as its
   * initial turn (e.g. Claude Code/Codex: the prompt as a shell-quoted
   * positional; agy: `-i <prompt>`; opencode: `--prompt <prompt>`, verified
   * to actually submit a turn rather than just pre-fill the input — see
   * opencode.ts's own comment), for Task Master's unattended worker/
   * review-agent spawns (see task-claim.ts, task-reconciler.ts) and for
   * routes/sessions.ts's promote handler. Pure, no I/O — same posture as
   * `matches()`/`prepareLaunch()`. Absent for agents with no initial-prompt
   * argv at all (currently `pi`, none of which have an
   * adapter) or none wired yet; the caller (hook-adapters/index.ts's
   * getAdapterInitialPromptArgs) treats a missing function the same as
   * "this agent can't receive an initial prompt this way." NOT gated on
   * `session_start` being among `emits` — opencode has this field but never
   * emits `session_start` (no live hook round trip at all, see opencode.ts's
   * header), so that emit is not a reliable proxy for this capability.
   * Deliberately NOT part of
   * `HookLaunchPlan`: `prepareLaunch`'s `ctx` has no task/prompt context, and
   * this needs to be called per-spawn with a prompt that varies per task,
   * not once per adapter registration. The returned string is appended to
   * the already-built command line (pty-manager.ts), after hook-adapter
   * `commandTransform` and after the skip-permissions flag — never fed back
   * through `matches()` or any other command-line parser, so prompt text
   * containing shell metacharacters can never confuse those. */
  initialPromptArgs?(prompt: string): string;
  /** Frames `text` for typing into this agent's running TUI (sessions.prompt)
   * — distinct from `initialPromptArgs`, which only works at spawn time.
   * Optional and OPT-IN per adapter: only an agent whose input handling has
   * been confirmed to take a paste-then-Enter as a single submitted turn
   * should define it; the rest get a 501 rather than a guess. `bracketedPaste`
   * is the session's tracked DECSET 2004 state. */
  submitPrompt?(text: string, ctx: { bracketedPaste: boolean }): PromptFraming;
  /** The bytes that cancel this agent's CURRENT turn without ending the
   * session (sessions.interrupt) — what the human's Esc does in its TUI.
   * Optional and OPT-IN, like `submitPrompt`: an agent whose cancel key has
   * not been confirmed leaves it undefined and sessions.interrupt answers 501
   * instead of guessing. The bytes are written raw, so they must never also
   * ANSWER a dialog — the caller refuses a blocked session first. */
  interruptSequence?: string;
  /** Issue #271 follow-up — builds the argv suffix that resumes an EXISTING
   * agent-native session by id, for routes/sessions.ts's promote handler
   * once opencode-session-transfer.ts has imported the source session's
   * conversation history into the new worktree. Used by opencode
   * (`--session <id>`, verified empirically to run subsequent tool calls
   * with cwd = the directory opencode was invoked in, not the transferred
   * session's original directory — see opencode-session-transfer.ts's own
   * doc comment for the full empirical spike this rests on). Claude Code's
   * `~/.claude/projects/` keys sessions by literal cwd, so it has no
   * equivalent resume-by-id concept to implement this for. Same "pure, no
   * I/O, appended last" posture as `initialPromptArgs` above — when both are
   * present for a launch, `--session <id>` is appended first so a following
   * `--prompt <text>` is unambiguously the resumed session's next turn, not
   * a fresh one. */
  resumeSessionArgs?(agentSessionId: string): string;
  /** The argv suffix that reopens this CLI's own earlier conversation after the
   * host rebooted under it (POST /api/sessions/:id/restore). Kept apart from
   * `resumeSessionArgs` on purpose: that one is the promote handler's
   * history-transfer gate (`adapterHasResumeSessionArgs`),
   * while this one only needs the CLI to find its OWN conversation again in the
   * same cwd. Absent for a CLI that cannot, and `null` for a `command` it
   * cannot safely be appended to — the restore then relaunches it fresh. Same
   * "pure, no I/O, appended last" posture. */
  restoreSessionArgs?(agentSessionId: string, command: string): string | null;
  /** Issue #2268 — the transcript file format this CLI writes, when its hooks
   * report where (Claude Code's `transcript_path`, Codex's rollout). Absent for
   * a CLI whose conversation Mullion cannot read: `sessions.transcript` then
   * answers `not-supported` rather than falling back to terminal bytes. Read
   * through hook-adapters/index.ts's getAdapterTranscriptFormat. */
  transcriptFormat?: "claude-code" | "codex";
  /** The local database this CLI keeps token usage in, when its usage is not
   * summed from a transcript. Read by services/session-usage-store.ts, through
   * hook-adapters/index.ts's getAdapterUsageStore. */
  usageStore?: "opencode" | "mcode" | "agy";
  /**
   * The CLI-specific paragraph telling a Task Master worker when and how to
   * delegate part of its task to a cheaper subagent running `delegateModel` —
   * see hook-adapters/index.ts's getAdapterDelegationHint, the only
   * sanctioned reader of this field. `delegateModel` is the install's
   * deliberately configured "Delegate model" for this CLI (Settings → Models),
   * already validated by the caller; the paragraph names it so the worker does
   * not have to guess what "cheaper" means.
   *
   * Pure function, no I/O. Absent for an agent whose CLI exposes no
   * subagent primitive at all; the caller then emits nothing rather than
   * naming a tool the CLI lacks. Every paragraph must end by keeping the
   * worker responsible for the final commit ON THIS BRANCH — that is
   * load-bearing, not boilerplate: a delegated implementation must not be
   * able to satisfy Task Master's "commits ahead of base" gate on its own,
   * or the reviewer would judge a diff the worker never read. The clause
   * has to name the LANDING requirement, because a child can work in its
   * own workspace or fork (Claude Code's Task tool has
   * `isolation: "worktree"`; codex's `spawn_agent` forks the workspace) —
   * edits made there never reach this branch unless the worker lands them.
   */
  delegationHint?: (delegateModel: string) => string | null;
  /**
   * Cost tier of a model name for this CLI — a bigger number is a stronger,
   * more expensive model — or `null` when the name is not one this adapter
   * can rank (a full id it does not know, a custom alias). Lets
   * getAdapterDelegationHint show the delegation paragraph only when the
   * configured delegate model is strictly cheaper than the model the worker
   * actually runs. Pure, no I/O. Absent ⇒ every model is unranked.
   */
  modelTier?: (model: string) => number | null;
}
