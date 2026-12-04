// The wait-argument helpers the MCP wait tools share (wait_for_session,
// wait_for_output, prompt_session, wait_for_dock_output, wait_for_review): the
// client-dependent default, the per-call cap and the description sentence that
// states them. Split out of tools.mjs (issue #3689); tools.mjs re-exports them.

import { WAIT_MAX_TIMEOUT_MS } from "../cli/client.mjs";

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
 * a timeout (prompt_session continues with wait_for_session).
 * `longSeconds`/`shortSeconds` override the default for a tool whose wait is
 * longer by nature (wait_for_review), the same override normalizeWaitArgs
 * takes. */
export function waitDefaultNote(
  host,
  {
    again = "call it again",
    env = process.env,
    longSeconds = LONG_WAIT_DEFAULT_SECONDS,
    shortSeconds = WAIT_DEFAULT_SECONDS,
  } = {},
) {
  const cap = toolTimeoutCapMs(env);
  const capSeconds = cap === undefined ? undefined : Math.floor(cap / 1000);
  const limit = (seconds) => (capSeconds === undefined ? seconds : Math.min(seconds, capSeconds));
  const max = limit(WAIT_MAX_TIMEOUT_MS / 1000);
  const capNote =
    capSeconds !== undefined && capSeconds < WAIT_MAX_TIMEOUT_MS / 1000
      ? ` Your client limits a single tool call (MCP_TOOL_TIMEOUT), so no wait here runs past ${capSeconds}s.`
      : "";
  return backgroundsLongCalls(host)
    ? `The default timeout is ${limit(longSeconds)}s (max ${max}): prefer one long ` +
        "call to repeated short ones — in the main conversation a call still running after two " +
        "minutes (or at once, where it runs as an MCP task) moves to the background and you are " +
        "told when it settles, so keep working " +
        `meanwhile. On timedOut:true ${again}.${capNote}`
    : `The default timeout is ${limit(shortSeconds)}s so it fits an MCP tool-call budget: ` +
        `on timedOut:true ${again === "call it again" ? "just call it again" : again}.${capNote}`;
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
export function normalizeWaitArgs(
  args,
  ctx,
  env = process.env,
  { longSeconds = LONG_WAIT_DEFAULT_SECONDS, shortSeconds = WAIT_DEFAULT_SECONDS } = {},
) {
  // A task (tasks.mjs, `ctx.task`) holds no call open: it gets the long
  // default too, and no client per-call cap applies to it.
  const fallback = ctx?.task || backgroundsLongCalls(ctx?.host) ? longSeconds : shortSeconds;
  const seconds = typeof args?.timeoutSeconds === "number" ? args.timeoutSeconds : fallback;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error("timeoutSeconds must be a positive number");
  }
  let timeoutMs = Math.min(Math.round(seconds * 1000), WAIT_MAX_TIMEOUT_MS);
  const cap = ctx?.task ? undefined : toolTimeoutCapMs(env);
  if (cap !== undefined) timeoutMs = Math.min(timeoutMs, cap);
  return { until: args?.until, timeoutMs };
}

const WAIT_TIMEOUT_PROP = {
  type: "number",
  description: "Max seconds to wait (max 3600; the default is in the tool description).",
};

export { WAIT_TIMEOUT_PROP };
