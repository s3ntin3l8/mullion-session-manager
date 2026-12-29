// Grok Build (xAI, CLI binary `grok`).
//
// Checked against grok 2.0.31 (its bundled docs under ~/.grok/docs, plus runs in
// an isolated HOME against a fake model):
//
// - Hooks are Claude Code's format, read from every file in `~/.grok/hooks/`.
//   Mullion owns one file there, `mullion.json`, and touches no other. The file
//   is host-global, so its commands go through the forwarder shim, like agy's
//   and Codex's; outside a Mullion session the shim prints `{}`.
// - The file is read when grok starts, so it is written synchronously here and
//   not in the fire-and-forget `managedInstall`.
// - In a folder the user has not trusted, grok asks first and holds back ALL
//   hooks, even with `--always-approve`. A skip-permissions launch therefore
//   also passes `--trust` (which grok remembers for the folder), as agy's
//   does through its trusted-workspace list. Any other launch leaves the
//   question to the person.
// - With a shared daemon, hooks run with the environment of the FIRST window,
//   so a second session's events would carry the first one's token. The env var
//   below keeps each session on its own process. It does not beat a
//   `--leader` the user types into the command themselves.
// - There is no PermissionRequest hook, so no remote approval: a permission
//   prompt arrives as a Notification and is only shown.
// - SessionStart and UserPromptSubmit hook output never reaches the model, so
//   what the other CLIs get at SessionStart goes in `--rules`, which grok adds
//   to the system prompt and keeps for a resumed conversation.
// - Mullion's skills need nothing here: besides its own and Cursor's folder, grok
//   reads `~/.agents/skills` and `~/.claude/skills`, where bundle-sync.ts
//   installs them, and loads each name once.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  agentGuideSourceExists,
  buildAgentGuideBlock,
  sessionAgentGuidePath,
} from "../agent-guide.js";
import { sessionBriefingPath } from "../project-briefing.js";
import { sessionWorkflowConventionsPath } from "../workflow-conventions.js";
import {
  ensureForwarderShim,
  forwarderHookCommand,
  resolveForwarderShimPath,
  resolveWindowsSh,
} from "./forwarder-shim.js";
import { mergeGrokMcpServer } from "./grok-mcp.js";
import {
  buildModelFlag,
  mcpConfirmOn,
  resolveExtraMcpServers,
  shellQuote,
  SHELL_METACHARACTERS_RE,
  standardPromptFraming,
} from "./shared.js";
import type { HookAdapterContext, HookAgentAdapter, HookLaunchPlan } from "./types.js";
import { writeUserConfig } from "./write-user-config.js";

const GROK_COMMAND_RE = /^(?:\S*\/)?grok(?:\s|$)/;
const TRUST_FLAG_RE = /(?:^|\s)--trust(?:\s|$)/;
const RULES_FLAG_RE = /(?:^|\s)--(?:rules|append-system-prompt)(?:[\s=]|$)/;
/** A `--`: whatever is appended after it is prompt text, not a flag. */
const OPTIONS_END_RE = /(?:^|\s)--(?:\s|$)/;
/** Flags that already pick a conversation (or a new worktree), or that `--`. */
const SESSION_FLAG_RE =
  /(?:^|\s)(?:-[rcsw]\S*|--(?:|resume|continue|session-id|fork|fork-session|worktree)(?:[\s=]|$))/;

/** The tools whose end Mullion reads: file edits, shell commands and todos for
 * what they say, the rest because they can hold a permission prompt open. Grok
 * tests these Claude Code names against its own tools too. The `.*` makes it a
 * regular expression, hence the anchors. */
const POST_TOOL_MATCHER =
  "^(Bash|Write|Edit|write|todo_write|ask_user_question|exit_plan_mode|WebFetch|web_fetch|WebSearch|mcp__.*)$";

/** Event → matcher ("" for all) and timeout in seconds. The Stop timeout has to
 * outlast the forwarder's own delivery retries (forwarder-delivery.mjs). */
const GROK_HOOKS: Record<string, { matcher?: string; timeout: number }> = {
  SessionStart: { timeout: 10 },
  UserPromptSubmit: { timeout: 10 },
  PreToolUse: { matcher: "ask_user_question|exit_plan_mode", timeout: 10 },
  PostToolUse: { matcher: POST_TOOL_MATCHER, timeout: 10 },
  PostToolUseFailure: { timeout: 10 },
  PermissionDenied: { timeout: 10 },
  Notification: { timeout: 10 },
  Stop: { timeout: 120 },
  StopFailure: { timeout: 10 },
  StopCancelled: { timeout: 10 },
  SubagentStart: { timeout: 10 },
  SubagentStop: { timeout: 10 },
  PreCompact: { timeout: 10 },
  PostCompact: { timeout: 10 },
  SessionEnd: { timeout: 5 },
};

function grokHomePath(...segments: string[]): string {
  return path.join(process.env.GROK_HOME || path.join(os.homedir(), ".grok"), ...segments);
}
export const resolveGrokHooksPath = () => grokHomePath("hooks", "mullion.json");
export const resolveGrokSkillsDir = () => grokHomePath("skills");
export const resolveGrokConfigPath = () => grokHomePath("config.toml");

/** One command handler. On Windows grok picks PowerShell or Git Bash for a
 * plain command string, but runs one with `args` without any shell. */
function grokHandler(event: string, platform: NodeJS.Platform) {
  if (platform !== "win32") return { command: forwarderHookCommand("grok", event) };
  const shim = resolveForwarderShimPath().replace(/\\/g, "/");
  return { command: resolveWindowsSh(), args: [shim, "grok", event] };
}

export function buildGrokHooks(platform: NodeJS.Platform = process.platform) {
  return {
    hooks: Object.fromEntries(
      Object.entries(GROK_HOOKS).map(([event, { matcher, timeout }]) => [
        event,
        [
          {
            ...(matcher ? { matcher } : {}),
            hooks: [{ type: "command", ...grokHandler(event, platform), timeout }],
          },
        ],
      ]),
    ),
  };
}

function installGrokHooks(): void {
  ensureForwarderShim();
  const hooksPath = resolveGrokHooksPath();
  mkdirSync(path.dirname(hooksPath), { recursive: true });
  writeUserConfig(hooksPath, `${JSON.stringify(buildGrokHooks(), null, 2)}\n`);
}

/** The guide pointer, workflow conventions, project briefing and seed note, in
 * opencode.ts's order and behind the same settings. */
function sessionRules(ctx: HookAdapterContext): string {
  const { sessionsDir, sessionId } = ctx;
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  return [
    ctx.injectAgentGuide && agentGuideSourceExists()
      ? buildAgentGuideBlock(
          sessionAgentGuidePath(sessionsDir, sessionId),
          ctx.authEnabled ?? true,
          ctx.browserEnabled ?? false,
        )
      : "",
    read(sessionWorkflowConventionsPath(sessionsDir, sessionId)),
    ctx.injectProjectBriefing ? read(sessionBriefingPath(sessionsDir, sessionId)) : "",
    ctx.seedPrompt ?? "",
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");
}

function prepareLaunch(ctx: HookAdapterContext): HookLaunchPlan {
  try {
    installGrokHooks();
  } catch (err) {
    // The session still starts, without hook events.
    console.error("grok hook adapter: failed to write the hook file", err);
  }
  try {
    mergeGrokMcpServer(resolveGrokConfigPath(), resolveExtraMcpServers(ctx), (message) =>
      console.warn(`[mcp-servers] session ${ctx.sessionId}: ${message}`),
    );
  } catch (err) {
    console.error("grok hook adapter: failed to update the MCP servers", err);
  }
  const rules = sessionRules(ctx);
  return {
    envAdditions: {
      GROK_SHARED_DAEMON: "0",
      // Read by the `mullion` MCP server, through the entry in config.toml.
      ...(ctx.browserEnabled ? { MULLION_BROWSER_ENABLED: "1" } : {}),
      ...(mcpConfirmOn(ctx) ? { MULLION_MCP_CONFIRM: "1" } : {}),
    },
    commandTransform: (command) => {
      if (OPTIONS_END_RE.test(command)) return command;
      const trust = ctx.skipPermissions && !TRUST_FLAG_RE.test(command) ? " --trust" : "";
      const rulesFlag =
        rules && !RULES_FLAG_RE.test(command) ? ` --rules ${shellQuote(rules)}` : "";
      return `${command}${buildModelFlag(command, ctx.model, "-m")}${trust}${rulesFlag}`;
    },
  };
}

/** Every kind mapGrokEvent (forwarder-core.mjs) can produce. */
const GROK_EMITS = [
  "session_start",
  "turn_start",
  "progress",
  "notification",
  "permission_request",
  "permission_resolved",
  "question",
  "plan_ready",
  "tool_done",
  "tool_failure",
  "stop_failure",
  "file_change",
  "git_branch",
  "cwd_changed",
  "todo",
  "subagent",
  "compact",
  "session_end",
] as const;

export const grokAdapter: HookAgentAdapter = {
  name: "grok",
  matches: (command) => {
    const trimmed = command.trim();
    return GROK_COMMAND_RE.test(trimmed) && !SHELL_METACHARACTERS_RE.test(trimmed);
  },
  // `grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]`: the last triple on
  // the line is another build's, so read the number after the name.
  versionProbe: {
    args: "--version",
    parse: (output) => [...output.matchAll(/^grok (\d+\.\d+\.\d+)/gm)].at(-1)?.[1] ?? null,
  },
  prepareLaunch,
  emits: GROK_EMITS,
  // Positional, submitted as the first turn. `--` keeps a prompt that starts
  // with a dash from being read as an option; it is always appended last.
  initialPromptArgs: (prompt) => `-- ${shellQuote(prompt)}`,
  restoreSessionArgs: (agentSessionId, command) =>
    SESSION_FLAG_RE.test(command) ? null : `--resume ${shellQuote(agentSessionId)}`,
  submitPrompt: standardPromptFraming,
  // The tool is `Task` or `spawn_subagent`, depending on grok's toolset. Its own
  // description allows `model` only when the user asks for it, hence the wording.
  delegationHint: (delegateModel) =>
    "A subagent adds its own cost to this task, so delegate only parts that are independent and sizeable " +
    "(mechanical edits across many files, a broad search) and do small or sequential work yourself. " +
    "The user explicitly requests this model for the parts you delegate: pass " +
    `\`model: "${delegateModel}"\` to your subagent tool. ` +
    "Brief a subagent with the goal, the files and what is ruled out — it sees nothing else. Keep the " +
    "parts that need your own judgement for yourself. A delegated part may run in its own workspace or " +
    "fork, so whatever you delegate has to land on this branch — you remain responsible for the final commit here.",
};
