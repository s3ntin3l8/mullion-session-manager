// core-browser.mjs — the browser subcommand — its action table, its argument parser, and the command table it builds.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import path from "node:path";
import { buildBrowserCommands, formatBrowserResult } from "./browser-commands.mjs";
import { CliUsageError, requestOwnSessionFallback, withSessionId } from "./core-common.mjs";
import { extractFlags } from "./core-flags.mjs";

// ---------------------------------------------------------------------------
// Browser subcommand — table-driven so every action shares one parser/
// dispatcher/formatter rather than 20 hand-written branches (#379's deferred
// surface, see the plan doc — every action gets real coverage here, table
// entries and all).
// ---------------------------------------------------------------------------

// RefOrSelector actions (browser-automation.ts) — whether a --ref/--selector
// target is required, optional, or not applicable at all.
const NO_TARGET = "none";
const REQUIRED_TARGET = "required";
const OPTIONAL_TARGET = "optional";

const WAIT_UNTIL_VALUES = ["load", "domcontentloaded", "networkidle", "commit"];

// Issue #382 (3.11) — `frameAllowed: true` marks the actions whose server
// side (browser-automation.ts's executeBrowserAction/executeBrowserFind)
// accepts a `frame` field (a CSS selector for an iframe host element,
// scoping the action to that iframe's own document). Actions with no such
// marker (navigate, dialog, screenshot, console, errors) are page-or-
// manager-level by nature and reject --frame client-side, matching the
// server's own 400 for the same case.
export const BROWSER_ACTIONS = {
  navigate: {
    positional: [{ name: "url", required: true }],
    flags: { "wait-until": "string" },
    target: NO_TARGET,
  },
  snapshot: { target: NO_TARGET, frameAllowed: true },
  click: { target: REQUIRED_TARGET, frameAllowed: true },
  fill: {
    positional: [{ name: "value", required: true }],
    target: REQUIRED_TARGET,
    frameAllowed: true,
  },
  // press/type target is OPTIONAL, not required, unlike fill: with no
  // --ref/--selector, executeBrowserAction (browser-automation.ts) falls
  // back to page.keyboard.press/type(value) — a global key action, not an
  // error. Making the CLI stricter than that would leave that legitimate,
  // server-supported invocation permanently unreachable from this
  // transport (Hermes/code review, PR #402). `frameAllowed` is true, but
  // parseBrowserArgs additionally requires --ref/--selector whenever
  // --frame is given for these two — the keyboard fallback has no
  // frame-scoped analogue (issue #382).
  press: {
    positional: [{ name: "value", required: true }],
    target: OPTIONAL_TARGET,
    frameAllowed: true,
  },
  type: {
    positional: [{ name: "value", required: true }],
    target: OPTIONAL_TARGET,
    frameAllowed: true,
  },
  select: {
    positional: [{ name: "value", required: true, variadic: true }],
    target: REQUIRED_TARGET,
    frameAllowed: true,
  },
  check: { target: REQUIRED_TARGET, frameAllowed: true },
  uncheck: { target: REQUIRED_TARGET, frameAllowed: true },
  wait: {
    positional: [{ name: "value", required: false }],
    target: OPTIONAL_TARGET,
    frameAllowed: true,
  },
  // dialog's value is optional, not required: executeBrowserAction's
  // "dialog" case has an explicit else branch for an omitted value that
  // CLEARS the pending dialogAction/dialogText — a real, intentional
  // invocation this transport must not make unreachable.
  dialog: {
    positional: [{ name: "value", required: false, enum: ["accept", "dismiss"] }],
    flags: { text: "string" },
    target: NO_TARGET,
  },
  hover: { target: REQUIRED_TARGET, frameAllowed: true },
  scroll: {
    positional: [{ name: "value", required: false, enum: ["top", "bottom"] }],
    flags: { x: "number", y: "number" },
    target: OPTIONAL_TARGET,
    frameAllowed: true,
  },
  // get's target is optional too: with no --ref/--selector,
  // executeBrowserAction returns page.content() (the whole page's HTML)
  // instead of erroring.
  get: { target: OPTIONAL_TARGET, frameAllowed: true },
  // Paths are resolved here, against the CLI's own cwd (see browser-commands.mjs).
  upload: {
    positional: [{ name: "files", required: true, variadic: true }],
    target: REQUIRED_TARGET,
    frameAllowed: true,
  },
  // minLength: 1 mirrors agentActionSchema's own `script`/(find's `value`)
  // constraint (browser-automation.ts) — reject the empty string here
  // rather than round-tripping a 400.
  eval: {
    positional: [{ name: "script", required: true, minLength: 1 }],
    target: NO_TARGET,
    frameAllowed: true,
  },
  screenshot: { flags: { out: "string" }, target: NO_TARGET },
  console: { target: NO_TARGET },
  errors: { target: NO_TARGET },
  find: {
    positional: [{ name: "value", required: true, minLength: 1 }],
    flags: { by: "string", name: "string", limit: "number" },
    target: NO_TARGET,
    isFind: true,
    frameAllowed: true,
  },
  // Issue #381 (3.10) — page-or-manager-level, like screenshot/console/
  // errors above: no --frame (frameAllowed omitted, defaults to false) and
  // no --ref/--selector target. `--out` writes the first (newest) download's
  // base64 `contents` to disk, reusing the exact same write path as
  // screenshot's own --out handling below — see the browserCommands loop.
  download: {
    flags: {
      out: "string",
      timeout: "number",
      contents: "boolean",
      "max-bytes": "number",
      save: "boolean",
    },
    target: NO_TARGET,
  },
};

const FIND_BY_VALUES = ["text", "role", "label", "placeholder", "testid"];

/**
 * Parses one `mullion browser <action> ...` invocation's own args (already
 * past the action name) into the request body `executeBrowserAction`/
 * `executeBrowserFind` expect, per BROWSER_ACTIONS' table. Throws
 * CliUsageError for anything the server-side ajv schema would also reject
 * (missing required value, invalid enum, out-of-range `limit`) — failing
 * fast client-side rather than round-tripping a 400, per the plan.
 */
export function parseBrowserArgs(action, args) {
  const spec = BROWSER_ACTIONS[action];
  if (!spec) throw new CliUsageError(`unknown browser action: ${action}`);

  const flagSpec = { ref: "string", selector: "string", frame: "string", ...(spec.flags ?? {}) };
  const { flags, rest } = extractFlags(args, flagSpec);

  if (flags.ref !== undefined && flags.selector !== undefined) {
    throw new CliUsageError("--ref and --selector are mutually exclusive");
  }
  if (spec.target === NO_TARGET && (flags.ref !== undefined || flags.selector !== undefined)) {
    throw new CliUsageError(`'${action}' does not take --ref or --selector`);
  }
  // Issue #382 (3.11) — fail fast client-side, matching this file's
  // existing --ref/--selector rejection above, rather than round-tripping a
  // 400 the server would also produce (browser-automation.ts's own
  // FRAME_DISALLOWED_ACTIONS guard).
  if (flags.frame !== undefined && !spec.frameAllowed) {
    throw new CliUsageError(`'${action}' does not take --frame`);
  }
  // press/type's no-target fallback (page.keyboard.press/type) has no
  // frame-scoped analogue — same reasoning as executeBrowserAction's own
  // runtime guard for this case.
  if (
    flags.frame !== undefined &&
    (action === "press" || action === "type") &&
    flags.ref === undefined &&
    flags.selector === undefined
  ) {
    throw new CliUsageError(`'${action}' with --frame requires --ref or --selector`);
  }

  const positionalSpecs = spec.positional ?? [];
  const values = {};
  let cursor = 0;
  for (const posSpec of positionalSpecs) {
    if (posSpec.variadic) {
      const collected = rest.slice(cursor);
      if (posSpec.required && collected.length === 0) {
        throw new CliUsageError(`'${posSpec.name}' requires at least one value`);
      }
      values[posSpec.name] = collected;
      cursor = rest.length;
      continue;
    }
    const raw = rest[cursor];
    if (raw === undefined) {
      if (posSpec.required) throw new CliUsageError(`'${posSpec.name}' is required`);
      continue;
    }
    if (posSpec.enum && !posSpec.enum.includes(raw)) {
      throw new CliUsageError(`'${posSpec.name}' must be one of: ${posSpec.enum.join(", ")}`);
    }
    if (posSpec.minLength !== undefined && raw.length < posSpec.minLength) {
      throw new CliUsageError(`'${posSpec.name}' must not be empty`);
    }
    values[posSpec.name] = raw;
    cursor++;
  }
  if (cursor < rest.length) {
    throw new CliUsageError(`unexpected argument: ${rest[cursor]}`);
  }

  if (spec.target === REQUIRED_TARGET && flags.ref === undefined && flags.selector === undefined) {
    throw new CliUsageError(`'${action}' requires --ref or --selector`);
  }

  if (spec.isFind) {
    if (flags.by === undefined) throw new CliUsageError("'find' requires --by");
    if (!FIND_BY_VALUES.includes(flags.by)) {
      throw new CliUsageError(`--by must be one of: ${FIND_BY_VALUES.join(", ")}`);
    }
    if (
      flags.limit !== undefined &&
      (!Number.isInteger(flags.limit) || flags.limit < 1 || flags.limit > 50)
    ) {
      throw new CliUsageError("--limit must be an integer between 1 and 50");
    }
    const body = { by: flags.by, value: values.value };
    if (flags.name !== undefined) body.name = flags.name;
    if (flags.limit !== undefined) body.limit = flags.limit;
    if (flags.frame !== undefined) body.frame = flags.frame;
    return { body, cliFlags: {} };
  }

  const body = { action };
  let impliedSave = false;
  if (flags.ref !== undefined) body.ref = flags.ref;
  if (flags.selector !== undefined) body.selector = flags.selector;
  if (flags.frame !== undefined) body.frame = flags.frame;

  switch (action) {
    case "navigate":
      body.url = values.url;
      if (flags["wait-until"] !== undefined) {
        if (!WAIT_UNTIL_VALUES.includes(flags["wait-until"])) {
          throw new CliUsageError(`--wait-until must be one of: ${WAIT_UNTIL_VALUES.join(", ")}`);
        }
        body.wait_until = flags["wait-until"];
      }
      break;
    case "fill":
    case "press":
    case "type":
      body.value = values.value;
      break;
    case "select":
      body.value = values.value.length === 1 ? values.value[0] : values.value;
      break;
    case "wait":
      if (values.value !== undefined) body.value = values.value;
      break;
    case "dialog":
      if (values.value !== undefined) body.value = values.value;
      if (flags.text !== undefined) body.text = flags.text;
      break;
    case "scroll":
      if (values.value !== undefined) body.value = values.value;
      if (flags.x !== undefined) body.x = flags.x;
      if (flags.y !== undefined) body.y = flags.y;
      break;
    case "eval":
      body.script = values.script;
      break;
    case "upload":
      body.files = values.files.map((f) => path.resolve(f));
      break;
    case "download":
      // --out copies the saved file when it is on this machine (browser-commands.mjs).
      if (flags.save !== undefined || flags.out !== undefined) body.save = flags.save ?? true;
      if (flags.save === undefined && flags.out !== undefined) impliedSave = true;
      if (flags.timeout !== undefined) body.timeout_ms = flags.timeout;
      if (flags.contents !== undefined) {
        body.contents = flags.contents;
      } else if (flags.out !== undefined) {
        // --out with no explicit --contents implies contents: true — writing
        // a file with no bytes to write would otherwise be a silent no-op
        // (see the browserCommands loop below, which errors instead if the
        // response ends up with no `contents` field to decode).
        body.contents = true;
      }
      if (flags["max-bytes"] !== undefined) body.max_bytes = flags["max-bytes"];
      break;
    default:
      break;
  }
  const cliFlags = {};
  if (flags.out !== undefined) cliFlags.out = flags.out;
  if (impliedSave) cliFlags.impliedSave = true;
  return { body, cliFlags };
}
const browserCommands = buildBrowserCommands({
  BROWSER_ACTIONS,
  parseBrowserArgs,
  formatBrowserResult,
  withSessionId,
  requestOwnSessionFallback,
  CliUsageError,
});

export { browserCommands };
