// Mullion's MCP server, and the user's extra ones from Settings, in Grok Build's
// own `~/.grok/config.toml`.
//
// Grok has no per-session way to add a server (its `GROK_CONFIG` overlay drops
// them), so the entries are host-global, like agy's. Two findings, grok 2.0.31:
//
// - Grok does NOT hand its environment to the servers it starts, but expands
//   `${VAR}` in the entry's `env`. So the entry names the session's variables
//   and holds no value; outside a Mullion session they come out empty.
// - `grok mcp add` drops the comments in the file and reformats it, so Mullion
//   edits the text itself: only the `mcp_servers.<name>` tables of its own entries,
//   and only when parsing the result shows that nothing else changed.

import { mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { isPlainObject } from "../../shared/is-plain-object.js";
import { toolNodePath } from "../agent-exe.js";
import type { ResolvedMcpServer } from "../../shared/mcp-servers.js";
import {
  carriesValues,
  grokExtraServers,
  managedRecordPath,
  readMcpServerNames,
  reconcileManagedServers,
  removeManagedServers,
} from "./extra-mcp-servers.js";
import { resolveMcpServerPath, tomlString } from "./shared.js";
import { writeUserConfig } from "./write-user-config.js";

const FORWARDED_ENV = [
  "MULLION_HOOK_SOCKET",
  "MULLION_HOOK_TOKEN",
  "MULLION_SOCKET_PATH",
  "MULLION_CONTROL_UNAVAILABLE",
  "MULLION_SESSION_ID",
  "MULLION_BROWSER_ENABLED",
  "MULLION_MCP_CONFIRM",
];

const TABLE_RE = /^\s*\[/;
const SERVER_TABLE_RE = /^\s*\[\s*mcp_servers\s*\.\s*(?:([\w-]+)|"([^"]*)"|'([^']*)')\s*[.\]]/;

function readConfig(configPath: string): string {
  try {
    return readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

type Entries = Record<string, Record<string, unknown>>;

/** The file's MCP servers, and everything else in it. */
function split(text: string) {
  const { mcp_servers: servers, ...rest } = parseToml(text) as Record<string, unknown>;
  return { rest, servers: (isPlainObject(servers) ? servers : {}) as Entries };
}

/** The servers without `enabled`, which is the user's to change
 * (`grok mcp disable`) in any entry, as plain objects that can be compared. */
function withoutSwitch(servers: Entries): Entries {
  return Object.fromEntries(
    Object.entries(servers).map(([name, { enabled: _, ...entry }]) => [
      name,
      JSON.parse(JSON.stringify(entry)) as Record<string, unknown>,
    ]),
  );
}

/** `text` without the tables of `names`. Comments and blank lines just above
 * the next table belong to that one and stay. */
function withoutTables(text: string, names: ReadonlySet<string>): string {
  const kept: string[] = [];
  let trailing: string[] | null = null;
  const keepTrailing = () => {
    // The blank line above the removed table and the one below it become one.
    while (trailing?.[0]?.trim() === "" && (kept.at(-1) ?? "").trim() === "") trailing.shift();
    kept.push(...(trailing ?? []));
  };
  for (const line of text.split("\n")) {
    if (TABLE_RE.test(line)) {
      keepTrailing();
      const table = SERVER_TABLE_RE.exec(line);
      trailing = table && names.has(table[1] ?? table[2] ?? table[3] ?? "") ? [] : null;
      if (trailing) continue;
    }
    if (!trailing) kept.push(line);
    else if (/^\s*(?:#.*)?$/.test(line)) trailing.push(line);
    else trailing = [];
  }
  keepTrailing();
  return kept.join("\n");
}

/** One entry as TOML: strings and lists first, then a table per map. */
function renderEntry(name: string, entry: Record<string, unknown>, enabled: boolean): string {
  const lines = [`[mcp_servers.${name}]`, "# Written by Mullion for the sessions it hosts."];
  const tables: string[] = [];
  for (const [key, value] of Object.entries(entry)) {
    if (Array.isArray(value)) lines.push(`${key} = [${value.map(tomlString).join(", ")}]`);
    else if (typeof value === "string") lines.push(`${key} = ${tomlString(value)}`);
    else {
      tables.push("", `[mcp_servers.${name}.${key}]`);
      for (const [k, v] of Object.entries(value as Record<string, string>)) {
        tables.push(`${tomlString(k)} = ${tomlString(v)}`);
      }
    }
  }
  return [...lines, `enabled = ${enabled}`, ...tables, ""].join("\n");
}

/** Replaces the entries of `names` by the ones `next` has for them. Throws,
 * writing nothing, if that would change anything else in the file. */
function replaceEntries(
  configPath: string,
  text: string,
  names: ReadonlySet<string>,
  next: Record<string, unknown>,
  isPrivate = false,
): void {
  const { servers } = split(text);
  const blocks = [...names]
    .filter((name) => Object.hasOwn(next, name))
    .map((name) =>
      // Switched off by the user: stays off.
      renderEntry(name, next[name] as Entries[string], servers[name]?.enabled !== false),
    );
  const kept = withoutTables(text, names);
  const result =
    blocks.length === 0
      ? kept
      : [kept.trimEnd(), ...blocks].filter((part) => part !== "").join("\n\n");
  const others = (toml: string) => {
    const { rest, servers: all } = split(toml);
    return { rest, all: Object.entries(all).filter(([name]) => !names.has(name)) };
  };
  if (!isDeepStrictEqual(others(result), others(text))) {
    throw new Error(`cannot edit only Mullion's entries of ${configPath}, leaving it untouched`);
  }
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeUserConfig(configPath, result, isPrivate ? { mode: 0o600, forceMode: true } : {});
}

/** Brings Mullion's own entry and the extra servers up to date. An entry the
 * user added or edited wins over an extra server of the same name. */
export function mergeGrokMcpServer(
  configPath: string,
  extraServers: readonly ResolvedMcpServer[] = [],
  warn: (message: string) => void = () => {},
): void {
  const text = readConfig(configPath);
  const current = withoutSwitch(split(text).servers);
  const userNames = new Set(
    [".claude.json", path.join(".cursor", "mcp.json")].flatMap((file) => [
      ...readMcpServerNames(path.join(os.homedir(), file)),
    ]),
  );
  const next: Record<string, unknown> = {
    ...reconcileManagedServers(
      current,
      grokExtraServers(extraServers, warn, userNames),
      managedRecordPath(configPath),
      warn,
    ),
    mullion: {
      command: toolNodePath(),
      args: [resolveMcpServerPath()],
      env: {
        MULLION_MCP_HOST: "grok",
        ...Object.fromEntries(FORWARDED_ENV.map((name) => [name, `\${${name}:-}`])),
      },
    },
  };
  const changed = new Set(
    Object.keys({ ...current, ...next }).filter(
      (name) => !isDeepStrictEqual(current[name], next[name]),
    ),
  );
  if (changed.size === 0) return;
  replaceEntries(configPath, text, changed, next, carriesValues(extraServers));
}

/** Undoes `mergeGrokMcpServer`; true when there was an entry to remove. */
export function removeGrokMcpServer(configPath: string): boolean {
  try {
    const text = readConfig(configPath);
    const current = withoutSwitch(split(text).servers);
    const { mullion: _, ...next } = removeManagedServers(current, managedRecordPath(configPath));
    const removed = new Set(Object.keys(current).filter((name) => !Object.hasOwn(next, name)));
    if (removed.size === 0) return false;
    replaceEntries(configPath, text, removed, {});
    return true;
  } catch {
    return false;
  }
}
