import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import type { HookAdapterContext } from "../../../src/services/hook-adapters/types.js";

const mockResolveMullionBundleDir = vi.fn((): string | null => "/opt/mullion/dist/bundle");
const mockComposeClaudeSessionBundle = vi.fn(
  (_destDir: string, _content: unknown): Array<{ path: string; contents: string }> | null => [
    { path: "/composed/.claude-plugin/plugin.json", contents: "{}" },
  ],
);
vi.mock("../../../src/services/hook-adapters/mullion-bundle.js", () => ({
  resolveMullionBundleDir: () => mockResolveMullionBundleDir(),
  composeClaudeSessionBundle: (destDir: string, content: unknown) =>
    mockComposeClaudeSessionBundle(destDir, content),
}));

// Issue #941 — defaults to "not synced" everywhere, matching today's
// per-session --plugin-dir behavior; the dedicated describe block below
// flips this to exercise the new fallback-skip path.
const mockIsBundleSyncedFor = vi.fn((_cli: string): boolean => false);
// Issue #1079 — resolves to a distinguishable value per call so a test can
// assert the adapter awaited it (rather than fired-and-forgot a promise no
// one checked) without depending on bundle-sync.ts's own internals.
const mockRemoveBundleContentForCli = vi.fn((_cli: string) =>
  Promise.resolve({ skillsRemoved: 1, agentsRemoved: 1 }),
);
vi.mock("../../../src/services/bundle-sync.js", () => ({
  isBundleSyncedFor: (cli: string) => mockIsBundleSyncedFor(cli),
  removeBundleContentForCli: (cli: "claude-code" | "opencode") =>
    mockRemoveBundleContentForCli(cli),
}));

// Issue #2091 — the trust write itself is claude-trust.test.ts's job (real
// fs, real git); here only the adapter's gate around it is under test, so it
// is replaced and never touches the real ~/.claude.json.
const mockMergeClaudeTrustedPath = vi.fn((_cwd: string): string => "written");
vi.mock("../../../src/services/hook-adapters/claude-trust.js", () => ({
  mergeClaudeTrustedPath: (cwd: string) => mockMergeClaudeTrustedPath(cwd),
}));

const {
  buildClaudeHookSettings,
  claudeCodeAdapter,
  resolveClaudeConfigDir,
  resolveClaudePluginCacheDir,
} = await import("../../../src/services/hook-adapters/claude-code.js");

describe("claudeCodeAdapter.matches (issue #174)", () => {
  it("matches a bare claude invocation", () => {
    expect(claudeCodeAdapter.matches("claude")).toBe(true);
  });

  it("matches claude with trailing arguments", () => {
    expect(claudeCodeAdapter.matches("claude --continue")).toBe(true);
  });

  it("matches a path-qualified claude", () => {
    expect(claudeCodeAdapter.matches("/usr/local/bin/claude --continue")).toBe(true);
  });

  it("does not match a different program", () => {
    expect(claudeCodeAdapter.matches("bash")).toBe(false);
  });

  it("does not match claude as a substring of another program name", () => {
    expect(claudeCodeAdapter.matches("claude-wrapper")).toBe(false);
  });

  it("does not match a chained command even if it starts with claude", () => {
    expect(claudeCodeAdapter.matches("claude && npm test")).toBe(false);
  });

  it("does not match a piped command", () => {
    expect(claudeCodeAdapter.matches("echo hi | claude")).toBe(false);
  });

  it("does not match a redirected command", () => {
    expect(claudeCodeAdapter.matches("claude > out.log")).toBe(false);
  });

  it("tolerates leading/trailing whitespace around a simple invocation", () => {
    expect(claudeCodeAdapter.matches("  claude --continue  ")).toBe(true);
  });
});

describe("buildClaudeHookSettings", () => {
  const settings = buildClaudeHookSettings("/abs/path/forwarder.mjs", "/abs/path/node");

  it("registers all unconditional hooks: Notification, Stop, SessionStart, PostToolUse, PermissionRequest, StopFailure, PostToolUseFailure, SessionEnd, CwdChanged, PreToolUse, UserPromptSubmit, PreCompact, PostCompact, SubagentStart, SubagentStop, PermissionDenied, Elicitation, and ElicitationResult", () => {
    expect(Object.keys(settings.hooks).sort()).toEqual([
      "CwdChanged",
      "Elicitation",
      "ElicitationResult",
      "Notification",
      "PermissionDenied",
      "PermissionRequest",
      "PostCompact",
      "PostToolUse",
      "PostToolUseFailure",
      "PreCompact",
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "StopFailure",
      "SubagentStart",
      "SubagentStop",
      "UserPromptSubmit",
    ]);
  });

  it("PreToolUse has the ExitPlanMode entry and an observational tool-start entry, neither with the blocking gate's long timeout", () => {
    expect(settings.hooks.PreToolUse.map((group) => group.matcher)).toEqual([
      "ExitPlanMode",
      "Bash|WebFetch|WebSearch|mcp__.*",
    ]);
    for (const group of settings.hooks.PreToolUse) {
      expect(group.hooks[0].timeout).toBe(settings.hooks.Notification[0].hooks[0].timeout);
    }
  });

  // Issue #4197 — every tool that starts the in-flight latch must also end it.
  it("the tool-start matcher is a subset of the PostToolUse matchers", () => {
    const ended = new Set(settings.hooks.PostToolUse.flatMap((group) => group.matcher.split("|")));
    for (const tool of settings.hooks.PreToolUse[1].matcher.split("|")) {
      expect(ended).toContain(tool);
    }
    expect(settings.hooks.PostToolUseFailure[0]).not.toHaveProperty("matcher");
  });

  it("each hook command invokes the node binary and forwarder with the claude-code agent tag", () => {
    const notificationCommand = settings.hooks.Notification[0].hooks[0].command;
    expect(notificationCommand).toContain('"/abs/path/node"');
    expect(notificationCommand).toContain('"/abs/path/forwarder.mjs"');
    expect(notificationCommand).toContain("claude-code Notification");
  });

  it("restricts PostToolUse to the file-editing tools, Bash, the prompting tools, and TodoWrite via matcher", () => {
    expect(settings.hooks.PostToolUse[0].matcher).toBe("Write|Edit|MultiEdit|NotebookEdit");
    expect(settings.hooks.PostToolUse[1].matcher).toBe("Bash");
    // Fix: status-clearing-semantics — the tools that can raise a
    // permission/plan dialog but aren't file edits or Bash.
    expect(settings.hooks.PostToolUse[2].matcher).toBe(
      "AskUserQuestion|WebFetch|WebSearch|ExitPlanMode|mcp__.*",
    );
    // Issue #903 — its own matcher group; can't prompt, so it's not folded
    // into the group just above.
    expect(settings.hooks.PostToolUse[3].matcher).toBe("TodoWrite");
    expect(settings.hooks.PostToolUse).toHaveLength(4);
  });

  it("registers the Worktree hooks only when given a script path", () => {
    expect(Object.keys(settings.hooks)).not.toContain("WorktreeCreate");
    const withWt = buildClaudeHookSettings("/f.mjs", "/abs/node", "/abs/worktree-hook.mjs");
    expect(withWt.hooks.WorktreeCreate?.[0].hooks[0].command).toBe(
      '"/abs/node" "/abs/worktree-hook.mjs" create',
    );
    expect(withWt.hooks.WorktreeRemove?.[0].hooks[0].command).toBe(
      '"/abs/node" "/abs/worktree-hook.mjs" remove',
    );
  });

  it("defaults the node binary to process.execPath when not overridden", () => {
    const defaultSettings = buildClaudeHookSettings("/abs/path/forwarder.mjs");
    expect(defaultSettings.hooks.Stop[0].hooks[0].command).toContain(
      JSON.stringify(process.execPath),
    );
  });

  it("SessionEnd has a 2s timeout (just above Claude Code's 1.5s default)", () => {
    expect(settings.hooks.SessionEnd[0].hooks[0].timeout).toBe(2);
  });

  it("StopFailure and PostToolUseFailure have the default 10s fire-and-forget timeout", () => {
    expect(settings.hooks.StopFailure[0].hooks[0].timeout).toBe(10);
    expect(settings.hooks.PostToolUseFailure[0].hooks[0].timeout).toBe(10);
  });

  it("Stop has a 120s timeout — above the forwarder's retry bound (issue #3174)", () => {
    // `Stop` is the one hook the forwarder retries (a refused Stop is
    // dropped otherwise, and the finished headless worker it belongs to then
    // looks unfinished until its budget expires). The retry sequence takes at
    // most ~97s, so a 10s hook timeout would cut it short and lose the Stop
    // exactly as before.
    expect(settings.hooks.Stop[0].hooks[0].timeout).toBe(120);
  });

  it("PermissionRequest is registered unconditionally with the long 300s permission-approval timeout, not the 10s fire-and-forget default (issue #264)", () => {
    expect(settings.hooks.PermissionRequest).toHaveLength(1);
    expect(settings.hooks.PermissionRequest[0].hooks[0].timeout).toBe(300);
    const command = settings.hooks.PermissionRequest[0].hooks[0].command;
    expect(command).toContain("claude-code PermissionRequest");
  });
});

describe("claudeCodeAdapter.prepareLaunch (issue #174)", () => {
  const ctx: HookAdapterContext = {
    sessionId: "42",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "token123",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/path/forwarder.mjs",
    injectAgentGuide: false,
    // The interface's other spawn-time snapshots (issue #884's
    // per-project overrides) — the double was missing them, which
    // is exactly what the typecheck now catches.
    injectProjectBriefing: false,
    injectMullionBundle: false,
  };

  it("writes a per-session settings file and MCP config file under sessionsDir (issue #271)", () => {
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.settingsFiles).toHaveLength(2);
    expect(plan.settingsFiles?.[0].path).toBe("/tmp/mullion-sessions/42.hooks.json");
    const parsed = JSON.parse(plan.settingsFiles?.[0].contents ?? "{}");
    expect(parsed.hooks.Notification).toBeDefined();

    expect(plan.settingsFiles?.[1].path).toBe("/tmp/mullion-sessions/42.mcp.json");
    const mcpParsed = JSON.parse(plan.settingsFiles?.[1].contents ?? "{}");
    expect(mcpParsed.mcpServers.mullion).toMatchObject({
      type: "stdio",
      env: {
        MULLION_HOOK_SOCKET: ctx.hookSocketPath,
        MULLION_HOOK_TOKEN: ctx.hookToken,
        MULLION_SOCKET_PATH: ctx.controlSocketPath,
      },
    });
  });

  it("tells the worktree hook not to copy .worktreeinclude for a Task Master session", () => {
    const createCommand = (c: typeof ctx) =>
      JSON.parse(claudeCodeAdapter.prepareLaunch(c).settingsFiles?.[0].contents ?? "{}").hooks
        .WorktreeCreate[0].hooks[0].command as string;
    const human = createCommand({ ...ctx, worktreesInDotWt: true });
    expect(human).toMatch(/ create$/);
    // The dev secrets a .env carries never reach an unattended worker.
    const task = createCommand({ ...ctx, worktreesInDotWt: true, taskId: 7 });
    expect(task).toMatch(/ create --no-include$/);
  });

  it("sets MULLION_BROWSER_ENABLED on the MCP server env only when ctx.browserEnabled is on", () => {
    const mcpEnv = (c: typeof ctx) =>
      JSON.parse(claudeCodeAdapter.prepareLaunch(c).settingsFiles?.[1].contents ?? "{}").mcpServers
        .mullion.env;
    expect(mcpEnv(ctx)).not.toHaveProperty("MULLION_BROWSER_ENABLED");
    expect(mcpEnv({ ...ctx, browserEnabled: true }).MULLION_BROWSER_ENABLED).toBe("1");
  });

  it("sets MULLION_MCP_CONFIRM on the MCP server env only for ctx.mcpConfirm outside Task Master and skip-permissions", () => {
    const plan = (c: typeof ctx) => claudeCodeAdapter.prepareLaunch(c);
    const mcpEnv = (c: typeof ctx) =>
      JSON.parse(plan(c).settingsFiles?.[1].contents ?? "{}").mcpServers.mullion.env;
    expect(mcpEnv(ctx)).not.toHaveProperty("MULLION_MCP_CONFIRM");
    expect(mcpEnv({ ...ctx, mcpConfirm: true }).MULLION_MCP_CONFIRM).toBe("1");
    // A Task Master session never asks, even if the flag arrived on.
    expect(mcpEnv({ ...ctx, mcpConfirm: true, taskId: 0 })).not.toHaveProperty(
      "MULLION_MCP_CONFIRM",
    );
    // A skip-permissions session never asks: the human launched it so as
    // not to be asked, kill_child_session's confirm included.
    expect(mcpEnv({ ...ctx, mcpConfirm: true, skipPermissions: true })).not.toHaveProperty(
      "MULLION_MCP_CONFIRM",
    );
    // Only the MCP server's own env, never the whole session's.
    expect(plan({ ...ctx, mcpConfirm: true }).envAdditions ?? {}).not.toHaveProperty(
      "MULLION_MCP_CONFIRM",
    );
  });

  it("appends --no-chrome only when ctx.claudeNoChrome is on", () => {
    const launch = (claudeNoChrome: boolean | undefined) =>
      claudeCodeAdapter.prepareLaunch({ ...ctx, claudeNoChrome }).commandTransform?.("claude");
    expect(launch(true)).toMatch(/ --no-chrome$/);
    expect(launch(false)).not.toContain("--no-chrome");
    expect(launch(undefined)).not.toContain("--no-chrome");
  });

  it.each(["worker", "reviewer"])(
    "adds --strict-mcp-config to a task %s's launch, keeping our --mcp-config",
    (role) => {
      // Both roles reach the adapter the same way: a spawn with `taskId` set.
      const command = claudeCodeAdapter
        .prepareLaunch({ ...ctx, sessionId: role, taskId: 7, leanLaunch: true })
        .commandTransform?.("claude");
      expect(command).toContain(
        `--mcp-config "/tmp/mullion-sessions/${role}.mcp.json" --strict-mcp-config`,
      );
    },
  );

  it("adds no --strict-mcp-config for an interactive session, or with leanLaunch off", () => {
    const launch = (extra: Partial<HookAdapterContext>) =>
      claudeCodeAdapter.prepareLaunch({ ...ctx, ...extra }).commandTransform?.("claude");
    expect(launch({ leanLaunch: true })).not.toContain("--strict-mcp-config");
    expect(launch({ taskId: 7, leanLaunch: false })).not.toContain("--strict-mcp-config");
    expect(launch({ taskId: 7 })).not.toContain("--strict-mcp-config");
  });

  it("leaves a command that already chooses --chrome/--no-chrome alone", () => {
    const launch = (command: string) =>
      claudeCodeAdapter
        .prepareLaunch({ ...ctx, claudeNoChrome: true })
        .commandTransform?.(command) ?? "";
    expect(launch("claude --chrome")).not.toContain("--no-chrome");
    expect(launch("claude --no-chrome").match(/--no-chrome/g)).toHaveLength(1);
    // A different flag that merely starts the same way is not a choice.
    expect(launch("claude --chrome-extra")).toMatch(/ --no-chrome$/);
  });

  it("includes the observational PreToolUse entries and registers PermissionRequest unconditionally (issue #264)", () => {
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    const parsed = JSON.parse(plan.settingsFiles?.[0].contents ?? "{}");
    expect(parsed.hooks.PreToolUse).toHaveLength(2);
    expect(parsed.hooks.PreToolUse[0].matcher).toBe("ExitPlanMode");
    expect(parsed.hooks.PermissionRequest[0].hooks[0].timeout).toBe(300);
  });

  it("appends --settings <path> and --mcp-config <path> to the command via commandTransform", () => {
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.commandTransform?.("claude")).toBe(
      'claude --settings "/tmp/mullion-sessions/42.hooks.json" --mcp-config "/tmp/mullion-sessions/42.mcp.json"',
    );
  });

  it("never sets envAdditions — fully ephemeral, no host-level env requirements", () => {
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.envAdditions).toBeUndefined();
  });

  it("maps a full-id small model to ANTHROPIC_DEFAULT_HAIKU_MODEL, and refuses an unsafe one", () => {
    const plan = claudeCodeAdapter.prepareLaunch({ ...ctx, smallModel: "claude-haiku-5-5" });
    expect(plan.envAdditions).toEqual({ ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5" });
    const bad = claudeCodeAdapter.prepareLaunch({ ...ctx, smallModel: "$(x); y" });
    expect(bad.envAdditions).toBeUndefined();
  });

  // Issue #2032 — ANTHROPIC_DEFAULT_HAIKU_MODEL is what the `haiku` ALIAS resolves
  // to, so exporting an alias there makes it resolve to itself and every
  // haiku-backed Claude Code feature (e.g. /goal's evaluator) fails.
  it("never exports a model alias as ANTHROPIC_DEFAULT_HAIKU_MODEL", () => {
    for (const alias of [
      "haiku",
      "sonnet",
      "opus",
      "opusplan",
      "sonnet[1m]",
      "best",
      "default",
      "newalias",
    ]) {
      const plan = claudeCodeAdapter.prepareLaunch({ ...ctx, smallModel: alias });
      expect(plan.envAdditions).toBeUndefined();
    }
  });
});

// Issue #1079 — Claude Code's own counterpart to codex's/agy's managedInstall
// uninstall step: actively removes this CLI's globally-synced bundle content
// the moment a session launches with the setting off, rather than waiting
// for the next Mullion process restart.
describe("claudeCodeAdapter.prepareLaunch — managedInstall bundle removal (issue #1079)", () => {
  const ctx: HookAdapterContext = {
    sessionId: "42",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "token123",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/path/forwarder.mjs",
    injectAgentGuide: false,
    // The interface's other spawn-time snapshots (issue #884's
    // per-project overrides) — the double was missing them, which
    // is exactly what the typecheck now catches.
    injectProjectBriefing: false,
    injectMullionBundle: false,
  };

  beforeEach(() => {
    mockRemoveBundleContentForCli.mockClear();
    mockMergeClaudeTrustedPath.mockClear();
  });

  it("sets managedInstall when injectMullionBundle is off, and it calls removeBundleContentForCli('claude-code')", async () => {
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.managedInstall).toBeInstanceOf(Function);
    await plan.managedInstall?.();
    expect(mockRemoveBundleContentForCli).toHaveBeenCalledWith("claude-code");
    expect(mockRemoveBundleContentForCli).toHaveBeenCalledTimes(1);
  });

  it("never sets managedInstall when injectMullionBundle is on — leaves everything alone, no accidental deletion", () => {
    const plan = claudeCodeAdapter.prepareLaunch({ ...ctx, injectMullionBundle: true });
    expect(plan.managedInstall).toBeUndefined();
    expect(mockRemoveBundleContentForCli).not.toHaveBeenCalled();
  });

  // Issue #2091 — folder-trust pre-approval, gated like agy's and codex's.
  describe("folder-trust pre-approval (issue #2091)", () => {
    const unattended = { ...ctx, injectMullionBundle: true, skipPermissions: true, cwd: "/wt/a" };

    it("trusts the cwd when skipPermissions and cwd are set, even with the bundle setting on", async () => {
      const plan = claudeCodeAdapter.prepareLaunch(unattended);
      expect(plan.managedInstall).toBeInstanceOf(Function);
      await plan.managedInstall?.();
      expect(mockMergeClaudeTrustedPath).toHaveBeenCalledWith("/wt/a");
      expect(mockRemoveBundleContentForCli).not.toHaveBeenCalled();
    });

    it("does the trust write synchronously, before managedInstall's first await", () => {
      const plan = claudeCodeAdapter.prepareLaunch(unattended);
      void plan.managedInstall?.();
      expect(mockMergeClaudeTrustedPath).toHaveBeenCalledTimes(1);
    });

    it("never trusts without skipPermissions, or without a cwd", async () => {
      for (const c of [
        { ...unattended, skipPermissions: false },
        { ...unattended, skipPermissions: undefined },
        { ...unattended, cwd: undefined },
      ]) {
        const plan = claudeCodeAdapter.prepareLaunch(c);
        expect(plan.managedInstall).toBeUndefined();
      }
      const off = claudeCodeAdapter.prepareLaunch({
        ...unattended,
        skipPermissions: false,
        injectMullionBundle: false,
      });
      await off.managedInstall?.();
      expect(mockMergeClaudeTrustedPath).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a throwing write",
        () => {
          throw new Error("EPERM: rename");
        },
        "EPERM: rename",
      ],
      ["a held lock", () => "locked", "locked by another process"],
    ])("logs one line for %s, and still removes the bundle content", async (_label, impl, why) => {
      mockMergeClaudeTrustedPath.mockImplementationOnce(impl);
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const plan = claudeCodeAdapter.prepareLaunch({ ...unattended, injectMullionBundle: false });
      await expect(plan.managedInstall?.()).resolves.toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toContain(why);
      expect(mockRemoveBundleContentForCli).toHaveBeenCalledWith("claude-code");
      spy.mockRestore();
    });

    it("still trusts the cwd when the bundle removal fails, then rethrows", async () => {
      const err = new Error("disk");
      mockRemoveBundleContentForCli.mockRejectedValueOnce(err);
      const plan = claudeCodeAdapter.prepareLaunch({ ...unattended, injectMullionBundle: false });
      await expect(plan.managedInstall?.()).rejects.toBe(err);
      expect(mockMergeClaudeTrustedPath).toHaveBeenCalledWith("/wt/a");
    });
  });
});

describe("claudeCodeAdapter.prepareLaunch — Mullion tooling bundle (--plugin-dir)", () => {
  const ctx: HookAdapterContext = {
    sessionId: "42",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "token123",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/path/forwarder.mjs",
    injectAgentGuide: false,
    injectProjectBriefing: false,
    injectMullionBundle: true,
  };

  beforeEach(() => {
    mockResolveMullionBundleDir.mockClear();
    mockResolveMullionBundleDir.mockReturnValue("/opt/mullion/dist/bundle");
  });

  it("appends --plugin-dir <bundleDir> after --settings/--mcp-config when injectMullionBundle is on and the bundle exists", () => {
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.commandTransform?.("claude")).toBe(
      'claude --settings "/tmp/mullion-sessions/42.hooks.json" --mcp-config "/tmp/mullion-sessions/42.mcp.json" --plugin-dir "/opt/mullion/dist/bundle"',
    );
  });

  it("omits --plugin-dir when injectMullionBundle is false, without even resolving the bundle dir", () => {
    const plan = claudeCodeAdapter.prepareLaunch({ ...ctx, injectMullionBundle: false });
    expect(plan.commandTransform?.("claude")).not.toContain("--plugin-dir");
    expect(mockResolveMullionBundleDir).not.toHaveBeenCalled();
  });

  it("omits --plugin-dir when the bundle isn't shipped on this install, even though injectMullionBundle is on", () => {
    mockResolveMullionBundleDir.mockReturnValue(null);
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.commandTransform?.("claude")).not.toContain("--plugin-dir");
  });
});

// Issue #941 — once bundle-sync.ts's boot-time sync has globally installed
// the shipped bundle for claude-code, the plain "no project content"
// --plugin-dir branch becomes redundant and should be skipped.
describe("claudeCodeAdapter.prepareLaunch — bundle-sync fallback (issue #941)", () => {
  const ctx: HookAdapterContext = {
    sessionId: "42",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "token123",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/path/forwarder.mjs",
    injectAgentGuide: false,
    injectProjectBriefing: false,
    injectMullionBundle: true,
  };

  beforeEach(() => {
    mockResolveMullionBundleDir.mockClear();
    mockResolveMullionBundleDir.mockReturnValue("/opt/mullion/dist/bundle");
    mockIsBundleSyncedFor.mockClear();
  });

  afterEach(() => {
    mockIsBundleSyncedFor.mockReturnValue(false);
  });

  it("omits --plugin-dir for the shipped bundle once bundle-sync reports claude-code as synced", () => {
    mockIsBundleSyncedFor.mockReturnValue(true);
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.commandTransform?.("claude")).not.toContain("--plugin-dir");
    expect(mockIsBundleSyncedFor).toHaveBeenCalledWith("claude-code");
  });

  it("still emits --plugin-dir when bundle-sync reports claude-code as NOT synced (today's behavior)", () => {
    mockIsBundleSyncedFor.mockReturnValue(false);
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.commandTransform?.("claude")).toContain('--plugin-dir "/opt/mullion/dist/bundle"');
  });

  it("never even checks bundle-sync status when injectMullionBundle is off", () => {
    mockIsBundleSyncedFor.mockReturnValue(true);
    const plan = claudeCodeAdapter.prepareLaunch({ ...ctx, injectMullionBundle: false });
    expect(plan.commandTransform?.("claude")).not.toContain("--plugin-dir");
    expect(mockIsBundleSyncedFor).not.toHaveBeenCalled();
  });
});

// PR-5 — a project with its own skill/reviewer content gets a per-session
// COMPOSED plugin dir instead of the static shipped one, per
// composeClaudeSessionBundle's own doc comment (mullion-bundle.ts).
describe("claudeCodeAdapter.prepareLaunch — per-project skill/reviewer composition", () => {
  const ctx: HookAdapterContext = {
    sessionId: "42",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "token123",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/path/forwarder.mjs",
    injectAgentGuide: false,
    injectProjectBriefing: false,
    injectMullionBundle: true,
    projectSkill: "---\nname: my-skill\ndescription: d\n---\nbody",
  };

  beforeEach(() => {
    mockResolveMullionBundleDir.mockClear();
    mockResolveMullionBundleDir.mockReturnValue("/opt/mullion/dist/bundle");
    mockComposeClaudeSessionBundle.mockClear();
    mockComposeClaudeSessionBundle.mockReturnValue([
      {
        path: "/tmp/mullion-sessions/42.mullion-bundle/skills/my-skill/SKILL.md",
        contents: "body",
      },
    ]);
  });

  it("points --plugin-dir at the per-session composed dir, not the static shipped bundle", () => {
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.commandTransform?.("claude")).toContain(
      '--plugin-dir "/tmp/mullion-sessions/42.mullion-bundle"',
    );
    expect(mockComposeClaudeSessionBundle).toHaveBeenCalledWith(
      "/tmp/mullion-sessions/42.mullion-bundle",
      { skill: ctx.projectSkill, reviewerAgent: undefined },
    );
    // resolveMullionBundleDir is still used internally by
    // composeClaudeSessionBundle (mocked away here), but this call site
    // itself never falls back to the plain shipped-dir resolution once
    // project content is present.
    expect(mockResolveMullionBundleDir).not.toHaveBeenCalled();
  });

  // Issue #941 — project content composition is a separate, always-per-session
  // mechanism, never gated on bundle-sync's global-install status.
  it("still composes the per-session dir even when bundle-sync reports claude-code as synced", () => {
    mockIsBundleSyncedFor.mockReturnValue(true);
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.commandTransform?.("claude")).toContain(
      '--plugin-dir "/tmp/mullion-sessions/42.mullion-bundle"',
    );
    mockIsBundleSyncedFor.mockReturnValue(false);
  });

  it("includes composeClaudeSessionBundle's returned files in settingsFiles", () => {
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.settingsFiles).toContainEqual({
      path: "/tmp/mullion-sessions/42.mullion-bundle/skills/my-skill/SKILL.md",
      contents: "body",
    });
  });

  it("falls back to the plain shipped bundle when neither projectSkill nor projectReviewerAgent is set", () => {
    const plan = claudeCodeAdapter.prepareLaunch({
      ...ctx,
      projectSkill: undefined,
    });
    expect(plan.commandTransform?.("claude")).toContain('--plugin-dir "/opt/mullion/dist/bundle"');
    expect(mockComposeClaudeSessionBundle).not.toHaveBeenCalled();
  });

  it("omits --plugin-dir when composeClaudeSessionBundle returns null (no bundle shipped)", () => {
    mockComposeClaudeSessionBundle.mockReturnValue(null);
    const plan = claudeCodeAdapter.prepareLaunch(ctx);
    expect(plan.commandTransform?.("claude")).not.toContain("--plugin-dir");
  });
});

// Issue #470 — Claude Code resolves its entire user-scope config tree off
// CLAUDE_CONFIG_DIR when set, falling back to ~/.claude otherwise (verified
// statically against the installed 2.1.220 bundle: `Akl()` reads
// process.env.CLAUDE_CONFIG_DIR, `fn()` is `Akl() ?? path.join(homedir(),
// ".claude")`). agent-rules.ts's globalDir("claude-code"), skills.ts's global
// skills/plugin lookups, and claude-code-skills.ts's settings.json writer all
// used to hardcode ~/.claude directly, silently reading/writing a file Claude
// Code itself never touches on a CLAUDE_CONFIG_DIR host.
describe("claude-code.ts — config-dir resolvers (issue #470)", () => {
  let homeDir: string;
  const originalHome = process.env.HOME;
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const originalPluginCacheDir = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;

  beforeEach(() => {
    homeDir = mkdtempSync(path.join(os.tmpdir(), "mullion-claude-code-home-"));
    process.env.HOME = homeDir;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    if (originalPluginCacheDir === undefined) delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
    else process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = originalPluginCacheDir;
    rmSync(homeDir, { recursive: true, force: true });
  });

  describe("resolveClaudeConfigDir", () => {
    it("resolves under ~/.claude when CLAUDE_CONFIG_DIR is unset", () => {
      expect(resolveClaudeConfigDir()).toBe(path.join(homeDir, ".claude"));
    });

    it("resolves under CLAUDE_CONFIG_DIR when set", () => {
      const configDir = mkdtempSync(path.join(os.tmpdir(), "mullion-claude-config-"));
      try {
        process.env.CLAUDE_CONFIG_DIR = configDir;
        expect(resolveClaudeConfigDir()).toBe(configDir);
      } finally {
        rmSync(configDir, { recursive: true, force: true });
      }
    });

    // Claude Code itself uses `??`, so CLAUDE_CONFIG_DIR="" resolves to the
    // empty string there. Mirroring that exactly would make every downstream
    // join cwd-relative — deliberately treated as unset instead (matching
    // resolveCodexHome()'s existing `||`).
    it("treats an empty CLAUDE_CONFIG_DIR as unset", () => {
      process.env.CLAUDE_CONFIG_DIR = "";
      expect(resolveClaudeConfigDir()).toBe(path.join(homeDir, ".claude"));
    });
  });

  describe("resolveClaudePluginCacheDir", () => {
    it("defaults to <configDir>/plugins", () => {
      expect(resolveClaudePluginCacheDir()).toBe(path.join(homeDir, ".claude", "plugins"));
    });

    it("follows CLAUDE_CONFIG_DIR when set", () => {
      const configDir = mkdtempSync(path.join(os.tmpdir(), "mullion-claude-config-"));
      try {
        process.env.CLAUDE_CONFIG_DIR = configDir;
        expect(resolveClaudePluginCacheDir()).toBe(path.join(configDir, "plugins"));
      } finally {
        rmSync(configDir, { recursive: true, force: true });
      }
    });

    it("prefers CLAUDE_CODE_PLUGIN_CACHE_DIR over the config dir", () => {
      const configDir = mkdtempSync(path.join(os.tmpdir(), "mullion-claude-config-"));
      const pluginCacheDir = mkdtempSync(path.join(os.tmpdir(), "mullion-claude-plugin-cache-"));
      try {
        process.env.CLAUDE_CONFIG_DIR = configDir;
        process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = pluginCacheDir;
        expect(resolveClaudePluginCacheDir()).toBe(pluginCacheDir);
      } finally {
        rmSync(configDir, { recursive: true, force: true });
        rmSync(pluginCacheDir, { recursive: true, force: true });
      }
    });
  });
});
