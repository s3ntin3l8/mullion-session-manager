// The browser tools (`use_browser` and its alias `browser_action`), split out
// of tools.mjs's registry to keep that file under its size ceiling. Same
// entry shape as every other tool there.

import path from "node:path";
import { browserToolResult } from "./browser-screenshot.mjs";
import { UPLOAD_MAX_FILES } from "../cli/browser-protocol.mjs";

const BROWSER_ROUTING_NOTE =
  "Drives this session's Mullion browser pane (launched on demand; the human can open it in the dashboard) — the default browser for the project's own app: localhost, dev servers, previews, UI checks. ";

export const useBrowser = {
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

export const browserAction = {
  ...useBrowser,
  name: "browser_action",
  description: `Alias of use_browser. ${useBrowser.description}`,
};
