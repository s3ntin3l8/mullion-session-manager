// core-common.mjs — the small primitives every command module shares: the usage error, the stdin readers, and the argument/session helpers.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { isMissingIdError, resolveOwnSessionId } from "./client.mjs";

/** Reads a whole stream (io.stdin in production, a fake in tests) as UTF-8. */
function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

/** Read all of stdin as a string. Used for --flag/- piped input. */
function readStdin() {
  return readAll(process.stdin);
}

export class CliUsageError extends Error {}
function withSessionId(body, opts) {
  return opts.session !== undefined ? { ...body, sessionId: opts.session } : body;
}
/** Issue #1457 — mirrors the MCP client's own ownSessionId retry (issue
 * #1291/#1292, src/mcp/client.mjs): on an auth-disabled host every
 * connection resolves to full scope with no pinned session
 * (control-socket.ts's resolveHandshake), so the "omit it, get your own"
 * shape a session-scope-reachable op supports 400s there instead. Retries
 * ONCE, only on the exact missing-id error, substituting
 * `MULLION_SESSION_ID` — never an eager substitution, so a healthy
 * session-scoped connection (the common case) takes no extra round trip.
 * Callers skip this entirely when an id was already supplied explicitly
 * (see sessionCommands.get/spawn-child in core-session.mjs and the
 * browserCommands loop in core-browser.mjs),
 * same as getScrollback/spawnChildSession's own "id already supplied, skip
 * the whole fallback" shape in mcp/client.mjs. */
async function requestOwnSessionFallback(
  client,
  op,
  body,
  io,
  missingIdMessage,
  buildRetryBody,
  reqOpts,
) {
  try {
    return await client.request(op, body, ...(reqOpts ? [reqOpts] : []));
  } catch (err) {
    if (!isMissingIdError(err, missingIdMessage)) throw err;
    const ownId = resolveOwnSessionId(io.env);
    if (ownId === undefined) throw err;
    return client.request(op, buildRetryBody(ownId), ...(reqOpts ? [reqOpts] : []));
  }
}
/** #1570 — the project counterpart of requestOwnSessionFallback, for an op
 * that defaults to the caller's own project (resolveTargetProjectId): on the
 * exact "'projectId' is required" 400 of a full-scope connection, resolves
 * the project from `MULLION_SESSION_ID`'s own session row and retries ONCE
 * with it, plus whatever `buildRetryBody(ownSessionId, projectId)` returns
 * (mcp/client.mjs's requestOwnProject is the MCP twin). A failed lookup
 * rethrows the original error rather than masking it. */
async function requestOwnProjectFallback(client, op, body, io, buildRetryBody) {
  try {
    return await client.request(op, body);
  } catch (err) {
    if (!isMissingIdError(err, "'projectId' is required")) throw err;
    const ownId = resolveOwnSessionId(io.env);
    if (ownId === undefined) throw err;
    let session;
    try {
      session = await client.request("sessions.get", { sessionId: ownId });
    } catch {
      throw err;
    }
    const projectId = session?.projectId;
    if (projectId === undefined || projectId === null) throw err;
    return client.request(op, buildRetryBody(ownId, String(projectId)));
  }
}
function requireOne(args, label) {
  const value = args[0];
  if (value === undefined) throw new CliUsageError(`${label} is required`);
  return value;
}

export { readAll };
export { readStdin };
export { requireOne };
export { withSessionId };
export { requestOwnSessionFallback };
export { requestOwnProjectFallback };
