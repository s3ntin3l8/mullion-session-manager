// `mullion show-html <file> --title <t>` — show a static HTML/CSS/inline-SVG
// file in a dashboard pane for THIS session (the `show_html` MCP tool's CLI
// twin). It reaches the primary over the control socket (or the relay on a
// remote host) and can only ever write the caller's own session: the target is
// the connection's pinned session, there is no --session override.

import fs from "node:fs";
import { CliUsageError, requestOwnSessionFallback } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";

/** Mirrors HTML_ITEM_MAX_BYTES in src/services/session-html-items.ts. */
export const SHOW_HTML_MAX_BYTES = 512 * 1024;

export async function runShowHtml(client, args, _opts, io = { env: process.env }) {
  const { flags, rest } = extractFlags(args, { title: "string" });
  if (rest.length !== 1) throw new CliUsageError("usage: mullion show-html <file> --title <title>");
  if (flags.title === undefined || flags.title.trim() === "") {
    throw new CliUsageError("--title is required");
  }
  let html;
  try {
    html = fs.readFileSync(rest[0], "utf8");
  } catch (err) {
    throw new CliUsageError(`cannot read ${rest[0]}: ${err.code ?? err.message}`);
  }
  if (Buffer.byteLength(html, "utf8") > SHOW_HTML_MAX_BYTES) {
    throw new CliUsageError(`${rest[0]} is larger than 512 KiB`);
  }
  const body = { title: flags.title, html };
  const result = await requestOwnSessionFallback(
    client,
    "sessions.show_html",
    body,
    io,
    "'sessionId' is required",
    (sessionId) => ({ ...body, sessionId }),
  );
  return { text: `shown in the dashboard: "${result.title}" (item ${result.id})` };
}
