// Issue #271 — the `mullion mcp` tool registry (the extension point issue
// #134 builds on: adding a tool later is appending an entry here, never
// touching server.mjs's dispatch loop). Each entry is
// `{ name, description, inputSchema, handler(args, client, ctx) }`, plus an
// optional `descriptionFor(host)` when the wording depends on the launching
// CLI (toolDescription; the wait tools). `ctx` is request-context.mjs's
// per-call context: the host, the client's initialize details, the call's
// abort signal (notifications/cancelled), progress and server->client
// requests; a handler that doesn't need it ignores it. `handler`
// returns a plain string (wrapped into MCP's `content: [{type:"text",...}]`
// shape by server.mjs), `{ content: [...] }` of ready-made MCP blocks (e.g. an
// image, issue #2884), or throws, which server.mjs turns into a tool-level
// `isError: true` result rather than a protocol-level failure.

import { createDockTools } from "./dock-tools.mjs";
import { getDockConfig, setDockConfig } from "./dock-config-tools.mjs";
import { getSetupRecipe, setSetupRecipe } from "./setup-recipe-tools.mjs";
import { listTasks, getTask, retryTask, startTask, closeTask, archiveTask } from "./task-tools.mjs";
import path from "node:path";
import { browserToolResult } from "./browser-screenshot.mjs";
import { UPLOAD_MAX_FILES } from "../cli/browser-protocol.mjs";
import { useDevice } from "./device-use.mjs";
import { SELF_REPORT_STATES, WAIT_MAX_TIMEOUT_MS, statusTruncationNote } from "../cli/client.mjs";
import {
  REVIEW_FORCE_NOTE,
  REVIEW_PROTOCOL_NOTE,
  REVIEW_REPO_NOTE,
  REVIEW_STATUS_NOTE,
} from "../cli/review-protocol.mjs";

/**
 * Issue #271, option 2 — lets the model itself decide "start work now" and
 * hand Mullion a seed/summary + an optional suggested base ref. Blocks
 * (via MullionClient.promoteRequest) until a human resolves it — see that
 * method's own doc comment for why this is deliberately not fire-and-forget:
 * the whole point of this action is deterministic isolation, not a nudge
 * the model could race past by continuing to edit the main checkout while
 * a human is still deciding.
 */
const promoteToWorktree = {
  name: "promote_to_worktree",
  description:
    "Move the current session's work into a new, isolated git worktree. Blocks until a " +
    "human approves or declines the request. On approval, this session ends and a new one " +
    "starts in the worktree, seeded with `summary` as its starting context — for opencode, " +
    "the full conversation history is also carried over when possible, alongside the seed.",
  inputSchema: {
    type: "object",
    required: ["summary"],
    properties: {
      summary: {
        type: "string",
        description: "A seed/summary of the work so far, for the new session's starting context.",
      },
      suggestedBaseRef: {
        type: "string",
        description:
          "A base ref to suggest for the new worktree's branch (e.g. the current branch).",
      },
    },
  },
  async handler(args, client) {
    const summary = typeof args?.summary === "string" ? args.summary : "";
    const suggestedBaseRef =
      typeof args?.suggestedBaseRef === "string" ? args.suggestedBaseRef : undefined;
    const result = await client.promoteRequest(summary, suggestedBaseRef);
    if (result.decision === "accepted") {
      return (
        `Approved — work moved to a new worktree` +
        (result.worktreePath ? ` at ${result.worktreePath}` : "") +
        (result.newSessionId !== null ? ` (session ${result.newSessionId})` : "") +
        `. This session is ending; continue in the new one.`
      );
    }
    return `Declined${result.reason ? `: ${result.reason}` : ""}. Continue on the current checkout.`;
  },
};

// Returned as `instructions` from the server's initialize reply (server.mjs).
// MCP clients (Claude Code) fold it into the system prompt, so the model knows
// when to pick this server's browser over another browser integration. It lives
// here, beside the tool descriptions it must stay consistent with. Kept to a
// few sentences on purpose: it rides in context on every turn.
export const SERVER_INSTRUCTIONS =
  "Mullion's tools act on the Mullion session hosting you. For any browser task on this " +
  "project's own app (localhost, a dev server, a preview, verifying a UI change) use " +
  "`use_browser` rather than another browser integration: it launches on demand and the " +
  "human can watch it in the dashboard pane. Other browser tools (e.g. Claude in Chrome) are for " +
  "the human's own logged-in third-party sites. A `ref` is invalidated by the next " +
  "navigate/snapshot/find, so re-snapshot before reusing one.";

/**
 * The `instructions` for the initialize reply, or undefined when the host has
 * Mullion's browser turned off. The hook adapters write
 * MULLION_BROWSER_ENABLED=1 into this server's env only when
 * app.config.BROWSER_ENABLED is on (HookAdapterContext.browserEnabled); without
 * the gate a default install (feature off) would tell every agent to use a
 * browser that answers "Browser feature is disabled".
 */
export function serverInstructions(env = process.env) {
  return env.MULLION_BROWSER_ENABLED === "1" ? SERVER_INSTRUCTIONS : undefined;
}

const BROWSER_ROUTING_NOTE =
  "Drives this session's Mullion browser pane (launched on demand; the human can open it in the dashboard) — the default browser for the project's own app: localhost, dev servers, previews, UI checks. ";

const useBrowser = {
  name: "use_browser",
  description:
    BROWSER_ROUTING_NOTE +
    "Execute a browser automation action (navigate, click, fill, type, press, select, check, uncheck, hover, scroll, wait, dialog, get, upload, screenshot, snapshot, console, errors, find, download). " +
    "`upload` sets the `files` (paths on this machine, inside your worktree, cwd or $TMPDIR) of the file input at `ref`/`selector`, or of the file picker that element opens. `download` saves each file into the session's temp dir and returns its `savedPath` (pass save: false to skip). " +
    "Pass `frame` (a CSS selector for an iframe host element) to scope click/fill/select/check/uncheck/hover/get/wait/scroll/snapshot/find/eval (and press/type when also targeting a ref/selector) to that iframe's own document instead of the top-level page; not supported on navigate/screenshot/dialog/console/errors/download, or on nested iframes.",
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: [
          "navigate",
          "snapshot",
          "click",
          "fill",
          "eval",
          "screenshot",
          "press",
          "type",
          "select",
          "check",
          "uncheck",
          "wait",
          "dialog",
          "hover",
          "scroll",
          "get",
          "upload",
          "console",
          "errors",
          "find",
          "download",
        ],
        description: "The browser action to execute.",
      },
      url: { type: "string", description: "URL to navigate to (http/https only)." },
      wait_until: {
        type: "string",
        enum: ["load", "domcontentloaded", "networkidle", "commit"],
        description: "Wait condition for navigate.",
      },
      selector: { type: "string", description: "Playwright-style selector to target an element." },
      ref: {
        type: "string",
        description: "Short-lived data-mullion-ref attribute value to target an element.",
      },
      value: { type: "string", description: "Value to fill, type, press, or select option." },
      script: { type: "string", description: "JS script to evaluate in-page (eval action)." },
      x: { type: "number", description: "X coordinate (for scroll)." },
      y: { type: "number", description: "Y coordinate (for scroll)." },
      text: { type: "string", description: "Optional text/prompt value (for dialog action)." },
      by: {
        type: "string",
        enum: ["text", "role", "label", "placeholder", "testid"],
        description: "Locator strategy for find.",
      },
      name: {
        type: "string",
        description: "Optional accessible name filter for find role strategy.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 50,
        description: "Maximum matching elements to return for find.",
      },
      frame: {
        type: "string",
        description:
          "CSS selector for an iframe host element — scopes this action to that iframe's own document (not supported on navigate/screenshot/dialog/console/errors/download; nested iframes are not supported).",
      },
      timeout_ms: {
        type: "number",
        description:
          "download action only: how long to wait for a download to arrive, if none has already. Default 30000, clamped to a max of 120000.",
      },
      contents: {
        type: "boolean",
        description:
          "download action only: include the file's contents as base64 in the response (subject to max_bytes). Default false.",
      },
      max_bytes: {
        type: "number",
        description:
          "download action only: max file size (bytes) to include as `contents`. Default AND hard cap 1048576 (1 MiB) — larger values are clamped down to it, never allowed to exceed it.",
      },
      clear: {
        type: "boolean",
        description:
          "download action only: remove the entries returned in this response from the server's buffered downloads list afterward.",
      },
      save: {
        type: "boolean",
        description:
          "download action only: copy each returned file into this session's temp dir (`$TMPDIR/mullion-downloads/`) and return it as `savedPath`, which survives the browser's own 50-entry download buffer. Default true here.",
      },
      files: {
        type: "array",
        items: { type: "string" },
        maxItems: UPLOAD_MAX_FILES,
        description: `upload action only: paths of the files to put into the file input (at most ${UPLOAD_MAX_FILES}, each a regular file up to 100 MiB). Each must be inside your worktree, the session's working directory or its $TMPDIR — copy a file there first; anything else is refused. Relative paths resolve against your current directory.`,
      },
    },
  },
  async handler(args, client) {
    let payload = args;
    if (args?.action === "download" && args.save === undefined) payload = { ...args, save: true };
    if (args?.action === "upload" && Array.isArray(args.files)) {
      // This server runs in the agent's own directory; the browser's host
      // resolves a relative path against the session's launch cwd instead.
      payload = {
        ...args,
        files: args.files.map((f) => (typeof f === "string" ? path.resolve(f) : f)),
      };
    }
    let result = await client.browserAction(payload);
    // `save` defaulted on here, so a download that worked without it must not
    // start failing because of it (an exited session, a stale binding): retry
    // plain and say why nothing was saved.
    if (payload !== args && args.action === "download" && result?.error) {
      const saveError = result.error;
      result = await client.browserAction({ ...args, save: false });
      if (result && !result.error) result = { ...result, saveSkipped: saveError };
    }
    return browserToolResult(args, result);
  },
};

const browserAction = {
  ...useBrowser,
  name: "browser_action",
  description: `Alias of use_browser. ${useBrowser.description}`,
};

// #134 part 2 — session/project/preview/dock management, over the control
// socket (MullionClient.controlRequest, client.mjs) rather than the hook
// socket use_browser/promote_to_worktree speak. See client.mjs's own header
// comment for the scope caveat (list_sessions, like list_tasks/get_task, is
// also session-reachable as a read-only, opt-in-respecting view): start_dock_session,
// stop_dock_session, list_projects, create_preview, delete_preview and
// list_previews call full-scope-only control-socket ops, so they return a
// clear "not permitted for this connection's scope" error (not a crash) when
// this MCP server is the one auto-injected into a normal Claude Code session
// — MULLION_AUTH_TOKEN is deliberately never written into that per-session
// config (that would leak the operator's own credential onto disk for any
// agent to read). They work when `mullion mcp` is run directly with
// MULLION_AUTH_TOKEN set. get_scrollback (defaults to the caller's own
// session), list_actions (defaults to the caller's own project) and
// request_review / review_status / stop_review (always the caller's own
// session's PR and runs) are reachable at session scope too.

const listSessions = {
  name: "list_sessions",
  description:
    "List Mullion sessions, optionally filtered by project or kind. Read-only. From inside a " +
    "session it shows your own project's sessions, plus another project's only when your " +
    "project is a coordinator ('This project coordinates') that reaches it and that project " +
    "accepts it; other projects are simply absent. `command` and `env` are omitted there.",
  inputSchema: {
    type: "object",
    properties: {
      projectId: { type: "string", description: "Filter to sessions of this project." },
      kind: {
        type: "string",
        enum: ["terminal", "dock"],
        description: "Filter to sessions of this kind.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.listSessions({ projectId: args?.projectId, kind: args?.kind });
    return JSON.stringify(result);
  },
};

const spawnChildSession = {
  name: "spawn_child_session",
  description:
    "Spawn a real child session (its own terminal, own PTY) of the calling session, in the " +
    "same project by default — or in another project with 'project', when the calling " +
    "session's project is a coordinator (list_spawn_targets). Unlike " +
    "start_dock_session/stop_dock_session, this works from inside a " +
    "normal agent session (session scope) — it does not require full scope. A hard cap on " +
    "live children per parent applies (settings.sessions.maxChildSessionsPerParent).",
  inputSchema: {
    type: "object",
    required: ["command"],
    properties: {
      command: {
        type: "string",
        description:
          "Shell command line to run, e.g. 'claude', 'bash'. Do NOT bake prompt text into " +
          "this string — use 'initialPrompt' below instead. Some agent CLIs (opencode in " +
          "particular) take a bare positional as a start directory, not a prompt, and will " +
          "fail to launch if you append prompt text here.",
      },
      name: { type: "string", description: "Optional cosmetic label for the new session." },
      project: {
        type: "string",
        description:
          "Spawn the child in this OTHER project (a project id, or an exact project name) " +
          "instead of the calling session's own. Refused (403) unless the calling session's " +
          "project is a coordinator ('This project coordinates' in Edit project). A project it " +
          "may not use (unknown, outside its target list, or refusing coordinators) is the same " +
          "403; a name shared by several usable projects is a 409 (pass the id). " +
          "'cwd', 'isolate', 'host' and 'platform' then refer to THAT project (its directory, " +
          "its checkouts on other hosts). The child is still your child: children, wait, " +
          "prompt and kill work on it as for any other.",
      },
      cwd: {
        type: "string",
        description:
          "Optional working directory override. Must resolve inside the project's own " +
          "directory, OR be another directory git already lists as a worktree of the " +
          "project's own repo (e.g. a sibling '.mullion-worktrees/<name>' checkout) — " +
          "local projects only. Anything else is rejected. Cannot be combined with " +
          "'isolate'.",
      },
      host: {
        type: "string",
        description:
          "Run the child on this host (a host id) instead of wherever placement would put " +
          "it. The project must have a checkout on that host (its 'hostCwds' map) and the " +
          "host must be online and not drained, otherwise the spawn is refused (409) — it " +
          "never silently falls back to another host. Mutually exclusive with 'platform'.",
      },
      platform: {
        type: "string",
        enum: [
          "darwin",
          "linux",
          "win32",
          "freebsd",
          "openbsd",
          "netbsd",
          "sunos",
          "aix",
          "android",
          "haiku",
          "cygwin",
        ],
        description:
          "Run the child on any eligible host of this platform ('darwin', 'linux' or " +
          "'win32') — e.g. 'darwin' for Xcode/iOS work. Same rules as 'host': refused (409) " +
          "when no eligible host of that platform has the project. Mutually exclusive with " +
          "'host'.",
      },
      isolate: {
        type: "boolean",
        description:
          "Give the child its own fresh git worktree (a new 'mullion/child-…' branch off the " +
          "default base ref), cut on the host the child runs on. Use it with 'host'/'platform' " +
          "so the remote child works on its own branch and pushes it. Cannot be combined " +
          "with 'cwd'.",
      },
      initialPrompt: {
        type: "string",
        description:
          "Optional first-turn prompt to submit to the child once it launches, delivered via " +
          "the agent CLI's own flag (e.g. opencode's '--prompt', Claude Code/Codex's " +
          "'-- <prompt>', agy's '-i='). Only takes effect when 'command' matches a known " +
          "agent CLI — the result's 'initialPromptApplied' field tells you whether it was " +
          "actually delivered; a plain shell command (e.g. 'bash') still launches, just " +
          "without the prompt.",
      },
      kind: {
        type: "string",
        enum: ["terminal", "dock"],
        description:
          "Defaults to 'terminal'. Only takes effect for a full-scope caller — silently " +
          "ignored from inside a normal agent session (session scope).",
      },
      skipPermissions: {
        type: "boolean",
        description:
          "Append the agent's skip-permissions flag. From inside a normal agent session " +
          "(session scope) this can only ever NARROW: a child is never more permissive " +
          "than the session that spawned it. Leave it out and the child inherits your " +
          "posture exactly; pass true and the child gets it only if your own session " +
          "already runs with permissions skipped; pass false and the child is narrowed " +
          "to prompts-on.",
      },
      parentSessionId: {
        type: "string",
        description:
          "The session to spawn a child of. Defaults to the calling session — normally " +
          "leave this unset. A session-scoped caller may only name its own session id here " +
          "(anything else is rejected); a full-scope caller may name any session.",
      },
      model: {
        type: "string",
        description:
          "Optional model override for the child session: opencode's provider/model, or " +
          "the bare --model value for a Claude Code, Codex, or agy command. When omitted " +
          "and parentSessionId is set, inherits the parent session's model (opencode only). " +
          "Ignored for any other command. An invalid value is rejected.",
      },
      smallModel: {
        type: "string",
        description:
          "Optional small_model override for the child session. opencode: a provider/model " +
          "string; when omitted and parentSessionId is set, inherits the parent session's " +
          "smallModel. Claude Code: a FULL model id (e.g. claude-haiku-5-5) — an alias such " +
          "as haiku, sonnet or opus is rejected with a 400, because it becomes " +
          "ANTHROPIC_DEFAULT_HAIKU_MODEL, which the haiku alias itself resolves to. " +
          "Ignored for any other command.",
      },
      open: {
        type: "string",
        enum: ["right", "below"],
        description:
          "Ask the dashboard to open the child's terminal panel next to yours ('right' of, " +
          "or 'below', your panel) so the human sees it without hunting. Only a hint: it " +
          "takes effect when the human has your panel open in their current workspace, and " +
          "is dropped otherwise (about a minute after the spawn).",
      },
    },
  },
  async handler(args, client) {
    if (args?.open !== undefined && args.open !== "right" && args.open !== "below") {
      throw new Error("open must be 'right' or 'below'");
    }
    const result = await client.spawnChildSession({
      command: args?.command,
      name: args?.name,
      project: args?.project,
      cwd: args?.cwd,
      host: args?.host,
      platform: args?.platform,
      isolate: args?.isolate,
      kind: args?.kind,
      initialPrompt: args?.initialPrompt,
      skipPermissions: args?.skipPermissions,
      parentSessionId: args?.parentSessionId,
      model: args?.model,
      smallModel: args?.smallModel,
      open: args?.open,
    });
    return JSON.stringify(result);
  },
};

// Issue #2110 — the discovery half of a cross-project spawn: a coordinator
// cannot call list_projects (full scope only), so this returns just the
// projects it may name in spawn_child_session's 'project'.
const listSpawnTargets = {
  name: "list_spawn_targets",
  description:
    "List the other projects this session may spawn a child in (id, name, host). Only " +
    "available when the calling session's project is a coordinator ('This project " +
    "coordinates' in Edit project) — otherwise it is refused (403). Pass an id or name " +
    "from here as spawn_child_session's 'project'.",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: {
        type: "string",
        description:
          "Session whose project's targets to list. Defaults to the calling session — " +
          "normally leave this unset.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.listSpawnTargets(args?.sessionId);
    return JSON.stringify(result);
  },
};

const listChildSessions = {
  name: "list_child_sessions",
  description:
    "List the child sessions the calling session spawned (live and exited) with their derived " +
    "status (e.g. working, finished, awaiting_permission, exited). Works from inside a normal " +
    "agent session (session scope). Use it after spawn_child_session to see what each child is " +
    "doing; read a child's output with get_scrollback.",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: {
        type: "string",
        description:
          "The parent session whose children to list. Defaults to the calling session; naming " +
          "another session's id requires full scope (MULLION_AUTH_TOKEN).",
      },
    },
  },
  async handler(args, client) {
    const result = await client.listChildSessions(args?.sessionId);
    return JSON.stringify(result);
  },
};

/** The wait default for a CLI that blocks on a tool call: short enough to
 * fit an MCP tool-call budget, so the agent calls again on timedOut. */
export const WAIT_DEFAULT_SECONDS = 50;
/** The wait default where the client backgrounds a long call (Claude Code:
 * a main-conversation call still running after two minutes becomes a
 * background task and the agent is told when it settles), so one long wait
 * replaces a poll loop. */
export const LONG_WAIT_DEFAULT_SECONDS = 900;

/** Whether `host` (request-context.mjs's resolveHost) moves a long-running
 * tool call to the background instead of blocking the agent on it. */
export function backgroundsLongCalls(host) {
  return host === "claude-code";
}

/** The wait-default sentence a wait tool's description carries for `host`.
 * When this process's env carries a client per-call cap (MCP_TOOL_TIMEOUT,
 * see toolTimeoutCapMs) the stated default and max are the capped ones, so
 * the agent plans with what it will actually get. `again` is what to do on
 * a timeout (prompt_session continues with wait_for_session). */
export function waitDefaultNote(host, { again = "call it again", env = process.env } = {}) {
  const cap = toolTimeoutCapMs(env);
  const capSeconds = cap === undefined ? undefined : Math.floor(cap / 1000);
  const limit = (seconds) => (capSeconds === undefined ? seconds : Math.min(seconds, capSeconds));
  const max = limit(WAIT_MAX_TIMEOUT_MS / 1000);
  const capNote =
    capSeconds !== undefined && capSeconds < WAIT_MAX_TIMEOUT_MS / 1000
      ? ` Your client limits a single tool call (MCP_TOOL_TIMEOUT), so no wait here runs past ${capSeconds}s.`
      : "";
  return backgroundsLongCalls(host)
    ? `The default timeout is ${limit(LONG_WAIT_DEFAULT_SECONDS)}s (max ${max}): prefer one long ` +
        "call to repeated short ones — in the main conversation a call still running after two " +
        "minutes moves to the background and you are told when it settles, so keep working " +
        `meanwhile. On timedOut:true ${again}.${capNote}`
    : `The default timeout is ${limit(WAIT_DEFAULT_SECONDS)}s so it fits an MCP tool-call budget: ` +
        `on timedOut:true ${again === "call it again" ? "just call it again" : again}.${capNote}`;
}

/** A tool's description as `tools/list` shows it to `host`: a tool whose
 * wording depends on the client defines `descriptionFor(host)`; `description`
 * stays the host-less form. */
export function toolDescription(tool, host) {
  return typeof tool.descriptionFor === "function" ? tool.descriptionFor(host) : tool.description;
}

/** A client-side cap on any single tool call (Claude Code's MCP_TOOL_TIMEOUT,
 * in ms), when this server's environment carries one: a wait longer than it
 * would be killed by the client instead of returning timedOut. Best effort —
 * the adapters write a fixed env map for this server, so it only appears if
 * the client's stdio transport passes its own environment down (an MCP SDK
 * client's default env allowlist would not). Absent, no cap applies. */
function toolTimeoutCapMs(env) {
  const raw = Number(env?.MCP_TOOL_TIMEOUT);
  if (!Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.max(1000, raw - 5000);
}

/**
 * Shared by the wait tools and prompt_session: `timeoutSeconds` -> `timeoutMs`
 * (clamped to the server's 1 h max, since a larger value would overflow the
 * socket client's 32-bit setTimeout, and below the client's own per-call cap
 * when it has one), and `until` passed through. The default depends on the
 * client (`ctx.host`, see waitDefaultNote). A non-positive timeout is rejected
 * locally — it would otherwise reach the server's 400 or, with the socket
 * slack, fire the client timer first and surface as a misleading "timed out
 * waiting for a reply".
 */
export function normalizeWaitArgs(args, ctx, env = process.env) {
  const fallback = backgroundsLongCalls(ctx?.host)
    ? LONG_WAIT_DEFAULT_SECONDS
    : WAIT_DEFAULT_SECONDS;
  const seconds = typeof args?.timeoutSeconds === "number" ? args.timeoutSeconds : fallback;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error("timeoutSeconds must be a positive number");
  }
  let timeoutMs = Math.min(Math.round(seconds * 1000), WAIT_MAX_TIMEOUT_MS);
  const cap = toolTimeoutCapMs(env);
  if (cap !== undefined) timeoutMs = Math.min(timeoutMs, cap);
  return { until: args?.until, timeoutMs };
}

const WAIT_TIMEOUT_PROP = {
  type: "number",
  description: "Max seconds to wait (max 3600; the default is in the tool description).",
};

function waitForSessionDescription(host) {
  return (
    "Block (server-side) until a child session you spawned needs attention — finished its turn, " +
    "is waiting on a permission/plan/question, hit an error, or exited — or until the timeout. " +
    "Returns {status, severity, detail, timedOut, eventSeq}. Prefer this to polling " +
    `list_child_sessions. ${waitDefaultNote(host)} Pass the previous result's eventSeq as afterSeq ` +
    "to ignore a status you've already seen. Session scope may only wait on its own children."
  );
}

const waitForSession = {
  name: "wait_for_session",
  description: waitForSessionDescription(undefined),
  descriptionFor: waitForSessionDescription,
  inputSchema: {
    type: "object",
    required: ["sessionId"],
    properties: {
      sessionId: { type: "string", description: "The child session id to wait on." },
      until: {
        type: "array",
        items: { type: "string" },
        description:
          "Statuses (e.g. 'finished', 'awaiting_permission', 'exited') and/or severities " +
          "('done','blocked','waiting','failed','gone','busy','dormant') to stop at. Default: " +
          "done, blocked, waiting, failed, gone.",
      },
      timeoutSeconds: WAIT_TIMEOUT_PROP,
      afterSeq: {
        type: "number",
        description: "Only match once the session has emitted an event newer than this seq.",
      },
    },
  },
  async handler(args, client, ctx) {
    if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    const { until, timeoutMs } = normalizeWaitArgs(args, ctx);
    // Same local check as the CLI's --after-seq (saves a round trip and the
    // server's raw 400).
    if (
      args.afterSeq !== undefined &&
      (typeof args.afterSeq !== "number" || !Number.isInteger(args.afterSeq) || args.afterSeq < 0)
    ) {
      throw new Error("afterSeq must be a non-negative integer");
    }
    const result = await client.waitForSession({
      sessionId: args.sessionId,
      until,
      timeoutMs,
      afterSeq: args.afterSeq,
      signal: ctx?.signal,
    });
    return JSON.stringify(result);
  },
};

function waitForOutputDescription(host) {
  return (
    "Block (server-side) until a child session you spawned prints some text, or the timeout. " +
    "Returns {matched, text, line, outputOffset} on a match, {matched:false, timedOut:true} or " +
    "{matched:false, gone:true} (the child exited). `match` is a literal substring unless " +
    "regex:true (then no backreferences/lookarounds or nested quantifiers; max 256 chars). It " +
    "matches the RENDERED view of the output (the last 64 KiB of raw output replayed through a terminal emulator, so a TUI's in-place repaints resolve to what a person would read; text/line are that rendered text, last 16 KiB window). To catch output a prompt_session just " +
    "provoked, pass that call's outputOffset as afterOffset (taken after the prompt was typed and " +
    "submitted, so the typed echo is excluded; with submit:false the echo is still inside the window) — otherwise only output from now on counts. A TUI " +
    "may redraw the submitted prompt into its transcript: also pass that reply's afterSeq, and for a CLI that emits hook events " +
    "(Claude Code) the window then starts once the child began answering, so a marker the prompt contains no longer matches the echo. " +
    "Without afterSeq, or for a CLI with no hook events (or before its first one arrived), do not use a marker the prompt " +
    "itself contains (ask for e.g. 'print the word DONE reversed', then match the reversed form). " +
    `${waitDefaultNote(host)} Session scope may only wait on its own children.`
  );
}

const waitForOutput = {
  name: "wait_for_output",
  description: waitForOutputDescription(undefined),
  descriptionFor: waitForOutputDescription,
  inputSchema: {
    type: "object",
    required: ["sessionId", "match"],
    properties: {
      sessionId: { type: "string", description: "The child session id to watch." },
      match: { type: "string", description: "Text to wait for (max 256 chars)." },
      regex: { type: "boolean", description: "Treat `match` as a regular expression." },
      afterOffset: {
        type: "number",
        description: "A previous prompt_session/wait_for_output outputOffset to start from.",
      },
      afterSeq: {
        type: "number",
        description:
          "The prompt_session reply's afterSeq: with it, the match window starts where the child began answering (its first turn_start/progress hook), so a marker the prompt itself contains does not match its redrawn echo.",
      },
      timeoutSeconds: WAIT_TIMEOUT_PROP,
    },
  },
  async handler(args, client, ctx) {
    if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    if (typeof args.match !== "string" || args.match.length === 0) {
      throw new Error("match is required");
    }
    if (args.regex !== undefined && typeof args.regex !== "boolean") {
      throw new Error("regex must be a boolean");
    }
    if (
      args.afterOffset !== undefined &&
      (typeof args.afterOffset !== "number" ||
        !Number.isInteger(args.afterOffset) ||
        args.afterOffset < 0)
    ) {
      throw new Error("afterOffset must be a non-negative integer");
    }
    if (
      args.afterSeq !== undefined &&
      (typeof args.afterSeq !== "number" || !Number.isInteger(args.afterSeq) || args.afterSeq < 0)
    ) {
      throw new Error("afterSeq must be a non-negative integer");
    }
    const { timeoutMs } = normalizeWaitArgs(args, ctx);
    const result = await client.waitForOutput({
      sessionId: args.sessionId,
      match: args.match,
      regex: args.regex,
      timeoutMs,
      afterOffset: args.afterOffset,
      afterSeq: args.afterSeq,
      signal: ctx?.signal,
    });
    return JSON.stringify(result);
  },
};

function promptSessionDescription(host) {
  return (
    "Type a prompt into a child session you spawned (Claude Code, Codex or opencode) and submit " +
    "it as a new turn — the way to give a worker a follow-up after spawn_child_session. With " +
    "wait:true it then blocks server-side until the child's turn ends (finished, or it needs a " +
    "permission/plan/question answer, errored, or exited) and returns the wait result alongside " +
    "{delivered, submitted, outputOffset, afterSeq} (pass outputOffset and afterSeq to wait_for_output as afterOffset/afterSeq). " +
    `For the wait: ${waitDefaultNote(host, { again: "call wait_for_session to keep waiting" })} ` +
    "Refused with 409 `agent_blocked` while the child is waiting on a dialog (typing would " +
    "answer it — resolve that first), 409 `agent_busy` if you pass wait:true while the child is " +
    "mid-turn (prompt without wait to queue the message, or wait_for_session first), and 501 for " +
    "a shell or unsupported agent. Session scope " +
    "may only prompt its own children. Text is limited to 32 KB; control characters are dropped."
  );
}

const promptSession = {
  name: "prompt_session",
  description: promptSessionDescription(undefined),
  descriptionFor: promptSessionDescription,
  inputSchema: {
    type: "object",
    required: ["sessionId", "text"],
    properties: {
      sessionId: { type: "string", description: "The child session id to prompt." },
      text: { type: "string", description: "The prompt to submit (max 32 KB)." },
      submit: {
        type: "boolean",
        description: "Press Enter after typing (default true). false only pastes the text.",
      },
      wait: {
        type: "boolean",
        description: "Block until the child's turn ends (default false). Requires submit.",
      },
      until: {
        type: "array",
        items: { type: "string" },
        description: "With wait: statuses/severities to stop at (see wait_for_session).",
      },
      timeoutSeconds: {
        type: "number",
        description: "With wait: max seconds to wait (max 3600; default as for wait_for_session).",
      },
    },
  },
  async handler(args, client, ctx) {
    if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    if (typeof args.text !== "string" || args.text.trim().length === 0) {
      throw new Error("text is required");
    }
    if (args.submit !== undefined && typeof args.submit !== "boolean") {
      throw new Error("submit must be a boolean");
    }
    if (args.wait !== undefined && typeof args.wait !== "boolean") {
      throw new Error("wait must be a boolean");
    }
    if (args.wait === true && args.submit === false) {
      throw new Error("wait cannot be combined with submit:false");
    }
    const result = await client.promptSession({
      sessionId: args.sessionId,
      text: args.text,
      submit: args.submit,
      wait: args.wait === true ? normalizeWaitArgs(args, ctx) : undefined,
      signal: ctx?.signal,
    });
    return JSON.stringify(result);
  },
};

const messageSession = {
  name: "message_session",
  description:
    "Send a note to an already RUNNING top-level session in ANOTHER project (not your own " +
    "child: use prompt_session for those). Allowed only when your project is a coordinator " +
    "that can reach that project AND that project accepts messages from yours (both are " +
    "operator settings in Edit project; accepting messages is off by default); anything else " +
    "is one 403 with no hint which. The text is queued, not typed: it is delivered, prefixed " +
    '"Message from session <id> (project ...)", once the target is idle and not on a dialog, or ' +
    "it expires (ttlSeconds, default 600, max 3600). Returns { messageId, status: queued } at " +
    "once; with wait:true holds until it is delivered, refused or expired. Poll " +
    "get_message_status for the outcome. Limits: 8 KB, 10 messages per minute, 8 waiting per " +
    "target. It cannot change the target's permissions.",
  inputSchema: {
    type: "object",
    required: ["sessionId", "text"],
    properties: {
      sessionId: {
        type: "string",
        description: "The target session id (top-level, other project).",
      },
      text: { type: "string", description: "The note (max 8 KB)." },
      ttlSeconds: {
        type: "integer",
        minimum: 1,
        maximum: 3600,
        description: "How long to keep trying (default 600).",
      },
      wait: { type: "boolean", description: "Block until delivered, refused or expired." },
    },
  },
  async handler(args, client) {
    if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    if (typeof args.text !== "string" || args.text.trim().length === 0) {
      throw new Error("text is required");
    }
    return JSON.stringify(await client.messageSession(args));
  },
};

const getMessageStatus = {
  name: "get_message_status",
  description:
    "The delivery status of a message you sent with message_session: queued, delivered, " +
    "expired or refused (with the reason). Only the sender can ask; a message the primary " +
    "has forgotten (after a restart, or an hour after it finished) is a 404.",
  inputSchema: {
    type: "object",
    required: ["messageId"],
    properties: { messageId: { type: "string", description: "The id message_session returned." } },
  },
  async handler(args, client) {
    if (typeof args?.messageId !== "string" || args.messageId.length === 0) {
      throw new Error("messageId is required");
    }
    return JSON.stringify(await client.messageStatus(args.messageId));
  },
};

const killChildSession = {
  name: "kill_child_session",
  description:
    "Kill a child session the calling session spawned. Session scope may only name its own " +
    "children — naming itself, a sibling or an unrelated session is rejected with 403.",
  inputSchema: {
    type: "object",
    required: ["sessionId"],
    properties: {
      sessionId: { type: "string", description: "The child session id to kill." },
    },
  },
  async handler(args, client) {
    if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    await client.killChildSession(args.sessionId);
    return JSON.stringify({ killed: args.sessionId });
  },
};

const getScrollback = {
  name: "get_scrollback",
  description:
    'Get a session\'s terminal output as readable text. By default (mode "rendered") the ' +
    "terminal stream is replayed through a terminal emulator, so a full-screen agent CLI " +
    "(Claude Code, Codex, opencode...) comes back as what was on screen — scrolled-off lines, " +
    "then the visible screen — instead of cursor-movement escapes and spinner frames. Pass " +
    'mode "raw" for the undecoded byte stream (escape sequences included). Omit sessionId to ' +
    "get the calling session's own scrollback; a child session the caller spawned (see " +
    "list_child_sessions) can be named too, from inside a normal agent session. Any other " +
    "session's id requires full scope (MULLION_AUTH_TOKEN). Caveat: a full-screen agent CLI " +
    "that runs on the alternate screen keeps no history there, so you get its last screen " +
    "(plus what the shell printed before it started), and raw mode shows partial repaints as " +
    "dropped or merged characters. To read what an agent CLI did or said, including tool " +
    "results, use get_session_transcript; keep get_scrollback for plain shells and for what " +
    "is on screen now.",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: {
        type: "string",
        description: "The session id to read. Defaults to the calling session.",
      },
      mode: {
        type: "string",
        enum: ["rendered", "raw"],
        description: "rendered (default): the screen as plain text. raw: the byte stream.",
      },
    },
  },
  async handler(args, client) {
    if (args?.mode !== undefined && args.mode !== "rendered" && args.mode !== "raw") {
      throw new Error('mode must be "rendered" or "raw"');
    }
    if (args?.mode === "raw") {
      // sessions.scrollback's raw result is `{ b64 }` (control-socket.ts) —
      // decode it here, the same Buffer.from(result.b64, "base64") step
      // `mullion session logs` (src/cli/core.mjs) does.
      const result = await client.getScrollback(args?.sessionId);
      const b64 = typeof result?.b64 === "string" ? result.b64 : "";
      return Buffer.from(b64, "base64").toString("utf8");
    }
    const result = await client.getScrollback(args?.sessionId, "rendered");
    return typeof result?.text === "string" ? result.text : "";
  },
};

const getSessionTranscript = {
  name: "get_session_transcript",
  description:
    "Read what a session said, as plain text: the ordered conversation (user turns, assistant " +
    "replies, and a one-line summary per tool call and result) from the agent CLI's own " +
    "transcript. Use this instead of get_scrollback to read a child's reply: the terminal " +
    "stream of a full-screen agent CLI is spinner repaints. Pass afterSeq (the previous " +
    "page's nextSeq) to read only what came after, e.g. after prompt_session + wait_for_session. " +
    "Returns { entries: [{ seq, role: user|assistant|tool, text, ts }], nextSeq, more }; when " +
    "more is true, call again with afterSeq = nextSeq. Omit sessionId for the calling session; " +
    "a child the caller spawned can be named. Claude Code and Codex sessions only; other CLIs " +
    "answer not-supported.",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: {
        type: "string",
        description: "The session id to read. Defaults to the calling session.",
      },
      afterSeq: {
        type: "integer",
        minimum: 0,
        description: "Return only entries after this cursor (a previous page's nextSeq).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 500,
        description: "Most entries to return (default 50).",
      },
      tools: {
        type: "boolean",
        description: "Include tool calls and results in full instead of a one-line summary.",
      },
    },
  },
  async handler(args, client) {
    const query = {};
    if (args?.afterSeq !== undefined) query.afterSeq = args.afterSeq;
    if (args?.limit !== undefined) query.limit = args.limit;
    if (args?.tools === true) query.tools = true;
    return JSON.stringify(await client.getSessionTranscript(args?.sessionId, query));
  },
};

const pushTaskBranch = {
  name: "push_task_branch",
  description:
    "Push this Task Master task's branch through Mullion. Use it instead of `git push` when " +
    "your prompt tells you to push (an auto-rebase, a CI fix): Mullion pushes with its own bot " +
    "identity and holds a change to .github/workflows/ until the operator approves it, and a " +
    "plain `git push` from this session is refused. Only the task's worker session can call it, " +
    "and only once the task has a pull request. Commit first (a dirty worktree is refused). " +
    "Returns the PR url on success. A failure carries the reason and what to do: if the remote " +
    "moved (stale lease / non-fast-forward), fetch, rebase again, re-run the gate and call it " +
    "again; if it needs workflow approval or the credentials are refused, only the operator can " +
    "fix that, so end your turn instead of trying another way to push.",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    return JSON.stringify(await client.pushTaskBranch());
  },
};

const requestReview = {
  name: "request_review",
  description:
    "Ask the Mullion server to request an automated Hermes review of this session's pull " +
    "request. Reachable from inside a normal agent session (session scope). The review is " +
    "dispatched asynchronously and posts to the PR as the review bot within a few minutes; " +
    "the result carries a runId. " +
    REVIEW_PROTOCOL_NOTE +
    " Omit pr_number to use the open PR for the branch of the session's launch directory " +
    "(an agent that works in another worktree, e.g. .wt/<branch>, must pass pr_number or " +
    "branch — the tool cannot see where the agent cd'ed to). " +
    REVIEW_REPO_NOTE +
    " Fails with a clear " +
    "message if the relay isn't configured in Mullion's Settings → Integrations or no PR " +
    "exists yet. A commit that has ALREADY been reviewed is refused (409): there is nothing " +
    "new to review, so push a new commit to ask for another round, or dismiss that review " +
    "first. A session working an ACTIVE Task Master task is refused (409) for that task's own " +
    "PR: Task Master runs the task's review. Use this for a re-review after pushing fixes to a " +
    "changes-requested review; a newly opened PR is reviewed automatically. A PR the review bot " +
    "already APPROVED is refused (409) too — apply its suggestions and push; see `force`. The result may carry a `marker` object: `written: false` means the in-flight " +
    "marker (a check run the repository's own review workflow reads) could not be written, with " +
    "the reason — the review still runs, but that workflow may not see it.",
  inputSchema: {
    type: "object",
    properties: {
      pr_number: {
        type: "integer",
        minimum: 1,
        description: "PR number to review. Defaults to the open PR for the current branch.",
      },
      repo: {
        type: "string",
        pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$",
        description:
          "owner/name of the repository the PR is in, when it is not the session's project's repository.",
      },
      branch: {
        type: "string",
        description:
          "With repo and no pr_number: the branch in that repository to find the open PR for.",
      },
      force: {
        type: "boolean",
        description: REVIEW_FORCE_NOTE,
      },
    },
  },
  async handler(args, client) {
    const result = await client.requestReview(args?.pr_number, {
      repo: args?.repo,
      branch: args?.branch,
      force: args?.force,
    });
    return JSON.stringify(result);
  },
};

const reviewStatus = {
  name: "review_status",
  description:
    "Check a review requested with request_review: returns the run's Hermes status " +
    "(queued, running, stopping, completed, failed, cancelled, interrupted, unknown, not_found), the review " +
    "bot's reply or error, and whether the bot's review actually landed on the PR — including the " +
    "review's own text and a link to it. Call it ONCE, about ten minutes after requesting: a " +
    "review takes 10-30 minutes, and this is not a poll loop — a second request_review while " +
    "one is in flight is refused, and asking again anyway is what used to queue a second " +
    "review behind the first. " +
    "Omit pr_number to use the open PR for the session's current branch; pass the same repo you requested with when the PR is not in the session's project's repository. " +
    REVIEW_STATUS_NOTE,
  inputSchema: {
    type: "object",
    properties: {
      pr_number: {
        type: "integer",
        minimum: 1,
        description: "PR number. Defaults to the open PR for the current branch.",
      },
      repo: {
        type: "string",
        pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$",
        description:
          "owner/name of the repository the PR is in, when it is not the session's project's repository.",
      },
      branch: {
        type: "string",
        description:
          "With repo and no pr_number: the branch in that repository to find the open PR for.",
      },
    },
  },
  async handler(args, client) {
    return JSON.stringify(
      await client.reviewStatus(args?.pr_number, { repo: args?.repo, branch: args?.branch }),
    );
  },
};

const stopReview = {
  name: "stop_review",
  description:
    "Stop a review run that this session started with request_review (pass its runId). " +
    "Runs started by other sessions are refused. Stopping is rarely needed — use it only for " +
    "a review that is stuck or was requested by mistake. Also stops a triage run this session " +
    "started with request_triage.",
  inputSchema: {
    type: "object",
    properties: {
      run_id: { type: "string", description: "The runId returned by request_review." },
    },
    required: ["run_id"],
  },
  async handler(args, client) {
    return JSON.stringify(await client.stopReview(args?.run_id));
  },
};

const requestTriage = {
  name: "request_triage",
  description:
    "Ask the Mullion server to relay an automated Hermes triage of an issue in this " +
    "session's repository. Reachable from inside a normal agent session (session scope). The " +
    "triage is dispatched asynchronously and posts its findings as a comment on the issue — " +
    "wait for it rather than requesting again (the result carries a runId; use triage_status " +
    "only to troubleshoot a triage that never shows up). One triage per issue at a time: a " +
    "request while one is running is refused with the run id of the triage that is already " +
    "working — that refusal is the answer, not an error to retry: wait for it, or stop it with " +
    "stop_review (it stops a triage run too). A repeat request for the same issue is also " +
    "refused for a cooldown period. " +
    "Fails with a clear message if the relay isn't configured in Mullion's Settings → " +
    "Integrations or the issue does not exist. The result may carry a warning when the issue " +
    "is closed — the request still goes through.",
  inputSchema: {
    type: "object",
    properties: {
      issue_number: {
        type: "integer",
        minimum: 1,
        description: "The issue number to triage, in this session's repository.",
      },
      repo: {
        type: "string",
        pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$",
        description:
          "owner/name of the repository the issue is in, when it is not the session's project's repository (it must be registered as a Mullion project).",
      },
    },
    required: ["issue_number"],
  },
  async handler(args, client) {
    return JSON.stringify(await client.requestTriage(args?.issue_number, { repo: args?.repo }));
  },
};

const triageStatus = {
  name: "triage_status",
  description:
    "Troubleshoot a triage requested with request_triage: returns the run's Hermes status " +
    "(queued, running, stopping, completed, failed, cancelled, interrupted, unknown, " +
    "not_found), the triage bot's reply or error, and whether its comment actually landed on " +
    "the issue — including the comment's text and a link to it. Use it when a requested triage " +
    "has not appeared after several minutes — not to poll in a loop. not_found means this " +
    "Mullion has no run for the issue (never requested here, or the server restarted).",
  inputSchema: {
    type: "object",
    properties: {
      issue_number: {
        type: "integer",
        minimum: 1,
        description: "The issue number the triage was requested for.",
      },
      repo: {
        type: "string",
        pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$",
        description:
          "owner/name of the repository the issue is in, when it is not the session's project's repository (it must be registered as a Mullion project).",
      },
    },
    required: ["issue_number"],
  },
  async handler(args, client) {
    return JSON.stringify(await client.triageStatus(args?.issue_number, { repo: args?.repo }));
  },
};

const listProjects = {
  name: "list_projects",
  description:
    "List registered Mullion projects. Requires full scope (MULLION_AUTH_TOKEN) — 403s from " +
    "inside a normal agent session when authentication is enabled (unrestricted if it's " +
    "disabled entirely).",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    const result = await client.listProjects();
    return JSON.stringify(result);
  },
};

const listActions = {
  name: "list_actions",
  description:
    "List a project's launcher actions and dock controls. Omit projectId to use the calling " +
    "session's own project (works from inside a normal agent session).",
  inputSchema: {
    type: "object",
    properties: {
      projectId: {
        type: "string",
        description: "The project id to query. Defaults to the calling session's own project.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.listActions(args?.projectId);
    return JSON.stringify(result);
  },
};

const createPreview = {
  name: "create_preview",
  description:
    "Create a browser preview for a project's dev server, or for an arbitrary external URL. " +
    "Exactly one of projectId or url is required. Requires full scope (MULLION_AUTH_TOKEN) — " +
    "403s from inside a normal agent session when authentication is enabled (unrestricted if " +
    "it's disabled entirely).",
  inputSchema: {
    type: "object",
    properties: {
      projectId: {
        type: "string",
        description: "Create a preview for this project's dev server. Mutually exclusive with url.",
      },
      url: {
        type: "string",
        description: "Create a preview for this external URL. Mutually exclusive with projectId.",
      },
    },
  },
  async handler(args, client) {
    // The projectId/url mutual-exclusivity rule is enforced by
    // client.createPreview itself (client.mjs) — not re-checked here, so
    // there's exactly one place that rule can drift from.
    const projectId = typeof args?.projectId === "string" ? args.projectId : undefined;
    const url = typeof args?.url === "string" ? args.url : undefined;
    const result = await client.createPreview({ projectId, url });
    return JSON.stringify(result);
  },
};

const deletePreview = {
  name: "delete_preview",
  description:
    "Delete a browser preview by slug. Requires full scope (MULLION_AUTH_TOKEN) — 403s from " +
    "inside a normal agent session when authentication is enabled (unrestricted if it's " +
    "disabled entirely).",
  inputSchema: {
    type: "object",
    required: ["slug"],
    properties: {
      slug: { type: "string", description: "The preview slug to delete." },
    },
  },
  async handler(args, client) {
    const result = await client.deletePreview(args?.slug);
    return JSON.stringify(result);
  },
};

const listPreviews = {
  name: "list_previews",
  description:
    "List all registered Mullion browser previews. Requires full scope (MULLION_AUTH_TOKEN) — " +
    "403s from inside a normal agent session when authentication is enabled (unrestricted if " +
    "it's disabled entirely).",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    return JSON.stringify(await client.listPreviews());
  },
};

const getProjectTooling = {
  name: "get_project_tooling",
  description:
    "Get a project's Mullion tooling configuration (briefing, skill, reviewer agent). " +
    "Omit projectId to use the calling session's own project (works from inside a normal " +
    "agent session).",
  inputSchema: {
    type: "object",
    properties: {
      projectId: {
        type: "string",
        description: "The project id. Defaults to the calling session's own project.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.getProjectTooling(args?.projectId);
    return JSON.stringify(result);
  },
};

const setProjectTooling = {
  name: "set_project_tooling",
  description:
    "Set a project's Mullion tooling configuration. Only provided fields are updated " +
    "(partial update). Requires full scope (MULLION_AUTH_TOKEN) — 403s from inside a " +
    "normal agent session when authentication is enabled. On a partial-failure upsert " +
    "(any supplied field's PUT returns ok:false, e.g. an oversized briefing or a skill " +
    "that fails frontmatter validation), this tool surfaces a generic tool-level error — " +
    "per-field diagnostics are not exposed through this tool. If a partial-failure caller " +
    "needs to know which field rejected and why, use the CLI instead: " +
    "`mullion project tooling <id> --briefing ... --skill ...` prints the full reply, " +
    "including the per-field ok/status/error for any field that failed.",
  inputSchema: {
    type: "object",
    required: ["projectId"],
    properties: {
      projectId: { type: "string", description: "The project id." },
      briefing: {
        type: "string",
        description: "The project briefing text. Omit to leave unchanged.",
      },
      skill: {
        type: "string",
        description:
          "The project skill content (YAML frontmatter + body). Omit to leave unchanged.",
      },
      reviewerAgent: {
        type: "string",
        description:
          "The project reviewer subagent content (YAML frontmatter + body). Omit to leave unchanged.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.setProjectTooling({
      projectId: args?.projectId,
      briefing: args?.briefing,
      skill: args?.skill,
      reviewerAgent: args?.reviewerAgent,
    });
    return JSON.stringify(result);
  },
};

// device.* ops (control-socket.ts) are reachable at session scope with no
// full-scope requirement — unlike list_projects above, these
// work from inside a normal agent session, closing the "verify your own UI
// change" loop the whole device panel feature exists for. `deviceId` is
// always required (see control-socket.ts's own comment on why there's no
// "omit it, target your own" default the way get_scrollback has).
// `delete_device` is the one exception (full scope only, irreversibly drops
// the row) — see its own definition below.
const listDevices = {
  name: "list_devices",
  description:
    "List Mullion-managed Android devices (emulators/physical, see the device panel), " +
    "with each device's DB row and live status merged.",
  inputSchema: { type: "object", properties: {} },
  async handler(_args, client) {
    return JSON.stringify(await client.listDevices());
  },
};

const deviceAction = { ...useDevice, name: "device_action" };

// Lifecycle trio, one shared `deviceId` schema for the lot. `start`/`stop`
// inherit the session-scope reachability the block above argues for (both
// reversible — a stop leaves the row, a start is its own inverse);
// `delete_device` is the exception that keeps proving the rule, its op is
// full-scope only, same blast-radius reasoning as device.pair.
const deviceIdProperty = { type: "string", description: "The device's row id, from list_devices." };

const startDevice = {
  name: "start_device",
  description:
    "Start a Mullion-managed Android device (spawn the emulator, reconnect the phone, or " +
    "resume a scope that survived a restart) and flip its row back to active. No-op-ish when " +
    "it is already running. Use list_devices to find a deviceId first.",
  inputSchema: {
    type: "object",
    required: ["deviceId"],
    properties: { deviceId: deviceIdProperty },
  },
  async handler(args, client) {
    const { deviceId } = args ?? {};
    if (!deviceId) throw new Error("deviceId is required");
    return JSON.stringify(await client.startDevice(deviceId));
  },
};

const stopDevice = {
  name: "stop_device",
  description:
    "Stop a Mullion-managed Android device's stream/process, leaving its row in place so it " +
    "can be started again. Unlike delete_device this is reversible. Use list_devices to find " +
    "a deviceId first.",
  inputSchema: {
    type: "object",
    required: ["deviceId"],
    properties: { deviceId: deviceIdProperty },
  },
  async handler(args, client) {
    const { deviceId } = args ?? {};
    if (!deviceId) throw new Error("deviceId is required");
    return JSON.stringify(await client.terminateDevice(deviceId));
  },
};

const deleteDevice = {
  name: "delete_device",
  description:
    "IRREVERSIBLY remove a Mullion-managed Android device's row after tearing it down — the " +
    "device disappears from every list. Prefer stop_device when the device may come back. " +
    "Full-scope only; use list_devices to find a deviceId first.",
  inputSchema: {
    type: "object",
    required: ["deviceId"],
    properties: { deviceId: deviceIdProperty },
  },
  async handler(args, client) {
    const { deviceId } = args ?? {};
    if (!deviceId) throw new Error("deviceId is required");
    return JSON.stringify(await client.deleteDevice(deviceId));
  },
};

const reportStatus = {
  name: "report_status",
  description:
    "Report this session's own state to Mullion — for agents whose CLI has no Mullion hook " +
    "adapter, so a parent's wait_for_session and the dashboard can tell when you are working, " +
    "done, or need a human. `working` when you start a task (clears a previous `done`; it is a " +
    "one-shot signal, not a sticky state), `done` when you finish it, `needs_input` when you are " +
    "blocked on a person.",
  inputSchema: {
    type: "object",
    required: ["state"],
    properties: {
      state: { type: "string", enum: SELF_REPORT_STATES },
      message: {
        type: "string",
        description:
          "Short note (max 200 chars, longer is cut): what finished, or what you need. Ignored for `working`.",
      },
    },
  },
  async handler(args, client) {
    const state = typeof args?.state === "string" ? args.state : "";
    if (!SELF_REPORT_STATES.includes(state)) {
      throw new Error(`state must be one of ${SELF_REPORT_STATES.join(", ")}`);
    }
    await client.reportStatus(state, typeof args?.message === "string" ? args.message : undefined);
    // `working` ignores the message, so there is nothing to have truncated.
    return `status reported: ${state}${state === "working" ? "" : statusTruncationNote(args?.message)}`;
  },
};

const {
  startDockSession,
  listDockControls,
  getDockLogs,
  waitForDockOutput,
  switchDockBranch,
  stopDockSession,
} = createDockTools({
  normalizeWaitArgs,
  waitDefaultNote,
  waitTimeoutProp: WAIT_TIMEOUT_PROP,
});

export const TOOLS = [
  promoteToWorktree,
  reportStatus,
  useBrowser,
  browserAction,
  listDevices,
  useDevice,
  deviceAction,
  startDevice,
  stopDevice,
  deleteDevice,
  listSessions,
  startDockSession,
  listDockControls,
  getDockLogs,
  waitForDockOutput,
  switchDockBranch,
  spawnChildSession,
  listSpawnTargets,
  listChildSessions,
  waitForSession,
  waitForOutput,
  promptSession,
  messageSession,
  getMessageStatus,
  killChildSession,
  stopDockSession,
  getDockConfig,
  setDockConfig,
  getSetupRecipe,
  setSetupRecipe,
  getScrollback,
  getSessionTranscript,
  pushTaskBranch,
  listTasks,
  getTask,
  retryTask,
  startTask,
  closeTask,
  archiveTask,
  requestReview,
  reviewStatus,
  stopReview,
  requestTriage,
  triageStatus,
  listProjects,
  listActions,
  createPreview,
  deletePreview,
  listPreviews,
  getProjectTooling,
  setProjectTooling,
];
