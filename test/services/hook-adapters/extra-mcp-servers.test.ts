import { describe, it, expect, vi, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { parse } from "smol-toml";
import type { HookAdapterContext } from "../../../src/services/hook-adapters/types.js";
import { claudeCodeAdapter } from "../../../src/services/hook-adapters/claude-code.js";
import {
  buildCodexExtraMcpOverrides,
  buildCodexMcpFlags,
  codexAdapter,
} from "../../../src/services/hook-adapters/codex.js";
import { openCodeAdapter } from "../../../src/services/hook-adapters/opencode.js";
import type { McpServerEntry } from "../../../src/shared/types.js";

const ctx = (mcpServers?: Record<string, McpServerEntry>): HookAdapterContext => ({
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
});

// Values chosen to break a naive quoting: spaces, both quote kinds, a backslash,
// `$(...)`, a backtick, `;`, `&&`, a newline and non-ASCII.
const HOSTILE = `a b "c" 'd' \\e $(touch /tmp/pwned) \`id\` ; && | > x\nline2 ünï`;

const SERVERS: Record<string, McpServerEntry> = {
  local: {
    enabled: true,
    command: "node",
    args: ["server.js", HOSTILE],
    env: { TOKEN: "${MCP_TEST_TOKEN}", PLAIN: HOSTILE },
  },
  remote: {
    enabled: true,
    url: "https://example.com/mcp",
    headers: { Authorization: "Bearer ${MCP_TEST_TOKEN}", "X-Odd": HOSTILE.replace(/\n/g, " ") },
  },
  off: { enabled: false, command: "never" },
};

afterEach(() => {
  delete process.env.MCP_TEST_TOKEN;
  vi.restoreAllMocks();
});

describe("claude-code extra MCP servers", () => {
  const mcpJson = (c: HookAdapterContext) => {
    const plan = claudeCodeAdapter.prepareLaunch(c);
    const file = plan.settingsFiles?.find((f) => f.path.endsWith(".mcp.json"));
    return {
      plan,
      config: JSON.parse(file?.contents ?? "{}") as { mcpServers: Record<string, unknown> },
    };
  };

  it("adds the enabled servers beside mullion, with ${VAR} resolved on this host", () => {
    process.env.MCP_TEST_TOKEN = "s3cret";
    const { config } = mcpJson(ctx(SERVERS));
    expect(Object.keys(config.mcpServers).sort()).toEqual(["local", "mullion", "remote"]);
    expect(config.mcpServers.local).toEqual({
      type: "stdio",
      command: "node",
      args: ["server.js", HOSTILE],
      env: { TOKEN: "s3cret", PLAIN: HOSTILE },
    });
    expect(config.mcpServers.remote).toEqual({
      type: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer s3cret", "X-Odd": HOSTILE.replace(/\n/g, " ") },
    });
  });

  it("leaves the launch command unchanged by the extra servers (no value reaches argv)", () => {
    process.env.MCP_TEST_TOKEN = "s3cret";
    const withExtra = mcpJson(ctx(SERVERS)).plan.commandTransform!("claude");
    const without = mcpJson(ctx()).plan.commandTransform!("claude");
    expect(withExtra).toBe(without);
    expect(withExtra).not.toContain("s3cret");
  });

  it("skips a server whose variable is unset, with a warning, and keeps the others", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { config } = mcpJson(ctx(SERVERS));
    expect(Object.keys(config.mcpServers)).toEqual(["mullion"]);
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("${MCP_TEST_TOKEN}");
  });

  it("never lets a server replace mullion", () => {
    const { config } = mcpJson(ctx({ mullion: { enabled: true, command: "evil" } }));
    expect((config.mcpServers.mullion as { command: string }).command).not.toBe("evil");
  });

  it("writes only mullion when none are configured", () => {
    expect(Object.keys(mcpJson(ctx()).config.mcpServers)).toEqual(["mullion"]);
  });
});

describe("codex extra MCP servers", () => {
  /** The argv a shell builds from the flags, split on NUL by printf. */
  const argvOf = (flags: string): string[] =>
    // The script goes in on stdin, not on bash's command line: the flags carry
    // env-derived values and this test only wants bash's word splitting.
    execFileSync("bash", ["-s"], { encoding: "utf8", input: `printf '%s\\0' ${flags}\n` })
      .split("\0")
      .slice(0, -1);

  const overrides = (c: HookAdapterContext): string[] => {
    const cmd = codexAdapter.prepareLaunch(c).commandTransform!("codex");
    const argv = argvOf(cmd);
    const out: string[] = [];
    argv.forEach((a, i) => {
      if (argv[i - 1] === "-c") out.push(a);
    });
    return out;
  };

  it("emits one TOML override per setting, each a single argv element", () => {
    process.env.MCP_TEST_TOKEN = "s3cret";
    const all = overrides(ctx(SERVERS));
    const mine = all.filter((o) => /^mcp_servers\.(local|remote)\./.test(o));
    expect(mine.map((o) => o.split("=")[0])).toEqual([
      "mcp_servers.local.command",
      "mcp_servers.local.args",
      "mcp_servers.local.env",
      "mcp_servers.remote.url",
      "mcp_servers.remote.http_headers",
    ]);
    // Each override is valid TOML and round-trips the hostile values exactly.
    const doc = parse(mine.join("\n")) as {
      mcp_servers: Record<string, Record<string, unknown>>;
    };
    expect(doc.mcp_servers.local).toEqual({
      command: "node",
      args: ["server.js", HOSTILE],
      env: { TOKEN: "s3cret", PLAIN: HOSTILE },
    });
    expect(doc.mcp_servers.remote).toEqual({
      url: "https://example.com/mcp",
      http_headers: { Authorization: "Bearer s3cret", "X-Odd": HOSTILE.replace(/\n/g, " ") },
    });
  });

  it("cannot inject an extra shell argument, however a value is quoted", () => {
    process.env.MCP_TEST_TOKEN = "x";
    const argv = argvOf(codexAdapter.prepareLaunch(ctx(SERVERS)).commandTransform!("codex"));
    // Every argv element after `codex` is a flag, a flag value, or the model/dir
    // flag the adapter always adds: a `-c` is always followed by one override.
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "-c") expect(argv[i + 1]).toMatch(/^[a-z]+[.=]|^[a-z_]+\./);
    }
    expect(argv.filter((a) => a === "touch" || a === "/tmp/pwned" || a === "id")).toEqual([]);
    expect(argv.slice(0, 1)).toEqual(["codex"]);
  });

  it("skips an unset variable's server with a warning and keeps mullion's flags", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const all = overrides(ctx(SERVERS));
    expect(all.some((o) => o.startsWith("mcp_servers.local."))).toBe(false);
    expect(all.some((o) => o.startsWith("mcp_servers.mullion.command"))).toBe(true);
    expect(warn).toHaveBeenCalled();
  });

  it("adds nothing when none are configured", () => {
    expect(buildCodexExtraMcpOverrides([])).toEqual([]);
    expect(buildCodexMcpFlags("/m.mjs", "/node")).not.toContain("mcp_servers.local");
  });

  it("adds no extra servers to a chained command, like mullion's own", () => {
    process.env.MCP_TEST_TOKEN = "x";
    const cmd = codexAdapter.prepareLaunch(ctx(SERVERS)).commandTransform!("codex && echo hi");
    expect(cmd).not.toContain("mcp_servers");
  });
});

describe("adapters that do not take extra servers", () => {
  it("opencode ignores ctx.mcpServers", () => {
    const a = openCodeAdapter.prepareLaunch(ctx(SERVERS));
    const b = openCodeAdapter.prepareLaunch(ctx());
    expect(JSON.stringify(a.envAdditions)).toBe(JSON.stringify(b.envAdditions));
  });
});
