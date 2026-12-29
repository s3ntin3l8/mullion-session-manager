import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import {
  mergeGrokMcpServer,
  removeGrokMcpServer,
} from "../../../src/services/hook-adapters/grok-mcp.js";
import type { ResolvedMcpServer } from "../../../src/shared/mcp-servers.js";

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
    vi.stubEnv("HOME", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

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

  describe("extra servers from Settings", () => {
    const local: ResolvedMcpServer = {
      name: "local",
      command: "node",
      args: ["a b", 'q"\\'],
      env: { TOKEN: "s3cret\nx" },
    };
    const remote: ResolvedMcpServer = {
      name: "remote",
      url: "https://example.com/mcp",
      headers: { "X.Key": "Bearer s3cret" },
    };
    const servers = () =>
      (parse(read()) as { mcp_servers: Record<string, unknown> }).mcp_servers as Record<
        string,
        Record<string, unknown>
      >;
    const warn = vi.fn();
    beforeEach(() => warn.mockClear());

    it("adds, updates and removes its own servers and keeps the user's text", () => {
      writeFileSync(file, USER, { mode: 0o644 });
      mergeGrokMcpServer(file, [local, remote], warn);
      expect(read().startsWith(USER)).toBe(true);
      expect(servers().local).toEqual({
        command: "node",
        args: local.args,
        env: local.env,
        enabled: true,
      });
      expect(servers().remote).toEqual({
        url: "https://example.com/mcp",
        headers: remote.headers,
        enabled: true,
      });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(`${file}.mullion-managed`, "utf8")).not.toContain("s3cret");

      const first = read();
      mergeGrokMcpServer(file, [local, remote], warn);
      expect(read()).toBe(first);

      mergeGrokMcpServer(file, [{ ...local, command: "node2" }], warn);
      expect(servers().local?.command).toBe("node2");
      expect(Object.keys(servers()).sort()).toEqual(["local", "mine", "mullion"]);

      expect(removeGrokMcpServer(file)).toBe(true);
      expect(read().trimEnd()).toBe(USER.trimEnd());
      expect(existsSync(`${file}.mullion-managed`)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });

    it("keeps a server switched off by the user off, and still updates and removes it", () => {
      mergeGrokMcpServer(file, [local], warn);
      writeFileSync(file, read().replaceAll("enabled = true", "enabled = false"));
      mergeGrokMcpServer(file, [{ ...local, command: "node2" }], warn);
      expect(servers().local).toMatchObject({ command: "node2", enabled: false });
      mergeGrokMcpServer(file, [], warn);
      expect(Object.keys(servers())).toEqual(["mullion"]);
    });

    it("leaves an entry the user added or edited alone", () => {
      writeFileSync(file, USER);
      mergeGrokMcpServer(file, [local, { ...local, name: "mine" }], warn);
      expect(servers().mine).toEqual({ command: "true" });
      writeFileSync(file, read().replace('command = "node"', 'command = "edited"'));
      const edited = read();
      mergeGrokMcpServer(file, [local], warn);
      mergeGrokMcpServer(file, [], warn);
      expect(read()).toBe(edited);
      expect(warn.mock.calls.join()).toMatch(/"mine".*"local"/);
    });

    it("skips what grok would shadow, refuse or rewrite", () => {
      writeFileSync(path.join(dir, ".claude.json"), '{"mcpServers":{"claudes":{"command":"x"}}}');
      const named = (name: string, arg = "") => ({ ...local, name, args: [arg] });
      const skipped = [
        ...["claudes", "9a", "-a", "a__b", "a_", "_", "__a"].map((name) => named(name)),
        ...["a$HOME", "${X:-y}", "a$$b"].map((arg, i) => named(`value${i}`, arg)),
        { ...remote, headers: { A: "$TOKEN" } },
      ];
      mergeGrokMcpServer(file, [...skipped, named("_ok-1", "$5 $(id) $")], warn);
      expect(Object.keys(servers()).sort()).toEqual(["_ok-1", "mullion"]);
      expect(warn).toHaveBeenCalledTimes(skipped.length);
      expect(warn.mock.calls.join()).not.toContain("s3cret");
    });
  });
});
