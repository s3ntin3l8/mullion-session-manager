// The user's shared MCP servers (`AppSettings.mcpServers`) in the config shape
// of opencode, agy, mcode and grok. Claude Code and Codex build theirs inline (see
// claude-code.ts, codex.ts); these four get one home so the two rules that
// matter here are written once:
//
//  1. A user's own MCP entry is never altered or removed. Where an adapter
//     writes into a file the user also edits (agy's `mcp_config.json`, grok's
//     `config.toml`),
//     `reconcileManagedServers` touches only entries Mullion added, which it
//     recognises by a hash recorded in a sidecar file. An entry of the same
//     name that Mullion did not add, or that the user has since edited, wins.
//  2. A server a CLI cannot take is skipped with a warning, never half-written.
//
// Pure apart from the sidecar read/write; every shape below was checked
// against the CLI (opencode: `opencode debug config`; agy: the entries it
// writes itself, `serverUrl` for a remote one; mcode: its plugin `.mcp.json`
// schema, which takes `type`/`command`/`args`/`env` and `type`/`url`/`headers`).

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { ResolvedMcpServer } from "../../shared/mcp-servers.js";
import { resolveOpenCodeConfigHome } from "./opencode-skills.js";
import { isPlainObject } from "../../shared/is-plain-object.js";
import { writeUserConfig } from "./write-user-config.js";

export type McpEntries = Record<string, unknown>;
type Warn = (message: string) => void;

/** opencode's `mcp.<name>`: `local` takes one array INCLUDING the executable and
 * `environment`; `remote` takes `url` and `headers`. */
export function openCodeExtraServers(servers: readonly ResolvedMcpServer[]): McpEntries {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      "command" in server
        ? {
            type: "local",
            command: [server.command, ...server.args],
            ...(Object.keys(server.env).length > 0 ? { environment: server.env } : {}),
            enabled: true,
          }
        : {
            type: "remote",
            url: server.url,
            ...(Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
            enabled: true,
          },
    ]),
  );
}

/** agy's `mcpServers.<name>`: `stdio` with `command`/`args`/`env`, or a remote
 * one named by `serverUrl` (agy's own key for streamable HTTP) plus `headers`. */
export function agyExtraServers(servers: readonly ResolvedMcpServer[]): McpEntries {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      "command" in server
        ? {
            type: "stdio",
            command: server.command,
            args: server.args,
            ...(Object.keys(server.env).length > 0 ? { env: server.env } : {}),
          }
        : {
            serverUrl: server.url,
            ...(Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
          },
    ]),
  );
}

// mcode expands this token in every string of a plugin's `.mcp.json`, so a
// value that carries it would not reach the server as written.
const MCODE_ROOT_TOKEN = "${CLAUDE_PLUGIN_ROOT}";

function serverValues(server: ResolvedMcpServer): string[] {
  return "command" in server
    ? [server.command, ...server.args, ...Object.values(server.env)]
    : [server.url, ...Object.values(server.headers)];
}

/**
 * mcode's plugin `.mcp.json` entries (`stdio` / `http`). The plugin directory is
 * Mullion's own, so unlike agy's file nothing in it is the user's. A server
 * whose values carry mcode's own expansion token is skipped with a warning.
 */
export function mcodeExtraServers(
  servers: readonly ResolvedMcpServer[],
  warn: Warn,
  /** Names the user already defines in mcode's own `mcp.json`: theirs wins. */
  userNames: ReadonlySet<string> = new Set(),
): McpEntries {
  const out: McpEntries = {};
  for (const server of servers) {
    if (userNames.has(server.name)) {
      warn(`skipping extra MCP server "${server.name}": your own mcode mcp.json defines that name`);
      continue;
    }
    if (serverValues(server).some((v) => v.includes(MCODE_ROOT_TOKEN))) {
      warn(
        `skipping extra MCP server "${server.name}": a value contains ${MCODE_ROOT_TOKEN}, which mcode would expand`,
      );
      continue;
    }
    out[server.name] =
      "command" in server
        ? {
            type: "stdio",
            command: server.command,
            args: server.args,
            ...(Object.keys(server.env).length > 0 ? { env: server.env } : {}),
          }
        : {
            type: "http",
            url: server.url,
            ...(Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
          };
  }
  return out;
}

// grok expands `$NAME` and `${NAME}` in every value and turns `$$` into `$`,
// more than once (2.0.31), so no escape is safe to rely on.
const GROK_EXPANSION_RE = /\$[A-Za-z_{$]/;
// grok offers a server's tools as `<server>__<tool>` and drops those of a name
// that breaks this pattern.
const GROK_NAME_RE = /^[a-z_](?!.*__)(?:.*[^_])?$/;

/** grok's `mcp_servers.<name>`: `command`/`args`/`env`, or `url`/`headers`. */
export function grokExtraServers(
  servers: readonly ResolvedMcpServer[],
  warn: Warn,
  /** Names the user defines in files that rank below grok's `config.toml`. */
  userNames: ReadonlySet<string>,
): McpEntries {
  const out: McpEntries = {};
  for (const server of servers) {
    const { name } = server;
    const reason = userNames.has(name)
      ? "your own Claude Code or Cursor config, which grok reads, defines that name"
      : !GROK_NAME_RE.test(name)
        ? 'grok needs a name that starts with a letter, has no "__" and does not end in "_"'
        : serverValues(server).some((v) => GROK_EXPANSION_RE.test(v))
          ? "a value contains a $ that grok would expand"
          : null;
    if (reason) {
      warn(`skipping extra MCP server "${name}": ${reason}`);
      continue;
    }
    const [scalars, pairs, key] =
      "command" in server
        ? [{ command: server.command, args: server.args }, server.env, "env"]
        : [{ url: server.url }, server.headers, "headers"];
    out[name] = { ...scalars, ...(Object.keys(pairs).length > 0 ? { [key]: pairs } : {}) };
  }
  return out;
}

/** True when any server carries a secret-bearing field, so a file holding it is 0600. */
export function carriesValues(servers: readonly ResolvedMcpServer[]): boolean {
  return servers.some((s) => Object.keys("command" in s ? s.env : s.headers).length > 0);
}

/** The server names a JSON config file defines under `key`; empty if the file is absent. */
export function readMcpServerNames(filePath: string, key = "mcpServers"): Set<string> {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return new Set();
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const servers = isPlainObject(parsed) ? parsed[key] : undefined;
    return new Set(isPlainObject(servers) ? Object.keys(servers) : []);
  } catch {
    // Not plain JSON (JSONC, a half-written file): fall back to "any quoted
    // key", so a name the user may own is treated as theirs rather than shadowed.
    return new Set([...text.matchAll(/"([a-z0-9_-]{1,64})"\s*:/g)].map((m) => m[1]!));
  }
}

function digest(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : isPlainObject(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canonical(v[k])]),
          )
        : v;
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)) ?? "")
    .digest("hex");
}

/** `<config file>.mullion-managed`: name -> hash of the entry Mullion wrote. */
export function managedRecordPath(configPath: string): string {
  return `${configPath}.mullion-managed`;
}

function readRecord(recordPath: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordPath, "utf8"));
    if (!isPlainObject(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
  } catch {
    // Missing or unreadable: nothing is Mullion's, so nothing is ever removed.
    return {};
  }
}

/**
 * Merges the wanted servers into a user-owned `mcpServers` object and returns
 * the new object; persists which entries are Mullion's. Only an entry whose
 * current content still hashes to what Mullion last wrote is updated or
 * removed. Everything else, including a same-named entry the user added or
 * edited, is left exactly as found.
 */
export function reconcileManagedServers(
  existing: Record<string, unknown>,
  wanted: McpEntries,
  recordPath: string,
  warn: Warn,
): Record<string, unknown> {
  const record = readRecord(recordPath);
  const next: Record<string, unknown> = { ...existing };
  const nextRecord: Record<string, string> = {};
  const isOurs = (name: string): boolean =>
    Object.hasOwn(existing, name) &&
    Object.hasOwn(record, name) &&
    digest(existing[name]) === record[name];

  // Gone from the setting (deleted or disabled): remove what is still ours.
  for (const name of Object.keys(record)) {
    if (!Object.hasOwn(wanted, name) && isOurs(name)) delete next[name];
  }
  for (const [name, entry] of Object.entries(wanted)) {
    if (Object.hasOwn(existing, name) && !isOurs(name)) {
      warn(`skipping extra MCP server "${name}": the CLI's own config already defines that name`);
      continue;
    }
    next[name] = entry;
    nextRecord[name] = digest(entry);
  }

  if (Object.keys(nextRecord).length > 0 || Object.keys(record).length > 0) {
    mkdirSync(path.dirname(recordPath), { recursive: true });
    writeUserConfig(recordPath, `${JSON.stringify(nextRecord, null, 2)}\n`, { mode: 0o600 });
  }
  return next;
}

/**
 * Names the user already defines for opencode, from every config file opencode
 * loads: the global dir's `opencode.json(c)`, the file `OPENCODE_CONFIG` names,
 * and `opencode.json(c)` plus `.opencode/opencode.json(c)` in `cwd` and each
 * ancestor (opencode walks up from a subdirectory). `mcp.<name>` in 1.x,
 * `mcp.servers.<name>` in v2. `OPENCODE_CONFIG_CONTENT` outranks all of them
 * and merges field by field, so a same-named Mullion entry would alter the
 * user's; these names are skipped instead.
 */
export function openCodeUserServerNames(cwd: string | undefined): Set<string> {
  const files: string[] = [];
  const home = resolveOpenCodeConfigHome();
  for (const f of ["opencode.json", "opencode.jsonc"]) files.push(path.join(home, f));
  if (process.env.OPENCODE_CONFIG) files.push(process.env.OPENCODE_CONFIG);
  if (cwd) {
    let dir = path.resolve(cwd);
    for (;;) {
      for (const f of ["opencode.json", "opencode.jsonc"]) {
        files.push(path.join(dir, f), path.join(dir, ".opencode", f));
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const names = new Set<string>();
  for (const file of files) {
    for (const n of readMcpServerNames(file, "mcp")) names.add(n);
    for (const n of readNestedServerNames(file)) names.add(n);
  }
  names.delete("servers");
  return names;
}

function readNestedServerNames(file: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const mcp = isPlainObject(parsed) ? parsed.mcp : undefined;
    const servers = isPlainObject(mcp) ? mcp.servers : undefined;
    return isPlainObject(servers) ? Object.keys(servers) : [];
  } catch {
    return [];
  }
}

/**
 * Removes the entries Mullion added (those still matching their recorded hash)
 * from a user-owned `mcpServers` object and deletes the record. Returns the
 * remaining servers.
 */
export function removeManagedServers(
  existing: Record<string, unknown>,
  recordPath: string,
): Record<string, unknown> {
  const record = readRecord(recordPath);
  const next = { ...existing };
  for (const name of Object.keys(record)) {
    if (Object.hasOwn(next, name) && digest(next[name]) === record[name]) delete next[name];
  }
  rmSync(recordPath, { force: true });
  return next;
}
