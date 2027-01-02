// The MCP tools for sessions and the child sessions a session spawns: listing,
// spawning, waiting on, prompting, messaging, killing and reading them. Split out
// of tools.mjs (issue #3689); the registry (TOOLS) stays there.

import { CONFIRM_NOTE, confirmKillChild } from "./confirm.mjs";
import { WAIT_TIMEOUT_PROP, normalizeWaitArgs, waitDefaultNote } from "./tools-wait.mjs";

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
    "session's project is a coordinator (list_spawn_targets). It works from inside a " +
    "normal agent session (session scope) — it does not require full scope. Your own " +
    "project's dock (start_dock_session/stop_dock_session) is session-reachable too. A hard cap on " +
    "live children per parent applies (settings.sessions.maxChildSessionsPerParent). " +
    "A 'quotaWarning' in the reply means your live children on that agent share a nearly used " +
    "provider quota (its windows and reset times are listed): spawn fewer, or stagger them. " +
    "The first spawn on a host with no checkout of the project yet takes longer (up to ~10 " +
    "minutes) while the checkout is prepared; the call still returns the session, with a " +
    "'note' saying so. If it times out, retry the same call with the same 'requestId'. " +
    "ALWAYS set 'requestId' to a fresh unique string and REUSE the same one if you retry " +
    "after an error or a dropped connection: the retry then returns the first child " +
    "(reused: true) instead of creating a second one running the same task.",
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
          "with 'cwd'. From the worker of a feature build, the branch starts at the feature " +
          "branch instead, which Mullion pushes first (commit before you spawn).",
      },
      part: {
        type: "string",
        description:
          "Only for the worker of a Task Master feature build: the key of the part of its " +
          "plan (set_feature_parts) this child builds. Implies 'isolate'; the child then " +
          "delivers with push_task_part. Pass no model: the plan sets it.",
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
          "Optional model override for the child session: a tier (max, high, medium or low; " +
          "see list_spawn_models), opencode's provider/model, or " +
          "the bare --model value for a Claude Code, Codex, agy, mcode or grok command. When omitted " +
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
      requestId: {
        type: "string",
        minLength: 1,
        maxLength: 128,
        description:
          "Idempotency key for this spawn (1-128 chars). Retrying with the same requestId " +
          "within 10 minutes returns the first child's result with reused: true and creates " +
          "nothing; a retry that arrives while the first is still creating waits for it. A " +
          "failed spawn is not remembered. If the first spawn's outcome was unknown, the " +
          "retry returns that outcome with its sessionId, not a new child. The same id with " +
          "a different command or initialPrompt is rejected (409). Held in memory only: " +
          "lost on a server restart.",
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
      requestId: args?.requestId,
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

const listSpawnModels = {
  name: "list_spawn_models",
  description:
    "List the models this session can pass as model or smallModel to spawn_child_session. " +
    "Each row's 'tiers' gives the model that max, high, medium and low mean for that agent; " +
    "a tier can be passed as model. " +
    "The lists describe the primary host's CLIs, not a remote agent host. An agent whose CLI " +
    "is missing is reported with error set, and the call still succeeds. Optional agent " +
    "filter: claude, codex, opencode, agy, mcode or grok.",
  inputSchema: {
    type: "object",
    properties: {
      agent: {
        type: "string",
        description: "Return only this agent's catalog. Omit to list every spawn agent.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.listSpawnModels(args?.agent);
    return JSON.stringify(result);
  },
};

const listChildSessions = {
  name: "list_child_sessions",
  description:
    "List the child sessions the calling session spawned (live and exited) with their derived " +
    "status (e.g. working, finished, awaiting_permission, exited). Works from inside a normal " +
    "agent session (session scope). Use it after spawn_child_session to see what each child is " +
    "doing; read a child's output with get_scrollback. By default each child is a compact row " +
    "(id, name, status fields, branch, subagents without summaries, and the start of its last " +
    "message). Pass view: 'full' for the whole session row. A subagent's summary is only in the " +
    "full view, or read it from the subagent's transcript. A rate_limited child also carries " +
    "rateLimitResetAt (ISO 8601 or null).",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: {
        type: "string",
        description:
          "The parent session whose children to list. Defaults to the calling session; naming " +
          "another session's id requires full scope (MULLION_AUTH_TOKEN).",
      },
      status: {
        type: "string",
        enum: ["active", "killed", "exited"],
        description: "Only children whose stored status is this. Omit for all of them.",
      },
      alive: {
        type: "boolean",
        description: "true is shorthand for status 'active': leaves out killed and exited ones.",
      },
      sessionStatus: {
        type: "array",
        items: { type: "string" },
        description:
          "Only children whose derived status or severity is one of these, as in " +
          "wait_for_session's 'until' (e.g. ['done', 'blocked'] or ['working']).",
      },
      view: {
        type: "string",
        enum: ["compact", "full"],
        description: "Row shape. Defaults to 'compact'.",
      },
      includeSubagentSummaries: {
        type: "boolean",
        description:
          "With view 'full', false drops each subagent's summary text. Defaults to true.",
      },
    },
  },
  async handler(args, client) {
    const result = await client.listChildSessions(args?.sessionId, {
      status: args?.status,
      alive: args?.alive,
      sessionStatus: args?.sessionStatus,
      view: args?.view ?? "compact",
      includeSubagentSummaries: args?.includeSubagentSummaries,
    });
    return JSON.stringify(result);
  },
};

function waitForSessionDescription(host) {
  return (
    "Block (server-side) until a child session you spawned needs attention — finished its turn, " +
    "is waiting on a permission/plan/question, hit an error, or exited — or until the timeout. " +
    "Returns {status, severity, detail, timedOut, eventSeq}; when the child is done or gone it " +
    "also returns lastAssistantMessage (its final message, up to 8 KiB) and truncated, so a " +
    "short answer needs no get_session_transcript read (read the transcript only if truncated " +
    "is true or the field is absent). rate_limited (severity waiting) is not a failure: the " +
    "child is alive and hit its usage limit. The result then has rateLimitResetAt (ISO 8601 or " +
    'null) and autoResume: "scheduled" (Mullion will continue it), "off" or "exhausted"; ' +
    'without "scheduled", prompt it to continue after the reset. rate_limited is shown while ' +
    "the error latch is live (about 30 minutes), then finished or idle; check rateLimitResetAt " +
    "with list_child_sessions. Prefer this to polling " +
    `list_child_sessions. ${waitDefaultNote(host)} Pass the previous result's eventSeq as afterSeq ` +
    "to ignore a status you've already seen. Session scope may only wait on its own children."
  );
}

function validateWaitForSessionArgs(args) {
  if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
    throw new Error("sessionId is required");
  }
  // Same local check as the CLI's --after-seq (saves a round trip and the
  // server's raw 400).
  if (
    args.afterSeq !== undefined &&
    (typeof args.afterSeq !== "number" || !Number.isInteger(args.afterSeq) || args.afterSeq < 0)
  ) {
    throw new Error("afterSeq must be a non-negative integer");
  }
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
          "Statuses (e.g. 'finished', 'awaiting_permission', 'rate_limited', 'exited') and/or severities " +
          "('done','blocked','waiting','failed','gone','busy','dormant') to stop at. Default: " +
          "done, blocked, waiting, failed, gone. The default ignores 'needs_input' from the " +
          "'silence' watchdog on an agent with hooks (a child quiet for a minute is not asking " +
          "for input); naming 'needs_input' or 'waiting' here matches it.",
      },
      timeoutSeconds: WAIT_TIMEOUT_PROP,
      afterSeq: {
        type: "number",
        description: "Only match once the session has emitted an event newer than this seq.",
      },
    },
  },
  // Answered as an MCP task where the client declares the extension
  // (tasks.mjs): the task's whole timeout, without the per-call cap.
  task: {
    timeoutMs: (args, ctx) => {
      validateWaitForSessionArgs(args);
      return normalizeWaitArgs(args, { ...ctx, task: true }).timeoutMs;
    },
  },
  async handler(args, client, ctx) {
    validateWaitForSessionArgs(args);
    const { until, timeoutMs } = normalizeWaitArgs(args, ctx);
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
    "children — naming itself, a sibling or an unrelated session is rejected with 403." +
    CONFIRM_NOTE,
  inputSchema: {
    type: "object",
    required: ["sessionId"],
    properties: {
      sessionId: { type: "string", description: "The child session id to kill." },
    },
  },
  async handler(args, client, ctx) {
    if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    await confirmKillChild(ctx, client, args.sessionId);
    await client.killChildSession(args.sessionId);
    return JSON.stringify({ killed: args.sessionId });
  },
};

const interruptChildSession = {
  name: "interrupt_child_session",
  description:
    "Cancel a child session's CURRENT turn (like pressing Esc in its terminal) without killing it, " +
    "so you keep its context and can redirect it with prompt_session. Session scope may only name " +
    "its own children. Supported for Claude Code and Codex children (others: 501). Refused with 409 " +
    "when the child is reported blocked on a permission/plan/question dialog (Esc would answer it — " +
    "resolve that first; a dialog no hook reported, such as a startup trust prompt, is not detected) " +
    "or gone. After a successful interrupt the prompted turn no longer counts as in flight, so " +
    "a following prompt_session with `wait` is accepted unless the child is still visibly busy. Does not steer: send the new instruction " +
    "with prompt_session afterwards.",
  inputSchema: {
    type: "object",
    required: ["sessionId"],
    properties: {
      sessionId: { type: "string", description: "The child session id to interrupt." },
    },
  },
  async handler(args, client) {
    if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    await client.interruptChildSession(args.sessionId);
    return JSON.stringify({ interrupted: true });
  },
};

const detachChildSession = {
  name: "detach_child_session",
  description:
    "Make a child session an ordinary session of its own, like 'Detach from parent' in the " +
    "dashboard: it keeps running, but no longer counts as your child, no longer wakes you, and " +
    "you can no longer prompt, read or kill it. This cannot be undone. Use it when the human " +
    "takes a child over or asks for it: until it ends, it still counts against your limit of " +
    "running children. A child of a Task Master session is refused with 409.",
  inputSchema: {
    type: "object",
    required: ["sessionId"],
    properties: {
      sessionId: { type: "string", description: "The child session id to detach." },
    },
  },
  async handler(args, client) {
    if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    return JSON.stringify(await client.detachChildSession(args.sessionId));
  },
};

const restoreSession = {
  name: "restore_session",
  description:
    "Bring back a session that a reboot of its host killed (list_sessions shows it with status " +
    "'exited' and `interruptedAt` set), like the dashboard's Restore button. It starts a " +
    "REPLACEMENT with a new id on the same host and dismisses the old row. Check " +
    "`restoreAgentSessionId` first: when it is null there is no saved conversation and the agent " +
    "starts empty, so ask the human before restoring that one. The result's `resumed` says " +
    "whether the conversation was reopened. From inside a session it works for your own project " +
    "and the projects it coordinates, and not for a session with skipped permissions unless " +
    "yours skips them too; a Task Master session and its children may not restore at all. Use " +
    "`newSessionId` from here on: the old id is dismissed. The replacement is the human's " +
    "session, not your child.",
  inputSchema: {
    type: "object",
    required: ["sessionId"],
    properties: {
      sessionId: { type: "string", description: "The interrupted session's id." },
    },
  },
  async handler(args, client) {
    if (typeof args?.sessionId !== "string" || args.sessionId.length === 0) {
      throw new Error("sessionId is required");
    }
    const { id, resumed } = await client.restoreSession(args.sessionId);
    return JSON.stringify({ newSessionId: id, restoredFrom: args.sessionId, resumed });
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
      // `mullion session logs` (src/cli/core-session.mjs) does.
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
    "a child the caller spawned, or the source session of a handoff, can be named. Claude Code and Codex sessions only; other CLIs " +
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

/** The tools that end, interrupt, let go or bring back another session. */
const CHILD_CONTROL_TOOLS = [
  killChildSession,
  interruptChildSession,
  detachChildSession,
  restoreSession,
];

export {
  CHILD_CONTROL_TOOLS,
  listSessions,
  spawnChildSession,
  listSpawnTargets,
  listSpawnModels,
  listChildSessions,
  waitForSession,
  waitForOutput,
  promptSession,
  messageSession,
  getMessageStatus,
  killChildSession,
  interruptChildSession,
  getScrollback,
  getSessionTranscript,
};
