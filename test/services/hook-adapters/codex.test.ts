import { describe, it, expect, afterEach, beforeEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  codexAdapter,
  resolveCodexAgentsSkillsDir,
  buildCodexMcpFlags,
  buildCodexTrustFlag,
  buildCodexSkillDenyFlag,
} from "../../../src/services/hook-adapters/codex.js";
import { forwarderHookCommand } from "../../../src/services/hook-adapters/forwarder-shim.js";
import {
  resolveMcpServerPath,
  escapeTomlBasicString,
  shellQuote,
} from "../../../src/services/hook-adapters/shared.js";

// Issue #880 (revised after Hermes review, PR #930) — pins
// buildCodexMcpFlags' exact TOML/argv output shape, with only the glue
// text (`-c `, `mcp_servers.mullion.command=`, `env_vars=[...]`)
// hand-written — not derived from the function under test. The
// commandTransform test below computes its own expectation by calling
// buildCodexMcpFlags again, which only proves prepareLaunch forwards the
// builder's output unmodified; it would stay green even if the builder's
// own shape drifted (e.g. reverting to an inline `env={...}` table
// carrying an actual secret VALUE — the exact regression Hermes caught:
// the first revision of this function put the hook token's value inline
// in argv, which stayed readable in this session's own long-lived
// `/proc/<pid>/cmdline` for the whole session, not just the spawn instant.
// `env_vars` forwards three CONSTANT, non-secret NAME strings instead —
// this test asserts no secret VALUE ever appears in the flags string, not
// just that the three names do).
describe("buildCodexMcpFlags (issue #880)", () => {
  it("builds shell-quoted -c overrides using env_vars name-forwarding plus the constant host marker", () => {
    const flags = buildCodexMcpFlags("/srv.mjs", "/usr/bin/node");
    expect(flags).toBe(
      [
        `-c 'mcp_servers.mullion.command="/usr/bin/node"'`,
        `-c 'mcp_servers.mullion.args=["/srv.mjs"]'`,
        `-c 'mcp_servers.mullion.env_vars=["MULLION_HOOK_SOCKET", "MULLION_HOOK_TOKEN", "MULLION_SOCKET_PATH"]'`,
        `-c 'mcp_servers.mullion.env.MULLION_MCP_HOST="codex"'`,
      ].join(" "),
    );
  });

  it("adds a constant MULLION_BROWSER_ENABLED env override only when browserEnabled is on", () => {
    expect(buildCodexMcpFlags("/srv.mjs", "/usr/bin/node")).not.toContain("BROWSER");
    const flags = buildCodexMcpFlags("/srv.mjs", "/usr/bin/node", true);
    expect(flags).toContain(`-c 'mcp_servers.mullion.env.MULLION_BROWSER_ENABLED="1"'`);
    // Still the three forwarded names — the flag rides alongside, not instead.
    expect(flags).toContain("env_vars=");
  });

  it("adds a constant MULLION_MCP_CONFIRM env override only when mcpConfirm is on", () => {
    expect(buildCodexMcpFlags("/srv.mjs", "/usr/bin/node")).not.toContain("MCP_CONFIRM");
    expect(buildCodexMcpFlags("/srv.mjs", "/usr/bin/node", false, true)).toContain(
      `-c 'mcp_servers.mullion.env.MULLION_MCP_CONFIRM="1"'`,
    );
  });

  it("escapes a mcpServerPath containing a double quote and a backslash — a real install path is arbitrary text", () => {
    const path_ = '/opt/mull"ion\\dist/server.mjs';
    const flags = buildCodexMcpFlags(path_, "/usr/bin/node");
    const escaped = escapeTomlBasicString(path_);
    expect(escaped).not.toBe(path_);
    expect(flags).toContain(`args=["${escaped}"]`);
  });
});

// Folder-trust hang fix — see codex.ts's buildCodexTrustFlag doc comment
// for why this rides an ephemeral `-c` flag rather than a managedInstall
// write into config.toml (the same startup-race reasoning as
// buildCodexMcpFlags, pinned by the identical style of shape test above).
//
// Hermes review, PR #1195 — buildCodexTrustFlag now calls realpathSync,
// which requires the path to actually exist, so every fixture below is a
// real directory under a fresh mkdtempSync base rather than a fictional
// literal like "/srv/project". `base` is itself realpath'd once in
// beforeEach so an expectation built from it matches even on a host where
// the OS temp dir has its own symlink component (e.g. macOS's /tmp ->
// /private/tmp) — the same reasoning the fix itself is for.
describe("buildCodexTrustFlag (codex folder-trust hang)", () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mullion-codex-trust-")));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("builds a shell-quoted -c override as a TOML inline table, not a dotted-path key", () => {
    expect(buildCodexTrustFlag(base)).toBe(`-c 'projects={"${base}"={trust_level="trusted"}}'`);
  });

  // The regression this whole fix is FOR (Hermes review, PR #1195): a naive
  // path.resolve() normalizes `.`/`..` but never resolves symlinks, while
  // codex's own trust key is the directory chdir()+getcwd() resolves to at
  // ITS process startup — the canonical, symlink-free path, same as what a
  // manual "Yes, continue" persists to config.toml. A symlinked cwd would
  // key this override under a path codex never actually asks about.
  it("resolves a symlinked cwd to its canonical target before quoting", () => {
    const target = path.join(base, "real-worktree");
    mkdirSync(target);
    const link = path.join(base, "link-to-worktree");
    symlinkSync(target, link);
    expect(buildCodexTrustFlag(link)).toBe(`-c 'projects={"${target}"={trust_level="trusted"}}'`);
  });

  // The regression this whole fix is for — verified live against the
  // installed codex CLI: `-c projects.<cwd>.trust_level=trusted` (an
  // unquoted dotted-path key, which DOES work for a cwd with no dots)
  // leaves the trust prompt showing for a real Task Master worktree, since
  // `-c`'s dotted-key parser is a naive split on literal `.` and
  // `.mullion-worktrees` starts with one. The inline-table form's dots
  // live inside the TOML-parsed VALUE, not the key, so they're immune.
  it("survives a cwd with a leading-dot path segment (a real Task Master worktree shape)", () => {
    const cwd = path.join(base, ".mullion-worktrees", "mullion-task-42-fix-bug");
    mkdirSync(cwd, { recursive: true });
    expect(buildCodexTrustFlag(cwd)).toBe(`-c 'projects={"${cwd}"={trust_level="trusted"}}'`);
  });

  it("escapes a cwd containing a double quote and a backslash — a real cwd is arbitrary text", () => {
    const cwd = path.join(base, 'pro"ject\\x');
    mkdirSync(cwd);
    const escaped = escapeTomlBasicString(cwd);
    expect(escaped).not.toBe(cwd);
    expect(buildCodexTrustFlag(cwd)).toContain(`projects={"${escaped}"`);
  });

  // escapeTomlBasicString and shellQuote handle disjoint character sets —
  // `"`/`\` above are the TOML side, `'` is the ONE character only
  // shellQuote touches (turned into the standard `'\''` shell escape). A
  // cwd containing one (e.g. "O'Brien") is exactly the arbitrary-text case
  // this function has to survive.
  it("shell-escapes a cwd containing a single quote", () => {
    const cwd = path.join(base, "O'Brien");
    mkdirSync(cwd);
    const inner = `projects={"${escapeTomlBasicString(cwd)}"={trust_level="trusted"}}`;
    expect(buildCodexTrustFlag(cwd)).toBe(`-c ${shellQuote(inner)}`);
  });
});

// Issue #965/#1282 — the codex leg of the Task Master skill denial
// opencode.ts's prepareLaunch already applies. Empirically confirmed
// against a real interactive codex session (see buildCodexSkillDenyFlag's
// own comment in codex.ts) that `-c skills.config=[...]` merges with
// on-disk `[[skills.config]]` entries by name, last-wins, rather than
// clobbering the whole array the way `-c projects={...}` does.
describe("buildCodexSkillDenyFlag (Task Master skill denial, issue #965/#1282)", () => {
  it("builds a shell-quoted -c override as a TOML inline array-of-tables, denying exactly the three superpowers skills opencode also denies", () => {
    expect(buildCodexSkillDenyFlag()).toBe(
      "-c " +
        shellQuote(
          'skills.config=[{name="brainstorming",enabled=false},' +
            '{name="writing-plans",enabled=false},' +
            '{name="finishing-a-development-branch",enabled=false}]',
        ),
    );
  });

  // No cwd/session-specific input — this flag is a fixed literal, so
  // calling it twice must produce byte-identical output (nothing here
  // should ever vary per-launch).
  it("is deterministic", () => {
    expect(buildCodexSkillDenyFlag()).toBe(buildCodexSkillDenyFlag());
  });
});

describe("codexAdapter.matches (issue #252)", () => {
  it("matches a bare codex invocation", () => {
    expect(codexAdapter.matches("codex")).toBe(true);
  });

  it("matches codex with trailing arguments", () => {
    expect(codexAdapter.matches("codex --continue")).toBe(true);
  });

  it("matches a path-qualified codex", () => {
    expect(codexAdapter.matches("/usr/local/bin/codex")).toBe(true);
  });

  it("does not match a different program", () => {
    expect(codexAdapter.matches("bash")).toBe(false);
  });

  it("does not match codex as a substring of another program name", () => {
    expect(codexAdapter.matches("codex-wrapper")).toBe(false);
  });

  // Issue #880, correction after an initial wrong placement — codexAdapter
  // still matches a chained/piped/redirected command (unlike Claude Code):
  // its PRIMARY mechanism, mergeCodexHooks, writes a real host-level config
  // file and doesn't care what the launch command looks like. Only
  // commandTransform's MCP `-c` flags are metacharacter-gated — see that
  // describe block below.
  it("still matches a chained command starting with codex — hooks/bundle-skills don't depend on the argv shape", () => {
    expect(codexAdapter.matches("codex && npm test")).toBe(true);
  });

  it("still matches a piped command", () => {
    expect(codexAdapter.matches("codex | tee run.log")).toBe(true);
  });

  it("still matches a redirected command", () => {
    expect(codexAdapter.matches("codex > out.log")).toBe(true);
  });
});

describe("codexAdapter.prepareLaunch / managed hooks.json merge (issue #252)", () => {
  let codexHome: string;
  let homeDir: string;
  const originalCodexHome = process.env.CODEX_HOME;
  const originalHome = process.env.HOME;

  const ctx = () => ({
    sessionId: "1",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    // A fake token that CANNOT appear in a path: the assertion below is a
    // substring check against the whole transformed command, and that
    // command embeds the MCP server's own path — which lives inside this
    // checkout, so its path text (a worktree named after a branch that
    // mentions "hook tokens", say) can contain almost any short string.
    // "tok" was such a string: the check then failed on the PATH, not on a
    // leaked secret.
    hookToken: "s3cr3t-hook-value",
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
    codexHome = mkdtempSync(path.join(os.tmpdir(), "mullion-codex-home-"));
    process.env.CODEX_HOME = codexHome;
    // mergeCodexHooks now also installs the forwarder shim at a fixed
    // os.homedir()-derived location (forwarder-shim.ts) — HOME must be
    // redirected here too, or a test run writes into the real developer/
    // CI-runner's own ~/.mullion.
    homeDir = mkdtempSync(path.join(os.tmpdir(), "mullion-codex-fakehome-"));
    process.env.HOME = homeDir;
  });

  afterEach(() => {
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(codexHome, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  function readHooks() {
    return JSON.parse(readFileSync(path.join(codexHome, "hooks.json"), "utf8"));
  }

  it("creates hooks.json with all hook groups when none exists", async () => {
    const plan = codexAdapter.prepareLaunch(ctx());
    await plan.managedInstall?.();

    const written = readHooks();
    expect(written.hooks.Stop).toHaveLength(1);
    expect(written.hooks.SessionStart).toHaveLength(1);
    expect(written.hooks.SessionEnd).toHaveLength(1);
    expect(written.hooks.PermissionRequest).toHaveLength(1);
    // Issue #264 — the blocking permission-approval channel needs the long
    // timeout, not the fire-and-forget default every other hook here uses.
    expect(written.hooks.PermissionRequest[0].hooks[0].timeout).toBe(300);
    // The concurrent-gates investigation: this is the only affordance a
    // gate parked behind an already-pending one has in the terminal, so it
    // must point the user at Mullion rather than repeat the generic
    // "safe to remove" message every other hook group uses.
    expect(written.hooks.PermissionRequest[0].hooks[0].statusMessage).toBe(
      "Mullion is holding this approval — open Mullion and Approve/Deny it there (see docs/agent-hooks.md)",
    );
    // Issue #3174 — `Stop` is the one hook the forwarder retries (a refused
    // Stop is dropped otherwise), and the forwarder's retry sequence takes
    // at most ~97s — so the timeout has to sit ABOVE that bound: an agent
    // that killed the hook at the fire-and-forget 10s default would cut the
    // retry sequence short and lose the Stop exactly as before.
    expect(written.hooks.Stop[0].hooks[0].timeout).toBe(120);
    expect(written.hooks.Stop[0].hooks[0].statusMessage).toBe(
      "Mullion agent-hook forwarder — safe to remove, see docs/agent-hooks.md",
    );
    expect(written.hooks.UserPromptSubmit).toHaveLength(1);
    expect(written.hooks.PostToolUse).toHaveLength(2);
    expect(written.hooks.PostToolUse[0].matcher).toBe("apply_patch");
    expect(written.hooks.PostToolUse[1].matcher).toBe("Bash");
    expect(written.hooks.Stop[0].hooks[0].command).toBe(forwarderHookCommand("codex", "Stop"));

    // Issue: extend surfaced session statuses (Codex parity) — all four
    // fire-and-forget, observational only, default 10s timeout.
    expect(written.hooks.PreCompact).toHaveLength(1);
    expect(written.hooks.PreCompact[0].hooks[0].timeout).toBe(10);
    expect(written.hooks.PreCompact[0].hooks[0].command).toContain("codex PreCompact");
    expect(written.hooks.PostCompact).toHaveLength(1);
    expect(written.hooks.PostCompact[0].hooks[0].command).toContain("codex PostCompact");
    expect(written.hooks.SubagentStart).toHaveLength(1);
    expect(written.hooks.SubagentStart[0].hooks[0].command).toContain("codex SubagentStart");
    expect(written.hooks.SubagentStop).toHaveLength(1);
    expect(written.hooks.SubagentStop[0].hooks[0].command).toContain("codex SubagentStop");
  });

  it("preserves unrelated hook groups the user already configured", async () => {
    writeFileSync(
      path.join(codexHome, "hooks.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "./my-own-script.sh" }] }],
          SessionStart: [{ hooks: [{ type: "command", command: "./greet.sh" }] }],
        },
      }),
    );

    const plan = codexAdapter.prepareLaunch(ctx());
    await plan.managedInstall?.();

    const written = readHooks();
    expect(written.hooks.SessionStart).toHaveLength(2);
    expect(
      written.hooks.SessionStart?.some(
        (g: { hooks: Array<{ command: string }> }) => g.hooks[0].command === "./greet.sh",
      ),
    ).toBe(true);
    expect(written.hooks.Stop).toHaveLength(2);
    expect(
      written.hooks.Stop.some(
        (g: { hooks: Array<{ command: string }> }) => g.hooks[0].command === "./my-own-script.sh",
      ),
    ).toBe(true);
    expect(
      written.hooks.Stop.some(
        (g: { hooks: Array<{ command: string }> }) =>
          g.hooks[0].command === forwarderHookCommand("codex", "Stop"),
      ),
    ).toBe(true);
  });

  it("is idempotent — re-running replaces only its own group, not duplicating it", async () => {
    const plan = codexAdapter.prepareLaunch(ctx());
    await plan.managedInstall?.();
    await plan.managedInstall?.();

    const written = readHooks();
    expect(written.hooks.Stop).toHaveLength(1);
    expect(written.hooks.SessionStart).toHaveLength(1);
    expect(written.hooks.SessionEnd).toHaveLength(1);
    expect(written.hooks.PermissionRequest).toHaveLength(1);
    expect(written.hooks.UserPromptSubmit).toHaveLength(1);
    expect(written.hooks.PostToolUse).toHaveLength(2);
    expect(written.hooks.PreCompact).toHaveLength(1);
    expect(written.hooks.PostCompact).toHaveLength(1);
    expect(written.hooks.SubagentStart).toHaveLength(1);
    expect(written.hooks.SubagentStop).toHaveLength(1);
  });

  it("bails without writing when the existing hooks.json is malformed JSON", async () => {
    writeFileSync(path.join(codexHome, "hooks.json"), "not json at all");

    const plan = codexAdapter.prepareLaunch(ctx());
    await expect(plan.managedInstall?.()).rejects.toThrow(/cannot parse/);

    expect(readFileSync(path.join(codexHome, "hooks.json"), "utf8")).toBe("not json at all");
  });

  it("does not emit settingsFiles or envAdditions", () => {
    const plan = codexAdapter.prepareLaunch(ctx());
    expect(plan.settingsFiles).toBeUndefined();
    expect(plan.envAdditions).toBeUndefined();
  });

  // Issue #906 + issue #880, merged after a rebase conflict — both PRs
  // independently added a `commandTransform` to this same adapter
  // (--add-dir .git for sandbox escalations, and the MCP `-c` flags below),
  // combined into one function since only one may exist per adapter. See
  // codex.ts's own comment on the combined function for why --add-dir .git
  // is unconditional (safe on any command shape) while the MCP flags are
  // metacharacter-gated.
  describe("commandTransform (issue #906 + issue #880)", () => {
    const mcpFlags = () => buildCodexMcpFlags(resolveMcpServerPath());

    it("appends --add-dir .git, then the MCP -c flags, to the command", () => {
      const plan = codexAdapter.prepareLaunch(ctx());
      expect(plan.commandTransform).toBeDefined();
      expect(plan.commandTransform!("codex --sandbox workspace-write")).toBe(
        `codex --sandbox workspace-write --add-dir .git ${mcpFlags()}`,
      );
    });

    // Hermes review, PR #930 — no session-specific secret value (the
    // ctx() fixture's hookToken/hookSocketPath/controlSocketPath) may ever
    // appear in the transformed command string; only the constant env var
    // NAMES do, via env_vars.
    // Codex auto-rejects MCP elicitations when its approval policy does not
    // prompt, and --dangerously-bypass-approvals-and-sandbox is policy
    // "never": every confirm there would read as a human decline.
    it("leaves MULLION_MCP_CONFIRM out of a skip-permissions launch", () => {
      const confirmFlag = `MULLION_MCP_CONFIRM="1"`;
      const transformed = (skipPermissions: boolean) =>
        codexAdapter.prepareLaunch({ ...ctx(), mcpConfirm: true, skipPermissions })
          .commandTransform!("codex");
      expect(transformed(false)).toContain(confirmFlag);
      expect(transformed(true)).not.toContain(confirmFlag);
    });

    it("carries ctx.mcpConfirm into the MCP flags, except for a Task Master session", () => {
      const confirmFlag = `MULLION_MCP_CONFIRM="1"`;
      expect(codexAdapter.prepareLaunch(ctx()).commandTransform!("codex")).not.toContain(
        confirmFlag,
      );
      expect(
        codexAdapter.prepareLaunch({ ...ctx(), mcpConfirm: true }).commandTransform!("codex"),
      ).toContain(confirmFlag);
      expect(
        codexAdapter.prepareLaunch({ ...ctx(), mcpConfirm: true, taskId: 3 }).commandTransform!(
          "codex",
        ),
      ).not.toContain(confirmFlag);
    });

    it("appends --add-dir .git and the MCP flags to a simple codex command, with no secret value in the result", () => {
      const plan = codexAdapter.prepareLaunch(ctx());
      const transformed = plan.commandTransform!("codex");
      expect(transformed).toBe(`codex --add-dir .git ${mcpFlags()}`);
      const c = ctx();
      expect(transformed).not.toContain(c.hookToken);
      expect(transformed).not.toContain(c.hookSocketPath);
      expect(transformed).not.toContain(c.controlSocketPath);
    });

    it("appends --add-dir .git alongside other flags", () => {
      const plan = codexAdapter.prepareLaunch(ctx());
      expect(plan.commandTransform!("codex -m o3 --sandbox workspace-write")).toBe(
        `codex -m o3 --sandbox workspace-write --add-dir .git ${mcpFlags()}`,
      );
    });

    it("appends --add-dir .git to a path-qualified codex command", () => {
      const plan = codexAdapter.prepareLaunch(ctx());
      expect(plan.commandTransform!("/usr/local/bin/codex -s workspace-write")).toBe(
        `/usr/local/bin/codex -s workspace-write --add-dir .git ${mcpFlags()}`,
      );
    });

    it("does not double-append --add-dir .git when already present", () => {
      const plan = codexAdapter.prepareLaunch(ctx());
      expect(plan.commandTransform!("codex --add-dir .git")).toBe(
        `codex --add-dir .git ${mcpFlags()}`,
      );
    });

    it("does not double-append when --add-dir .git appears mid-command", () => {
      const plan = codexAdapter.prepareLaunch(ctx());
      expect(plan.commandTransform!("codex --add-dir .git -m o3")).toBe(
        `codex --add-dir .git -m o3 ${mcpFlags()}`,
      );
    });

    // Issue #880, correction after an initial wrong placement — the
    // metacharacter guard lives in commandTransform, not matches(): a
    // chained command still matches this adapter (see the matches()
    // describe block above) and still gets hooks.json via managedInstall.
    // --add-dir .git is unconditional (safe on any command shape, per
    // codex.ts's own comment) and IS still appended even here; only the
    // MCP `-c` flags are skipped, since appending them to one piece of a
    // chain/pipe/redirect could attach them to the wrong command entirely.
    it("still appends --add-dir .git to a chained/piped/redirected command, but omits the MCP flags", () => {
      const plan = codexAdapter.prepareLaunch(ctx());
      expect(plan.commandTransform!("codex && npm test")).toBe("codex && npm test --add-dir .git");
      expect(plan.commandTransform!("echo hi | codex")).toBe("echo hi | codex --add-dir .git");
      expect(plan.commandTransform!("codex > out.log")).toBe("codex > out.log --add-dir .git");
    });

    // Folder-trust hang fix — same ctx.skipPermissions && ctx.cwd gate as
    // agy.ts's mergeAgyTrustedWorkspace (see buildCodexTrustFlag's comment).
    // buildCodexTrustFlag now calls realpathSync, so this cwd must actually
    // exist — os.tmpdir() (realpath'd, in case the host's own temp dir has
    // a symlink component) always does.
    it("appends the trust flag last when skipPermissions and cwd are both set", () => {
      const realCwd = realpathSync(os.tmpdir());
      const plan = codexAdapter.prepareLaunch({
        ...ctx(),
        skipPermissions: true,
        cwd: realCwd,
      });
      expect(plan.commandTransform!("codex")).toBe(
        `codex --add-dir .git ${mcpFlags()} ${buildCodexTrustFlag(realCwd)}`,
      );
    });

    it("omits the trust flag when skipPermissions is off, even with a cwd", () => {
      const plan = codexAdapter.prepareLaunch({ ...ctx(), cwd: "/srv/project" });
      expect(plan.commandTransform!("codex")).toBe(`codex --add-dir .git ${mcpFlags()}`);
    });

    it("omits the trust flag when cwd is absent, even with skipPermissions", () => {
      const plan = codexAdapter.prepareLaunch({ ...ctx(), skipPermissions: true });
      expect(plan.commandTransform!("codex")).toBe(`codex --add-dir .git ${mcpFlags()}`);
    });

    it("omits the trust flag on a chained/piped/redirected command, same as the MCP flags", () => {
      const plan = codexAdapter.prepareLaunch({
        ...ctx(),
        skipPermissions: true,
        cwd: "/srv/project",
      });
      expect(plan.commandTransform!("codex && npm test")).toBe("codex && npm test --add-dir .git");
    });

    // Issue #965/#1282 — the codex leg of the Task Master skill denial.
    // Same ctx.taskId !== undefined gate as opencode.ts's own deny list
    // (see opencode.test.ts's "Task Master skill denials" describe block).
    it("appends the skill-deny flag last when ctx.taskId is set", () => {
      const plan = codexAdapter.prepareLaunch({ ...ctx(), taskId: 348423 });
      expect(plan.commandTransform!("codex")).toBe(
        `codex --add-dir .git ${mcpFlags()} ${buildCodexSkillDenyFlag()}`,
      );
    });

    it("omits the skill-deny flag when ctx.taskId is not set (a non-Task-Master session is unaffected)", () => {
      const plan = codexAdapter.prepareLaunch(ctx());
      expect(plan.commandTransform!("codex")).toBe(`codex --add-dir .git ${mcpFlags()}`);
    });

    // The gate is `!== undefined`, not truthy — a task id of 0 is still a
    // real Task Master session, same posture opencode.test.ts pins.
    it("treats ctx.taskId of 0 the same as any other defined value", () => {
      const plan = codexAdapter.prepareLaunch({ ...ctx(), taskId: 0 });
      expect(plan.commandTransform!("codex")).toBe(
        `codex --add-dir .git ${mcpFlags()} ${buildCodexSkillDenyFlag()}`,
      );
    });

    it("composes the skill-deny flag with the trust flag, in trust-then-deny order", () => {
      const realCwd = realpathSync(os.tmpdir());
      const plan = codexAdapter.prepareLaunch({
        ...ctx(),
        skipPermissions: true,
        cwd: realCwd,
        taskId: 348423,
      });
      expect(plan.commandTransform!("codex")).toBe(
        `codex --add-dir .git ${mcpFlags()} ${buildCodexTrustFlag(realCwd)} ${buildCodexSkillDenyFlag()}`,
      );
    });

    it("omits the skill-deny flag on a chained/piped/redirected command, same as the MCP and trust flags", () => {
      const plan = codexAdapter.prepareLaunch({ ...ctx(), taskId: 348423 });
      expect(plan.commandTransform!("codex && npm test")).toBe("codex && npm test --add-dir .git");
    });
  });

  it("prunes a stale group from a previous release, not just the current forwarder path (issue #460)", async () => {
    const staleForwarderPath = "/opt/mullion/releases/0.2.1/dist/hooks/forwarder.mjs";
    const staleGroup = (kind: string, matcher?: string) => ({
      ...(matcher ? { matcher } : {}),
      hooks: [
        {
          type: "command",
          command: `"/opt/mullion/releases/0.2.1/node" ${JSON.stringify(staleForwarderPath)} codex ${kind}`,
          statusMessage: "Mullion agent-hook forwarder — safe to remove, see docs/agent-hooks.md",
          timeout: 10,
        },
      ],
    });
    // Hermes review, PR #464 — a user-authored group that merely MENTIONS
    // "forwarder.mjs" (but isn't shaped like a Mullion-written command: no
    // quoted-forwarder-path-then-" codex <Kind>" tail) must survive the
    // prune. Without this fixture, a discriminator weakened to a bare
    // `includes("forwarder.mjs")` check would still pass every other
    // assertion in this test.
    const userForwarderMention =
      '"/usr/bin/node" "/home/user/scripts/forwarder.mjs" --watch --verbose';
    writeFileSync(
      path.join(codexHome, "hooks.json"),
      JSON.stringify({
        hooks: {
          Stop: [
            staleGroup("Stop"),
            { hooks: [{ type: "command", command: "./my-own-script.sh" }] },
            { hooks: [{ type: "command", command: userForwarderMention }] },
          ],
          SessionStart: [staleGroup("SessionStart")],
          SessionEnd: [staleGroup("SessionEnd")],
          PermissionRequest: [staleGroup("PermissionRequest")],
          UserPromptSubmit: [staleGroup("UserPromptSubmit")],
          PostToolUse: [
            staleGroup("PostToolUse", "apply_patch"),
            staleGroup("PostToolUse", "Bash"),
          ],
          PreCompact: [staleGroup("PreCompact")],
          PostCompact: [staleGroup("PostCompact")],
          SubagentStart: [staleGroup("SubagentStart")],
          SubagentStop: [staleGroup("SubagentStop")],
        },
      }),
    );

    const plan = codexAdapter.prepareLaunch(ctx());
    await plan.managedInstall?.();

    const written = readHooks();
    // Exactly one Mullion group per event afterward, pointing at the
    // CURRENT forwarder path — the stale-release group is gone, not merely
    // supplemented — except Stop, whose two non-Mullion fixtures (checked
    // explicitly below) push its count to 3.
    for (const [event, expectedLength] of [
      ["Stop", 3],
      ["SessionStart", 1],
      ["SessionEnd", 1],
      ["PermissionRequest", 1],
      ["UserPromptSubmit", 1],
      ["PostToolUse", 2],
      ["PreCompact", 1],
      ["PostCompact", 1],
      ["SubagentStart", 1],
      ["SubagentStop", 1],
    ] as const) {
      expect(written.hooks[event]).toHaveLength(expectedLength);
    }
    const currentForwarderCommand = (kind: string) => forwarderHookCommand("codex", kind);
    for (const [event, kind] of [
      ["SessionStart", "SessionStart"],
      ["SessionEnd", "SessionEnd"],
      ["PermissionRequest", "PermissionRequest"],
      ["UserPromptSubmit", "UserPromptSubmit"],
      ["PreCompact", "PreCompact"],
      ["PostCompact", "PostCompact"],
      ["SubagentStart", "SubagentStart"],
      ["SubagentStop", "SubagentStop"],
    ] as const) {
      expect(written.hooks[event][0].hooks[0].command).toBe(currentForwarderCommand(kind));
    }
    // Stop: exactly the current Mullion group plus both untouched
    // user-authored fixtures — nothing stale, nothing dropped.
    const stopCommands = written.hooks.Stop.map(
      (g: { hooks: Array<{ command: string }> }) => g.hooks[0].command,
    );
    expect(stopCommands).toEqual(
      expect.arrayContaining([
        currentForwarderCommand("Stop"),
        "./my-own-script.sh",
        userForwarderMention,
      ]),
    );
    expect(stopCommands).toHaveLength(3);
    expect(stopCommands).not.toContain(staleForwarderPath);
  });

  it("installs the Mullion tooling bundle under ~/.agents/skills when injectMullionBundle is on", async () => {
    const plan = codexAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: true });
    await plan.managedInstall?.();

    const installedSkillPath = path.join(resolveCodexAgentsSkillsDir(), "mullion-host", "SKILL.md");
    expect(existsSync(installedSkillPath)).toBe(true);
    // Issue #941 — installBundleSkills now rewrites the installed copy's
    // frontmatter name: to match its installed (prefixed) directory name,
    // so this and bundle-sync.ts's own boot-time sync (which targets this
    // same destRoot) converge on byte-identical content instead of
    // fighting over SKILL.md's frontmatter on every launch/boot.
    expect(readFileSync(installedSkillPath, "utf8")).toContain("name: mullion-host");
  });

  it("does not install the bundle when injectMullionBundle is off", async () => {
    const plan = codexAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: false });
    await plan.managedInstall?.();

    expect(existsSync(path.join(resolveCodexAgentsSkillsDir(), "mullion-host"))).toBe(false);
  });

  it("removes a previously-installed bundle skill once injectMullionBundle is turned off", async () => {
    await codexAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: true }).managedInstall?.();
    const skillDir = path.join(resolveCodexAgentsSkillsDir(), "mullion-host");
    expect(existsSync(skillDir)).toBe(true);

    await codexAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: false }).managedInstall?.();
    expect(existsSync(skillDir)).toBe(false);
  });

  it("never removes a skill it didn't install, even one that happens to live alongside its own", async () => {
    const skillsDir = resolveCodexAgentsSkillsDir();
    const userSkillPath = path.join(skillsDir, "my-own-skill", "SKILL.md");
    mkdirSync(path.dirname(userSkillPath), { recursive: true });
    writeFileSync(userSkillPath, "---\nname: my-own-skill\ndescription: mine\n---\n");

    await codexAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: false }).managedInstall?.();

    expect(existsSync(userSkillPath)).toBe(true);
  });

  it("never removes a user's own mullion-prefixed skill — ownership marker, not just the prefix, decides", async () => {
    const skillsDir = resolveCodexAgentsSkillsDir();
    const lookalikePath = path.join(skillsDir, "mullion-helper", "SKILL.md");
    mkdirSync(path.dirname(lookalikePath), { recursive: true });
    writeFileSync(lookalikePath, "not mine to touch");

    await codexAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: false }).managedInstall?.();

    expect(existsSync(lookalikePath)).toBe(true);
  });

  it("a bundle-skill install failure never skips mergeCodexHooks — the step that actually matters", async () => {
    // A file where the skills dir needs to be makes mkdirSync inside
    // installBundleSkills throw ENOTDIR — the per-step try/catch (same
    // shape as agy.ts's managedInstall) must still let mergeCodexHooks run.
    const skillsDir = resolveCodexAgentsSkillsDir();
    writeFileSync(path.dirname(skillsDir), "", { flag: "wx" });

    const plan = codexAdapter.prepareLaunch({ ...ctx(), injectMullionBundle: true });
    await expect(plan.managedInstall?.()).rejects.toThrow();

    expect(readHooks().hooks.Stop).toHaveLength(1);
  });
});
