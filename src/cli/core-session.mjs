// core-session.mjs — the session command family — its flag specs and its command table.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import {
  CHECKOUT_WAIT_SOCKET_TIMEOUT_MS,
  WAIT_DEFAULT_TIMEOUT_MS,
  WAIT_SOCKET_SLACK_MS,
} from "./client.mjs";
import { CliUsageError, readAll, requestOwnSessionFallback, requireOne } from "./core-common.mjs";
import { extractFlags, parseWaitFlags } from "./core-flags.mjs";
import { runSessionExec } from "./core-session-exec.mjs";

// ---------------------------------------------------------------------------
// Command table
// ---------------------------------------------------------------------------

// Issue #213 (roadmap 4.7) — `--session` is deliberately NOT part of this
// spec: it's already a GLOBAL flag (GLOBAL_FLAG_SPEC in core-flags.mjs),
// parsed into
// `opts.session` before command-specific flags are even looked at, same as
// every other command that targets "my own session by default" (session
// get/rename/logs).

const SESSION_LIST_SPEC = { project: "string", kind: "string" };
const SESSION_CREATE_SPEC = {
  project: "string",
  command: "string",
  name: "string",
  cwd: "string",
  kind: "string",
  "skip-permissions": "boolean",
};
// Phase 5 (Track B, issue #193 5.3b) — sessions.spawn_child derives the
// project from the parent session (either the pinned connection or
// `--parent`), never from a caller-supplied `projectId`. Issue #2110 adds an
// explicit `--project <id|name>` for a COORDINATOR project's sessions: the
// server refuses it unless the parent's project allows cross-project spawns,
// so the flag grants nothing by itself.
const SESSION_SPAWN_CHILD_SPEC = {
  project: "string",
  open: "string",
  parent: "string",
  command: "string",
  name: "string",
  cwd: "string",
  // Issue #1951 — run the child on a chosen host id / platform, optionally in
  // its own server-chosen worktree. Sent as targetHostId / targetPlatform /
  // isolate (POST /api/sessions' field names).
  host: "string",
  platform: "string",
  isolate: "boolean",
  // #4621 — the part of this session's feature build the child is given.
  part: "string",
  kind: "string",
  "skip-permissions": "boolean",
  // Sent over the wire as `seedPrompt` (POST /api/sessions' own field name
  // for this, per routes/sessions.ts's createSessionSchema) — named
  // `--initial-prompt` here to match the MCP tool's `initialPrompt` param,
  // the clearer name from a caller's point of view. See
  // spawn_child_session's own description for why prompt text belongs
  // here, not appended to `--command`.
  "initial-prompt": "string",
  "request-id": "string",
  model: "string",
};
const SESSION_KILL_SPEC = { cascade: "string" };
const SESSION_CHILDREN_SPEC = { status: "string", compact: "boolean", alive: "boolean" };
const SESSION_WAIT_SPEC = {
  until: "string",
  timeout: "string",
  "after-seq": "string",
  "exit-status": "boolean",
};
const SESSION_WAIT_OUTPUT_SPEC = {
  regex: "boolean",
  timeout: "string",
  "after-offset": "string",
  "after-seq": "string",
  "exit-status": "boolean",
};
// Issue #2270 — `session message <id> <text...> [--wait] [--ttl <seconds>]`.
const SESSION_MESSAGE_SPEC = { wait: "boolean", ttl: "number" };

const SESSION_PROMPT_SPEC = {
  wait: "boolean",
  "no-submit": "boolean",
  until: "string",
  timeout: "string",
  "exit-status": "boolean",
};

/** Renders a `sessions.transcript` page for the terminal: one block per entry,
 * then a trailer with the cursor to resume from. */
function formatTranscript(id, result) {
  const blocks = (result.entries ?? []).map((entry) => {
    const when = entry.ts ? ` ${entry.ts}` : "";
    return `[${entry.role}${when}]\n${entry.text}`;
  });
  const resume = `mullion session transcript ${id} --after ${result.nextSeq}`;
  blocks.push(
    result.more
      ? `-- more entries: ${resume}`
      : `-- end of transcript so far; read new entries with: ${resume}`,
  );
  return blocks.join("\n\n");
}

/**
 * Opt-in process status for `session wait`, `session wait-output` and
 * `session prompt --wait` (issue #3989). Without `--exit-status` the process
 * still exits 0. `prompt`'s wait fields live on `result.wait`.
 */
function exitStatusOf(result, { output = false } = {}) {
  if (result?.timedOut === true) return 5;
  if (output) {
    if (result?.gone === true) return 6;
    return 0;
  }
  // A delivered prompt whose nested wait failed: `{error, status}` with a
  // numeric status and no severity (docs/socket-api.md). That is a failed
  // request, exit 1, not a successful wait.
  if (result?.error) return 1;
  // `sessions.wait` reports SessionStatus in `status` (`exited`, `api_error`,
  // `finished`, ...) and SessionSeverity in `severity`. gone/failed/blocked/
  // waiting are severities, not statuses.
  if (result?.severity === "gone") return 6;
  if (result?.severity === "failed") return 3;
  if (result?.severity === "blocked" || result?.severity === "waiting") return 4;
  return 0;
}

function finishWait(result, flags, { output = false, nested = false } = {}) {
  if (flags["exit-status"] !== true) return { json: result };
  const subject = nested ? (result?.wait ?? {}) : result;
  return { json: result, exitCode: exitStatusOf(subject, { output }) };
}

const sessionCommands = {
  async list(client, args) {
    const { flags } = extractFlags(args, SESSION_LIST_SPEC);
    const body = {};
    if (flags.project !== undefined) body.projectId = flags.project;
    if (flags.kind !== undefined) body.kind = flags.kind;
    const result = await client.request("sessions.list", body);
    return { json: result };
  },
  async get(client, args, opts, io) {
    const id = args[0] ?? opts.session;
    if (id !== undefined) {
      const result = await client.request("sessions.get", { sessionId: id });
      return { json: result };
    }
    const result = await requestOwnSessionFallback(
      client,
      "sessions.get",
      {},
      io,
      "'sessionId' is required",
      (ownId) => ({ sessionId: ownId }),
    );
    return { json: result };
  },
  // The parent→child listing: this session's own children (live and exited)
  // with their derived status. Positional id / --session names the PARENT
  // (full scope); at session scope it defaults to the caller's own session,
  // same own-session fallback as `get`.
  async children(client, args, opts, io) {
    const { flags, rest } = extractFlags(args, SESSION_CHILDREN_SPEC);
    const body = {};
    if (flags.status !== undefined) {
      if (!["active", "killed", "exited"].includes(flags.status)) {
        throw new CliUsageError("--status must be 'active', 'killed' or 'exited'");
      }
      body.status = flags.status;
    }
    if (flags.alive === true) body.alive = true;
    if (flags.compact === true) body.view = "compact";
    const id = rest[0] ?? opts.session;
    if (id !== undefined) {
      const result = await client.request("sessions.children", { ...body, sessionId: id });
      return { json: result };
    }
    const result = await requestOwnSessionFallback(
      client,
      "sessions.children",
      body,
      io,
      "'sessionId' is required",
      (ownId) => ({ ...body, sessionId: ownId }),
    );
    return { json: result };
  },
  // Server-side wait on a child's derived status. --timeout is in SECONDS
  // (default 600, max 3600); the socket request timeout is stretched past it.
  // Without --until the server ignores the hook watchdog's `silence`.
  async wait(client, args, opts) {
    const { flags, rest } = extractFlags(args, SESSION_WAIT_SPEC);
    const id = rest[0] ?? opts.session;
    if (id === undefined) throw new CliUsageError("session id is required");
    const body = { sessionId: id, ...parseWaitFlags(flags) };
    if (flags["after-seq"] !== undefined) {
      const seq = Number(flags["after-seq"]);
      if (!Number.isInteger(seq) || seq < 0) {
        throw new CliUsageError("--after-seq must be a non-negative integer");
      }
      body.afterSeq = seq;
    }
    const result = await client.request("sessions.wait", body, {
      timeoutMs: (body.timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS,
    });
    return finishWait(result, flags);
  },
  // Server-side wait for a child to print some text. `<text>` is the remaining
  // positionals joined by spaces (a literal substring unless --regex). With
  // --after-offset (a `session prompt` reply's outputOffset) output printed
  // since then counts too. --timeout is in SECONDS (default 600, max 3600).
  async "wait-output"(client, args, opts) {
    const { flags, rest } = extractFlags(args, SESSION_WAIT_OUTPUT_SPEC);
    const id = opts.session ?? rest[0];
    const words = opts.session !== undefined ? rest : rest.slice(1);
    if (id === undefined) throw new CliUsageError("session id is required");
    const match = words.join(" ");
    if (match.length === 0) throw new CliUsageError("text to wait for is required");
    const body = { sessionId: id, match };
    if (flags.regex === true) body.regex = true;
    Object.assign(body, parseWaitFlags({ timeout: flags.timeout }));
    if (flags["after-offset"] !== undefined) {
      const offset = Number(flags["after-offset"]);
      if (!Number.isInteger(offset) || offset < 0) {
        throw new CliUsageError("--after-offset must be a non-negative integer");
      }
      body.afterOffset = offset;
    }
    if (flags["after-seq"] !== undefined) {
      const seq = Number(flags["after-seq"]);
      if (!Number.isInteger(seq) || seq < 0) {
        throw new CliUsageError("--after-seq must be a non-negative integer");
      }
      body.afterSeq = seq;
    }
    const result = await client.request("sessions.wait_for_output", body, {
      timeoutMs: (body.timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS,
    });
    return finishWait(result, flags, { output: true });
  },
  // Types a prompt into a running CHILD agent (Claude Code, Codex, opencode)
  // and, with --wait, blocks until its turn ends. `<text>` is the remaining
  // positionals joined by spaces, or `-` to read it from stdin. Refused (409)
  // while the child is blocked on a dialog — typing would answer it.
  async prompt(client, args, opts, io) {
    const { flags, rest } = extractFlags(args, SESSION_PROMPT_SPEC);
    // `<id> <text...>`; when --session supplies the id, EVERY positional is
    // the text (a multi-word prompt makes "first positional is the id"
    // ambiguous, so the two forms are not mixed).
    const id = opts.session ?? rest[0];
    const words = opts.session !== undefined ? rest : rest.slice(1);
    if (id === undefined) throw new CliUsageError("session id is required");
    let text = words.join(" ");
    if (text === "-") text = await readAll(io.stdin);
    if (text.trim().length === 0) throw new CliUsageError("prompt text is required");
    const body = { sessionId: id, text };
    if (flags["no-submit"] === true) body.submit = false;
    const waiting = flags.wait === true;
    if (!waiting && (flags.until !== undefined || flags.timeout !== undefined)) {
      throw new CliUsageError("--until/--timeout only apply together with --wait");
    }
    if (!waiting && flags["exit-status"] === true) {
      throw new CliUsageError("--exit-status only applies together with --wait");
    }
    if (waiting && flags["no-submit"] === true) {
      throw new CliUsageError("--wait cannot be combined with --no-submit");
    }
    let socketTimeoutMs;
    if (waiting) {
      body.wait = parseWaitFlags(flags);
      socketTimeoutMs = (body.wait.timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS) + WAIT_SOCKET_SLACK_MS;
    }
    const result = await client.request(
      "sessions.prompt",
      body,
      socketTimeoutMs !== undefined ? { timeoutMs: socketTimeoutMs } : undefined,
    );
    return finishWait(result, flags, { nested: true });
  },
  // Issue #2270 — hand a note to a RUNNING top-level session in another project. The
  // text is queued and typed into the target once it is idle (framed with its source),
  // so this returns at once with a message id unless --wait. Needs a coordinator
  // project on this side and a project that accepts messages on the other.
  async message(client, args, opts, io) {
    const { flags, rest } = extractFlags(args, SESSION_MESSAGE_SPEC);
    const id = opts.session ?? rest[0];
    const words = opts.session !== undefined ? rest : rest.slice(1);
    if (id === undefined) throw new CliUsageError("target session id is required");
    let text = words.join(" ");
    if (text === "-") text = await readAll(io.stdin);
    if (text.trim().length === 0) throw new CliUsageError("message text is required");
    const body = { sessionId: id, text };
    if (flags.ttl !== undefined) body.ttlSeconds = flags.ttl;
    let socketTimeoutMs;
    if (flags.wait === true) {
      body.wait = true;
      socketTimeoutMs = (flags.ttl ?? 600) * 1000 + WAIT_SOCKET_SLACK_MS;
    }
    const result = await client.request(
      "sessions.message",
      body,
      socketTimeoutMs !== undefined ? { timeoutMs: socketTimeoutMs } : undefined,
    );
    return {
      json: result,
      text: `message ${result.messageId}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`,
    };
  },
  async "message-status"(client, args) {
    const messageId = args[0];
    if (messageId === undefined) throw new CliUsageError("message id is required");
    const result = await client.request("sessions.message_status", { messageId });
    return {
      json: result,
      text: `message ${result.messageId}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`,
    };
  },
  async create(client, args) {
    const { flags } = extractFlags(args, SESSION_CREATE_SPEC);
    if (flags.project === undefined) throw new CliUsageError("--project is required");
    if (flags.command === undefined) throw new CliUsageError("--command is required");
    const body = { projectId: flags.project, command: flags.command };
    if (flags.name !== undefined) body.name = flags.name;
    if (flags.cwd !== undefined) body.cwd = flags.cwd;
    if (flags.kind !== undefined) body.kind = flags.kind;
    if (flags["skip-permissions"] === true) body.skipPermissions = true;
    const result = await client.request("sessions.create", body, {
      timeoutMs: CHECKOUT_WAIT_SOCKET_TIMEOUT_MS,
    });
    return { json: result };
  },
  async kill(client, args, opts) {
    const { flags, rest } = extractFlags(args, SESSION_KILL_SPEC);
    const id = requireOne([rest[0] ?? opts.session], "session id");
    const body = { sessionId: id };
    // Phase 5 (Track B, issue #196 5.6) — "detach" (the default, applied
    // server-side when omitted) leaves any live children running as
    // independent top-level sessions; "kill" cascades to them too. Validated
    // here (not just server-side by the DELETE route's own enum schema) so
    // a typo like --cascade=kil fails fast with a clear CLI error instead of
    // a round trip to the server first (Hermes review, PR #426).
    if (flags.cascade !== undefined) {
      if (flags.cascade !== "detach" && flags.cascade !== "kill") {
        throw new CliUsageError("--cascade must be 'detach' or 'kill'");
      }
      body.cascade = flags.cascade;
    }
    const result = await client.request("sessions.kill", body);
    return { json: result };
  },
  // #3982 — this session asks to be woken when its pull request changes.
  async "watch-pr"(client, args) {
    const state = args[0];
    if (state !== "on" && state !== "off")
      throw new CliUsageError("usage: session watch-pr on|off");
    const result = await client.request("sessions.watch_pr", { enabled: state === "on" });
    return { json: result };
  },
  // Makes a child an ordinary session of its own; it keeps running.
  async "detach-child"(client, args, opts) {
    const id = requireOne([args[0] ?? opts.session], "session id");
    return { json: await client.request("sessions.detach_child", { sessionId: id }) };
  },
  // Brings back a session the host's reboot killed, as a new session.
  async restore(client, args, opts) {
    const id = requireOne([args[0] ?? opts.session], "session id");
    return { json: await client.request("sessions.restore", { sessionId: id }) };
  },
  // Cancels a CHILD's current turn (sessions.interrupt); the session stays alive.
  async interrupt(client, args, opts) {
    const id = requireOne([args[0] ?? opts.session], "session id");
    const result = await client.request("sessions.interrupt", { sessionId: id });
    return { json: result };
  },
  // Phase 5 (Track B, issue #193 5.3b) — the project is derived from the
  // parent session unless --project names another one (issue #2110, see
  // SESSION_SPAWN_CHILD_SPEC's own comment). --parent defaults to the current
  // --session when omitted, matching sessions.spawn_child's own session-scope
  // default.
  "spawn-child": async (client, args, opts, io) => {
    const { flags } = extractFlags(args, SESSION_SPAWN_CHILD_SPEC);
    if (flags.command === undefined) throw new CliUsageError("--command is required");
    const body = { command: flags.command };
    const parentId = flags.parent ?? opts.session;
    if (parentId !== undefined) body.parentSessionId = parentId;
    if (flags.name !== undefined) body.name = flags.name;
    if (flags.project !== undefined) body.project = flags.project;
    if (flags.cwd !== undefined) body.cwd = flags.cwd;
    if (flags.host !== undefined) body.targetHostId = flags.host;
    if (flags.platform !== undefined) body.targetPlatform = flags.platform;
    if (flags.isolate === true) body.isolate = true;
    if (flags.part !== undefined) body.part = flags.part;
    if (flags.model !== undefined) body.model = flags.model;
    if (flags.kind !== undefined) body.kind = flags.kind;
    if (flags["skip-permissions"] === true) body.skipPermissions = true;
    if (flags["initial-prompt"] !== undefined) body.seedPrompt = flags["initial-prompt"];
    if (flags["request-id"] !== undefined) body.requestId = flags["request-id"];
    if (flags.open !== undefined) {
      if (flags.open !== "right" && flags.open !== "below") {
        throw new CliUsageError("--open must be 'right' or 'below'");
      }
      body.open = flags.open;
    }
    if (parentId !== undefined) {
      const result = await client.request("sessions.spawn_child", body, {
        timeoutMs: CHECKOUT_WAIT_SOCKET_TIMEOUT_MS,
      });
      return { json: result };
    }
    const result = await requestOwnSessionFallback(
      client,
      "sessions.spawn_child",
      body,
      io,
      "'parentSessionId' is required",
      (ownId) => ({ ...body, parentSessionId: ownId }),
      { timeoutMs: CHECKOUT_WAIT_SOCKET_TIMEOUT_MS },
    );
    return { json: result };
  },
  async rename(client, args, opts) {
    // Two positionals (id, name) normally; with --session supplying the id,
    // the sole remaining positional is the name.
    let id;
    let name;
    if (args.length >= 2) {
      [id, name] = args;
    } else {
      id = opts.session;
      name = args[0];
    }
    if (id === undefined) throw new CliUsageError("session id is required");
    if (name === undefined) throw new CliUsageError("name is required");
    const result = await client.request("sessions.rename", { sessionId: id, name });
    return { json: result };
  },
  async logs(client, args, opts, io) {
    // `--text` (issue #2112): the terminal replayed through an emulator and
    // printed as plain text — what a full-screen agent CLI actually showed —
    // instead of the raw byte stream.
    const { flags, rest } = extractFlags(args, { text: "boolean" });
    const id = rest[0] ?? opts.session;
    if (id === undefined) throw new CliUsageError("session id is required");
    if (flags.text === true) {
      const rendered = await client.request("sessions.scrollback", {
        sessionId: id,
        mode: "rendered",
      });
      if (rendered.text) io.stdout.write(`${rendered.text}\n`);
      return { streamed: true };
    }
    const result = await client.request("sessions.scrollback", { sessionId: id });
    io.stdout.write(Buffer.from(result.b64, "base64"));
    return { streamed: true };
  },
  // Issue #2268 — the conversation as plain text, from the agent CLI's own
  // transcript. `--after` takes the cursor a previous page printed, so a parent
  // reads what a child said since its last look instead of raw terminal bytes.
  async transcript(client, args, opts) {
    const { flags, rest } = extractFlags(args, {
      after: "number",
      limit: "number",
      tools: "boolean",
    });
    const id = rest[0] ?? opts.session;
    if (id === undefined) throw new CliUsageError("session id is required");
    const body = { sessionId: id };
    if (flags.after !== undefined) body.afterSeq = flags.after;
    if (flags.limit !== undefined) body.limit = flags.limit;
    if (flags.tools === true) body.tools = true;
    const result = await client.request("sessions.transcript", body);
    return { json: result, text: formatTranscript(id, result) };
  },
  async exec(client, args, opts, io) {
    const { flags, rest } = extractFlags(args, {
      project: "string",
      "kill-on-exit": "boolean",
    });
    if (flags.project === undefined) throw new CliUsageError("--project is required");
    const command = rest.join(" ");
    if (command.length === 0) throw new CliUsageError("a command is required");
    const size = io.getSize();
    await runSessionExec(
      client,
      {
        projectId: flags.project,
        command,
        cols: size.cols,
        rows: size.rows,
        killOnExit: flags["kill-on-exit"] === true,
      },
      io,
    );
    return { streamed: true };
  },
};

export { sessionCommands };
