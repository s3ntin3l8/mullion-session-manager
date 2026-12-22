// The user-configured extra MCP servers (`AppSettings.mcpServers`): one
// validator and one resolver, shared by the settings route, the settings
// sanitizer and the Claude Code / Codex launch adapters, so a value is checked
// the same way wherever it is read. Pure and dependency-free.
//
// Nothing here builds a command line. Each adapter hands the resolved servers
// to a structured channel (a JSON file for Claude Code, a quoted TOML `-c`
// override for Codex), so a value is data, never shell syntax; the checks
// below are the length and control-character bounds on that data.

import type { McpServerEntry } from "./api-types/settings.js";
import { isPlainObject } from "./is-plain-object.js";

/** `mullion` is Mullion's own server, always registered by the adapters. */
export const RESERVED_MCP_SERVER_NAMES: readonly string[] = ["mullion"];

/** A name is also a TOML bare key and a JSON key, so it stays this narrow. */
export const MCP_SERVER_NAME_RE = /^[a-z0-9_-]{1,64}$/;

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
// eslint-disable-next-line no-control-regex
const HAS_NUL = /\u0000/;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\u0000-\u001f\u007f]/;
const VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

const MAX_SERVERS = 32;
const MAX_ARGS = 64;
const MAX_PAIRS = 64;
const MAX_STRING = 8192;

export interface ParsedMcpServers {
  servers: Record<string, McpServerEntry>;
  /** One message per refused entry, naming the server and the reason. */
  errors: string[];
}

function str(value: unknown, max = MAX_STRING): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

/** A map of `KEY -> value` strings, or an error text. */
function parsePairs(
  raw: unknown,
  label: string,
  keyOk: (key: string) => boolean,
  valueOk: (value: string) => boolean,
): Record<string, string> | string | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) return `${label} must be an object`;
  const entries = Object.entries(raw);
  if (entries.length > MAX_PAIRS) return `${label} has more than ${MAX_PAIRS} entries`;
  const out: Array<[string, string]> = [];
  for (const [key, value] of entries) {
    if (!keyOk(key)) return `${label} has an invalid name`;
    if (typeof value !== "string" || value.length > MAX_STRING || !valueOk(value)) {
      return `${label} "${key}" has an invalid value`;
    }
    out.push([key, value]);
  }
  // fromEntries defines own data properties, so a `__proto__` key cannot
  // reach the prototype.
  return Object.fromEntries(out);
}

function parseEntry(raw: unknown): McpServerEntry | string {
  if (!isPlainObject(raw)) return "must be an object";
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== "boolean") return "enabled must be a boolean";
  const hasCommand = raw.command !== undefined;
  const hasUrl = raw.url !== undefined;
  if (hasCommand === hasUrl) return "needs exactly one of command or url";
  if (hasCommand) {
    if (!str(raw.command, 1024) || HAS_CONTROL.test(raw.command)) return "command is invalid";
    if (raw.headers !== undefined) return "headers only apply to a url server";
    let args: string[] | undefined;
    if (raw.args !== undefined) {
      if (
        !Array.isArray(raw.args) ||
        raw.args.length > MAX_ARGS ||
        !raw.args.every((a) => typeof a === "string" && a.length <= MAX_STRING && !HAS_NUL.test(a))
      ) {
        return "args must be a list of strings";
      }
      args = raw.args as string[];
    }
    const env = parsePairs(
      raw.env,
      "env",
      (k) => ENV_NAME_RE.test(k),
      (v) => !HAS_NUL.test(v),
    );
    if (typeof env === "string") return env;
    return {
      enabled,
      command: raw.command,
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
    };
  }
  if (raw.args !== undefined || raw.env !== undefined)
    return "args and env only apply to a command";
  if (!str(raw.url, 2048) || HAS_CONTROL.test(raw.url)) return "url is invalid";
  try {
    const u = new URL(raw.url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "url must be http(s)";
  } catch {
    return "url is invalid";
  }
  const headers = parsePairs(
    raw.headers,
    "headers",
    (k) => HEADER_NAME_RE.test(k),
    (v) => !HAS_CONTROL.test(v),
  );
  if (typeof headers === "string") return headers;
  return { enabled, url: raw.url, ...(headers ? { headers } : {}) };
}

/**
 * Splits a raw `mcpServers` value into the entries that are valid and an error
 * per entry that is not. A non-object input yields nothing and one error.
 */
export function parseMcpServers(raw: unknown): ParsedMcpServers {
  if (raw === undefined || raw === null) return { servers: {}, errors: [] };
  if (!isPlainObject(raw)) return { servers: {}, errors: ["mcpServers must be an object"] };
  const errors: string[] = [];
  const valid: Array<[string, McpServerEntry]> = [];
  const entries = Object.entries(raw);
  if (entries.length > MAX_SERVERS) errors.push(`more than ${MAX_SERVERS} servers`);
  for (const [name, value] of entries.slice(0, MAX_SERVERS)) {
    if (!MCP_SERVER_NAME_RE.test(name) || name === "__proto__") {
      errors.push(`server "${name.slice(0, 64)}": name must match [a-z0-9_-], 1-64 characters`);
      continue;
    }
    if (RESERVED_MCP_SERVER_NAMES.includes(name)) {
      errors.push(`server "${name}": the name is reserved`);
      continue;
    }
    const entry = parseEntry(value);
    if (typeof entry === "string") errors.push(`server "${name}": ${entry}`);
    else valid.push([name, entry]);
  }
  return { servers: Object.fromEntries(valid), errors };
}

/** A server ready to hand to a CLI: enabled, validated, `${VAR}` resolved. */
export type ResolvedMcpServer =
  | { name: string; command: string; args: string[]; env: Record<string, string> }
  | { name: string; url: string; headers: Record<string, string> };

type Expanded<T> = { ok: true; value: T } | { ok: false; unset: string };

/** Substitutes `${VAR}` in each value; names the first unset variable instead. */
function expandPairs(
  pairs: Record<string, string> | undefined,
  env: Record<string, string | undefined>,
): Expanded<Record<string, string>> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(pairs ?? {})) {
    let unset: string | null = null;
    // One pass: a resolved value is never scanned again.
    const v = value.replace(VAR_RE, (_m, name: string) => {
      // Own properties only: `${toString}` must not resolve to Object.prototype's.
      const found = Object.hasOwn(env, name) ? env[name] : undefined;
      if (found === undefined) {
        unset ??= name;
        return "";
      }
      return found;
    });
    if (unset !== null) return { ok: false, unset };
    out.push([key, v]);
  }
  return { ok: true, value: Object.fromEntries(out) };
}

/**
 * The servers a launch should add: enabled ones only, re-validated (a remote
 * host trusts nothing it was sent), `${VAR}` resolved against `env` — the
 * launching host's environment. A server that is invalid, or names a variable
 * that is not set, is skipped with a warning. The warning names the variable,
 * never a value.
 */
export function resolveMcpServers(
  raw: unknown,
  env: Record<string, string | undefined>,
  warn: (message: string) => void,
): ResolvedMcpServer[] {
  const { servers, errors } = parseMcpServers(raw);
  for (const e of errors) warn(`skipping an extra MCP server: ${e}`);
  const out: ResolvedMcpServer[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (!entry.enabled) continue;
    const pairs = expandPairs("command" in entry ? entry.env : entry.headers, env);
    if (!pairs.ok) {
      warn(
        `skipping extra MCP server "${name}": the variable \${${pairs.unset}} is not set on this host`,
      );
      continue;
    }
    out.push(
      "command" in entry
        ? { name, command: entry.command, args: entry.args ?? [], env: pairs.value }
        : { name, url: entry.url, headers: pairs.value },
    );
  }
  return out;
}
