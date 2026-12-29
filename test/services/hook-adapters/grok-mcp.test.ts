import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import {
  mergeGrokMcpServer,
  removeGrokMcpServer,
} from "../../../src/services/hook-adapters/grok-mcp.js";

const USER = `# my comment
[ui]   # odd   spacing
theme   =  "dark"

[mcp_servers.mine]
command = "true" # keep
`;

describe("grok's config.toml", () => {
  let dir: string;
  let file: string;
  const read = () => readFileSync(file, "utf8");
  type Entry = { command: string; enabled: boolean; env: Record<string, string> };
  const entry = () => (parse(read()) as { mcp_servers: { mullion: Entry } }).mcp_servers.mullion;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "grok-mcp-"));
    file = path.join(dir, "config.toml");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("adds an entry without session values, keeps the user's text, and removes it again", () => {
    writeFileSync(file, USER);
    mergeGrokMcpServer(file);
    expect(read().startsWith(USER)).toBe(true);
    expect(entry()).toMatchObject({ enabled: true, args: [expect.stringMatching(/server\.mjs$/)] });
    expect(entry().env).toMatchObject({
      MULLION_MCP_HOST: "grok",
      MULLION_HOOK_TOKEN: "${MULLION_HOOK_TOKEN:-}",
      MULLION_SESSION_ID: "${MULLION_SESSION_ID:-}",
      MULLION_BROWSER_ENABLED: "${MULLION_BROWSER_ENABLED:-}",
      MULLION_MCP_CONFIRM: "${MULLION_MCP_CONFIRM:-}",
    });
    const first = read();
    mergeGrokMcpServer(file);
    expect(read()).toBe(first);

    expect(removeGrokMcpServer(file)).toBe(true);
    expect(read().trimEnd()).toBe(USER.trimEnd());
    expect(removeGrokMcpServer(file)).toBe(false);
  });

  it("creates a missing file, and does not create one to remove from", () => {
    expect(removeGrokMcpServer(file)).toBe(false);
    expect(existsSync(file)).toBe(false);
    mergeGrokMcpServer(file);
    expect(entry().enabled).toBe(true);
  });

  it("replaces a stale entry between the user's tables and keeps it switched off", () => {
    writeFileSync(
      file,
      `[mcp_servers.mullion]\ncommand = "/old/node"\nargs = [\n    "/old/server.mjs",\n]\nenabled = false\n\n[mcp_servers.mullion.env]\nA = "1"\n\n# about ui\n[ui]\ntheme = "dark"\n`,
    );
    mergeGrokMcpServer(file);
    expect(read().trimStart().startsWith('# about ui\n[ui]\ntheme = "dark"\n')).toBe(true);
    expect(entry().command).not.toBe("/old/node");
    expect(entry().enabled).toBe(false);
    expect(entry().env).not.toHaveProperty("A");
  });

  it("removes an entry between two tables without leaving a gap", () => {
    writeFileSync(file, '[a]\nx = 1\n\n[mcp_servers.mullion]\ncommand = "x"\n\n# b\n[b]\n');
    expect(removeGrokMcpServer(file)).toBe(true);
    expect(read()).toBe("[a]\nx = 1\n\n# b\n[b]\n");
  });

  it.each([
    ["broken TOML", "[ui\ntheme ="],
    ["an inline entry", '[mcp_servers]\nmullion = { command = "x" }\n'],
    ["a table header inside a string", '[a]\nb = """\n[mcp_servers.mullion]\nx\n"""\n'],
  ])("leaves a file with %s untouched", (_name, text) => {
    writeFileSync(file, text);
    expect(() => mergeGrokMcpServer(file)).toThrow();
    expect(read()).toBe(text);
  });
});
