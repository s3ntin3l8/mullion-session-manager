import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { openServer } from "../../helpers/mcp-server-process.js";
import {
  agyAdapter,
  removeAgyMcpMullionEntry,
  resolveAgyGlobalSkillsDir,
  __testing,
} from "../../../src/services/hook-adapters/agy.js";
import { forwarderHookCommand } from "../../../src/services/hook-adapters/forwarder-shim.js";

const { mergeAgyHooks, mergeAgyMcpConfig, mergeAgyTrustedWorkspace, MULLION_HOOK_NAME } = __testing;

describe("agyAdapter.matches (issue #253)", () => {
  it("matches a bare agy invocation", () => {
    expect(agyAdapter.matches("agy")).toBe(true);
  });

  it("matches agy with trailing arguments", () => {
    expect(agyAdapter.matches("agy --continue")).toBe(true);
  });

  it("matches a path-qualified agy", () => {
    expect(agyAdapter.matches("/usr/local/bin/agy")).toBe(true);
  });

  it("does not match a different program", () => {
    expect(agyAdapter.matches("bash")).toBe(false);
  });

  it("does not match agy as a substring of another program name", () => {
    expect(agyAdapter.matches("agy-wrapper")).toBe(false);
  });
});

describe("agyAdapter.prepareLaunch (issue #253)", () => {
  const ctx = {
    sessionId: "1",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "tok",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/install/hooks/forwarder.mjs",
    injectAgentGuide: false,
    // The interface's other two spawn-time snapshots (issue #884's
    // per-project overrides) — the double was missing them, which
    // is exactly what the typecheck now catches.
    injectProjectBriefing: false,
    injectMullionBundle: false,
  };

  it("returns only a managedInstall — no argv edit (absent a model), no ephemeral files/env", () => {
    const plan = agyAdapter.prepareLaunch(ctx);
    expect(typeof plan.managedInstall).toBe("function");
    expect(plan.commandTransform).toBeUndefined();
    expect(plan.settingsFiles).toBeUndefined();
    expect(plan.envAdditions).toBeUndefined();
  });

  it("puts MULLION_BROWSER_ENABLED in the session's env only when the browser is on", () => {
    const plan = agyAdapter.prepareLaunch({ ...ctx, browserEnabled: true });
    expect(plan.envAdditions).toEqual({ MULLION_BROWSER_ENABLED: "1" });
  });
});

// Exercises the merge logic directly against a scratch path via the
// `__testing` export, rather than the real default `~/.gemini/config/
// hooks.json` — agy has no documented env var to relocate its config
// directory the way Codex's CODEX_HOME does, so this is the only way to
// test the merge without ever touching the real developer/CI-runner's own
// Antigravity config.
describe("mergeAgyHooks (issue #253)", () => {
  let dir: string;
  let hooksPath: string;
  let homeDir: string;
  const originalHome = process.env.HOME;

  const ctx = () => ({
    sessionId: "1",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "tok",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/install/hooks/forwarder.mjs",
    injectAgentGuide: false,
    // The interface's other two spawn-time snapshots (issue #884's
    // per-project overrides) — the double was missing them, which
    // is exactly what the typecheck now catches.
    injectProjectBriefing: false,
    injectMullionBundle: false,
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-agy-config-"));
    hooksPath = path.join(dir, "nested", "hooks.json");
    // mergeAgyHooks now also installs the forwarder shim at a fixed
    // os.homedir()-derived location (forwarder-shim.ts) — HOME must be
    // redirected here too, or a test run writes into the real developer/
    // CI-runner's own ~/.mullion.
    homeDir = mkdtempSync(path.join(os.tmpdir(), "mullion-agy-fakehome-"));
    process.env.HOME = homeDir;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  function readHooks() {
    return JSON.parse(readFileSync(hooksPath, "utf8"));
  }

  it("creates hooks.json with Stop, PreToolUse, and PostToolUse groups", () => {
    mergeAgyHooks(ctx(), hooksPath);

    const written = readHooks();
    // Stop group
    //
    // Issue #3174 — `Stop` is the one hook the forwarder retries (a refused
    // Stop is dropped otherwise, and the finished headless worker it belongs
    // to then looks unfinished until its budget expires), and the forwarder's
    // retry sequence takes at most ~97s — so the timeout has to sit ABOVE
    // that bound, or agy would kill the hook mid-retry and lose the Stop
    // exactly as before.
    expect(written[MULLION_HOOK_NAME].Stop).toEqual([
      {
        type: "command",
        command: forwarderHookCommand("agy", "Stop"),
        timeout: 120,
      },
    ]);

    // PreToolUse group for run_command (worktree detection only, since issue
    // #264 removed the review_gate this used to also emit)
    expect(written[MULLION_HOOK_NAME].PreToolUse).toHaveLength(1);
    expect(written[MULLION_HOOK_NAME].PreToolUse[0].matcher).toBe("run_command");
    expect(written[MULLION_HOOK_NAME].PreToolUse[0].hooks[0].command).toContain("agy PreToolUse");
    expect(written[MULLION_HOOK_NAME].PreToolUse[0].hooks[0].timeout).toBe(10);

    // PostToolUse group for file-change tools (best-effort)
    expect(written[MULLION_HOOK_NAME].PostToolUse).toHaveLength(1);
    expect(written[MULLION_HOOK_NAME].PostToolUse[0].matcher).toBe(
      "write_to_file|replace_file_content|multi_replace_file_content",
    );
    expect(written[MULLION_HOOK_NAME].PostToolUse[0].hooks[0].command).toContain("agy PostToolUse");
  });

  it("preserves unrelated hook names the user already configured", () => {
    const flatPath = path.join(dir, "hooks.json");
    writeFileSync(
      flatPath,
      JSON.stringify({
        "my-own-hook": { Stop: [{ type: "command", command: "./my-script.sh" }] },
      }),
    );

    mergeAgyHooks(ctx(), flatPath);

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written["my-own-hook"]).toEqual({
      Stop: [{ type: "command", command: "./my-script.sh" }],
    });
    expect(written[MULLION_HOOK_NAME]).toBeDefined();
  });

  it("is idempotent — re-running replaces only its own key", () => {
    mergeAgyHooks(ctx(), hooksPath);
    mergeAgyHooks(ctx(), hooksPath);

    const written = readHooks();
    expect(Object.keys(written)).toEqual([MULLION_HOOK_NAME]);
    expect(written[MULLION_HOOK_NAME].Stop).toHaveLength(1);
    expect(written[MULLION_HOOK_NAME].PreToolUse).toHaveLength(1);
    expect(written[MULLION_HOOK_NAME].PostToolUse).toHaveLength(1);
  });

  it("bails without writing when the existing hooks.json is malformed JSON", () => {
    const flatPath = path.join(dir, "hooks.json");
    writeFileSync(flatPath, "not json at all");

    expect(() => mergeAgyHooks(ctx(), flatPath)).toThrow(/cannot parse/);
    expect(readFileSync(flatPath, "utf8")).toBe("not json at all");
  });

  // Task Master trial 220921 / PR #743's incident — agy itself creates a
  // 0-byte hooks.json/mcp_config.json/settings.json ahead of ever writing
  // real content into it, and `JSON.parse("")` throws with no `code`
  // property, which used to fall through the ENOENT-only guard and abort.
  // An empty file has nothing to preserve, so it must merge exactly like a
  // missing one — NOT throw like the malformed-JSON case just above.
  it("treats a 0-byte hooks.json the same as a missing one, not as malformed JSON", () => {
    const flatPath = path.join(dir, "hooks.json");
    writeFileSync(flatPath, "");

    expect(() => mergeAgyHooks(ctx(), flatPath)).not.toThrow();

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written[MULLION_HOOK_NAME]).toBeDefined();
  });

  it("treats a whitespace-only hooks.json the same as a missing one", () => {
    const flatPath = path.join(dir, "hooks.json");
    writeFileSync(flatPath, "  \n\t\n");

    expect(() => mergeAgyHooks(ctx(), flatPath)).not.toThrow();

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written[MULLION_HOOK_NAME]).toBeDefined();
  });
});

// agy's own folder-trust prompt ("Do you trust the contents of this
// project?") is verified NOT suppressed by --dangerously-skip-permissions —
// see agy.ts's own doc comment above mergeAgyTrustedWorkspace. Exercised
// against a scratch settings.json, same posture as mergeAgyHooks above,
// never the real ~/.gemini/antigravity-cli/settings.json.
describe("mergeAgyTrustedWorkspace", () => {
  let dir: string;
  let settingsPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-agy-trust-"));
    settingsPath = path.join(dir, "nested", "settings.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates settings.json (including missing parent dirs) with the cwd trusted", () => {
    mergeAgyTrustedWorkspace(
      "/home/bjoern/projects/foo/.mullion-worktrees/mullion-task-1",
      settingsPath,
    );

    const written = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(written.trustedWorkspaces).toEqual([
      "/home/bjoern/projects/foo/.mullion-worktrees/mullion-task-1",
    ]);
  });

  it("appends to, rather than replaces, an existing trustedWorkspaces list", () => {
    const flatPath = path.join(dir, "settings.json");
    writeFileSync(flatPath, JSON.stringify({ trustedWorkspaces: ["/home/bjoern/projects/foo"] }));

    mergeAgyTrustedWorkspace(
      "/home/bjoern/projects/foo/.mullion-worktrees/mullion-task-1",
      flatPath,
    );

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.trustedWorkspaces).toEqual([
      "/home/bjoern/projects/foo",
      "/home/bjoern/projects/foo/.mullion-worktrees/mullion-task-1",
    ]);
  });

  it("preserves unrelated settings keys (agentMode, permissions, etc.)", () => {
    const flatPath = path.join(dir, "settings.json");
    writeFileSync(
      flatPath,
      JSON.stringify({
        agentMode: "plan",
        permissions: { allow: ["command(git)"] },
        trustedWorkspaces: ["/home/bjoern"],
      }),
    );

    mergeAgyTrustedWorkspace("/home/bjoern/projects/foo", flatPath);

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.agentMode).toBe("plan");
    expect(written.permissions).toEqual({ allow: ["command(git)"] });
  });

  it("is idempotent — re-running with an already-trusted cwd doesn't duplicate the entry", () => {
    mergeAgyTrustedWorkspace("/home/bjoern/projects/foo", settingsPath);
    mergeAgyTrustedWorkspace("/home/bjoern/projects/foo", settingsPath);

    const written = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(written.trustedWorkspaces).toEqual(["/home/bjoern/projects/foo"]);
  });

  it("bails without writing when the existing settings.json is malformed JSON", () => {
    const flatPath = path.join(dir, "settings.json");
    writeFileSync(flatPath, "not json at all");

    expect(() => mergeAgyTrustedWorkspace("/home/bjoern/projects/foo", flatPath)).toThrow(
      /cannot parse/,
    );
    expect(readFileSync(flatPath, "utf8")).toBe("not json at all");
  });

  // Task Master trial 220921 / PR #743 — see mergeAgyHooks' matching test
  // above for the full incident. This is the highest-stakes of the three:
  // an empty settings.json wrongly treated as unparseable is exactly what
  // used to skip pre-trusting the worktree and leave an unattended review
  // agent blocked on agy's own interactive folder-trust prompt.
  it("treats a 0-byte settings.json the same as a missing one, not as malformed JSON", () => {
    const flatPath = path.join(dir, "settings.json");
    writeFileSync(flatPath, "");

    expect(() => mergeAgyTrustedWorkspace("/home/bjoern/projects/foo", flatPath)).not.toThrow();

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.trustedWorkspaces).toContain("/home/bjoern/projects/foo");
  });

  // Hermes review, PR #573 — valid JSON with a wrong-shaped
  // trustedWorkspaces is a different failure mode than unparseable JSON:
  // a string would otherwise spread into individual characters (silent
  // corruption of the user's real settings.json); an object would throw
  // on `.includes` deeper in the function with a less clear error.
  it("bails without writing when trustedWorkspaces is a string, not an array", () => {
    const flatPath = path.join(dir, "settings.json");
    writeFileSync(flatPath, JSON.stringify({ trustedWorkspaces: "/home/bjoern" }));

    expect(() => mergeAgyTrustedWorkspace("/home/bjoern/projects/foo", flatPath)).toThrow(
      /trustedWorkspaces is not an array/,
    );
    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.trustedWorkspaces).toBe("/home/bjoern");
  });

  it("bails without writing when trustedWorkspaces is an object, not an array", () => {
    const flatPath = path.join(dir, "settings.json");
    writeFileSync(flatPath, JSON.stringify({ trustedWorkspaces: { foo: "bar" } }));

    expect(() => mergeAgyTrustedWorkspace("/home/bjoern/projects/foo", flatPath)).toThrow(
      /trustedWorkspaces is not an array/,
    );
    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.trustedWorkspaces).toEqual({ foo: "bar" });
  });

  // Hermes review, PR #573 — ctx.cwd reaches mergeAgyTrustedWorkspace with
  // no path.resolve applied upstream (pty-manager.ts's `this.cwd`); a
  // relative path must still match what agy itself would store.
  it("normalizes a relative cwd to an absolute path before storing it", () => {
    const flatPath = path.join(dir, "settings.json");
    const originalCwd = process.cwd();
    process.chdir(dir);
    try {
      mergeAgyTrustedWorkspace("relative/worktree", flatPath);
    } finally {
      process.chdir(originalCwd);
    }

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.trustedWorkspaces).toEqual([path.join(dir, "relative/worktree")]);
  });
});

describe("mergeAgyMcpConfig (issue #253, issue #271)", () => {
  let dir: string;
  let mcpConfigPath: string;

  const ctx = () => ({
    sessionId: "1",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "tok",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/install/hooks/forwarder.mjs",
    injectAgentGuide: false,
    // The interface's other two spawn-time snapshots (issue #884's
    // per-project overrides) — the double was missing them, which
    // is exactly what the typecheck now catches.
    injectProjectBriefing: false,
    injectMullionBundle: false,
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-agy-mcp-"));
    mcpConfigPath = path.join(dir, "nested", "mcp_config.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function readMcpConfig() {
    return JSON.parse(readFileSync(mcpConfigPath, "utf8"));
  }

  it("creates mcp_config.json (including missing parent dirs) with a mullion stdio entry", () => {
    mergeAgyMcpConfig(ctx(), mcpConfigPath);

    const written = readMcpConfig();
    expect(written.mcpServers.mullion).toEqual({
      type: "stdio",
      command: expect.any(String),
      args: [expect.stringContaining("server.mjs")],
      env: {
        MULLION_MCP_HOST: "agy",
      },
    });
  });

  const sessionB = () => ({ ...ctx(), sessionId: "2", hookToken: "tok-b" });

  it("writes the same token-free file whichever session launched last", () => {
    mergeAgyMcpConfig({ ...ctx(), hookToken: "tok-a", browserEnabled: true }, mcpConfigPath);
    const afterA = readFileSync(mcpConfigPath, "utf8");
    mergeAgyMcpConfig(sessionB(), mcpConfigPath);

    const afterB = readFileSync(mcpConfigPath, "utf8");
    expect(afterB).toBe(afterA);
    expect(afterB).not.toContain("tok-");
  });

  it("drops a token an earlier version left, on launch and on removal", () => {
    const stale = { mcpServers: { mullion: { env: { MULLION_HOOK_TOKEN: "old-token" } } } };
    mkdirSync(path.dirname(mcpConfigPath), { recursive: true });

    writeFileSync(mcpConfigPath, JSON.stringify(stale));
    mergeAgyMcpConfig(ctx(), mcpConfigPath);
    expect(readFileSync(mcpConfigPath, "utf8")).not.toContain("old-token");

    writeFileSync(mcpConfigPath, JSON.stringify(stale));
    removeAgyMcpMullionEntry(mcpConfigPath);
    expect(readFileSync(mcpConfigPath, "utf8")).not.toContain("old-token");
  });

  it("authenticates as the calling session after another session has launched", async () => {
    const dirSock = mkdtempSync(path.join(os.tmpdir(), "mullion-agy-hook-"));
    const hookSocket = path.join(dirSock, "h.sock");
    // The reply can beat this socket's own read, so the token is awaited.
    let received: (token: string) => void;
    const token = new Promise<string>((r) => (received = r));
    const hooks = net.createServer((c) => {
      let buffer = "";
      c.on("data", (d) => {
        buffer += d.toString();
        if (buffer.includes("\n")) received(JSON.parse(buffer.split("\n")[0]).token);
      });
    });
    await new Promise<void>((r) => hooks.listen(hookSocket, r));
    mergeAgyMcpConfig(ctx(), mcpConfigPath);
    mergeAgyMcpConfig(sessionB(), mcpConfigPath);
    const sessionAEnv = { MULLION_HOOK_SOCKET: hookSocket, MULLION_HOOK_TOKEN: "tok-a" };

    const server = openServer({ ...sessionAEnv, ...readMcpConfig().mcpServers.mullion.env });
    try {
      await server.call("tools/call", { name: "report_status", arguments: { state: "working" } });
      expect(await token).toBe("tok-a");
    } finally {
      server.child.kill();
      hooks.close();
      rmSync(dirSock, { recursive: true, force: true });
    }
  });

  it("has no identity outside a session, and says so", async () => {
    mergeAgyMcpConfig(ctx(), mcpConfigPath);

    const server = openServer(readMcpConfig().mcpServers.mullion.env);
    try {
      expect((await server.call("initialize", {})).result).toBeDefined();
      for (const name of ["report_status", "list_sessions"]) {
        const args = name === "report_status" ? { state: "working" } : {};
        const reply = await server.call("tools/call", { name, arguments: args });
        expect(reply.result!.isError).toBe(true);
        expect(reply.result!.content[0].text).toMatch(
          /not running inside a Mullion session|not set/,
        );
      }
    } finally {
      server.child.kill();
    }
  });

  it("never sets MULLION_MCP_CONFIRM: agy's MCP config is one host-wide file (last writer wins)", () => {
    mergeAgyMcpConfig({ ...ctx(), mcpConfirm: true }, mcpConfigPath);
    expect(readMcpConfig().mcpServers.mullion.env).not.toHaveProperty("MULLION_MCP_CONFIRM");
  });

  it("preserves existing non-Mullion MCP servers", () => {
    const flatPath = path.join(dir, "mcp_config.json");
    writeFileSync(
      flatPath,
      JSON.stringify({
        mcpServers: {
          "github-mcp": {
            type: "stdio",
            command: "/usr/bin/npx",
            args: ["@github/mcp"],
          },
        },
      }),
    );

    mergeAgyMcpConfig(ctx(), flatPath);

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.mcpServers["github-mcp"]).toBeDefined();
    expect(written.mcpServers.mullion).toBeDefined();
  });

  it("is idempotent — re-running replaces only the mullion entry, preserving other servers", () => {
    const flatPath = path.join(dir, "mcp_config.json");
    writeFileSync(
      flatPath,
      JSON.stringify({
        mcpServers: {
          "github-mcp": {
            type: "stdio",
            command: "/usr/bin/npx",
            args: ["@github/mcp"],
          },
        },
      }),
    );

    mergeAgyMcpConfig(ctx(), flatPath);
    mergeAgyMcpConfig(ctx(), flatPath, "/usr/local/bin/node");

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.mcpServers["github-mcp"]).toBeDefined();
    expect(written.mcpServers.mullion.command).toBe("/usr/local/bin/node");
    expect(Object.keys(written.mcpServers).sort()).toEqual(["github-mcp", "mullion"]);
  });

  it("bails without writing when the existing mcp_config.json is malformed JSON", () => {
    const flatPath = path.join(dir, "mcp_config.json");
    writeFileSync(flatPath, "not json at all");

    expect(() => mergeAgyMcpConfig(ctx(), flatPath)).toThrow(/cannot parse/);
    expect(readFileSync(flatPath, "utf8")).toBe("not json at all");
  });

  // Task Master trial 220921 / PR #743's actual incident — the live host's
  // ~/.gemini/config/mcp_config.json was exactly this: 0 bytes, created by
  // agy itself before this fix ever touched it.
  it("treats a 0-byte mcp_config.json the same as a missing one, not as malformed JSON", () => {
    const flatPath = path.join(dir, "mcp_config.json");
    writeFileSync(flatPath, "");

    expect(() => mergeAgyMcpConfig(ctx(), flatPath)).not.toThrow();

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.mcpServers.mullion).toBeDefined();
  });

  it("handles a file that exists but has no mcpServers key", () => {
    const flatPath = path.join(dir, "mcp_config.json");
    writeFileSync(flatPath, JSON.stringify({ someOtherKey: true }));

    mergeAgyMcpConfig(ctx(), flatPath);

    const written = JSON.parse(readFileSync(flatPath, "utf8"));
    expect(written.mcpServers.mullion).toBeDefined();
    expect(written.someOtherKey).toBe(true);
  });
});

describe("AGY_EMITS (issue #321)", () => {
  it("includes session_start for SessionStart events", () => {
    expect(agyAdapter.emits).toContain("session_start");
  });

  it("does not include session_end — a registered SessionEnd hook never fires (issue #461)", () => {
    expect(agyAdapter.emits).not.toContain("session_end");
  });
});

describe("mergeAgyHooks SessionStart (issue #321)", () => {
  let dir: string;
  let hooksPath: string;
  let homeDir: string;
  const originalHome = process.env.HOME;

  const ctx = () => ({
    sessionId: "1",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "tok",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/install/hooks/forwarder.mjs",
    injectAgentGuide: false,
    // The interface's other two spawn-time snapshots (issue #884's
    // per-project overrides) — the double was missing them, which
    // is exactly what the typecheck now catches.
    injectProjectBriefing: false,
    injectMullionBundle: false,
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-agy-session-hooks-"));
    hooksPath = path.join(dir, "hooks.json");
    // Same HOME redirection as the "mergeAgyHooks (issue #253)" describe
    // block above — mergeAgyHooks also installs the forwarder shim at a
    // fixed os.homedir()-derived location (forwarder-shim.ts).
    homeDir = mkdtempSync(path.join(os.tmpdir(), "mullion-agy-session-fakehome-"));
    process.env.HOME = homeDir;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("registers SessionStart hook with the forwarder", () => {
    mergeAgyHooks(ctx(), hooksPath);

    const written = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(written[MULLION_HOOK_NAME].SessionStart).toBeDefined();
    expect(written[MULLION_HOOK_NAME].SessionStart).toHaveLength(1);
    expect(written[MULLION_HOOK_NAME].SessionStart[0].type).toBe("command");
    expect(written[MULLION_HOOK_NAME].SessionStart[0].command).toContain("agy SessionStart");
  });

  it("does not register a SessionEnd hook — it never fires, verified empirically (issue #461)", () => {
    mergeAgyHooks(ctx(), hooksPath);

    const written = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(written[MULLION_HOOK_NAME].SessionEnd).toBeUndefined();
  });
});

// Full managedInstall() end-to-end, not just the individual merge functions
// via __testing — agy has no env var to relocate its skills config the way
// resolveAgyHooksPath/resolveAgyMcpConfigPath accept an override path for
// testing (this file's header comment), so a HOME redirect is the only way
// to exercise resolveAgyGlobalSkillsDir() (`~/.gemini/config/skills`)
// safely, same posture codex.test.ts's equivalent bundle-skills describe
// uses for CODEX_HOME.
describe("agyAdapter.prepareLaunch — Mullion tooling bundle install (issue: make Mullion's tooling work in every repo)", () => {
  let homeDir: string;
  const originalHome = process.env.HOME;

  const ctx = () => ({
    sessionId: "1",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "tok",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/install/hooks/forwarder.mjs",
    injectAgentGuide: false,
    // The interface's other two spawn-time snapshots (issue #884's
    // per-project overrides) — the double was missing them, which
    // is exactly what the typecheck now catches.
    injectProjectBriefing: false,
    injectMullionBundle: false,
  });

  beforeEach(() => {
    homeDir = mkdtempSync(path.join(os.tmpdir(), "mullion-agy-bundle-fakehome-"));
    process.env.HOME = homeDir;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("installs the Mullion tooling bundle under ~/.gemini/config/skills when injectMullionBundle is on", async () => {
    const plan = agyAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: true });
    await plan.managedInstall?.();

    const installedSkillPath = path.join(resolveAgyGlobalSkillsDir(), "mullion-host", "SKILL.md");
    expect(existsSync(installedSkillPath)).toBe(true);
    // Issue #941 — installBundleSkills now rewrites the installed copy's
    // frontmatter name: to match its installed (prefixed) directory name,
    // so this and bundle-sync.ts's own boot-time sync (which targets this
    // same destRoot) converge on byte-identical content instead of
    // fighting over SKILL.md's frontmatter on every launch/boot.
    expect(readFileSync(installedSkillPath, "utf8")).toContain("name: mullion-host");
  });

  it("does not install the bundle when injectMullionBundle is off", async () => {
    const plan = agyAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: false });
    await plan.managedInstall?.();

    expect(existsSync(path.join(resolveAgyGlobalSkillsDir(), "mullion-host"))).toBe(false);
  });

  it("removes a previously-installed bundle skill once injectMullionBundle is turned off", async () => {
    await agyAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: true }).managedInstall?.();
    const skillDir = path.join(resolveAgyGlobalSkillsDir(), "mullion-host");
    expect(existsSync(skillDir)).toBe(true);

    await agyAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: false }).managedInstall?.();
    expect(existsSync(skillDir)).toBe(false);
  });

  it("never removes a skill it didn't install", async () => {
    const skillsDir = resolveAgyGlobalSkillsDir();
    const userSkillPath = path.join(skillsDir, "my-own-skill", "SKILL.md");
    mkdirSync(path.dirname(userSkillPath), { recursive: true });
    writeFileSync(userSkillPath, "---\nname: my-own-skill\ndescription: mine\n---\n");

    await agyAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: false }).managedInstall?.();

    expect(existsSync(userSkillPath)).toBe(true);
  });

  it("never removes a user's own mullion-prefixed skill — ownership marker, not just the prefix, decides", async () => {
    const skillsDir = resolveAgyGlobalSkillsDir();
    const lookalikePath = path.join(skillsDir, "mullion-helper", "SKILL.md");
    mkdirSync(path.dirname(lookalikePath), { recursive: true });
    writeFileSync(lookalikePath, "not mine to touch");

    await agyAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: false }).managedInstall?.();

    expect(existsSync(lookalikePath)).toBe(true);
  });

  it("runs the bundle-skills step AFTER mergeAgyTrustedWorkspace, but a bundle-install failure never skips the other steps", async () => {
    // A file where the skills dir needs to be makes mkdirSync inside
    // installBundleSkills throw ENOTDIR — the per-step try/catch (this
    // file's own managedInstall) must still let mergeAgyHooks/
    // mergeAgyMcpConfig run.
    const skillsDir = resolveAgyGlobalSkillsDir();
    mkdirSync(path.dirname(skillsDir), { recursive: true });
    writeFileSync(skillsDir, "");

    const plan = agyAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: true });
    await expect(plan.managedInstall?.()).rejects.toThrow();

    expect(existsSync(path.join(homeDir, ".gemini", "config", "hooks.json"))).toBe(true);
    expect(existsSync(path.join(homeDir, ".gemini", "config", "mcp_config.json"))).toBe(true);
  });
});

describe("agyAdapter.restoreSessionArgs", () => {
  it.each([
    ["agy", "--conversation 'abc'"],
    ["agy --model gemini-helium", "--conversation 'abc'"],
    ["agy -c", null],
    ["agy --conversation=old", null],
    ["agy -i='fix it'", null],
    ["agy --sandbox --mode plan --add-dir='/a b'", "--conversation 'abc'"],
    ["agy conversations list", null],
    ["agy --sandbox mcp list", null],
    ["agy --mode plan hello", null],
    ["agy -- hello", null],
    ["agy; ls", null],
  ])("restores %j with %j", (command, expected) => {
    expect(agyAdapter.restoreSessionArgs?.("abc", command)).toBe(expected);
  });
});
