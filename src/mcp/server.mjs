#!/usr/bin/env node
// Issue #271 — `mullion mcp`, a minimal stdio MCP server exposing
// `promote_to_worktree` as its first tool (see tools.mjs's own doc comment
// for why this is the extension point issue #134's later CLI-backed tools
// register onto). Deliberately plain JavaScript, spawned directly by
// whatever launches it (the claude-code hook adapter's generated MCP
// config) rather than imported by Mullion's server process — same
// dev/prod-parity reasoning as src/hooks/forwarder.mjs's own header
// comment (no dist/ build step to go stale, runs identically under `tsx`
// and compiled).
//
// Hand-rolled JSON-RPC 2.0 over stdio rather than @modelcontextprotocol/sdk:
// this server exposes exactly one tool today, and the wire protocol
// (newline-delimited JSON-RPC, `initialize`/`tools/list`/`tools/call`) is
// small enough to implement directly without taking on a new dependency
// this environment can't runtime-verify against a real MCP client. If #134
// grows this into a multi-tool, HTTP-transport server, revisit adopting the
// SDK then — TOOLS' registry shape (tools.mjs) was chosen to make that
// migration a transport swap, not a tool-by-tool rewrite.
//
// Two protocol eras are served from this one process (issue #3640, decision
// in docs/mcp-protocol.md): 2025-11-25 and 2025-06-18 through the
// `initialize` handshake, and 2026-07-28, which has none and carries the
// protocol version in every request's `_meta`. protocol.mjs owns the rules
// that pick the era, per process, from the opening exchange, and how a
// modern result is dressed; this file only wires them to stdio. The notes
// below describe the legacy era unless they say otherwise.
//
// Protocol notes (verified against modelcontextprotocol.io/specification):
// - Transport: newline-delimited JSON-RPC 2.0, one message per line.
//   stdout carries ONLY protocol messages — all logging goes to stderr.
// - `initialize` -> `{protocolVersion, capabilities, serverInfo, instructions?}`
//   (`instructions` only when MULLION_BROWSER_ENABLED=1 — tools.mjs's
//   serverInstructions), followed by the client's `notifications/initialized`
//   (no response expected).
// - `tools/list` -> `{tools: [{name, description, inputSchema}]}`.
// - `tools/call` -> `{name, arguments}` in, `{content: [{type:"text",
//   text}], isError?}` out — a thrown handler error becomes `isError: true`
//   with the error message as the text content, never a JSON-RPC-level
//   error (that's reserved for protocol-level problems: unknown method,
//   malformed request). Each call's handler gets a per-call context
//   (request-context.mjs) as its third argument.
// - `notifications/cancelled` `{requestId}` aborts that tool call, and the
//   call then gets no response (the spec's receiver behaviour).
// - A message with an `id` and no `method` is the client's response to a
//   request this server sent; it settles that request and is never answered.
// - `notifications/progress` is only sent against a `_meta.progressToken`
//   the client put on the call.
// - Modern era: `server/discover` answers what `initialize` does (versions,
//   capabilities, instructions); every result carries `resultType` and the
//   server's identity in `_meta`; `tools/list` also carries `ttlMs` and
//   `cacheScope`. The server never writes a request to stdout: a question for
//   the human ends the tool call with an `input_required` result, and the
//   client retries the same `tools/call` with `inputResponses` (confirm.mjs).
// - Modern era, tasks extension (tasks.mjs): a long wait called by a client
//   that declares `io.modelcontextprotocol/tasks` answers `resultType: "task"`,
//   and `tasks/get` / `tasks/cancel` / `tasks/update` serve the handle. On the
//   legacy era those methods stay unknown (-32601).

import { MullionClient } from "./client.mjs";
import { TOOLS, serverInstructions, toolDescription } from "./tools.mjs";
import { createRequestContext } from "./request-context.mjs";
import {
  InputRequired,
  createEraTracker,
  createInputRound,
  discoverResult,
  modernEnabled,
  negotiateLegacyVersion,
  stampResult,
} from "./protocol.mjs";
import { TaskIdError, callToolResult, createTaskRunner, errorResult } from "./tasks.mjs";

const SERVER_INFO = { name: "mullion", version: "0.1.0" };

const client = new MullionClient();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function respondError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}

// Which era each request is served in, and the one the first request pinned.
const eras = createEraTracker({ modernEnabled: modernEnabled(process.env) });

/** Answers a request with a result: dressed for the modern era when the
 * request made a 2026-07-28 claim, as is otherwise. Every result goes through
 * here, because one unstamped modern result fails the whole server in a
 * strict client (opencode).
 * @param {string | number} id @param {string} method
 * @param {Record<string, unknown>} result @param {object | undefined} claim */
function respondResult(id, method, result, claim) {
  respond(id, claim ? stampResult(method, result, { serverInfo: SERVER_INFO }) : result);
}

// What the client told us in `initialize` (its name/version, and which
// client-side features — e.g. elicitation — it supports). Kept for the
// handler context below; this server still serves a client that skipped
// `initialize` (every field is then undefined).
const session = {
  clientInfo: undefined,
  clientCapabilities: undefined,
  protocolVersion: undefined,
};

// Every tool call in flight, by its JSON-RPC id, so `notifications/cancelled`
// can abort it (the request-context module owns the server->client side:
// progress notifications and server-initiated requests such as elicitation).
const inflight = new Map();
const context = createRequestContext({ send, env: process.env });
const tasks = createTaskRunner({ tools: TOOLS, client, host: context.host });

async function handleToolsCall(id, params, claim) {
  const done = (result) => respondResult(id, "tools/call", result, claim);
  const tool = TOOLS.find((t) => t.name === params?.name);
  if (!tool) {
    done({
      content: [{ type: "text", text: `Unknown tool: ${params?.name}` }],
      isError: true,
    });
    return;
  }
  // A long wait for a client that takes tasks: a handle to poll, not a call
  // held open. The wait is the task's, not this request's (no inflight entry:
  // a late `notifications/cancelled` for this id must not end it).
  if (claim && tasks.accepts(tool, claim)) {
    // In flight only for the grace period: a cancel then stops the wait, and
    // the request gets no answer.
    const grace = new AbortController();
    inflight.set(id, grace);
    try {
      const result = await tasks.call(tool, params?.arguments ?? {}, { signal: grace.signal });
      if (result) done(result);
    } catch (err) {
      // As the blocking path: a failure is a tool error, never no answer.
      if (!grace.signal.aborted) done(errorResult(err));
    } finally {
      inflight.delete(id);
    }
    return;
  }
  const controller = new AbortController();
  inflight.set(id, controller);
  const ctx = context.forCall({
    // A modern request carries its own client details; a legacy one shares
    // what `initialize` kept.
    session: claim
      ? { clientInfo: claim.clientInfo, clientCapabilities: claim.clientCapabilities }
      : session,
    signal: controller.signal,
    progressToken: params?._meta?.progressToken,
    era: claim ? "modern" : "legacy",
    input: claim
      ? createInputRound({
          tool: tool.name,
          args: params?.arguments ?? {},
          inputResponses: params?.inputResponses,
          requestState: params?.requestState,
        })
      : undefined,
  });
  try {
    const result = await tool.handler(params?.arguments ?? {}, client, ctx);
    // A cancelled request gets no response at all (MCP cancellation: the
    // receiver SHOULD NOT reply), whether the handler noticed the abort or
    // finished anyway.
    if (controller.signal.aborted) return;
    done(callToolResult(result, tool.name));
  } catch (err) {
    if (controller.signal.aborted) return;
    if (err instanceof InputRequired) {
      // The tool needs the human (modern era): not a failure, a question.
      done({
        resultType: "input_required",
        inputRequests: err.inputRequests,
        requestState: err.requestState,
      });
      return;
    }
    done(errorResult(err));
  } finally {
    ctx.dispose();
    inflight.delete(id);
  }
}

/** `tasks/*`, the tasks extension's methods: modern era only. */
async function handleTasks(id, method, params, claim) {
  if (!claim) {
    respondError(id, -32601, `Method not found: ${method}`);
    return;
  }
  try {
    const result =
      method === "tasks/get"
        ? await tasks.get(params?.taskId)
        : method === "tasks/cancel"
          ? tasks.cancel(params?.taskId)
          : tasks.update(params?.taskId);
    respondResult(id, method, result, claim);
  } catch (err) {
    if (err instanceof TaskIdError) respondError(id, -32602, err.message);
    else respondError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

async function handleMessage(message) {
  const { id, method, params } = message;
  // A message with an `id` and no `method` is the client's RESPONSE to a
  // request this server sent (e.g. elicitation/create) — route it to the
  // waiting caller rather than answering it as an unknown method, which
  // would put an error reply to a reply on the wire.
  if (method === undefined && id !== undefined && ("result" in message || "error" in message)) {
    context.handleResponse(message);
    return;
  }
  // A message with no `id` is a notification — no response is ever sent,
  // regardless of method (per the JSON-RPC 2.0 spec this transport follows).
  const isNotification = id === undefined;

  // A request chooses an era (a notification never does: agy sends a removed
  // one on a modern connection, and a stray `cancelled` must not pin anything).
  let claim;
  if (!isNotification) {
    const verdict = eras.classify(message);
    if (verdict.kind === "reject") {
      respondError(id, verdict.error.code, verdict.error.message, verdict.error.data);
      return;
    }
    if (verdict.kind === "discover") {
      respond(id, discoverResult({ serverInfo: SERVER_INFO, instructions: serverInstructions() }));
      return;
    }
    claim = verdict.kind === "modern" ? verdict.claim : undefined;
  }

  switch (method) {
    case "initialize":
      if (!isNotification) {
        session.clientInfo = params?.clientInfo;
        session.clientCapabilities = params?.capabilities;
        session.protocolVersion = params?.protocolVersion;
        const instructions = serverInstructions();
        respond(id, {
          protocolVersion: negotiateLegacyVersion(params?.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          ...(instructions ? { instructions } : {}),
        });
      }
      return;
    case "notifications/initialized":
      // Nothing to do — the client's details were kept at `initialize`.
      return;
    case "notifications/cancelled":
      // The client gave up on a request (Claude Code: the user stopped a
      // backgrounded call, or a tool timeout fired). Aborting closes the
      // tool's one-shot control-socket connection, which ends a server-side
      // wait instead of leaving it running to its own timeout.
      inflight.get(params?.requestId)?.abort();
      return;
    case "tools/list":
      if (!isNotification) {
        const host = context.host;
        respondResult(
          id,
          "tools/list",
          {
            tools: TOOLS.map((t) => ({
              name: t.name,
              description: toolDescription(t, host),
              inputSchema: t.inputSchema,
            })),
          },
          claim,
        );
      }
      return;
    case "tools/call":
      if (!isNotification) await handleToolsCall(id, params, claim);
      return;
    case "tasks/get":
    case "tasks/cancel":
    case "tasks/update":
      if (!isNotification) await handleTasks(id, method, params, claim);
      return;
    default:
      // Unsupported methods (resources/*, prompts/*, ...) — this server
      // declares no capability for them, so a spec-compliant client won't
      // call them; a "Method not found" error is the safe response if one
      // does, and notifications for unknown methods are silently ignored
      // per the spec (never a response, since there's no `id` to reply to).
      if (!isNotification) respondError(id, -32601, `Method not found: ${method}`);
      return;
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newlineIndex = buffer.indexOf("\n");
  while (newlineIndex !== -1) {
    const line = buffer.slice(0, newlineIndex);
    buffer = buffer.slice(newlineIndex + 1);
    newlineIndex = buffer.indexOf("\n");
    if (line.trim() === "") continue;

    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // Malformed JSON with no way to recover an `id` to reply to —
      // logged to stderr (never stdout, which is protocol-only) and
      // otherwise ignored, same fail-safe posture as forwarder.mjs.
      process.stderr.write(`mullion-mcp: malformed message, ignoring: ${line}\n`);
      continue;
    }
    void handleMessage(message).catch((err) => {
      process.stderr.write(
        `mullion-mcp: unhandled error: ${err instanceof Error ? err.stack : err}\n`,
      );
    });
  }
});

process.stdin.on("end", () => process.exit(0));
