import fs from "node:fs";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";

/** Whether `file` exists HERE and is the server's saved copy: same sha256
 * (the server's `savedSha256`). A CLI on another machine can find a
 * different file at the same path; this tells them apart. */
async function isSavedCopyHere(file, sha256) {
  if (typeof file !== "string" || typeof sha256 !== "string" || !fs.existsSync(file)) return false;
  try {
    const hash = createHash("sha256");
    await pipeline(fs.createReadStream(file), hash);
    return hash.digest("hex") === sha256;
  } catch {
    return false;
  }
}

// `mullion browser <action>` subcommands, split out of core.mjs (which has a
// size ceiling). The arg parsing and request plumbing live in core-flags.mjs
// and core-common.mjs and hands them in, so nothing here imports core.mjs back
// (a cycle would hit the temporal dead zone at module evaluation).

/**
 * @param {{
 *   BROWSER_ACTIONS: Record<string, unknown>,
 *   parseBrowserArgs: (action: string, args: string[]) => { body: any, cliFlags: any },
 *   formatBrowserResult: (action: string, result: any) => string,
 *   withSessionId: (body: any, opts: any) => any,
 *   requestOwnSessionFallback: (...args: any[]) => Promise<any>,
 *   CliUsageError: new (message: string) => Error,
 * }} deps
 */
export function buildBrowserCommands(deps) {
  const {
    BROWSER_ACTIONS,
    parseBrowserArgs,
    formatBrowserResult,
    withSessionId,
    requestOwnSessionFallback,
    CliUsageError,
  } = deps;
  const browserCommands = {};
  for (const action of Object.keys(BROWSER_ACTIONS)) {
    browserCommands[action] = async (client, args, opts, io) => {
      const { body, cliFlags } = parseBrowserArgs(action, args);
      const op = body.by !== undefined ? "browser.find" : "browser.action";
      const send = (reqBody) =>
        opts.session !== undefined
          ? client.request(op, reqBody)
          : requestOwnSessionFallback(
              client,
              op,
              reqBody,
              io,
              "'sessionId' is required",
              (ownId) => ({ ...reqBody, sessionId: ownId }),
            );
      const requestBody = withSessionId(body, opts);
      let result;
      try {
        result = await send(requestBody);
      } catch (err) {
        // `--out` asks for a save only to copy the file locally; when the
        // save is refused (an older agent, a stale binding, an exited
        // session), the base64 `contents` path it used before still works.
        if (!cliFlags.impliedSave || !(err?.status >= 400)) throw err;
        result = await send({ ...requestBody, save: false });
      }
      // `json: result` carries the raw response through even on this branch —
      // not just `{screenshot}` — so a future field the server adds to the
      // screenshot response isn't silently dropped from `--json` output.
      if (action === "screenshot")
        return { screenshot: result.screenshot, outPath: cliFlags.out, json: result };
      // Issue #381 (3.10) — reuses that exact same write path: runCommand's
      // `outcome.screenshot`/`outcome.outPath` branch decodes base64 and
      // writes it to disk. `screenshot` here just names that shared "binary
      // payload to write out" channel, not the screenshot action itself — the
      // download response has no `screenshot` field of its own.
      if (action === "download" && cliFlags.out !== undefined) {
        const first = result.downloads?.[0];
        if (!first) throw new CliUsageError("no downloads available to write to --out");
        // The saved copy is on the browser's host, which is usually this one
        // (the browser runs where the session does): copy the file, any size.
        // Only a CLI on another machine falls back to the 1 MiB base64.
        if (await isSavedCopyHere(first.savedPath, first.savedSha256)) {
          fs.copyFileSync(first.savedPath, cliFlags.out);
          return { json: result, text: `Saved ${first.filename} to ${cliFlags.out}` };
        }
        if (first.contents === undefined) {
          throw new CliUsageError(
            "download response has no 'contents' field to write (did the file exceed --max-bytes?)",
          );
        }
        return { screenshot: first.contents, outPath: cliFlags.out, json: result };
      }
      return { json: result, text: formatBrowserResult(action, result) };
    };
  }

  // `mullion browser unbind`: the way out of a "binding unavailable" browser (its
  // checkout or host is gone) — drops the session's binding so the next browser
  // call resolves the session's current host and checkout.
  browserCommands.unbind = async (client, args, opts, io) => {
    if (args.length > 0) throw new CliUsageError("browser unbind takes no arguments");
    const body = withSessionId({}, opts);
    const result =
      opts.session !== undefined
        ? await client.request("browser.unbind", body)
        : await requestOwnSessionFallback(
            client,
            "browser.unbind",
            body,
            io,
            "'sessionId' is required",
            (ownId) => ({ ...body, sessionId: ownId }),
          );
    const text =
      result.unbound > 0
        ? "Browser unbound; the next browser command re-binds to the session's current host and checkout."
        : "This session had no browser binding.";
    return { json: result, text };
  };

  return browserCommands;
}

// ---------------------------------------------------------------------------
// Output formatting (moved here from core.mjs, which re-exports it)
// ---------------------------------------------------------------------------

export function formatRefTable(elements) {
  if (!elements || elements.length === 0) return "(no elements)";
  const columns = ["ref", "role", "name"];
  const rows = elements.map((e) => columns.map((c) => String(e[c] ?? "")));
  const widths = columns.map((c, i) => Math.max(c.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  return [line(columns), ...rows.map(line)].join("\n");
}

/** Refs are invalidated by the next navigation or snapshot/find call
 * (browser-automation.ts) — every non-JSON render of a ref table exists so
 * an agent can copy one straight into its next command; state this loudly
 * here since it's the single most likely footgun (plan doc). */
export const REF_INVALIDATION_NOTE =
  "(refs are invalidated by the next navigate/snapshot/find call)";

export function formatBrowserResult(action, result) {
  if (action === "find") {
    return `${result.matchCount} match(es)\n\n${formatRefTable(result.elements)}\n\n${REF_INVALIDATION_NOTE}`;
  }
  if (action === "console") {
    const logs = result.logs ?? [];
    if (logs.length === 0) return "(no console output)";
    return logs.map((l) => `[${l.type}] ${l.text}`).join("\n");
  }
  if (action === "errors") {
    const errors = result.errors ?? [];
    if (errors.length === 0) return "(no errors)";
    return errors.map((e) => e.stack ?? e.message).join("\n---\n");
  }
  if (action === "eval") {
    return typeof result.result === "string" ? result.result : JSON.stringify(result.result);
  }
  if (action === "get") {
    return JSON.stringify(
      { text: result.text, value: result.value, checked: result.checked },
      null,
      2,
    );
  }
  if (action === "download") {
    const downloads = result.downloads ?? [];
    if (downloads.length === 0) return "(no downloads)";
    return downloads
      .map(
        (d) =>
          `${d.filename}  ${d.size}b  ${d.savedPath ?? d.path}` +
          (d.truncated ? "  (truncated — exceeds --max-bytes)" : ""),
      )
      .join("\n");
  }
  const uploaded = action === "upload" ? `Uploaded: ${(result.uploaded ?? []).join(", ")}\n\n` : "";
  const tree = result.snapshot?.tree ?? "";
  const table = formatRefTable(result.snapshot?.elements ?? []);
  return `${uploaded}${tree}\n\n${table}\n\n${REF_INVALIDATION_NOTE}`;
}
