import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildGrokHooks,
  grokAdapter,
  resolveGrokHooksPath,
} from "../../../src/services/hook-adapters/grok.js";
import type { HookAdapterContext } from "../../../src/services/hook-adapters/types.js";

const ctx: HookAdapterContext = {
  sessionId: "1",
  sessionsDir: "/tmp/mullion-sessions",
  hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
  hookToken: "tok",
  controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
  forwarderPath: "/abs/install/hooks/forwarder.mjs",
  injectAgentGuide: false,
  injectProjectBriefing: false,
  injectMullionBundle: false,
} as HookAdapterContext;

describe("grokAdapter", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "grok-home-"));
    vi.stubEnv("GROK_HOME", home);
    vi.stubEnv("HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ["grok", true],
    ["/usr/local/bin/grok -m grok-4", true],
    ["grok-wrapper", false],
    ["grok | tee log", false],
    ["bash", false],
  ])("matches %j: %s", (command, expected) => {
    expect(grokAdapter.matches(command)).toBe(expected);
  });

  it("writes its own hook file before the launch and leaves the others alone", () => {
    const other = path.join(home, "hooks", "user.json");
    mkdirSync(path.dirname(other));
    writeFileSync(other, "{}");
    const plan = grokAdapter.prepareLaunch(ctx);
    const written = JSON.parse(readFileSync(path.join(home, "hooks", "mullion.json"), "utf8"));
    expect(written).toEqual(buildGrokHooks());
    // Host-global: the shim's path, never this checkout's forwarder.
    expect(written.hooks.Stop[0].hooks[0].command).toContain(
      "mullion-forwarder-shim.sh' grok Stop",
    );
    expect(JSON.stringify(written)).not.toContain(ctx.forwarderPath);
    expect(readFileSync(other, "utf8")).toBe("{}");
    expect(plan.envAdditions).toEqual({ GROK_SHARED_DAEMON: "0" });
    const withFlags = { ...ctx, browserEnabled: true, mcpConfirm: true };
    expect(grokAdapter.prepareLaunch(withFlags).envAdditions).toMatchObject({
      MULLION_BROWSER_ENABLED: "1",
      MULLION_MCP_CONFIRM: "1",
    });
    expect(
      grokAdapter.prepareLaunch({ ...withFlags, skipPermissions: true }).envAdditions,
    ).not.toHaveProperty("MULLION_MCP_CONFIRM");
  });

  it("still launches when the hook file cannot be written", () => {
    writeFileSync(path.join(home, "hooks"), "a file, not a directory");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(grokAdapter.prepareLaunch(ctx).commandTransform?.("grok")).toBe("grok");
    expect(error).toHaveBeenCalled();
  });

  it("falls back to ~/.grok without GROK_HOME", () => {
    vi.stubEnv("GROK_HOME", "");
    expect(resolveGrokHooksPath()).toBe(path.join(os.homedir(), ".grok/hooks/mullion.json"));
    expect(existsSync(resolveGrokHooksPath())).toBe(false);
  });

  it("runs the shim without a shell on Windows", () => {
    const [group] = buildGrokHooks("win32").hooks.Stop!;
    expect(group!.hooks[0]).toMatchObject({
      command: expect.stringMatching(/sh(\.exe)?$/),
      args: [expect.stringMatching(/mullion-forwarder-shim\.sh$/), "grok", "Stop"],
    });
  });

  it("selects the tools Mullion reads, and no others", () => {
    const matcher = new RegExp(buildGrokHooks("linux").hooks.PostToolUse![0]!.matcher!);
    for (const tool of ["Bash", "Edit", "write", "todo_write", "mcp__github__search"]) {
      expect(matcher.test(tool), tool).toBe(true);
    }
    for (const tool of ["Read", "read_file", "list_dir", "NotebookRead"]) {
      expect(matcher.test(tool), tool).toBe(false);
    }
  });

  it("trusts the folder only for a skip-permissions launch", () => {
    const launch = (command: string, skipPermissions: boolean, model?: string) =>
      grokAdapter.prepareLaunch({ ...ctx, skipPermissions, model }).commandTransform?.(command);
    expect(launch("grok", true)).toBe("grok --trust");
    expect(launch("grok --trust", true)).toBe("grok --trust");
    expect(launch("grok -- 'fix it'", true)).toBe("grok -- 'fix it'");
    expect(launch("grok", false)).toBe("grok");
    expect(launch("grok", true, "grok-4.6")).toBe("grok --model 'grok-4.6' --trust");
    expect(launch("grok -m other", false, "grok-4.6")).toBe("grok -m other");
    expect(launch("grok -- 'fix it'", false, "grok-4.6")).toBe("grok -- 'fix it'");
  });

  it("hands over the guide, conventions, briefing and seed as --rules", () => {
    const write = (name: string, text: string) => writeFileSync(path.join(home, name), text);
    write("1.workflow-conventions.md", "CONVENTIONS\n");
    write("1.briefing.md", "it's the BRIEFING");
    const launch = (command: string, extra: Partial<HookAdapterContext> = {}) =>
      grokAdapter
        .prepareLaunch({ ...ctx, sessionsDir: home, ...extra })
        .commandTransform?.(command);
    expect(launch("grok")).toBe("grok --rules 'CONVENTIONS'");
    const full = launch("grok", {
      injectAgentGuide: true,
      injectProjectBriefing: true,
      seedPrompt: "SEED",
    });
    expect(full).toMatch(
      /^grok --rules 'You'\\''re in a Mullion[^]*1\.agent-guide\.md[^]*CONVENTIONS\n\nit'\\''s the BRIEFING\n\nSEED'$/,
    );
    expect(launch("grok --rules mine")).toBe("grok --rules mine");
    expect(
      launch("grok -- 'fix it'", { mcpServers: { docs: { enabled: true, url: "http://x" } } }),
    ).toBe("grok -- 'fix it'");
    const config = readFileSync(path.join(home, "config.toml"), "utf8");
    expect(config).toContain("[mcp_servers.mullion]");
    expect(config).toContain("[mcp_servers.docs]");
  });

  it("passes the first prompt after `--`, so a leading dash is no option", () => {
    expect(grokAdapter.initialPromptArgs?.("- fix it's bug")).toBe(`-- '- fix it'\\''s bug'`);
  });

  it.each([
    ["grok", "--resume 'abc'"],
    ["grok -m grok-4 --trust", "--resume 'abc'"],
    ["grok -c", null],
    ["grok --resume=-1", null],
    ["grok -w", null],
    ["grok -- 'fix it'", null],
  ])("restores %j with %j", (command, expected) => {
    expect(grokAdapter.restoreSessionArgs?.("abc", command)).toBe(expected);
  });
});
