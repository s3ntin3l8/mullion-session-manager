// Asking the human before an irreversible tool call: MCP elicitation, which
// the client shows as a dialog (Claude Code draws it in the terminal), and
// which, in Claude Code, Mullion's dashboard already flags as a session
// blocked on a human (its Elicitation hook, attention-detect.ts; no other
// adapter registers one).
//
// Which tools ask, and when, is decided in the tool handlers (tools.mjs,
// dock-config-tools.mjs, task-tools.mjs) through `confirmDestructive` below:
// it asks ONLY when all of these hold, and otherwise does nothing at all (no
// extra control-socket call), so the tool behaves exactly as before:
//   - the launching adapter set MULLION_MCP_CONFIRM=1 (`ctx.confirm`): the
//     sessions.confirmDestructiveMcpTools setting is on and the session is
//     neither a Task Master session nor an agent-spawned child;
//   - the client declared form elicitation in `initialize`;
//   - for a full-scope-only op, this connection really is full scope (asked
//     once via the connection.info op); at session scope the op would 403
//     anyway, so asking first would only waste the human's time.
//
// A guardrail against an agent's own mistake, NOT a security boundary: the
// `mullion` CLI on the session's PATH reaches the same ops without asking.
// The form only ever asks yes/no; it never collects anything else, and never
// a secret.

/** The answer an MCP client gives when it supports form elicitation. In
 * 2025-06-18 the capability was a bare `elicitation: {}` (form was the only
 * mode); 2025-11-25 lists modes, so a `{ url: {} }`-only client can't show a
 * form. */
export function supportsFormElicitation(clientCapabilities) {
  const elicitation = clientCapabilities?.elicitation;
  if (elicitation === null || typeof elicitation !== "object") return false;
  return Object.keys(elicitation).length === 0 || elicitation.form !== undefined;
}

/** Whether this call should ask at all (before any scope check). A missing
 * ctx (a handler called directly, as older tests do) never asks. */
export function wantsConfirm(ctx) {
  return (
    ctx?.confirm === true &&
    typeof ctx.request === "function" &&
    supportsFormElicitation(ctx.clientCapabilities)
  );
}

/** The error a tool call ends with when the human did not say yes. Worded
 * for the agent reading it: a declined action is a decision, not a glitch. */
export function declinedError(action, reason) {
  return new Error(
    `The human declined ${action}; do not retry it or work around it — ask them.` +
      (reason ? ` (${reason})` : ""),
  );
}

/**
 * Asks the human to confirm `action`, and resolves only on an explicit yes.
 * A decline, a cancel, a timeout or a client error all reject with
 * declinedError, so the caller's op never runs.
 *
 * LEGACY ERA ONLY: this sends a server->client `elicitation/create` request
 * (protocol 2025-11-25 and earlier, what this server speaks today). The
 * 2026-07-28 revision forbids server->client requests; there a tool returns
 * an `InputRequiredResult` with `inputRequests` and the client retries the
 * call with `inputResponses` (the protocol spike's docs/mcp-protocol.md, PR
 * #3642, Q3). Issue #3640
 * (dual-era) adds that path here, so every tool that asks keeps calling
 * this one function.
 *
 * @param {{ request: Function }} ctx the per-call context (request-context.mjs)
 * @param {{ message: string, action: string }} options
 */
export async function confirmWithHuman(ctx, { message, action }) {
  let result;
  try {
    result = await ctx.request("elicitation/create", {
      mode: "form",
      message: stripControlChars(message),
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: stripControlChars(`Yes, ${action}`) },
        },
        required: ["confirm"],
      },
    });
  } catch (err) {
    throw declinedError(action, err instanceof Error ? err.message : String(err));
  }
  if (result?.action === "accept" && result?.content?.confirm === true) return;
  const how =
    result?.action === "cancel"
      ? "the dialog was dismissed"
      : result?.action === "accept"
        ? "confirm was not ticked"
        : undefined;
  throw declinedError(action, how);
}

/** The question carries agent- and user-authored text (a session name, a
 * task title, a dock control's command), and the CLI draws it in a terminal:
 * an escape sequence in that text could redraw the dialog. Every C0/C1
 * control character (newline included) becomes a space. */
export function stripControlChars(text) {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

// connection.info's answer, per client, for this process's lifetime: a
// connection's scope is fixed by its token, which never changes for a
// running MCP server. Only a successful answer is kept.
const scopeCache = new WeakMap();

/** Whether a full-scope-only tool should ask on `client`'s connection. Only
 * a definite answer skips the question: `session` scope (the op will 403),
 * or the control socket's own "unknown op" 404 (an older primary behind a
 * relay, whose connections are session scope anyway). Any other failure —
 * a transport error, some other refusal — asks: failing closed, the same way
 * a failed cheap read still asks. Neither failure is cached. */
export async function isFullScopeConnection(client) {
  if (scopeCache.has(client)) return scopeCache.get(client) === "full";
  try {
    const info = await client.connectionInfo();
    const scope = info?.scope;
    if (scope === "full" || scope === "session") scopeCache.set(client, scope);
    return scope === "full";
  } catch (err) {
    const { status, message } = /** @type {{ status?: unknown, message?: unknown }} */ (err ?? {});
    const unknownOp =
      status === 404 && typeof message === "string" && message.startsWith("unknown op");
    return !unknownOp;
  }
}

/**
 * The gate every destructive tool calls before its op. Does nothing unless
 * the call should ask (see the header); otherwise builds the message with one
 * cheap read (`describe`, falling back to `fallback` when that read fails —
 * a failed read never skips the question) and asks. `describe` resolves
 * `null` only when its read proved the op will refuse (nothing to confirm).
 *
 * @param {object | undefined} ctx a missing ctx never asks
 * @param {object} client
 * @param {{ action: string, describe: () => Promise<string | null>, fallback: string,
 *   fullScopeOnly?: boolean }} options
 */
export async function confirmDestructive(
  ctx,
  client,
  { action, describe, fallback, fullScopeOnly },
) {
  if (!wantsConfirm(ctx)) return;
  if (fullScopeOnly && !(await isFullScopeConnection(client))) return;
  let message;
  try {
    message = await describe();
  } catch {
    message = fallback;
  }
  if (message === null) return;
  await confirmWithHuman(ctx, { message, action });
}

/** Appended to each asking tool's description, so the agent expects the
 * dialog and reads a decline as final. */
export const CONFIRM_NOTE =
  " May first ask the human to confirm (a dialog in your CLI); if they decline, the call fails " +
  "— do not retry it or work around it, ask them.";

/** `<kind> <id> "<name>" (<status>)` for a confirm message, from whatever a
 * cheap read returned; missing parts are left out. */
export function describeTarget(kind, id, row) {
  const rawName = row?.name ?? row?.title;
  const name =
    typeof rawName === "string" && rawName.length > 0
      ? ` "${rawName.length > 80 ? `${rawName.slice(0, 79)}…` : rawName}"`
      : "";
  const status = typeof row?.status === "string" ? ` (${row.status})` : "";
  return `${kind} ${id}${name}${status}`;
}

/** kill_child_session's confirm: names the child from one sessions.get. */
export function confirmKillChild(ctx, client, id) {
  return confirmDestructive(ctx, client, {
    action: `killing session ${id}`,
    describe: async () =>
      `Kill ${describeTarget("child session", id, await client.getSession(id))}? ` +
      "Its agent stops and its terminal closes.",
    fallback: `Kill child session ${id}? Its agent stops and its terminal closes.`,
  });
}

/** delete_device's confirm. Full scope only: at session scope the op 403s,
 * so there is nothing to ask. */
export function confirmDeleteDevice(ctx, client, deviceId) {
  return confirmDestructive(ctx, client, {
    action: `deleting device ${deviceId}`,
    fullScopeOnly: true,
    describe: async () =>
      `Permanently delete ${describeTarget("device", deviceId, await client.getDevice(deviceId))}? ` +
      "Its row is removed from every list (stop_device would keep it).",
    fallback: `Permanently delete device ${deviceId}? Its row is removed from every list.`,
  });
}
