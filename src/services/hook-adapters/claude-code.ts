import { toolNodePath } from "../agent-exe.js";
import type { ResolvedMcpServer } from "../../shared/mcp-servers.js";
import path from "node:path";
import type { HookAdapterContext, HookAgentAdapter, HookLaunchPlan } from "./types.js";
import { claudeModelTier, claudeTaskModelAlias } from "./delegation.js";
import {
  resolveMcpServerPath,
  resolveWorktreeHookPath,
  shellQuote,
  buildModelFlag,
  validateClaudeSmallModel,
  SHELL_METACHARACTERS_RE,
  standardPromptFraming,
  mcpConfirmOn,
  resolveExtraMcpServers,
  parseLastDottedVersion,
} from "./shared.js";
import { resolveMullionBundleDir, composeClaudeSessionBundle } from "./mullion-bundle.js";
import { isBundleSyncedFor, removeBundleContentForCli } from "../bundle-sync.js";
import { mergeClaudeTrustedPath } from "./claude-trust.js";
import { resolveClaudeConfigDir } from "./claude-config-dir.js";

// Issue #470 — the resolver itself lives in claude-config-dir.ts (issue #2091:
// claude-trust.ts needs it too, and importing it from here made the two modules
// import each other). Re-exported so every existing import keeps working.
export { resolveClaudeConfigDir };

// Claude Code's plugin cache dir has its own, narrower override
// (`CLAUDE_CODE_PLUGIN_CACHE_DIR`) ahead of the config dir — verified in the
// same bundle (`BL()`), used for `installed_plugins.json` (skills.ts's
// `listInstalledClaudePluginDirs`). Fixing only CLAUDE_CONFIG_DIR here would
// leave that file resolving to the wrong place on a host that sets the
// plugin-cache override but not (or differently from) the config dir.
export function resolveClaudePluginCacheDir(): string {
  return process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR || path.join(resolveClaudeConfigDir(), "plugins");
}

// Claude Code adapter (issue #174, gate hook added in issue #178, rescoped by
// issue #264). Registers Notification/Stop/PostToolUse (mapped by the
// forwarder to hook-protocol `notification`/`progress:done`/`file_change`
// messages — see src/hooks/forwarder.mjs) plus PermissionRequest, ALL
// unconditionally.
//
// PermissionRequest is now also the blocking permission-approval channel
// (issue #264), not just an observational notification — see
// forwarder-core.mjs's mapClaudeCodePermissionRequest. This replaced an
// earlier PreToolUse/Bash gate (issue #178) that defaulted off and stayed
// off in every real deployment: PreToolUse/Bash fires on EVERY Bash call,
// including ones already auto-approved by the user's own allowlist, so
// registering it unconditionally stalled every single Bash call for up to
// hooks.ts's own GATE_TIMEOUT_MS (290s) before its server-side timeout
// failed it closed (denied) — the opposite of the "autonomous dashboard"
// value prop this app exists for.
//
// PermissionRequest doesn't have that problem: confirmed live against
// installed Claude Code 2.1.220 (real interactive session) that it fires
// deterministically, and ONLY, when Claude Code is about to show an actual
// permission dialog — never for an allowlisted/auto-approved tool call. That
// makes it safe to register unconditionally with a long timeout: an
// unanswered request now falls through to Claude Code's own native prompt
// (confirmed live — a bare `{}` reply, see formatClaudeCodeGateDecision in
// forwarder-core.mjs), not a denial, so an unattended session degrades to
// exactly today's behavior rather than stalling. No `matcher` is needed
// either — PermissionRequest already only fires for the tool call that
// actually needs a decision, whatever tool that is (not narrowed to Bash the
// way the old gate was).
//
// Verified against Claude Code's own documented hooks JSON contract AND a
// live firing this session (both `allow` and `deny` decisions, plus the
// bare-`{}` fall-through) — see forwarder-core.mjs's
// mapClaudeCodePermissionRequest/formatClaudeCodeGateDecision.
//
// Verified this session (see the plan's Context section): Claude Code has no
// env-var hook-config mechanism, so `--settings <file>` is the only way to
// inject hooks without writing into `~/.claude` or the target repo. That
// makes this adapter's `commandTransform` the ONE deliberate, narrow
// exception to AGENTS.md's "the backend never parses a shell command line"
// invariant — scoped to appending one flag, and only once `matches()` has
// confirmed this is an unchained, literal `claude ...` invocation.

// Anchored at the start of the trimmed command, optionally path-qualified
// (`/usr/local/bin/claude`), followed by a space or end-of-string — same
// conservative "no partial/substring match" posture as agent-detect.ts's
// KNOWN_AGENTS probing. Combined with the shell-metacharacter check below,
// this is deliberately narrower than "the command contains claude somewhere"
// so `--settings` is only ever appended to a simple, unchained invocation.
const CLAUDE_COMMAND_RE = /^(?:\S*\/)?claude(?:\s|$)/;
// SHELL_METACHARACTERS_RE (shared.js) — any of `;&|<>` anywhere in the
// command means it's not a simple invocation (a pipeline, a chain,
// redirection, or a second command) — appending `--settings <path>` to the
// raw string in that case could attach the flag to the wrong part of the
// chain instead of to `claude` itself.

// Issue #264 — a blocking permission decision needs long enough for an
// actual human to notice the amber review indicator and click
// Approve/Deny, not just enough to stop a wedged process (see the
// fire-and-forget hooks' timeout: 10 below). Claude Code's own default
// PermissionRequest hook timeout is confirmed live (installed 2.1.220) to be
// 600s; 300s here stays comfortably under that so Mullion's own server-side
// timeout (hooks.ts's GATE_TIMEOUT_MS, 290s) controls the fall-through
// instead of leaving it to Claude Code's own expiry behavior.
const PERMISSION_REQUEST_TIMEOUT_SECONDS = 300;
const SESSION_END_HOOK_TIMEOUT_SECONDS = 2;

// Issue #3174 — a `Stop` is the one hook the forwarder retries: a Stop the
// socket refuses (Mullion or an agent host restarting, the session's token
// not registered again yet) is otherwise dropped on the floor, and the
// session it belongs to — a headless Task Master worker that has finished —
// then looks unfinished until its budget expires.
//
// The forwarder's own retry sequence takes at most ~97s in the worst case
// (67s of waiting between its six attempts, plus up to 5s for each attempt
// itself — see STOP_RETRY_DELAYS_MS in
// src/hooks/forwarder-delivery.mjs), so the agent's hook timeout has to sit
// ABOVE that bound: an agent that killed the hook at its own 10s timeout
// would cut the retry sequence short and the Stop would be lost exactly as
// before. 120s clears that 97s worst case with room to spare, and stays far
// below Claude Code's own 600s default for hooks.
const STOP_HOOK_TIMEOUT_SECONDS = 120;

function hookEntry(
  execPath: string,
  forwarderPath: string,
  kind: string,
  timeoutSeconds: number = 10,
) {
  return {
    hooks: [
      {
        type: "command" as const,
        command: `${JSON.stringify(execPath)} ${JSON.stringify(forwarderPath)} claude-code ${kind}`,
        // Generous but bounded: these are fire-and-forget notifications, not
        // a blocking decision, so nothing downstream is waiting on this —
        // the timeout only exists to stop a wedged forwarder process from
        // lingering forever. (PermissionRequest's own call site below
        // overrides this with the much longer
        // PERMISSION_REQUEST_TIMEOUT_SECONDS.)
        timeout: timeoutSeconds,
      },
    ],
  };
}

function worktreeHookEntry(
  execPath: string,
  scriptPath: string,
  mode: "create" | "remove" | "create --no-include",
) {
  return {
    hooks: [
      {
        type: "command" as const,
        command: `${JSON.stringify(execPath)} ${JSON.stringify(scriptPath)} ${mode}`,
        // git fetch + worktree add on a large repo.
        timeout: 120,
      },
    ],
  };
}

/** Exported for tests. Builds the Claude Code `--settings` JSON contents —
 * pure, no I/O — see the file header for why PermissionRequest (the
 * permission-approval channel, issue #264) is registered unconditionally
 * rather than behind a flag the way the PreToolUse/Bash gate it replaced
 * was. Every hook here is registered regardless of any runtime flag; only
 * their timeouts differ (fire-and-forget hooks get a short one, purely to
 * stop a wedged forwarder process from lingering — PermissionRequest gets
 * PERMISSION_REQUEST_TIMEOUT_SECONDS instead, long enough for a human
 * decision). */
export function buildClaudeHookSettings(
  forwarderPath: string,
  execPath: string = toolNodePath(),
  worktreeHookPath?: string,
  // A Task Master session's own worktrees never get what `.worktreeinclude`
  // lists (the dev secrets a `.env` carries): an unattended worker must not
  // be handed them. See worktree-include.mjs.
  worktreeInclude = true,
) {
  return {
    hooks: {
      // Claude Code's own worktrees (subagent isolation, EnterWorktree,
      // --worktree) default to `.claude/worktrees/` and only a create hook can
      // move them. Registered just for sessions whose conventions say `.wt/`.
      // Unlike the removed PreToolUse/Bash gate (#178) it fires once per
      // worktree created, not on every Bash call.
      ...(worktreeHookPath
        ? {
            WorktreeCreate: [
              worktreeHookEntry(
                execPath,
                worktreeHookPath,
                worktreeInclude ? "create" : "create --no-include",
              ),
            ],
            WorktreeRemove: [worktreeHookEntry(execPath, worktreeHookPath, "remove")],
          }
        : {}),
      Notification: [hookEntry(execPath, forwarderPath, "Notification")],
      Stop: [hookEntry(execPath, forwarderPath, "Stop", STOP_HOOK_TIMEOUT_SECONDS)],
      // Issue #271 — no `matcher`, so this fires on every source
      // (startup/resume/clear/fork): the forwarder's own round trip
      // (runSessionStart) always resolves to a completely ordinary empty
      // string unless POST /api/sessions/:id/promote actually stashed a
      // seed for THIS session id (see hooks.ts's "session_start" handling)
      // — there's no per-source distinction worth narrowing this to.
      //
      // Deliberately unconditional, not gated behind "only if a seed might
      // be pending": at the moment this config is generated (spawn time),
      // there is no way to know that yet — a promote's stashSeed() call
      // only happens after the NEW session's spawn has already returned
      // (see routes/sessions.ts's promote handler), so the seed can't be
      // known in advance and baked into a conditional hook registration.
      // The round trip itself is a single local Unix-socket message pair
      // (hooks.ts answers synchronously from an in-memory map lookup, no
      // network/disk I/O) — negligible cost per session start, and any
      // failure (missing env, a timeout) already fails safe to an empty
      // additionalContext, the same fail-safe posture as every other hook
      // in this file.
      SessionStart: [hookEntry(execPath, forwarderPath, "SessionStart")],
      CwdChanged: [
        // Issue: sidebar worktree detection — fires on every `cd` inside
        // Claude Code's Bash tool. Provides old_cwd and new_cwd via the
        // forwarder's mapClaudeCodeCwdChanged, mapped to a `cwd_changed`
        // hook message so Mullion's liveCwd tracking stays in sync with
        // where Claude is actually working.
        hookEntry(execPath, forwarderPath, "CwdChanged"),
      ],
      PostToolUse: [
        {
          // File-editing tools — the forwarder maps these to a `file_change`
          // message (see forwarder-core's mapClaudeCodePostToolUse), plus
          // (fix: status-clearing-semantics) a `tool_done` alongside it.
          matcher: "Write|Edit|MultiEdit|NotebookEdit",
          ...hookEntry(execPath, forwarderPath, "PostToolUse"),
        },
        {
          // Issue: sidebar worktree detection — Bash tool calls carry
          // tool_input.command, which the forwarder checks for `git worktree
          // add` to detect worktree creation and report the new branch. Also
          // the one tool whose PostToolUse doubles as a `tool_done` release
          // signal for a permission dialog it itself raised (fix:
          // status-clearing-semantics).
          matcher: "Bash",
          ...hookEntry(execPath, forwarderPath, "PostToolUse"),
        },
        {
          // Fix: status-clearing-semantics — the remaining tools that can
          // actually raise a permission/plan dialog: AskUserQuestion (the
          // reported case — answering it left the badge stuck until turn
          // end), WebFetch/WebSearch (permission-gated), ExitPlanMode (plan
          // accept/reject — this adapter also registers a PreToolUse hook
          // for it below, purely observational; whether Claude Code ALSO
          // fires PostToolUse for it — making this matcher entry the first
          // real release path for `planState` — is unverified: check live,
          // and drop this from the matcher list if it doesn't fire), and any
          // MCP tool (`mcp__<server>__<tool>`, permission-gated by default).
          // Read/Grep/Glob/Task are deliberately NOT matched here — none of
          // them can prompt, so there's nothing to release and no reason to
          // pay a forwarder spawn on every one of them. TodoWrite used to be
          // excluded on the same grounds; it now gets its own matcher below
          // (issue #903) — the spawn cost is worth paying there, but it still
          // can't prompt, so it stays out of THIS group.
          matcher: "AskUserQuestion|WebFetch|WebSearch|ExitPlanMode|mcp__.*",
          ...hookEntry(execPath, forwarderPath, "PostToolUse"),
        },
        {
          // Issue #903 — the model's current task, forwarded as a `todo`
          // message (see forwarder-core's mapClaudeCodePostToolUse) for the
          // notification panel's context line. Its own matcher group, not
          // folded into one of the ones above: TodoWrite can't raise a
          // permission/plan dialog (see the comment just above), so this
          // exists purely for the `todo` message, at the cost of one
          // forwarder spawn per TodoWrite call — roughly 5-20 per turn.
          matcher: "TodoWrite",
          ...hookEntry(execPath, forwarderPath, "PostToolUse"),
        },
      ],
      // PermissionRequest fires deterministically when Claude shows a
      // permission dialog — a definitive "needs user input" signal for the
      // attention state machine, AND (issue #264) the blocking
      // permission-approval channel: the forwarder keeps this connection
      // open and waits for a human decision (or falls through to Claude
      // Code's own dialog if nobody answers in time — see
      // forwarder-core.mjs's mapClaudeCodePermissionRequest). Needs the long
      // timeout, not the fire-and-forget default.
      PermissionRequest: [
        hookEntry(execPath, forwarderPath, "PermissionRequest", PERMISSION_REQUEST_TIMEOUT_SECONDS),
      ],
      // StopFailure fires on API errors (rate_limit, max_output_tokens, etc.)
      // — gives visibility into abnormal turn endings. Fire-and-forget.
      StopFailure: [hookEntry(execPath, forwarderPath, "StopFailure")],
      // PostToolUseFailure fires when a tool call itself fails. Observational
      // only — distinguishes "Claude hit an error" from "Claude is working."
      PostToolUseFailure: [hookEntry(execPath, forwarderPath, "PostToolUseFailure")],
      // SessionEnd fires deterministically with a reason (clear/resume/logout)
      // when the session terminates. Matches Claude Code's short 1.5s default.
      SessionEnd: [
        hookEntry(execPath, forwarderPath, "SessionEnd", SESSION_END_HOOK_TIMEOUT_SECONDS),
      ],
      // Both PreToolUse groups are observational and never block a call.
      //
      // ExitPlanMode: the
      // forwarder maps it to `plan_ready`, so it uses the fire-and-forget
      // socket path — Claude Code proceeds normally while Mullion observes
      // the plan content. The second group (issue #4197) maps to
      // `tool_start`, so a long silent tool call reads as working. Its
      // matcher must stay a subset of the PostToolUse matchers above: every
      // tool in it also ends through PostToolUse or PostToolUseFailure,
      // which is what releases the latch.
      //
      // The blocking Bash gate that used to live here (issue #178) was
      // replaced by PermissionRequest-based approval above (issue #264):
      // PreToolUse/Bash fired on every Bash call, including allowlisted
      // ones, which is why it needed a default-off flag and PermissionRequest
      // doesn't.
      PreToolUse: [
        {
          matcher: "ExitPlanMode",
          ...hookEntry(execPath, forwarderPath, "PreToolUse"),
        },
        {
          matcher: "Bash|WebFetch|WebSearch|mcp__.*",
          ...hookEntry(execPath, forwarderPath, "PreToolUse"),
        },
      ],
      // Issue: extend surfaced session statuses — UserPromptSubmit is the one
      // deterministic "a new turn just started" signal (fires once per human
      // prompt, before Claude processes it), mapped to `turn_start`. No
      // matcher support for this event, so it always fires unconditionally.
      UserPromptSubmit: [hookEntry(execPath, forwarderPath, "UserPromptSubmit")],
      // PreCompact/PostCompact bracket a context-compaction run — mapped to
      // `compact: { state: "started" | "finished" }`. Both fire-and-forget,
      // observational only.
      PreCompact: [hookEntry(execPath, forwarderPath, "PreCompact")],
      PostCompact: [hookEntry(execPath, forwarderPath, "PostCompact")],
      // SubagentStart/SubagentStop bracket a subagent's lifetime — mapped to
      // `subagent: { state: "started" | "finished" }`. More than one can be
      // in flight at once (Session.emitHookEvent tracks a running count, not
      // a boolean).
      SubagentStart: [hookEntry(execPath, forwarderPath, "SubagentStart")],
      SubagentStop: [hookEntry(execPath, forwarderPath, "SubagentStop")],
      // PermissionDenied fires when a tool call is denied by the auto mode
      // classifier — a possible EXTRA release path for a pending
      // permission_request (see mapClaudeCodePermissionDenied's doc comment
      // in forwarder-core.mjs for why it's never the only one relied on).
      PermissionDenied: [hookEntry(execPath, forwarderPath, "PermissionDenied")],
      // Elicitation/ElicitationResult bracket an MCP server asking the human
      // a question mid-tool-call — mapped to
      // `elicitation: { state: "started" | "finished" }`, the same
      // "explicit, discrete, needs-the-user-now" tier as PermissionRequest/
      // ExitPlanMode above.
      Elicitation: [hookEntry(execPath, forwarderPath, "Elicitation")],
      ElicitationResult: [hookEntry(execPath, forwarderPath, "ElicitationResult")],
    },
  };
}

// Issue: extend surfaced session statuses — the hook-protocol `kind`s this
// adapter's registered hooks can ever produce (see forwarder-core.mjs's
// mapClaudeCodeEvent for the full mapping). Exposed via GET /api/agents
// (hook-adapters/index.ts's `emits` capability map) so the frontend never
// offers a status legend entry/filter this agent can't reach. A parity test
// (forwarder-core.test.ts) asserts every registered event's mapping output
// stays inside this set.
//
// Keeps `permission_request` (issue #264 rescope didn't remove it, just
// narrowed it): PermissionRequest now maps to `review_gate` for every tool
// EXCEPT ExitPlanMode, which stays on the old fire-and-forget
// `permission_request` shape — see mapClaudeCodePermissionRequest's own
// ExitPlanMode branch for why (hook-handlers.ts's plan_ready/permission_request
// dedup, PR #675, only runs for that message kind; routing it through
// review_gate instead would silently block every plan-mode approval on a
// gate nobody asked to answer). Includes `review_gate` for the first time as
// of that same rescope: unlike the old PreToolUse/Bash gate (only ever
// registered behind a launch-time flag this static list couldn't reflect —
// see the removed `includeReviewGate` param), PermissionRequest's non-
// ExitPlanMode path is unconditional, so `review_gate` really is always
// reachable now, not just possibly so.
//
// Includes `promote_request` even though it does NOT come from hooks.json
// at all — it's sent by the `promote_to_worktree` MCP tool this adapter's
// prepareLaunch() also always registers (buildClaudeMcpConfig, unconditional
// for every claude-code launch — see src/mcp/server.mjs). The
// forwarder-core.test.ts parity test below can only exercise the
// hooks.json-sourced kinds (there's no equivalent "given this MCP tool call,
// what kind comes out" mapper to test against) — this entry is a deliberate,
// documented exception to that mechanical check, not a gap in it.
export const CLAUDE_CODE_EMITS = [
  "notification",
  "progress",
  "file_change",
  "session_start",
  "cwd_changed",
  "permission_request",
  "review_gate",
  "tool_start",
  "tool_done",
  "stop_failure",
  "tool_failure",
  "session_end",
  "plan_ready",
  "git_branch",
  "turn_start",
  "compact",
  "subagent",
  "permission_resolved",
  "elicitation",
  "promote_request",
  // Fix: AskUserQuestion mislabelled — forwarder-core.mjs's
  // mapClaudeCodePermissionRequest now remaps AskUserQuestion's
  // PermissionRequest hook to `question` instead of `permission_request`,
  // so this agent can actually reach `awaiting_question`. Without this
  // entry, EMITS_REQUIREMENTS (frontend/src/sessionStatus.ts) would treat
  // that status as unreachable for claude-code and render its dot
  // `.estimated`.
  "question",
  // Issue #903 — the TodoWrite matcher above.
  "todo",
] as const;

// Claude Code's `--mcp-config` entry for one extra server: `stdio` for a local
// process, `http` (streamable HTTP) for a url. Both are documented transports of
// `claude mcp add --transport`; empty env/headers are left out.
function claudeExtraServer(server: ResolvedMcpServer) {
  if ("command" in server) {
    return {
      type: "stdio",
      command: server.command,
      args: server.args,
      ...(Object.keys(server.env).length > 0 ? { env: server.env } : {}),
    };
  }
  return {
    type: "http",
    url: server.url,
    ...(Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
  };
}

export function buildClaudeMcpConfig(
  mcpServerPath: string,
  hookSocketPath: string,
  hookToken: string,
  controlSocketPath: string,
  execPath: string = toolNodePath(),
  browserEnabled = false,
  mcpConfirm = false,
  extraServers: readonly ResolvedMcpServer[] = [],
) {
  return {
    mcpServers: {
      // The user's extra servers (AppSettings.mcpServers) first, so that
      // `mullion` below wins any clash; the name is reserved anyway.
      ...Object.fromEntries(extraServers.map((server) => [server.name, claudeExtraServer(server)])),
      mullion: {
        type: "stdio",
        command: execPath,
        args: [mcpServerPath],
        env: {
          MULLION_HOOK_SOCKET: hookSocketPath,
          MULLION_HOOK_TOKEN: hookToken,
          // #134 part 2 — the control-socket transport MullionClient's new
          // session/project/preview tools use (src/mcp/client.mjs). Deliberately
          // NOT paired with MULLION_AUTH_TOKEN here: this config file is written
          // to disk under sessionsDir, readable by the very agent it's spawned
          // for, so only the SESSION-scoped hook token goes in it — the same
          // credential already used for the hook socket. That token also
          // authenticates the control socket at session scope (see
          // src/plugins/control-socket.ts's handshake), so the full-scope-only
          // ops the new tools call correctly 403 for an in-session agent rather
          // than silently escalating it to the operator's own credential.
          MULLION_SOCKET_PATH: controlSocketPath,
          // Gates the MCP server's `instructions` (src/mcp/tools.mjs) — see
          // HookAdapterContext.browserEnabled.
          ...(browserEnabled ? { MULLION_BROWSER_ENABLED: "1" } : {}),
          // Names the launching CLI for the MCP server's per-call context
          // (src/mcp/request-context.mjs): Claude Code backgrounds a long
          // tool call, so the wait tools default to one long wait here.
          MULLION_MCP_HOST: "claude-code",
          // Ask the human (MCP elicitation) before a destructive tool runs —
          // see HookAdapterContext.mcpConfirm and src/mcp/confirm.mjs. Only
          // in this per-session MCP config, never the session env, so no
          // other CLI's MCP server inherits it.
          ...(mcpConfirm ? { MULLION_MCP_CONFIRM: "1" } : {}),
        },
      },
    },
  };
}

/** Per-session Claude Code settings file (`<sessionsDir>/<id>.hooks.json`). */
export function claudeHooksSettingsPath(sessionsDir: string, id: string): string {
  return path.join(sessionsDir, `${id}.hooks.json`);
}

/** Per-session composed plugin bundle directory (`<sessionsDir>/<id>.mullion-bundle`). */
export function claudeSessionBundleDir(sessionsDir: string, id: string): string {
  return path.join(sessionsDir, `${id}.mullion-bundle`);
}

/** Per-session Claude Code MCP config file (`<sessionsDir>/<id>.mcp.json`). */
export function claudeMcpConfigPath(sessionsDir: string, id: string): string {
  return path.join(sessionsDir, `${id}.mcp.json`);
}

/** ` --no-chrome` for `sessions.claudeNoChrome`, or "" when the setting is off
 * or the command already says `--chrome`/`--no-chrome` (the user's own choice
 * wins). Only called from `commandTransform`, behind `matches()`. */
function buildNoChromeFlag(command: string, noChrome: boolean | undefined): string {
  if (!noChrome || /(?:^|\s)--(?:no-)?chrome(?:[\s=]|$)/.test(command)) return "";
  return " --no-chrome";
}

/** ` --strict-mcp-config` for a Task Master session (worker or reviewer) with
 * `taskMaster.leanLaunch` on: Claude Code then loads only the servers in our
 * `--mcp-config` (`mullion` and the configured extras), not the user's own,
 * claude.ai connectors or plugin servers. */
function buildStrictMcpFlag(ctx: HookAdapterContext): string {
  return ctx.leanLaunch && ctx.taskId !== undefined ? " --strict-mcp-config" : "";
}

function prepareLaunch(ctx: HookAdapterContext): HookLaunchPlan {
  const settingsPath = claudeHooksSettingsPath(ctx.sessionsDir, ctx.sessionId);
  const settings = buildClaudeHookSettings(
    ctx.forwarderPath,
    toolNodePath(),
    ctx.worktreesInDotWt ? resolveWorktreeHookPath() : undefined,
    ctx.taskId === undefined,
  );
  const mcpConfigPath = claudeMcpConfigPath(ctx.sessionsDir, ctx.sessionId);
  const mcpConfig = buildClaudeMcpConfig(
    resolveMcpServerPath(),
    ctx.hookSocketPath,
    ctx.hookToken,
    ctx.controlSocketPath,
    toolNodePath(),
    ctx.browserEnabled,
    mcpConfirmOn(ctx),
    resolveExtraMcpServers(ctx),
  );
  // Only appended when both the setting is on AND the bundle actually
  // shipped (resolveMullionBundleDir()'s own doc comment) — never emit a
  // flag pointing at a directory that isn't there. Same sanctioned
  // exception to the opaque-blob invariant as the `--settings`/
  // `--mcp-config` flags below (CLAUDE.md, the plan's Context section):
  // this is still appended inside commandTransform, still only reached for
  // a simple, unchained `claude ...` invocation (claudeCodeAdapter.matches'
  // anchored-token + no-shell-metacharacter guard below).
  //
  // PR-5 — when this project has its own skill/reviewer content
  // (ctx.projectSkill/ctx.projectReviewerAgent), `--plugin-dir` points at a
  // per-session COMPOSED copy of the bundle instead of the static shipped
  // one (mullion-bundle.ts's composeClaudeSessionBundle) — one plugin dir
  // carrying both the universal shipped bundle skills and this project's
  // own content, rather than a second `--plugin-dir` flag (spike S7 confirmed
  // the CLI would accept one, but the plan deliberately keeps argv from
  // growing a flag per content source). Falls back to the plain shipped
  // bundle when neither field is set — the ordinary case for every project
  // until someone opts in via the UI — and to no flag at all if
  // composeClaudeSessionBundle itself returns null (this install/checkout
  // shipped no bundle, same as the plain resolveMullionBundleDir() branch).
  let bundleDir: string | null = null;
  const bundleSettingsFiles: Array<{ path: string; contents: string }> = [];
  if (ctx.injectMullionBundle) {
    if (ctx.projectSkill || ctx.projectReviewerAgent) {
      const composedDir = claudeSessionBundleDir(ctx.sessionsDir, ctx.sessionId);
      const files = composeClaudeSessionBundle(composedDir, {
        skill: ctx.projectSkill,
        reviewerAgent: ctx.projectReviewerAgent,
      });
      if (files) {
        bundleDir = composedDir;
        bundleSettingsFiles.push(...files);
      }
    } else if (!isBundleSyncedFor("claude-code")) {
      // Issue #941 — once bundle-sync.ts's boot-time sync has globally
      // installed the shipped bundle's skills under
      // resolveClaudeConfigDir()/skills, Claude Code discovers them there
      // natively; emitting --plugin-dir for the SAME content here would be
      // redundant, not incorrect (the "no project content" branch only
      // ever points at the static shipped bundle, never anything
      // per-session). isBundleSyncedFor is a cheap manifest read, not a
      // full re-hash, so this stays fine to call on every launch. Falls
      // back to today's per-session --plugin-dir when the manifest shows
      // nothing synced yet (e.g. boot-time sync hasn't run on this host,
      // or the setting was only just turned on) — same soft-failure
      // posture as resolveMullionBundleDir() itself.
      bundleDir = resolveMullionBundleDir();
    }
  }
  const bundleFlag = bundleDir ? ` --plugin-dir ${JSON.stringify(bundleDir)}` : "";
  return {
    settingsFiles: [
      { path: settingsPath, contents: JSON.stringify(settings, null, 2) },
      { path: mcpConfigPath, contents: JSON.stringify(mcpConfig, null, 2) },
      ...bundleSettingsFiles,
    ],
    commandTransform: (command) =>
      `${command} --settings ${JSON.stringify(settingsPath)} --mcp-config ${JSON.stringify(mcpConfigPath)}${buildStrictMcpFlag(ctx)}${bundleFlag}${buildModelFlag(command, ctx.model)}${buildNoChromeFlag(command, ctx.claudeNoChrome)}`,
    // Claude Code has no small-model flag; its background/fast model comes
    // from ANTHROPIC_DEFAULT_HAIKU_MODEL. Re-validated here because this
    // lands in the session env verbatim — and an ALIAS ("haiku") is refused
    // too: that variable is what the `haiku` alias resolves to, so an alias
    // there points it at itself and breaks every haiku-backed feature (#2032).
    ...(ctx.smallModel && validateClaudeSmallModel(ctx.smallModel)
      ? { envAdditions: { ANTHROPIC_DEFAULT_HAIKU_MODEL: ctx.smallModel } }
      : {}),
    // Issue #1079 — the setting-off counterpart to the `--plugin-dir`
    // branches above, which only ever SKIP adding a pointer. Codex's and
    // agy's own managedInstall steps already actively uninstall their
    // globally-synced content on every launch when the setting is off (see
    // those adapters' own managedInstall); Claude Code and opencode never
    // did, so a prior boot-time sync's content lingered under
    // resolveClaudeConfigDir() until the next Mullion process restart. This
    // closes that gap the same way codex/agy already do: fire-and-forget,
    // scoped to Claude Code's own two roots only (removeBundleContentForCli's
    // own doc comment — never the whole-host removeBundleContent()). A
    // no-op call when nothing was ever synced for this CLI.
    //
    // Issue #2091 — the same fire-and-forget channel also pre-trusts the
    // session's folder (see claude-trust.ts) when the caller asked to skip
    // permissions, the same gate agy's and codex's trust writes use. It
    // goes FIRST and is fully synchronous: this runs as a microtask right
    // after the spawn, so nothing may be awaited before it. Each step is
    // logged per-step and the first error rethrown, as agy's managedInstall
    // does, so a failed trust write never skips the bundle removal.
    managedInstall:
      ctx.injectMullionBundle && !(ctx.skipPermissions && ctx.cwd)
        ? undefined
        : async () => {
            let firstError: unknown;
            if (ctx.skipPermissions && ctx.cwd) {
              try {
                mergeClaudeTrustedPath(ctx.cwd);
              } catch (err) {
                console.error('[claude-code] managedInstall step "trustWorkspace" failed:', err);
                firstError ??= err;
              }
            }
            if (!ctx.injectMullionBundle) {
              try {
                await removeBundleContentForCli("claude-code");
              } catch (err) {
                console.error('[claude-code] managedInstall step "removeBundle" failed:', err);
                firstError ??= err;
              }
            }
            if (firstError !== undefined) throw firstError;
          },
  };
}

export const claudeCodeAdapter: HookAgentAdapter = {
  name: "claude-code",
  matches: (command) => {
    const trimmed = command.trim();
    return CLAUDE_COMMAND_RE.test(trimmed) && !SHELL_METACHARACTERS_RE.test(trimmed);
  },
  // `claude --version` prints `2.1.331 (Claude Code)`; the shared parser takes
  // the last triple (a login-shell profile may print its own first).
  versionProbe: { args: "--version", parse: parseLastDottedVersion },
  prepareLaunch,
  emits: CLAUDE_CODE_EMITS,
  // `null` (no clause) for a delegate outside the Task tool's four-alias enum:
  // naming it would make the worker's one subagent call fail.
  delegationHint: (delegateModel) => {
    const alias = claudeTaskModelAlias(delegateModel);
    if (alias === null) return null;
    return (
      "A subagent adds its own cost to this task, so delegate only parts that are independent and sizeable " +
      "(mechanical edits across many files, a broad search) and do small or sequential work yourself. " +
      "The Task tool spawns a subagent and takes an optional `model` for that call, which takes " +
      "precedence over that subagent's own definition and is one of `sonnet`, `opus`, `haiku` or " +
      `\`fable\`: pass \`model: "${alias}"\` for the ` +
      "parts you delegate, unless the child is a fork (a fork always inherits your model) or the tool " +
      "reports that the model parameter is ignored on this session. " +
      "Brief a subagent with the goal, the files and what is ruled out — it sees nothing else. Keep the " +
      "parts that need your own judgement for yourself. A delegated part may run in its own workspace or " +
      "fork, so whatever you delegate has to land on this branch — you remain responsible for the final " +
      "commit here."
    );
  },
  modelTier: claudeModelTier,
  // `claude [options] [prompt]` — interactive is the default (only `-p`
  // opts into print/non-interactive mode), and the prompt is a plain
  // trailing positional, so this is safe to append after commandTransform's
  // own `--settings`/`--mcp-config` flags and after the skip-permissions
  // flag (pty-manager.ts). Verified against `claude --help` on a live host.
  //
  // Hermes review, PR #538 — a task title/prompt starting with `-` (e.g.
  // "- fix X") would otherwise be parsed as an unknown OPTION, not a
  // positional, and claude exits before its first turn
  // (`error: unknown option '-x hello'`, verified live). The `--`
  // end-of-options marker closes that: everything after it is forced
  // positional, verified live to make an otherwise-rejected leading-hyphen
  // prompt work (`claude -p -- '-x hello'` succeeds where `claude -p '-x
  // hello'` doesn't).
  initialPromptArgs: (prompt) => `-- ${shellQuote(prompt)}`,
  // `claude --resume <id>` reopens that conversation from the transcript Claude
  // keeps under its own config dir, keyed by the cwd it runs in — so a restore
  // must relaunch in the session's original cwd. The id is the hook payload's
  // `session_id` (forwarder-core.mjs, riding on cwd_changed).
  restoreSessionArgs: (agentSessionId) => `--resume ${shellQuote(agentSessionId)}`,
  // sessions.prompt: paste-then-Enter into the running TUI (see standardPromptFraming).
  submitPrompt: standardPromptFraming,
  // sessions.interrupt: Esc cancels the running turn in this TUI.
  interruptSequence: "\u001b",
  transcriptFormat: "claude-code",
};
