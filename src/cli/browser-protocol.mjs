// The browser action protocol's client-visible limits, in one place.
//
// The server (src/services/browser-automation-actions.ts) clamps a `download`
// wait with these, and the MCP client (src/mcp/client.mjs) sizes its own
// hook-socket timeout from them: a client timer shorter than the wait the
// server allows fails a download the server would still have returned. Plain
// ESM on purpose, like review-protocol.mjs: src/mcp and src/cli are copied
// into dist/ verbatim, so they cannot import a compiled TypeScript module.

/** The `download` action's default wait for a download to arrive. */
export const DOWNLOAD_DEFAULT_TIMEOUT_MS = 30_000;
/** The longest `download` wait; a larger `timeout_ms` is clamped down to it. */
export const DOWNLOAD_MAX_TIMEOUT_MS = 120_000;

/** `upload` limits: how many files one call may set, and how big each may be. */
export const UPLOAD_MAX_FILES = 10;
export const UPLOAD_MAX_FILE_BYTES = 100 * 1024 * 1024;

/** The MCP client's floor for any browser action, and the margin it adds on
 * top of an action's own server-side wait (the trailing snapshot, the save). */
export const BROWSER_ACTION_BASE_TIMEOUT_MS = 30_000;
const BROWSER_ACTION_MARGIN_MS = 10_000;
/** `upload` may wait for a file chooser and then read up to 10 large files. */
export const UPLOAD_ACTION_TIMEOUT_MS = 60_000;

/** Clamps a `download` `timeout_ms`: default when absent, never above the cap. */
export function clampDownloadTimeoutMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DOWNLOAD_DEFAULT_TIMEOUT_MS;
  return Math.max(0, Math.min(value, DOWNLOAD_MAX_TIMEOUT_MS));
}

/**
 * How long a client should wait for one browser action's reply: the base
 * timeout, or the action's own server-side wait plus a margin when that is
 * longer. `download` waits `clampDownloadTimeoutMs(timeout_ms)`; a numeric
 * `wait` waits its value (bounded by the same cap, so a client never hangs
 * for an arbitrary agent-supplied number).
 */
export function browserActionTimeoutMs(payload) {
  let serverWait = 0;
  if (payload?.action === "upload") return UPLOAD_ACTION_TIMEOUT_MS;
  if (payload?.action === "download") {
    serverWait = clampDownloadTimeoutMs(payload.timeout_ms);
  } else if (payload?.action === "wait" && payload.value !== undefined) {
    const n = Number(payload.value);
    if (Number.isFinite(n) && n > 0) serverWait = Math.min(n, DOWNLOAD_MAX_TIMEOUT_MS);
  }
  return Math.max(BROWSER_ACTION_BASE_TIMEOUT_MS, serverWait + BROWSER_ACTION_MARGIN_MS);
}
