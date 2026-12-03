// core-flags.mjs — flag parsing — the shared `--flag value` scanner, the global flag spec, and the wait/prompt flag shapes.
//
// Split out of src/cli/core.mjs (issue #3688): the CLI's core mixed flag
// parsing, output formatting and every command's runner in one file. The
// code moved here unchanged — the CLI's user-facing contract (flags, output
// text, exit codes) is what this split protects, and core.mjs re-exports the
// public surface so the existing imports keep working.

import { WAIT_MAX_TIMEOUT_MS } from "./client.mjs";
import { CliUsageError } from "./core-common.mjs";

// ---------------------------------------------------------------------------
// Flag parsing
// ---------------------------------------------------------------------------

/**
 * Scans `tokens` for `--name value` / `--name=value` / `--name` (boolean)
 * pairs matching `spec` (a map of flag name -> "string"|"number"|"boolean"|
 * "array"). In non-strict mode, an unrecognized `--flag` is left in `rest`
 * untouched (used for the first, global-flags-only pass over the whole
 * argv, where the command hasn't been identified yet and so its own flags
 * are still unknown); in strict mode it throws. Positional (non-flag)
 * tokens are always left in `rest`, in their original relative order.
 */
export function extractFlags(tokens, spec, { strict = true } = {}) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith("--")) {
      rest.push(tok);
      continue;
    }
    let name = tok.slice(2);
    let inline;
    const eq = name.indexOf("=");
    if (eq !== -1) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    const kind = spec[name];
    if (!kind) {
      if (strict) throw new CliUsageError(`unknown flag --${name}`);
      rest.push(tok);
      continue;
    }
    if (kind === "boolean") {
      flags[name] = inline === undefined ? true : inline !== "false";
      continue;
    }
    let raw = inline;
    if (raw === undefined) {
      raw = tokens[++i];
      if (raw === undefined) throw new CliUsageError(`--${name} requires a value`);
    }
    if (kind === "number") {
      const num = Number(raw);
      if (Number.isNaN(num)) throw new CliUsageError(`--${name} must be a number`);
      flags[name] = num;
    } else if (kind === "array") {
      flags[name] = flags[name] ? [...flags[name], raw] : [raw];
    } else {
      flags[name] = raw;
    }
  }
  return { flags, rest };
}

export const GLOBAL_FLAG_SPEC = {
  json: "boolean",
  session: "string",
  socket: "string",
  quiet: "boolean",
};

/** First parsing pass: pulls the four global flags out of the raw argv
 * (they may appear anywhere — before, between, or after the command path),
 * leaving every other token, including flags the command hasn't been
 * identified yet to validate, in `rest`. */
export function parseGlobalFlags(argv) {
  const { flags, rest } = extractFlags(argv, GLOBAL_FLAG_SPEC, { strict: false });
  return {
    json: flags.json === true,
    quiet: flags.quiet === true,
    session: flags.session,
    socket: flags.socket,
    rest,
  };
}
/** --until a,b / --timeout <seconds> -> {until?, timeoutMs?} (shared by `session wait` and `session prompt --wait`). */
function parseWaitFlags(flags) {
  const out = {};
  if (flags.until !== undefined) {
    out.until = flags.until
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (flags.timeout !== undefined) {
    const seconds = Number(flags.timeout);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new CliUsageError("--timeout must be a positive number of seconds");
    }
    // Clamp to the server's own 1 h max: a larger value would overflow the
    // socket client's 32-bit setTimeout and fire after 1 ms.
    out.timeoutMs = Math.min(Math.round(seconds * 1000), WAIT_MAX_TIMEOUT_MS);
  }
  return out;
}

export { parseWaitFlags };
