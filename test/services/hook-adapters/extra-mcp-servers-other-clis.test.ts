import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  mkdirSync,
  chmodSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HookAdapterContext } from "../../../src/services/hook-adapters/types.js";
import { openCodeAdapter } from "../../../src/services/hook-adapters/opencode.js";
import { __testing as agyTesting } from "../../../src/services/hook-adapters/agy.js";
import {
  installMcodePlugin,
  resolveMcodePluginDir,
} from "../../../src/services/hook-adapters/mcode.js";
import { removeAgyMcpMullionEntry } from "../../../src/services/hook-adapters/agy.js";
import { managedRecordPath } from "../../../src/services/hook-adapters/extra-mcp-servers.js";
import { resolveMcpServers } from "../../../src/shared/mcp-servers.js";
import type { McpServerEntry } from "../../../src/shared/types.js";

const ctx = (
  mcpServers?: Record<string, McpServerEntry>,
  extra: Partial<HookAdapterContext> = {},
): HookAdapterContext => ({
  sessionId: "7",
  sessionsDir: "/tmp/mullion-sessions",
  hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
  hookToken: "tok",
  controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
  forwarderPath: "/abs/forwarder.mjs",
  injectAgentGuide: false,
  injectProjectBriefing: false,
  injectMullionBundle: false,
  mcpServers,
  ...extra,
});

const SERVERS: Record<string, McpServerEntry> = {
  local: {
    enabled: true,
    command: "node",
    args: ["server.js", "--x"],
    env: { TOKEN: "${MCP_TEST_TOKEN}" },
  },
  remote: {
    enabled: true,
    url: "https://example.com/mcp",
    headers: { Authorization: "Bearer ${MCP_TEST_TOKEN}" },
  },
};

let tmp: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "MCP_TEST_TOKEN",
  "XDG_CONFIG_HOME",
  "MINIMAX_DATA_DIR",
  "HOME",
  "OPENCODE_CONFIG",
];

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  tmp = mkdtempSync(path.join(os.tmpdir(), "mullion-extra-mcp-"));
  process.env.MCP_TEST_TOKEN = "s3cret";
  process.env.XDG_CONFIG_HOME = path.join(tmp, "xdg");
  process.env.MINIMAX_DATA_DIR = path.join(tmp, "minimax");
  process.env.HOME = tmp;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const mcp = (c: HookAdapterContext) =>
  (
    JSON.parse(openCodeAdapter.prepareLaunch(c).envAdditions!.OPENCODE_CONFIG_CONTENT!) as {
      mcp: Record<string, unknown>;
    }
  ).mcp;

describe("opencode extra MCP servers", () => {
  it("adds local and remote servers beside mullion, with ${VAR} resolved", () => {
    const m = mcp(ctx(SERVERS));
    expect(m.local).toEqual({
      type: "local",
      command: ["node", "server.js", "--x"],
      environment: { TOKEN: "s3cret" },
      enabled: true,
    });
    expect(m.remote).toEqual({
      type: "remote",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer s3cret" },
      enabled: true,
    });
    expect(m.mullion).toBeDefined();
  });

  it("lists only mullion without servers, and the configured servers when given", () => {
    expect(Object.keys(mcp(ctx()))).toEqual(["mullion"]);
    expect(Object.keys(mcp(ctx({ local: SERVERS.local! })))).toEqual(["local", "mullion"]);
  });

  it("skips a name the user's own opencode.json defines, and warns", () => {
    const dir = path.join(tmp, "xdg", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "opencode.json"),
      JSON.stringify({ mcp: { local: { type: "local", command: ["mine"] } } }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = mcp(ctx(SERVERS));
    expect(m.local).toBeUndefined();
    expect(m.remote).toBeDefined();
    expect(warn.mock.calls.join("\n")).toContain('"local"');
  });

  it("treats a name in an unparseable (JSONC) user config as the user's", () => {
    const dir = path.join(tmp, "xdg", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "opencode.json"),
      '// mine\n{ "mcp": { "remote": { "type": "remote", "url": "x" } } }',
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = mcp(ctx(SERVERS));
    expect(m.remote).toBeUndefined();
    expect(m.local).toBeDefined();
  });
});

describe("opencode user config discovery", () => {
  const userDefines = (file: string, content: string, cwd?: string) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = mcp(ctx(SERVERS, cwd ? { cwd } : {}));
    expect(m.local).toBeUndefined();
    expect(m.remote).toBeDefined();
  };
  const mine = JSON.stringify({ mcp: { local: { type: "local", command: ["mine"] } } });

  it("honours the global opencode.jsonc", () => {
    userDefines(path.join(tmp, "xdg", "opencode", "opencode.jsonc"), mine);
  });
  it("honours an ancestor directory's opencode.json when cwd is a subdirectory", () => {
    const sub = path.join(tmp, "proj", "a", "b");
    userDefines(path.join(tmp, "proj", "opencode.json"), mine, sub);
  });
  it("honours an ancestor's .opencode/opencode.jsonc", () => {
    const sub = path.join(tmp, "proj", "a");
    userDefines(path.join(tmp, "proj", ".opencode", "opencode.jsonc"), mine, sub);
  });
  it("honours the file OPENCODE_CONFIG names", () => {
    const file = path.join(tmp, "elsewhere", "custom.json");
    process.env.OPENCODE_CONFIG = file;
    userDefines(file, mine);
  });
});

describe("agy extra MCP servers", () => {
  let file: string;
  beforeEach(() => {
    file = path.join(tmp, "gemini", "mcp_config.json");
  });
  const read = () =>
    (JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers;
  const run = (servers?: Record<string, McpServerEntry>) =>
    agyTesting.mergeAgyMcpConfig(ctx(servers), file);

  it("adds stdio and serverUrl entries beside mullion", () => {
    run(SERVERS);
    expect(read().local).toEqual({
      type: "stdio",
      command: "node",
      args: ["server.js", "--x"],
      env: { TOKEN: "s3cret" },
    });
    expect(read().remote).toEqual({
      serverUrl: "https://example.com/mcp",
      headers: { Authorization: "Bearer s3cret" },
    });
    expect(read().mullion).toBeDefined();
  });

  it("removes only entries it added once a server leaves the setting", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const mine = { command: "mine", type: "stdio" };
    writeFileSync(file, JSON.stringify({ other: 1, mcpServers: { theirs: mine } }));
    run(SERVERS);
    expect(Object.keys(read()).sort()).toEqual(["local", "mullion", "remote", "theirs"]);
    run({ remote: SERVERS.remote! });
    expect(Object.keys(read()).sort()).toEqual(["mullion", "remote", "theirs"]);
    run(undefined);
    expect(read()).toMatchObject({ theirs: mine });
    expect(Object.keys(read()).sort()).toEqual(["mullion", "theirs"]);
    expect(JSON.parse(readFileSync(file, "utf8")).other).toBe(1);
  });

  it("updates an entry it added when the setting changes", () => {
    run(SERVERS);
    run({ ...SERVERS, local: { enabled: true, command: "node2" } });
    expect(read().local).toMatchObject({ command: "node2" });
  });

  it("lets a user entry of the same name win, before and after the first run", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const mine = { type: "stdio", command: "mine" };
    writeFileSync(file, JSON.stringify({ mcpServers: { local: mine } }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    run(SERVERS);
    expect(read().local).toEqual(mine);
    run(undefined);
    expect(read().local).toEqual(mine);
  });

  it("leaves an entry the user edited after Mullion wrote it", () => {
    run(SERVERS);
    const all = JSON.parse(readFileSync(file, "utf8"));
    all.mcpServers.local = { type: "stdio", command: "edited" };
    writeFileSync(file, JSON.stringify(all));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    run(SERVERS);
    expect(read().local).toEqual({ type: "stdio", command: "edited" });
    run(undefined);
    expect(read().local).toEqual({ type: "stdio", command: "edited" });
  });

  it("keeps resolved values out of the sidecar record", () => {
    run(SERVERS);
    const record = readFileSync(managedRecordPath(file), "utf8");
    expect(record).not.toContain("s3cret");
    expect(Object.keys(JSON.parse(record)).sort()).toEqual(["local", "remote"]);
  });

  it("writes the file 0600 when extra servers carry env or headers", () => {
    run(SERVERS);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("removes Mullion's entries and sidecar on remove-Mullion-content, keeping the user's", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const mine = { type: "stdio", command: "mine" };
    writeFileSync(file, JSON.stringify({ mcpServers: { theirs: mine } }));
    run(SERVERS);
    expect(removeAgyMcpMullionEntry(file)).toBe(true);
    expect(read()).toEqual({ theirs: mine });
    expect(() => statSync(managedRecordPath(file))).toThrow();
  });

  it("tightens a pre-existing 0644 file even when no extra server carries values", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mcpServers: {} }), { mode: 0o644 });
    chmodSync(file, 0o644);
    run(undefined);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("still removes the recorded extras when the user deleted the mullion entry", () => {
    run(SERVERS);
    const all = JSON.parse(readFileSync(file, "utf8"));
    delete all.mcpServers.mullion;
    writeFileSync(file, JSON.stringify(all));
    expect(removeAgyMcpMullionEntry(file)).toBe(true);
    expect(read()).toEqual({});
    expect(() => statSync(managedRecordPath(file))).toThrow();
  });

  it("never removes anything when the record is lost", () => {
    run(SERVERS);
    rmSync(managedRecordPath(file));
    run(undefined);
    expect(Object.keys(read()).sort()).toEqual(["local", "mullion", "remote"]);
  });
});

describe("mcode extra MCP servers", () => {
  const mcpFile = () => path.join(resolveMcodePluginDir(), ".mcp.json");
  const servers = (map: Record<string, McpServerEntry>) =>
    resolveMcpServers(map, process.env, () => {});
  const read = () =>
    (JSON.parse(readFileSync(mcpFile(), "utf8")) as { mcpServers: Record<string, unknown> })
      .mcpServers;

  it("declares stdio and http servers in the plugin, 0600, and drops them again", () => {
    installMcodePlugin(servers(SERVERS));
    expect(read().local).toEqual({
      type: "stdio",
      command: "node",
      args: ["server.js", "--x"],
      env: { TOKEN: "s3cret" },
    });
    expect(read().remote).toEqual({
      type: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer s3cret" },
    });
    expect(statSync(mcpFile()).mode & 0o777).toBe(0o600);
    installMcodePlugin([]);
    expect(Object.keys(read())).toEqual(["mullion"]);
    expect(statSync(mcpFile()).mode & 0o777).toBe(0o644);
  });

  it("skips a name the user's own mcp.json defines", () => {
    mkdirSync(process.env.MINIMAX_DATA_DIR!, { recursive: true });
    writeFileSync(
      path.join(process.env.MINIMAX_DATA_DIR!, "mcp.json"),
      JSON.stringify({ mcpServers: { local: { command: "mine" } } }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    installMcodePlugin(servers(SERVERS));
    expect(read().local).toBeUndefined();
    expect(read().remote).toBeDefined();
    expect(warn.mock.calls.join("\n")).toContain('"local"');
  });

  it("skips a server whose value mcode would expand", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    installMcodePlugin(
      servers({ rooted: { enabled: true, command: "x", args: ["${CLAUDE_PLUGIN_ROOT}/a"] } }),
    );
    expect(read().rooted).toBeUndefined();
    expect(warn.mock.calls.join("\n")).toContain("CLAUDE_PLUGIN_ROOT");
  });
});
