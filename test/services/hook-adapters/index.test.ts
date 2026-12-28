import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, chmodSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  adapterCanRestoreConversation,
  adapterHasResumeSessionArgs,
  applyHookAdapters,
  getAdapterResumeSessionArgs,
} from "../../../src/services/hook-adapters/index.js";
import { buildOpenCodeMcpConfig } from "../../../src/services/hook-adapters/opencode.js";
import { resolveMcpServerPath } from "../../../src/services/hook-adapters/shared.js";

describe("applyHookAdapters (issue #174)", () => {
  let dir: string;

  afterEach(() => {
    if (dir) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // best-effort, only needed for the read-only-dir test below
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function ctx(overrides: Partial<Parameters<typeof applyHookAdapters>[1]> = {}) {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-hook-adapters-"));
    return {
      sessionId: "1",
      sessionsDir: dir,
      hookSocketPath: path.join(dir, "hooks.sock"),
      hookToken: "tok",
      controlSocketPath: path.join(dir, "mullion.sock"),
      forwarderPath: "/abs/forwarder.mjs",
      injectAgentGuide: false,
      // The interface's other two spawn-time snapshots (issue #884's
      // per-project overrides) — the double was missing them, which
      // is exactly what the typecheck now catches.
      injectProjectBriefing: false,
      injectMullionBundle: false,
      ...overrides,
    };
  }

  it("returns the command unchanged with no env additions for a non-matching command", () => {
    const result = applyHookAdapters("bash", ctx());
    expect(result).toEqual({ command: "bash", envAdditions: {}, matched: false, emits: [] });
  });

  it("rewrites the command and writes a settings file + MCP config file for a matching (claude) command (issue #271)", () => {
    const c = ctx();
    const result = applyHookAdapters("claude", c);
    expect(result.command).toBe(
      `claude --settings ${JSON.stringify(path.join(c.sessionsDir, "1.hooks.json"))} --mcp-config ${JSON.stringify(path.join(c.sessionsDir, "1.mcp.json"))}`,
    );
    expect(result.envAdditions).toEqual({});
    expect(result.matched).toBe(true);
    expect(result.emits).toEqual([
      "notification",
      "progress",
      "file_change",
      "session_start",
      "cwd_changed",
      "permission_request",
      "review_gate",
      "tool_start",
      "tool_done",
      "stop_failure",
      "tool_failure",
      "session_end",
      "plan_ready",
      "git_branch",
      "turn_start",
      "compact",
      "subagent",
      "permission_resolved",
      "elicitation",
      "promote_request",
      // Fix: AskUserQuestion mislabelled — CLAUDE_CODE_EMITS now includes
      // "question" (hook-adapters/claude-code.ts).
      "question",
      // Issue #903 — TodoWrite forwarding.
      "todo",
    ]);
    expect(existsSync(path.join(c.sessionsDir, "1.hooks.json"))).toBe(true);
    const written = JSON.parse(readFileSync(path.join(c.sessionsDir, "1.hooks.json"), "utf8"));
    expect(written.hooks.Notification).toBeDefined();

    expect(existsSync(path.join(c.sessionsDir, "1.mcp.json"))).toBe(true);
    const mcpWritten = JSON.parse(readFileSync(path.join(c.sessionsDir, "1.mcp.json"), "utf8"));
    expect(mcpWritten.mcpServers.mullion.env).toEqual({
      MULLION_HOOK_SOCKET: c.hookSocketPath,
      MULLION_HOOK_TOKEN: c.hookToken,
      MULLION_SOCKET_PATH: c.controlSocketPath,
      MULLION_MCP_HOST: "claude-code",
    });
  });

  it("registers the observational PreToolUse entries and PermissionRequest with the long permission-approval timeout, unconditionally (issue #264)", () => {
    const c = ctx();
    applyHookAdapters("claude", c);
    const written = JSON.parse(readFileSync(path.join(c.sessionsDir, "1.hooks.json"), "utf8"));
    expect(written.hooks.PreToolUse).toHaveLength(2);
    expect(written.hooks.PreToolUse[0].matcher).toBe("ExitPlanMode");
    expect(written.hooks.PermissionRequest[0].hooks[0].timeout).toBe(300);
  });

  it("writes the settings file with 0600 permissions", () => {
    const c = ctx();
    applyHookAdapters("claude", c);
    const mode = statSync(path.join(c.sessionsDir, "1.hooks.json")).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("falls back to the unmodified command and logs when the settings write fails", () => {
    const c = ctx();
    // mkdirSync's `recursive: true` (added for issue #175's nested
    // <id>.opencode-config/plugin/ path) means a merely-nonexistent
    // directory no longer fails — it gets created. A genuinely unwritable
    // parent (chmod 0o500, restored in afterEach) is what actually forces
    // the write to fail now.
    chmodSync(c.sessionsDir, 0o500);
    const errors: unknown[] = [];
    const result = applyHookAdapters("claude", c, { error: (obj) => errors.push(obj) });
    expect(result).toEqual({ command: "claude", envAdditions: {}, matched: false, emits: [] });
    expect(errors).toHaveLength(1);
  });

  describe("OpenCode adapter (issue #175)", () => {
    it("writes the plugin into a newly-created nested plugin/ directory and wires it via OPENCODE_CONFIG_CONTENT (no OPENCODE_CONFIG_DIR)", () => {
      const c = ctx();
      const result = applyHookAdapters("opencode", c);
      const pluginDir = path.join(c.sessionsDir, "1.opencode-config", "plugin");
      expect(existsSync(path.join(pluginDir, "server.js"))).toBe(true);
      // Issue #881 — mcp.mullion is unconditional, so OPENCODE_CONFIG_CONTENT
      // is always present. opencode v2 resolves server.js inside a configured
      // plugin DIRECTORY, and `--standalone` keeps the TUI on a private server
      // (see hook-adapters/opencode.ts's header).
      expect(result).toEqual({
        command: "opencode --standalone",
        envAdditions: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            mcp: buildOpenCodeMcpConfig(
              resolveMcpServerPath(),
              c.hookSocketPath,
              c.hookToken,
              c.controlSocketPath,
            ),
            plugins: [pluginDir],
          }),
        },
        matched: true,
        emits: expect.any(Array) as unknown,
      });
      expect(result.emits.length).toBeGreaterThan(0);
      expect(result.emits).toContain("permission_request");
    });
  });
});

describe("restoring a conversation after a host reboot", () => {
  it("resumes a Claude Code conversation with --resume, quoted", () => {
    expect(getAdapterResumeSessionArgs("claude", "conv-1")).toBe("--resume 'conv-1'");
    expect(getAdapterResumeSessionArgs("claude", "a'b")).toContain("--resume ");
  });

  it("keeps opencode on its own --session resume", () => {
    expect(getAdapterResumeSessionArgs("opencode", "ses_1")).toBe("--session 'ses_1'");
  });

  it("reports which CLIs can reopen their conversation", () => {
    expect(adapterCanRestoreConversation("claude")).toBe(true);
    expect(adapterCanRestoreConversation("opencode")).toBe(true);
    // A plain shell has no conversation.
    expect(adapterCanRestoreConversation("bash")).toBe(false);
    expect(getAdapterResumeSessionArgs("bash", "x")).toBeNull();
  });

  it.each([
    "codex",
    "/usr/local/bin/codex",
    "codex --search -m gpt-5",
    "codex -c 'model_reasoning_effort=\"high\"' --add-dir .git",
    "codex --cd '/srv/my app' -s workspace-write",
    "codex --config=model=gpt-5",
  ])("resumes %s with the resume subcommand, quoted", (command) => {
    expect(adapterCanRestoreConversation(command)).toBe(true);
    expect(getAdapterResumeSessionArgs(command, "a'b")).toBe(`resume 'a'\\''b'`);
  });

  it.each([
    "codex exec 'run the tests'",
    "codex resume conv-0",
    "codex --search review",
    "codex 'fix the bug'",
    "codex -- -x",
    "codex --unknown value",
    "codex && npm test",
    "codex | tee log",
    "codex # a note",
    "codex -m $MODEL",
    "codex -m",
    "codex\nls",
    "codex -c 'unterminated",
  ])("leaves %j alone", (command) => {
    expect(adapterCanRestoreConversation(command)).toBe(false);
    expect(getAdapterResumeSessionArgs(command, "conv-1")).toBeNull();
  });

  it("does NOT widen the promote handler's history-transfer gate", () => {
    expect(adapterHasResumeSessionArgs("claude")).toBe(false);
    expect(adapterHasResumeSessionArgs("codex")).toBe(false);
    expect(adapterHasResumeSessionArgs("opencode")).toBe(true);
  });
});
