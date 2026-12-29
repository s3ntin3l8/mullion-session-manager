// Mullion's MCP server in Grok Build's own `~/.grok/config.toml`.
//
// Grok has no per-session way to add a server (its `GROK_CONFIG` overlay drops
// them), so the entry is host-global, like agy's. Two findings, grok 2.0.31:
//
// - Grok does NOT hand its environment to the servers it starts, but expands
//   `${VAR}` in the entry's `env`. So the entry names the session's variables
//   and holds no value; outside a Mullion session they come out empty.
// - `grok mcp add` drops the comments in the file and reformats it, so Mullion
//   edits the text itself: only the `mcp_servers.mullion` tables, and only when
//   parsing the result shows that nothing else changed.

import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { isPlainObject } from "../../shared/is-plain-object.js";
import { toolNodePath } from "../agent-exe.js";
import { escapeTomlBasicString, resolveMcpServerPath } from "./shared.js";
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
const MULLION_TABLE_RE = /^\s*\[\s*mcp_servers\s*\.\s*(?:mullion|"mullion"|'mullion')\s*[.\]]/;

const quote = (value: string) => `"${escapeTomlBasicString(value)}"`;

function readConfig(configPath: string): string {
  try {
    return readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** The parsed file without Mullion's entry, and that entry. */
function split(text: string) {
  const { mcp_servers: servers, ...rest } = parseToml(text) as Record<string, unknown>;
  const { mullion, ...others } = isPlainObject(servers) ? servers : {};
  return { others: { ...rest, servers: others }, mullion };
}

/** `text` without the `mcp_servers.mullion` tables. Comments and blank lines
 * just above the next table belong to that one and stay. */
function withoutMullionTables(text: string): string {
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
      trailing = MULLION_TABLE_RE.test(line) ? [] : null;
      if (trailing) continue;
    }
    if (!trailing) kept.push(line);
    else if (/^\s*(?:#.*)?$/.test(line)) trailing.push(line);
    else trailing = [];
  }
  keepTrailing();
  return kept.join("\n");
}

/** Writes `next` unless it would change anything but Mullion's entry. */
function writeChecked(configPath: string, before: object, next: string): void {
  if (!isDeepStrictEqual(split(next).others, before)) {
    throw new Error(`cannot edit only the mullion entry of ${configPath}, leaving it untouched`);
  }
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeUserConfig(configPath, next);
}

export function mergeGrokMcpServer(configPath: string): void {
  const text = readConfig(configPath);
  const { others, mullion } = split(text);
  const wanted = {
    command: toolNodePath(),
    args: [resolveMcpServerPath()],
    env: {
      MULLION_MCP_HOST: "grok",
      ...Object.fromEntries(FORWARDED_ENV.map((name) => [name, `\${${name}:-}`])),
    },
  };
  const current = isPlainObject(mullion) ? mullion : {};
  const { command, args, env } = current;
  if (isDeepStrictEqual({ command, args, env: { ...(env as object) } }, wanted)) return;

  const body = withoutMullionTables(text).trimEnd();
  const block = [
    "[mcp_servers.mullion]",
    "# Written by Mullion for the sessions it hosts.",
    `command = ${quote(wanted.command)}`,
    `args = [${wanted.args.map(quote).join(", ")}]`,
    // Switched off by the user (`grok mcp disable`): stays off.
    `enabled = ${current.enabled !== false}`,
    "",
    "[mcp_servers.mullion.env]",
    ...Object.entries(wanted.env).map(([name, value]) => `${name} = ${quote(value)}`),
    "",
  ].join("\n");
  writeChecked(configPath, others, body === "" ? block : `${body}\n\n${block}`);
}

/** Undoes `mergeGrokMcpServer`; true when there was an entry to remove. */
export function removeGrokMcpServer(configPath: string): boolean {
  try {
    const text = readConfig(configPath);
    const { others, mullion } = split(text);
    if (mullion === undefined) return false;
    writeChecked(configPath, others, withoutMullionTables(text));
    return true;
  } catch {
    return false;
  }
}
