// PR 32 (Wave 6) — unit tests for buildLaunchPlan(), extracted from
// Session.bootstrapMaster() in pty-manager.ts. Unlike
// the pty-manager suite's own integration-style coverage of the
// master bootstrap (real Session, mocked node:child_process, assertions on
// the eventual `systemd-run` call), these tests call buildLaunchPlan()
// directly with a plain input object — no node-pty or real Session instance —
// which is the whole point of this extraction:
// making this path unit-testable for the first time.
//
// ./session-env.js and ./shell-integration.js are left UNMOCKED — both are
// pure/cheap (shell-integration's zsh branch does a few tiny tmpdir writes,
// mirrored on test/services/shell-integration.test.ts's own convention) and
// using the real implementations gives genuine coverage of "buildLaunchPlan
// doesn't defeat or reorder the env scrub" rather than just asserting it
// calls a mock. ./agent-guide.js and ./hook-adapters/index.js ARE mocked:
// both already have their own dedicated test suites (agent-guide.test.ts,
// hook-adapters/index.test.ts), so here we only need to verify buildLaunchPlan
// wires them correctly — right args, right order, right propagation of their
// results into the final plan — not re-derive their own internal behavior.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { HookAdapterContext } from "../../src/services/hook-adapters/types.js";
import type { AppliedHooks } from "../../src/services/hook-adapters/index.js";
import { baseSession } from "./launch-plan-fixture.js";
import {
  computeTaskMasterCpuQuota,
  getAvailableHostCores,
  setHostCpuQuota,
  setHostMemoryHigh,
} from "../../src/services/host-resources.js";

const callOrder: string[] = [];

const mockWriteSessionAgentGuide = vi.fn((..._args: unknown[]) => {
  callOrder.push("writeSessionAgentGuide");
});
vi.mock("../../src/services/agent-guide.js", () => ({
  writeSessionAgentGuide: (...args: unknown[]) => mockWriteSessionAgentGuide(...args),
}));

const mockWriteSessionBriefing = vi.fn((..._args: unknown[]) => {
  callOrder.push("writeSessionBriefing");
});
vi.mock("../../src/services/project-briefing.js", () => ({
  writeSessionBriefing: (...args: unknown[]) => mockWriteSessionBriefing(...args),
}));

const mockWriteSessionWorkflowConventions = vi.fn((..._args: unknown[]) => {
  callOrder.push("writeSessionWorkflowConventions");
});
vi.mock("../../src/services/workflow-conventions.js", () => ({
  writeSessionWorkflowConventions: (...args: unknown[]) =>
    mockWriteSessionWorkflowConventions(...args),
}));

// The doubles carry the PRODUCTION return types: `applyHookAdapters` answers
// an `AppliedHooks` (whose `emits` is a `readonly HookMessageKind[]`, not
// the `never[]` an untyped `[]` literal infers) and
// `getAdapterInitialPromptArgs` answers argv or null.
const mockApplyHookAdapters = vi.fn((command: string, _ctx: HookAdapterContext): AppliedHooks => {
  callOrder.push("applyHookAdapters");
  return { command, envAdditions: {}, matched: false, emits: [] };
});
const mockGetAdapterInitialPromptArgs = vi.fn(
  (_command: string, _prompt: string): string | null => null,
);
const mockResolveForwarderPath = vi.fn(() => "/fake/forwarder.mjs");
vi.mock("../../src/services/hook-adapters/index.js", () => ({
  applyHookAdapters: (...args: [string, HookAdapterContext]) => mockApplyHookAdapters(...args),
  getAdapterInitialPromptArgs: (...args: [string, string]) =>
    mockGetAdapterInitialPromptArgs(...args),
  resolveForwarderPath: () => mockResolveForwarderPath(),
}));

const {
  buildLaunchPlan,
  buildDtachWrapperScript,
  computeSessionOomScoreAdj,
  readServerOomScoreAdj,
} = await import("../../src/services/launch-plan.js");
const { SERVER_ENV_KEYS, GIT_CONFIG_MAX_ENTRIES } =
  await import("../../src/services/session-env.js");
const { setSessionGithubAuth, clearSessionGithubAuthForTests } =
  await import("../../src/services/session-github-token.js");

const tmpDirs: string[] = [];
function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  callOrder.length = 0;
  mockWriteSessionAgentGuide.mockClear();
  mockWriteSessionBriefing.mockClear();
  mockWriteSessionWorkflowConventions.mockClear();
  mockApplyHookAdapters.mockClear();
  mockGetAdapterInitialPromptArgs.mockClear();
  mockResolveForwarderPath.mockClear();
  mockApplyHookAdapters.mockImplementation((command: string) => {
    callOrder.push("applyHookAdapters");
    return { command, envAdditions: {}, matched: false, emits: [] };
  });
  mockGetAdapterInitialPromptArgs.mockImplementation(() => null);
  // Force the pure "bash" shell-integration branch by default (no tmpdir
  // I/O needed) — individual tests override SHELL when they need the zsh
  // branch specifically.
  process.env.SHELL = "/bin/bash";
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("buildLaunchPlan — env scrub", () => {
  it("strips every SERVER_ENV_KEYS entry from the launched env", () => {
    process.env.DATABASE_URL = "file:/should-not-leak.db";
    process.env.PORT = "9999";
    process.env.MULLION_AUTH_TOKEN = "super-secret";
    process.env.MULLION_SSH_AUTH_SOCK = "/leaked/outer-config-value.sock";
    // The four re-injected keys (see the skip branch below) get their own
    // OUTER leaked value here too, distinct from what baseSession() passes
    // in — proves buildLaunchPlan's own injection wins over a leaked
    // process.env value, not just that the injection happens to already
    // match what process.env had.
    process.env.MULLION_HOOK_SOCKET = "/leaked/outer-hooks.sock";
    process.env.MULLION_HOOK_TOKEN = "leaked-outer-token";
    process.env.MULLION_SOCKET_PATH = "/leaked/outer-mullion.sock";
    process.env.MULLION_SESSION_ID = "leaked-outer-id";
    process.env.MULLION_FORWARDER_PATH = "/leaked/outer-forwarder.mjs";
    process.env.MULLION_FORWARDER_NODE = "/leaked/outer-node";

    const plan = buildLaunchPlan(baseSession({ id: "42" }));

    for (const key of SERVER_ENV_KEYS) {
      // MULLION_HOOK_SOCKET/MULLION_HOOK_TOKEN/MULLION_SOCKET_PATH/
      // MULLION_SESSION_ID/MULLION_FORWARDER_PATH/MULLION_FORWARDER_NODE are
      // stripped by the scrub and then deliberately RE-injected by
      // buildLaunchPlan itself (see the MULLION_* injections tests below) —
      // so they're expected to be present again, but as THIS session's own
      // value, never the leaked outer process.env one the scrub was
      // supposed to remove.
      if (
        [
          "MULLION_HOOK_SOCKET",
          "MULLION_HOOK_TOKEN",
          "MULLION_SOCKET_PATH",
          "MULLION_SESSION_ID",
          "MULLION_FORWARDER_PATH",
          "MULLION_FORWARDER_NODE",
        ].includes(key)
      ) {
        expect(plan.env[key]).toBeDefined();
        expect(plan.env[key]).not.toBe(process.env[key]);
        continue;
      }
      expect(plan.env[key]).toBeUndefined();
    }
    expect(plan.env.DATABASE_URL).toBeUndefined();
    expect(plan.env.PORT).toBeUndefined();
    expect(plan.env.MULLION_AUTH_TOKEN).toBeUndefined();
    expect(plan.env.MULLION_SSH_AUTH_SOCK).toBeUndefined();
  });

  it("preserves ordinary env vars the scrub doesn't own", () => {
    process.env.CUSTOM_TEST_VAR = "keep-me";
    process.env.PATH = "/usr/bin:/bin";

    const plan = buildLaunchPlan(baseSession());

    expect(plan.env.CUSTOM_TEST_VAR).toBe("keep-me");
    expect(plan.env.PATH).toBe("/usr/bin:/bin");
  });
});

describe("buildLaunchPlan — the MULLION_* injections", () => {
  it("injects MULLION_HOOK_SOCKET from session.hookSocketPath", () => {
    const plan = buildLaunchPlan(baseSession({ hookSocketPath: "/tmp/sessions/hooks.sock" }));
    expect(plan.env.MULLION_HOOK_SOCKET).toBe("/tmp/sessions/hooks.sock");
  });

  it("injects MULLION_HOOK_TOKEN from session.hookToken", () => {
    const plan = buildLaunchPlan(baseSession({ hookToken: "abc123token" }));
    expect(plan.env.MULLION_HOOK_TOKEN).toBe("abc123token");
  });

  it("injects MULLION_SOCKET_PATH from session.controlSocketPath", () => {
    const plan = buildLaunchPlan(baseSession({ controlSocketPath: "/tmp/sessions/mullion.sock" }));
    expect(plan.env.MULLION_SOCKET_PATH).toBe("/tmp/sessions/mullion.sock");
  });

  it("marks control as unavailable on an agent-role host (#1627)", () => {
    expect(buildLaunchPlan(baseSession({})).env.MULLION_CONTROL_UNAVAILABLE).toBeUndefined();
    const plan = buildLaunchPlan(baseSession({ controlUnavailable: true }));
    expect(plan.env.MULLION_CONTROL_UNAVAILABLE).toBe("remote-host");
    expect(plan.env.MULLION_SOCKET_PATH).toBe("/tmp/sessions/mullion.sock");
  });

  it("injects MULLION_SESSION_ID from session.id", () => {
    const plan = buildLaunchPlan(baseSession({ id: "777" }));
    expect(plan.env.MULLION_SESSION_ID).toBe("777");
  });

  it("injects MULLION_FORWARDER_PATH from resolveForwarderPath()", () => {
    const plan = buildLaunchPlan(baseSession({}));
    expect(plan.env.MULLION_FORWARDER_PATH).toBe("/fake/forwarder.mjs");
  });

  it("injects MULLION_FORWARDER_NODE from process.execPath", () => {
    vi.stubEnv("MULLION_TOOL_NODE", "");
    const plan = buildLaunchPlan(baseSession({}));
    expect(plan.env.MULLION_FORWARDER_NODE).toBe(process.execPath);
  });

  it("MULLION_FORWARDER_NODE follows MULLION_TOOL_NODE (the macOS launcher's stable node path)", () => {
    // Any existing file will do: process.execPath is one, and differs from the
    // value it would otherwise get only because we point at another file.
    const stable = fileURLToPath(import.meta.url);
    vi.stubEnv("MULLION_TOOL_NODE", stable);
    const plan = buildLaunchPlan(baseSession({}));
    expect(plan.env.MULLION_FORWARDER_NODE).toBe(stable);
  });

  // Issue #1979 — the forwarder's off-convention `git worktree add` nudge
  // keys off this, so it must follow the conventions text exactly.
  it("sets MULLION_WORKTREES_IN_DOT_WT only when the conventions put worktrees under .wt/", () => {
    const withWt = buildLaunchPlan(
      baseSession({ workflowConventionsText: "Work in `.wt/<branch>` off origin/main." }),
    );
    expect(withWt.env.MULLION_WORKTREES_IN_DOT_WT).toBe("1");
    const ctxArg = mockApplyHookAdapters.mock.calls.at(-1)?.[1] as HookAdapterContext;
    expect(ctxArg.worktreesInDotWt).toBe(true);

    const without = buildLaunchPlan(baseSession({ workflowConventionsText: "Always branch." }));
    expect(without.env.MULLION_WORKTREES_IN_DOT_WT).toBeUndefined();
  });

  it("reuses the same resolveForwarderPath() call for the env injection and the hook-adapter context — never able to diverge", () => {
    buildLaunchPlan(baseSession({}));
    expect(mockResolveForwarderPath).toHaveBeenCalledTimes(1);
    const ctxArg = mockApplyHookAdapters.mock.calls[0][1] as HookAdapterContext;
    expect(ctxArg.forwarderPath).toBe("/fake/forwarder.mjs");
  });

  it("an adapter's envAdditions can override the four injections — current, deliberate ordering (Object.assign runs after)", () => {
    mockApplyHookAdapters.mockImplementation((command: string) => ({
      command,
      envAdditions: { MULLION_SESSION_ID: "adapter-override" },
      matched: true,
      emits: [],
    }));

    const plan = buildLaunchPlan(baseSession({ id: "42" }));

    expect(plan.env.MULLION_SESSION_ID).toBe("adapter-override");
  });
});

describe("buildLaunchPlan — SSH_AUTH_SOCK injection", () => {
  it("injects SSH_AUTH_SOCK from session.sshAuthSock when set", () => {
    const plan = buildLaunchPlan(baseSession({ sshAuthSock: "/tmp/ssh-agent.sock" }));
    expect(plan.env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
  });

  it("leaves an inherited SSH_AUTH_SOCK untouched when sshAuthSock is unset (feature off — no regression)", () => {
    process.env.SSH_AUTH_SOCK = "/run/user/1000/gnupg/S.gpg-agent.ssh";

    const plan = buildLaunchPlan(baseSession({ sshAuthSock: "" }));

    expect(plan.env.SSH_AUTH_SOCK).toBe("/run/user/1000/gnupg/S.gpg-agent.ssh");
  });

  it("an injected sshAuthSock wins over an inherited SSH_AUTH_SOCK", () => {
    process.env.SSH_AUTH_SOCK = "/run/user/1000/gnupg/S.gpg-agent.ssh";

    const plan = buildLaunchPlan(baseSession({ sshAuthSock: "/tmp/ssh-agent.sock" }));

    expect(plan.env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
  });

  it("does not set SSH_AUTH_SOCK at all when unset and nothing was inherited", () => {
    delete process.env.SSH_AUTH_SOCK;

    const plan = buildLaunchPlan(baseSession({ sshAuthSock: "" }));

    expect(plan.env.SSH_AUTH_SOCK).toBeUndefined();
  });

  it("never leaks the MULLION_SSH_AUTH_SOCK config key itself into the session env", () => {
    process.env.MULLION_SSH_AUTH_SOCK = "/leaked/config-value.sock";

    const plan = buildLaunchPlan(baseSession({ sshAuthSock: "/tmp/ssh-agent.sock" }));

    expect(plan.env.MULLION_SSH_AUTH_SOCK).toBeUndefined();
  });
});

describe("buildLaunchPlan — issue #822 caller-supplied env", () => {
  it("applies session.env into the launched env", () => {
    const plan = buildLaunchPlan(baseSession({ env: { CUSTOM_VAR: "hello" } }));
    expect(plan.env.CUSTOM_VAR).toBe("hello");
  });

  it("an explicit session.env wins over a key recovered from the user's shell (#3152)", async () => {
    // The service env wins over a recovered key, so a runner that already
    // exports JAVA_HOME/ANDROID_HOME (CI images do) would mask the recovery.
    const saved = { ANDROID_HOME: process.env.ANDROID_HOME, JAVA_HOME: process.env.JAVA_HOME };
    delete process.env.ANDROID_HOME;
    delete process.env.JAVA_HOME;
    const shellEnv = await import("../../src/services/user-shell-env.js");
    vi.spyOn(shellEnv, "getUserShellRecoverKeys").mockReturnValue(["ANDROID_HOME", "JAVA_HOME"]);
    vi.spyOn(shellEnv, "getUserShellEnv").mockReturnValue({
      ANDROID_HOME: "/recovered/sdk",
      JAVA_HOME: "/recovered/jdk",
    });
    try {
      const plan = buildLaunchPlan(baseSession({ env: { ANDROID_HOME: "/explicit/sdk" } }));
      expect(plan.env.ANDROID_HOME).toBe("/explicit/sdk");
      expect(plan.env.JAVA_HOME).toBe("/recovered/jdk");
    } finally {
      vi.restoreAllMocks();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("a MULLION_* injection always wins over a colliding key in session.env", () => {
    const plan = buildLaunchPlan(
      baseSession({
        id: "42",
        env: { MULLION_SESSION_ID: "attacker-value" },
      }),
    );
    expect(plan.env.MULLION_SESSION_ID).toBe("42");
  });

  it("an injected SSH_AUTH_SOCK always wins over a colliding key in session.env", () => {
    const plan = buildLaunchPlan(
      baseSession({ sshAuthSock: "/tmp/real-agent.sock", env: { SSH_AUTH_SOCK: "/evil.sock" } }),
    );
    expect(plan.env.SSH_AUTH_SOCK).toBe("/tmp/real-agent.sock");
  });

  it("session.env can still set SSH_AUTH_SOCK when sshAuthSock is unconfigured (defense lives at the dock-config write path, not here)", () => {
    delete process.env.SSH_AUTH_SOCK;
    const plan = buildLaunchPlan(
      baseSession({ sshAuthSock: "", env: { SSH_AUTH_SOCK: "/x.sock" } }),
    );
    expect(plan.env.SSH_AUTH_SOCK).toBe("/x.sock");
  });

  it("scrubs inherited host display vars, but session.env can opt DISPLAY back in", () => {
    process.env.DISPLAY = ":0";
    process.env.WAYLAND_DISPLAY = "wayland-mullion";
    try {
      const scrubbed = buildLaunchPlan(baseSession());
      expect(scrubbed.env).not.toHaveProperty("DISPLAY");
      expect(scrubbed.env).not.toHaveProperty("WAYLAND_DISPLAY");

      const optedIn = buildLaunchPlan(baseSession({ env: { DISPLAY: ":7" } }));
      expect(optedIn.env.DISPLAY).toBe(":7");
      expect(optedIn.env).not.toHaveProperty("WAYLAND_DISPLAY");
    } finally {
      delete process.env.DISPLAY;
      delete process.env.WAYLAND_DISPLAY;
    }
  });

  it("an adapter's envAdditions still wins over session.env (Object.assign runs last)", () => {
    mockApplyHookAdapters.mockImplementation((command: string) => ({
      command,
      envAdditions: { CUSTOM_VAR: "adapter-value" },
      matched: true,
      emits: [],
    }));
    const plan = buildLaunchPlan(baseSession({ env: { CUSTOM_VAR: "caller-value" } }));
    expect(plan.env.CUSTOM_VAR).toBe("adapter-value");
  });
});

describe("buildLaunchPlan — agent guide injection", () => {
  it("calls writeSessionAgentGuide with dirname(hookSocketPath) and the session id", () => {
    buildLaunchPlan(baseSession({ hookSocketPath: "/tmp/sessions/hooks.sock", id: "99" }));

    expect(mockWriteSessionAgentGuide).toHaveBeenCalledWith("/tmp/sessions", "99");
  });

  it("writes the agent guide BEFORE applying hook adapters (issue #437c — opencode's prepareLaunch reads this file off disk)", () => {
    buildLaunchPlan(baseSession());

    expect(callOrder).toEqual([
      "writeSessionAgentGuide",
      "writeSessionBriefing",
      "writeSessionWorkflowConventions",
      "applyHookAdapters",
    ]);
  });

  it("writes the agent guide unconditionally, even when injectAgentGuide is false", () => {
    buildLaunchPlan(baseSession({ injectAgentGuide: false }));

    expect(mockWriteSessionAgentGuide).toHaveBeenCalledTimes(1);
  });
});

describe("buildLaunchPlan — project briefing injection", () => {
  it("calls writeSessionBriefing with dirname(hookSocketPath), the session id, console, and no note by default", () => {
    buildLaunchPlan(
      baseSession({
        hookSocketPath: "/tmp/sessions/hooks.sock",
        id: "99",
        cwd: "/tmp/project",
      }),
    );

    expect(mockWriteSessionBriefing).toHaveBeenCalledWith(
      "/tmp/sessions",
      "99",
      console,
      undefined,
    );
  });

  it("writes the briefing AFTER the guide but BEFORE applying hook adapters (same #437c ordering constraint the guide has, for the identical reason)", () => {
    buildLaunchPlan(baseSession());

    expect(callOrder).toEqual([
      "writeSessionAgentGuide",
      "writeSessionBriefing",
      "writeSessionWorkflowConventions",
      "applyHookAdapters",
    ]);
  });

  it("writes the briefing unconditionally, even when injectProjectBriefing is false — mirrors the guide's own invariant (gate the injection, never the write)", () => {
    buildLaunchPlan(baseSession({ injectProjectBriefing: false }));

    expect(mockWriteSessionBriefing).toHaveBeenCalledTimes(1);
  });

  // Issue #942 — session.briefingOverride is passed straight through as the
  // note body; buildLaunchPlan doesn't wrap it in any object anymore, since
  // writeSessionBriefing's `note` param is a plain string | undefined now.
  it("passes session.briefingOverride through to writeSessionBriefing as a plain string", () => {
    buildLaunchPlan(baseSession({ briefingOverride: "custom project instructions" }));

    expect(mockWriteSessionBriefing).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      console,
      "custom project instructions",
    );
  });

  it("passes undefined when session.briefingOverride is undefined", () => {
    buildLaunchPlan(baseSession({ briefingOverride: undefined }));

    expect(mockWriteSessionBriefing).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      console,
      undefined,
    );
  });

  // Issue #937 — session.workflowConventionsText is ALREADY fully gated by
  // session-lifecycle.ts (both the project's injectWorkflowConventions
  // column and the global text's non-emptiness), so buildLaunchPlan always
  // writes it unconditionally too, same posture as the guide/briefing above
  // — there is no separate boolean here for buildLaunchPlan to re-check.
  it("writes the workflow-conventions text unconditionally, passed straight through as a plain string", () => {
    buildLaunchPlan(
      baseSession({ workflowConventionsText: "always branch, never commit to main" }),
    );

    expect(mockWriteSessionWorkflowConventions).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      console,
      "always branch, never commit to main",
    );
  });

  it("passes undefined when session.workflowConventionsText is undefined", () => {
    buildLaunchPlan(baseSession({ workflowConventionsText: undefined }));

    expect(mockWriteSessionWorkflowConventions).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      console,
      undefined,
    );
  });
});

describe("buildLaunchPlan — hook adapter wiring", () => {
  it("passes the full HookAdapterContext through to applyHookAdapters", () => {
    buildLaunchPlan(
      baseSession({
        command: "claude",
        id: "42",
        cwd: "/tmp/project",
        hookSocketPath: "/tmp/sessions/hooks.sock",
        hookToken: "tok",
        controlSocketPath: "/tmp/sessions/mullion.sock",
        injectAgentGuide: false,
        injectProjectBriefing: false,
        injectMullionBundle: false,
        authEnabled: true,
        skipPermissions: true,
      }),
    );

    expect(mockApplyHookAdapters).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({
        sessionId: "42",
        sessionsDir: "/tmp/sessions",
        hookSocketPath: "/tmp/sessions/hooks.sock",
        hookToken: "tok",
        controlSocketPath: "/tmp/sessions/mullion.sock",
        forwarderPath: "/fake/forwarder.mjs",
        injectAgentGuide: false,
        injectProjectBriefing: false,
        injectMullionBundle: false,
        authEnabled: true,
        cwd: "/tmp/project",
        skipPermissions: true,
      }),
    );
  });

  it("threads injectMullionBundle through to the HookAdapterContext independently of injectAgentGuide/injectProjectBriefing", () => {
    buildLaunchPlan(
      baseSession({
        command: "claude",
        injectAgentGuide: false,
        injectProjectBriefing: false,
        injectMullionBundle: true,
      }),
    );

    expect(mockApplyHookAdapters).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({ injectMullionBundle: true }),
    );
  });

  // Issue #949 — the opencode adapter's own tier-0 push needs this boot-time
  // constant (isAuthEnabled(app.config), threaded from pty.ts through
  // PtyManager/Session — see HookAdapterContext.authEnabled's own doc
  // comment for why it's the one boolean here NOT DB-backed/live-checkable).
  it("threads authEnabled through to the HookAdapterContext", () => {
    buildLaunchPlan(baseSession({ command: "opencode", authEnabled: true }));

    expect(mockApplyHookAdapters).toHaveBeenCalledWith(
      "opencode",
      expect.objectContaining({ authEnabled: true }),
    );
  });

  it("propagates matched -> hooksActive and emits -> hookEmits", () => {
    mockApplyHookAdapters.mockImplementation((command: string) => ({
      command,
      envAdditions: {},
      matched: true,
      emits: ["progress", "stop_failure"],
    }));

    const plan = buildLaunchPlan(baseSession());

    expect(plan.hooksActive).toBe(true);
    expect(plan.hookEmits).toEqual(["progress", "stop_failure"]);
  });

  it("no adapter matched -> hooksActive false, hookEmits empty", () => {
    const plan = buildLaunchPlan(baseSession());

    expect(plan.hooksActive).toBe(false);
    expect(plan.hookEmits).toEqual([]);
  });

  it("uses the adapter's commandTransform result (not the original command) as the base for the launched argv", () => {
    mockApplyHookAdapters.mockImplementation((command: string) => ({
      command: `${command} --settings /tmp/sessions/42.hooks.json`,
      envAdditions: {},
      matched: true,
      emits: [],
    }));

    const plan = buildLaunchPlan(baseSession({ command: "claude" }));

    const finalCommand = plan.argv.at(-1);
    expect(finalCommand).toBe("claude --settings /tmp/sessions/42.hooks.json");
  });
});

describe("buildLaunchPlan — skip-permissions handling", () => {
  it("off: launch command is unchanged", () => {
    const plan = buildLaunchPlan(baseSession({ command: "claude", skipPermissions: false }));
    expect(plan.argv.at(-1)).toBe("claude");
  });

  it("on, known agent: appends the agent-specific flag", () => {
    const plan = buildLaunchPlan(baseSession({ command: "claude", skipPermissions: true }));
    expect(plan.argv.at(-1)).toBe("claude --dangerously-skip-permissions");
  });

  it("on, unrecognized command: no flag to append, trimEnd() leaves no trailing space", () => {
    const plan = buildLaunchPlan(baseSession({ command: "bash", skipPermissions: true }));
    expect(plan.argv.at(-1)).toBe("bash");
  });

  it("on, agent-transformed command still matches the flag lookup (anchored on the transformed command)", () => {
    mockApplyHookAdapters.mockImplementation((command: string) => ({
      command: `${command} --settings /tmp/x.json`,
      envAdditions: {},
      matched: true,
      emits: [],
    }));

    const plan = buildLaunchPlan(baseSession({ command: "claude", skipPermissions: true }));

    expect(plan.argv.at(-1)).toBe("claude --settings /tmp/x.json --dangerously-skip-permissions");
  });

  // Task Master trial 220921 / PR #743 — agy's flag is TWO tokens, not one:
  // --dangerously-skip-permissions alone leaves agy's own sticky, global
  // "plan" execution mode in effect, which silently blocks every
  // write_to_file (including a review agent's own findings-file write).
  // See SKIP_PERMISSION_FLAGS' own doc comment for the live verification.
  it("on, agy: appends BOTH the permission flag and --mode accept-edits", () => {
    const plan = buildLaunchPlan(baseSession({ command: "agy", skipPermissions: true }));
    expect(plan.argv.at(-1)).toBe("agy --dangerously-skip-permissions --mode accept-edits");
  });
});

describe("buildLaunchPlan — initial-prompt composition", () => {
  it("undefined initialPrompt: getAdapterInitialPromptArgs is never called, command unaffected", () => {
    const plan = buildLaunchPlan(baseSession({ command: "claude", initialPrompt: undefined }));

    expect(mockGetAdapterInitialPromptArgs).not.toHaveBeenCalled();
    expect(plan.argv.at(-1)).toBe("claude");
  });

  it("empty-string initialPrompt is treated the same as undefined (falsy, no-op)", () => {
    const plan = buildLaunchPlan(baseSession({ command: "claude", initialPrompt: "" }));

    expect(mockGetAdapterInitialPromptArgs).not.toHaveBeenCalled();
    expect(plan.argv.at(-1)).toBe("claude");
  });

  it("non-empty prompt, adapter has no argv form (returns null): command unaffected, same as no prompt", () => {
    mockGetAdapterInitialPromptArgs.mockImplementation(() => null);

    const plan = buildLaunchPlan(
      baseSession({ command: "opencode", initialPrompt: "fix the bug" }),
    );

    expect(mockGetAdapterInitialPromptArgs).toHaveBeenCalledWith("opencode", "fix the bug");
    expect(plan.argv.at(-1)).toBe("opencode");
  });

  it("non-empty prompt, adapter returns argv: appended last, after skip-permissions", () => {
    mockGetAdapterInitialPromptArgs.mockImplementation(() => '"fix the bug"');

    const plan = buildLaunchPlan(
      baseSession({ command: "claude", skipPermissions: true, initialPrompt: "fix the bug" }),
    );

    expect(plan.argv.at(-1)).toBe('claude --dangerously-skip-permissions "fix the bug"');
  });

  it("matches against the ORIGINAL command, not the adapter-transformed launch command", () => {
    mockApplyHookAdapters.mockImplementation((command: string) => ({
      command: `${command} --settings /tmp/x.json`,
      envAdditions: {},
      matched: true,
      emits: [],
    }));
    mockGetAdapterInitialPromptArgs.mockImplementation(() => '"go"');

    buildLaunchPlan(baseSession({ command: "claude", initialPrompt: "go" }));

    expect(mockGetAdapterInitialPromptArgs).toHaveBeenCalledWith("claude", "go");
  });
});

describe("buildLaunchPlan — shell/argv/constraints shape", () => {
  it("resolves shell from process.env.SHELL, falling back to /bin/bash", () => {
    process.env.SHELL = "/usr/bin/zsh";
    expect(buildLaunchPlan(baseSession()).shell).toBe("/usr/bin/zsh");

    delete process.env.SHELL;
    expect(buildLaunchPlan(baseSession()).shell).toBe("/bin/bash");
  });

  // Issue #1715 — the plan now describes the PROGRAM to run and the
  // constraints to apply to it. The supervisor around it (a systemd transient
  // scope on Linux) is the scope backend's business, so the `systemd-run`
  // wrapper is no longer part of the plan's argv — see
  // src/services/scope/types.ts.
  it("wraps the login shell for dtach without changing the command argument", () => {
    const socketPath = "/tmp/sessions with spaces/55.sock";
    const command = "printf '%s\\n' \"$VAR\"\n# trailing spaces  ";
    const plan = buildLaunchPlan(baseSession({ id: "55", socketPath, command }));

    expect(plan.argv).toEqual([
      "dtach",
      "-n",
      socketPath,
      "/bin/sh",
      "-c",
      expect.any(String),
      socketPath,
      plan.shell,
      "-lc",
      command,
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "runs the program after a bounded wait when no dtach client attaches",
    async () => {
      const socketPath = path.join(mkTmpDir("dtach-wait-"), "session.sock");
      fs.writeFileSync(socketPath, "", { mode: 0o600 });
      const { argv } = buildLaunchPlan(baseSession({ socketPath }));
      // Run the planned wrapper with a test command and a stand-in for the
      // unattached socket. This needs neither dtach nor a scope supervisor.
      const [shell, ...wrapperArgs] = argv.slice(3, 7);
      const started = performance.now();
      const { stdout } = await promisify(execFile)(
        shell,
        [...wrapperArgs, "/bin/sh", "-c", "printf ready"],
        { timeout: 8_000 },
      );
      expect(stdout).toBe("ready");
      // The deadline rounds to whole seconds and may release after ~4s.
      expect(performance.now() - started).toBeGreaterThanOrEqual(3_500);
    },
    10_000,
  );

  describe("task-push block (#2102)", () => {
    it("a Task Master session's own git push is pointed at an unreachable sentinel", () => {
      const env = buildLaunchPlan(baseSession({ taskId: 123 })).env;
      // Index 0 stays the gc.auto override; index 1 is the pushurl block.
      expect(env.GIT_CONFIG_COUNT).toBe("3");
      expect(env.GIT_CONFIG_KEY_0).toBe("gc.auto");
      expect(env.GIT_CONFIG_KEY_1).toBe("remote.origin.pushurl");
      expect(env.GIT_CONFIG_VALUE_1).toBe("use-mullion-task-push://blocked");
    });

    it("a manual session keeps only the gc.auto override: its pushes are untouched", () => {
      const env = buildLaunchPlan(baseSession({ taskId: undefined })).env;
      expect(env.GIT_CONFIG_COUNT).toBe("1");
      expect(env.GIT_CONFIG_KEY_1).toBeUndefined();
    });

    it("a caller-supplied env cannot override the block", () => {
      const env = buildLaunchPlan(
        baseSession({
          taskId: 123,
          env: { GIT_CONFIG_VALUE_1: "https://github.com/o/r.git", GIT_CONFIG_COUNT: "1" },
        }),
      ).env;
      expect(env.GIT_CONFIG_COUNT).toBe("3");
      expect(env.GIT_CONFIG_VALUE_1).toBe("use-mullion-task-push://blocked");
    });
  });

  describe("commit signing (#4378)", () => {
    const keys = (env: NodeJS.ProcessEnv) =>
      Object.entries(env)
        .filter(([k]) => k.startsWith("GIT_CONFIG_KEY_"))
        .map(([, v]) => v);

    it("is off for a task session unless signCommits is on", () => {
      for (const signCommits of [undefined, false]) {
        const env = buildLaunchPlan(baseSession({ taskId: 7, signCommits })).env;
        expect(env.GIT_CONFIG_KEY_2).toBe("commit.gpgsign");
        expect(env.GIT_CONFIG_VALUE_2).toBe("false");
      }
      const signing = buildLaunchPlan(baseSession({ taskId: 7, signCommits: true })).env;
      expect(keys(signing)).not.toContain("commit.gpgsign");
    });

    it("never touches a session without a task", () => {
      const env = buildLaunchPlan(baseSession({ taskId: undefined, signCommits: false })).env;
      expect(keys(env)).not.toContain("commit.gpgsign");
    });
  });

  describe("git identity (merged GIT_CONFIG_* list)", () => {
    const identity = { name: "Ada Lovelace", email: "ada@example.com" };

    it("a manual session with an identity: gc.auto, then user.name/user.email", () => {
      const env = buildLaunchPlan(baseSession({ gitIdentity: identity })).env;
      expect(env.GIT_CONFIG_COUNT).toBe("3");
      expect([env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0]).toEqual(["gc.auto", "0"]);
      expect([env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_VALUE_1]).toEqual(["user.name", identity.name]);
      expect([env.GIT_CONFIG_KEY_2, env.GIT_CONFIG_VALUE_2]).toEqual([
        "user.email",
        identity.email,
      ]);
    });

    it("a task session with an identity keeps the push block at index 1", () => {
      const env = buildLaunchPlan(baseSession({ taskId: 7, gitIdentity: identity })).env;
      expect(env.GIT_CONFIG_COUNT).toBe("5");
      expect(env.GIT_CONFIG_KEY_1).toBe("remote.origin.pushurl");
      expect(env.GIT_CONFIG_KEY_2).toBe("user.name");
      expect(env.GIT_CONFIG_VALUE_3).toBe(identity.email);
    });

    it("an unset identity injects no user.* keys", () => {
      const env = buildLaunchPlan(baseSession({ gitIdentity: undefined })).env;
      expect(env.GIT_CONFIG_COUNT).toBe("1");
      expect(Object.values(env)).not.toContain("user.name");
    });

    it("a caller-supplied env cannot override the identity", () => {
      const env = buildLaunchPlan(
        baseSession({
          gitIdentity: identity,
          env: { GIT_CONFIG_VALUE_1: "Mallory", GIT_CONFIG_KEY_2: "core.bare" },
        }),
      ).env;
      expect(env.GIT_CONFIG_VALUE_1).toBe(identity.name);
      expect(env.GIT_CONFIG_KEY_2).toBe("user.email");
    });
  });

  describe("GitHub credential helper (issue #2246)", () => {
    const entries = (env: Record<string, string | undefined>) =>
      Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
        env[`GIT_CONFIG_KEY_${i}`],
        env[`GIT_CONFIG_VALUE_${i}`],
      ]);

    it("a manual session appends the helper, so the host's own helpers come first", () => {
      const env = buildLaunchPlan(baseSession({ githubAuthMode: "manual" })).env;
      const list = entries(env);
      expect(list.map(([k]) => k)).toEqual(["gc.auto", "credential.helper"]);
      expect(list[1][1]).toMatch(/^!'.+' '.+git-credential-mullion\.mjs'$/);
    });

    it("a task session resets the helper chain, then adds Mullion's", () => {
      const env = buildLaunchPlan(
        baseSession({
          taskId: 7,
          githubAuthMode: "task",
          gitIdentity: { name: "A", email: "a@b" },
        }),
      ).env;
      const list = entries(env);
      expect(list.map(([k]) => k)).toEqual([
        "gc.auto",
        "remote.origin.pushurl",
        "user.name",
        "user.email",
        "commit.gpgsign",
        "credential.helper",
        "credential.helper",
      ]);
      expect(list[5][1]).toBe("");
      expect(list[6][1]).toMatch(/git-credential-mullion\.mjs'$/);
      expect(Number(env.GIT_CONFIG_COUNT)).toBeLessThanOrEqual(GIT_CONFIG_MAX_ENTRIES);
    });

    it("blocks the push of a task-credential session with no taskId (a child, #4628)", () => {
      const env = buildLaunchPlan(baseSession({ githubAuthMode: "task" })).env;
      expect(entries(env).map(([k]) => k)).toContain("remote.origin.pushurl");
    });

    it("puts the gh wrapper dir first on PATH, only when a credential mode is set", () => {
      const withMode = buildLaunchPlan(baseSession({ githubAuthMode: "manual" })).env;
      expect(withMode.PATH?.split(path.delimiter)[0]).toMatch(/hooks[\\/]bin$/);
      expect(buildLaunchPlan(baseSession()).env.PATH?.split(path.delimiter)[0]).not.toMatch(
        /hooks[\\/]bin$/,
      );
      expect(buildLaunchPlan(baseSession()).env.GIT_CONFIG_COUNT).toBe("1");
    });

    // Issue #1117 — the recorder stand-in, on the same PATH mechanism.
    it("leaves PATH alone without the host-microphone env", () => {
      // A session of Mullion's own, with the microphone on, has it in PATH already.
      vi.stubEnv("PATH", "/usr/bin");
      expect(buildLaunchPlan(baseSession()).env.PATH).not.toContain("mic-bin");
    });

    it.skipIf(process.platform !== "linux")("puts the recorder dir first on PATH", () => {
      const env = buildLaunchPlan(baseSession({ env: { MULLION_HOST_MICROPHONE: "1" } })).env;
      expect(env.PATH?.split(path.delimiter)[0]).toMatch(/hooks\/mic-bin$/);
    });

    // #5009 — a login shell reads the user's profile after the env is set.
    describe.skipIf(process.platform === "win32")("behind a profile with another gh", () => {
      const shells = ["zsh", "bash"].flatMap((name) => {
        const dir = (process.env.PATH ?? "")
          .split(":")
          .find((d) => fs.existsSync(path.join(d, name)));
        return dir ? [path.join(dir, name)] : [];
      });
      let dir: string;
      let other: string;

      beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-plan-profile-"));
        other = path.join(dir, "other bin");
        fs.mkdirSync(other);
        fs.writeFileSync(path.join(other, "gh"), "#!/bin/sh\n", { mode: 0o755 });
        for (const file of [".zprofile", ".bash_profile"]) {
          fs.writeFileSync(path.join(dir, file), `export PATH="${other}:$PATH"\n`);
        }
      });
      afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(dir, { recursive: true, force: true });
      });

      it.each(shells)("%s still runs the wrapper, also in a zsh started inside", async (shell) => {
        vi.stubEnv("SHELL", shell);
        const env = (githubAuthMode?: "task") =>
          buildLaunchPlan(
            baseSession({
              githubAuthMode,
              taskId: 1,
              sessionsDir: dir,
              env: { HOME: dir, ZDOTDIR: dir },
            }),
          ).env;
        const run = async (script: string, runEnv: NodeJS.ProcessEnv) =>
          (await promisify(execFile)(shell, ["-lc", script], { env: runEnv })).stdout;
        const nested = shells.filter((s) => s.endsWith("zsh"));
        const script = [
          "command -v gh",
          `PATH="${other}:$PATH" ${shell} -e -u -c 'command -v gh'`,
          ...nested.flatMap((zsh) => [`${zsh} -c 'command -v gh'`, `${zsh} -lc 'command -v gh'`]),
        ].join("; ");

        const task = env("task");
        const wrapper = task.PATH!.split(":")[0];
        const found = (await run(script, task)).trim().split("\n");
        expect(new Set(found)).toEqual(new Set([`${wrapper}/gh`]));

        const plain = (await run('printf %s "$PATH"', env())).split(":");
        expect(plain[0]).toBe(other);
        const kept = (await run('printf %s "$PATH"', task)).split(":");
        expect(kept[0]).toBe(wrapper);
        expect(kept.filter((d) => d !== wrapper)).toEqual(plain.filter((d) => d !== wrapper));
      });
    });

    it("never puts a token in the env, and a caller's env cannot take the helper slots", () => {
      // The session's token sits in the store; nothing in the plan may carry it.
      setSessionGithubAuth("42", { mode: "manual", token: "ghs_SENTINEL_never_in_env" });
      const plan = buildLaunchPlan(
        baseSession({ githubAuthMode: "manual", env: { GIT_CONFIG_VALUE_1: "evil" } }),
      );
      expect(entries(plan.env)[1][1]).not.toBe("evil");
      expect(JSON.stringify(plan)).not.toContain("ghs_SENTINEL_never_in_env");
      clearSessionGithubAuthForTests();
    });
  });

  it("manual sessions have full burst capacity (CPUWeight=100 and no CPUQuota)", () => {
    const plan = buildLaunchPlan(baseSession({ taskId: undefined }));
    expect(plan.constraints?.cpuWeight).toBe(100);
    expect(plan.constraints?.ioWeight).toBe(100);
    expect(plan.constraints?.cpuQuotaPercent).toBeUndefined();
  });

  it("puts task and child sessions in the background pool", () => {
    expect(buildLaunchPlan(baseSession({ taskId: 123 })).pool).toBe("background");
    expect(buildLaunchPlan(baseSession({ background: true })).pool).toBe("background");
    expect(buildLaunchPlan(baseSession({ taskId: undefined })).pool).toBeUndefined();
  });

  it("Task Master sessions have lower CPUWeight (25) and dynamic CPUQuota ceiling", () => {
    const plan = buildLaunchPlan(baseSession({ taskId: 123 }));
    expect(plan.constraints?.cpuWeight).toBe(25);
    expect(plan.constraints?.ioWeight).toBe(25);
    // The slice limits it; its own quota is only for a launch without one.
    expect(plan.constraints?.cpuQuotaPercent).toBeUndefined();
    expect(plan.unpooledCpuQuotaPercent).toBe(computeTaskMasterCpuQuota(getAvailableHostCores()));
  });

  it("applies the manual CPU quota override to manual sessions when configured", () => {
    setHostCpuQuota("350%");
    try {
      const plan = buildLaunchPlan(baseSession({ taskId: undefined }));
      expect(plan.constraints?.cpuQuotaPercent).toBe(350);
    } finally {
      setHostCpuQuota(undefined);
    }
  });

  it("ignores invalid manual CPU quota formats", () => {
    for (const invalid of ["0%", "00%", "350", "400cores", "invalid", "%", " 350% "]) {
      setHostCpuQuota(invalid);
      try {
        const plan = buildLaunchPlan(baseSession({ taskId: undefined }));
        expect(plan.constraints?.cpuQuotaPercent).toBeUndefined();
      } finally {
        setHostCpuQuota(undefined);
      }
    }
  });

  // The P0 this fixes: env.ts loads .env itself (dotenv: false) and never
  // writes it into process.env, so a quota set in .env — where .env.example
  // tells operators to put it — never reached the plan when the plan read
  // process.env directly. The value must come from the config, threaded in by
  // the caller, so the environment must NOT be a source.
  it("does not read the CPU quota from the process environment", () => {
    const prior = process.env.MULLION_SESSION_CPU_QUOTA;
    process.env.MULLION_SESSION_CPU_QUOTA = "350%";
    try {
      const plan = buildLaunchPlan(baseSession({ taskId: undefined }));
      expect(plan.constraints?.cpuQuotaPercent).toBeUndefined();
    } finally {
      if (prior === undefined) {
        delete process.env.MULLION_SESSION_CPU_QUOTA;
      } else {
        process.env.MULLION_SESSION_CPU_QUOTA = prior;
      }
    }
  });

  it("gives a background session the worker limits, or a lower manual quota", () => {
    const worker = computeTaskMasterCpuQuota(getAvailableHostCores());
    const limits = (manual: string | undefined, taskId?: number) => {
      setHostCpuQuota(manual);
      try {
        const session = baseSession({ taskId, background: taskId === undefined });
        const plan = buildLaunchPlan(session);
        const { cpuWeight, ioWeight, cpuQuotaPercent } = plan.constraints!;
        return [cpuWeight, ioWeight, cpuQuotaPercent, plan.unpooledCpuQuotaPercent];
      } finally {
        setHostCpuQuota(undefined);
      }
    };

    // [weights, quota in the slice, quota without it]
    expect(limits(undefined)).toEqual([25, 25, undefined, worker]);
    expect(limits("100%")).toEqual([25, 25, 100, 100]);
    expect(limits("100000%")).toEqual([25, 25, undefined, worker]);
    // A Task Master session keeps ignoring the manual quota.
    expect(limits("100%", 42)).toEqual([25, 25, undefined, worker]);
  });

  it("leaves memoryHigh unset by default and applies it to session scopes when configured", () => {
    expect(
      buildLaunchPlan(baseSession({ taskId: undefined })).constraints?.memoryHigh,
    ).toBeUndefined();
    expect(buildLaunchPlan(baseSession({ taskId: 42 })).constraints?.memoryHigh).toBeUndefined();

    setHostMemoryHigh("4G");
    try {
      expect(buildLaunchPlan(baseSession({ taskId: undefined })).constraints?.memoryHigh).toBe(
        "4G",
      );
      expect(buildLaunchPlan(baseSession({ taskId: 42 })).constraints?.memoryHigh).toBe("4G");
    } finally {
      setHostMemoryHigh(undefined);
    }
  });

  it("ignores invalid MemoryHigh formats and does not read from process.env", () => {
    for (const invalid of ["0", "0G", "4", "4GB", "invalid", " 4G ", "-4G"]) {
      setHostMemoryHigh(invalid);
      try {
        expect(buildLaunchPlan(baseSession()).constraints?.memoryHigh).toBeUndefined();
      } finally {
        setHostMemoryHigh(undefined);
      }
    }
    const prior = process.env.MULLION_SESSION_MEMORY_HIGH;
    process.env.MULLION_SESSION_MEMORY_HIGH = "4G";
    try {
      expect(buildLaunchPlan(baseSession()).constraints?.memoryHigh).toBeUndefined();
    } finally {
      if (prior === undefined) {
        delete process.env.MULLION_SESSION_MEMORY_HIGH;
      } else {
        process.env.MULLION_SESSION_MEMORY_HIGH = prior;
      }
    }
  });

  it("computes session oom_score_adj as server + 200 capped at 1000", () => {
    expect(computeSessionOomScoreAdj(0)).toBe(200);
    expect(computeSessionOomScoreAdj(200)).toBe(400);
    expect(computeSessionOomScoreAdj(900)).toBe(1000);
    expect(computeSessionOomScoreAdj(1000)).toBeNull();
    expect(computeSessionOomScoreAdj(-500)).toBe(-300);
    expect(computeSessionOomScoreAdj(null)).toBeNull();
  });

  it("wraps dtach master script with a no-op-safe /proc/self/oom_score_adj write", () => {
    expect(buildDtachWrapperScript(null)).not.toContain("oom_score_adj");
    const script = buildDtachWrapperScript(400);
    expect(script).toContain(
      "if [ -w /proc/self/oom_score_adj ]; then echo 400 > /proc/self/oom_score_adj 2>/dev/null || true; fi;",
    );
    expect(script).toContain('exec "$@"');
  });

  it("parses /proc/self/oom_score_adj and falls back to null on non-Linux or errors", () => {
    expect(readServerOomScoreAdj(() => "250\n", "linux")).toBe(250);
    expect(readServerOomScoreAdj(() => "-500\n", "linux")).toBe(-500);
    expect(readServerOomScoreAdj(() => "invalid\n", "linux")).toBeNull();
    expect(
      readServerOomScoreAdj(() => {
        throw new Error("ENOENT");
      }, "linux"),
    ).toBeNull();
    expect(readServerOomScoreAdj(() => "250\n", "darwin")).toBeNull();
  });

  it.skipIf(process.platform !== "linux")(
    "wires the raised oom_score_adj into the dtach wrapper script in buildLaunchPlan().argv",
    () => {
      const expected = computeSessionOomScoreAdj(readServerOomScoreAdj());
      const plan = buildLaunchPlan(baseSession());
      expect(plan.argv.slice(0, 6)).toEqual([
        "dtach",
        "-n",
        "/tmp/sessions/42.sock",
        "/bin/sh",
        "-c",
        expect.any(String),
      ]);
      const script = plan.argv[5];
      if (expected === null) {
        expect(script).not.toContain("oom_score_adj");
      } else {
        expect(script).toContain(`echo ${expected} > /proc/self/oom_score_adj`);
      }
    },
  );
});

describe("buildLaunchPlan — shell integration (real applyShellIntegrationEnv, zsh branch)", () => {
  it("sets ZDOTDIR to a shim dir under sessionsDir and captures the prior value as MULLION_USER_ZDOTDIR", () => {
    const sessionsDir = mkTmpDir("launch-plan-zsh-");
    process.env.SHELL = "/bin/zsh";
    process.env.HOME = "/home/real-user";
    delete process.env.ZDOTDIR;

    const plan = buildLaunchPlan(baseSession({ sessionsDir }));

    expect(plan.env.MULLION_USER_ZDOTDIR).toBe("/home/real-user");
    expect(plan.env.ZDOTDIR).toBe(path.join(sessionsDir, "shell-integration", "zsh"));
  });

  it("bash: injects the OSC 7 PROMPT_COMMAND snippet instead of touching ZDOTDIR", () => {
    process.env.SHELL = "/bin/bash";
    delete process.env.PROMPT_COMMAND;
    // The real host shell running this test suite may itself have ZDOTDIR
    // set (e.g. a zsh dev shell) — buildSessionEnv() deliberately doesn't
    // strip it (see session-env.ts's own doc comment), so scrub that
    // pre-existing leak here too, or this assertion would be testing the
    // dev host's shell rather than applyShellIntegrationEnv's bash branch.
    delete process.env.ZDOTDIR;

    const plan = buildLaunchPlan(baseSession());

    expect(plan.env.ZDOTDIR).toBeUndefined();
    expect(plan.env.PROMPT_COMMAND).toEqual(expect.stringContaining("\\033]7;"));
  });
});

describe("buildLaunchPlan — session TMPDIR isolation", () => {
  it("injects TMPDIR, TEMP, and TMP pointing to <sessionsDir>/<id>.tmp and creates the dir", () => {
    const sessionsDir = mkTmpDir("launch-plan-tmp-");
    const plan = buildLaunchPlan(baseSession({ id: "99", sessionsDir }));
    const expectedTmp = path.join(sessionsDir, "99.tmp");

    expect(plan.env.TMPDIR).toBe(expectedTmp);
    expect(plan.env.TEMP).toBe(expectedTmp);
    expect(plan.env.TMP).toBe(expectedTmp);
    expect(fs.existsSync(expectedTmp)).toBe(true);
  });

  it("preserves caller-supplied TMPDIR when provided in session.env", () => {
    const sessionsDir = mkTmpDir("launch-plan-tmp-custom-");
    const customTmp = "/custom/tmp/dir";
    const plan = buildLaunchPlan(
      baseSession({
        id: "100",
        sessionsDir,
        env: { TMPDIR: customTmp },
      }),
    );

    expect(plan.env.TMPDIR).toBe(customTmp);
    expect(plan.env.TEMP).toBe(customTmp);
    expect(plan.env.TMP).toBe(customTmp);
    expect(fs.existsSync(path.join(sessionsDir, "100.tmp"))).toBe(false);
  });

  it("preserves caller-supplied TEMP or TMP and mirrors across all three", () => {
    const sessionsDir = mkTmpDir("launch-plan-tmp-temp-");
    const customTmp = "/custom/temp/dir";
    const plan = buildLaunchPlan(
      baseSession({
        id: "101",
        sessionsDir,
        env: { TEMP: customTmp },
      }),
    );

    expect(plan.env.TMPDIR).toBe(customTmp);
    expect(plan.env.TEMP).toBe(customTmp);
    expect(plan.env.TMP).toBe(customTmp);
    expect(fs.existsSync(path.join(sessionsDir, "101.tmp"))).toBe(false);
  });

  it("logs warning if creating session tmp dir fails", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Point sessionsDir to a path where creating a directory will fail (e.g. an existing regular file)
    const filePath = path.join(mkTmpDir("launch-plan-blocked-"), "blocked");
    fs.writeFileSync(filePath, "file");

    buildLaunchPlan(
      baseSession({
        id: "102",
        sessionsDir: filePath,
      }),
    );

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("failed to create session tmp dir for session 102"),
      expect.any(Error),
    );
    warnSpy.mockRestore();
  });
});

describe("buildLaunchPlan — a background session's test workers (#4346)", () => {
  it("launches with the manager's number and writes it to the workers file", () => {
    const sessionsDir = mkTmpDir("launch-plan-workers-");
    delete process.env.VITEST_MAX_WORKERS;

    const plan = buildLaunchPlan(baseSession({ sessionsDir, background: true, workers: 3 }));

    expect(plan.env.VITEST_MAX_WORKERS).toBe("3");
    expect(plan.env.MULLION_WORKERS_SET).toBe("3");
    expect(fs.readFileSync(path.join(sessionsDir, "42.workers"), "utf8")).toBe("3");
    expect(plan.env.BASH_ENV).toBeDefined();
  });

  it("leaves an interactive session as before, whatever the manager says", () => {
    const sessionsDir = mkTmpDir("launch-plan-workers-interactive-");
    delete process.env.BASH_ENV;

    const plan = buildLaunchPlan(baseSession({ sessionsDir, workers: 3 }));

    expect(plan.env.BASH_ENV).toBeUndefined();
    expect(plan.env.MULLION_WORKERS_FILE).toBeUndefined();
    expect(fs.existsSync(path.join(sessionsDir, "42.workers"))).toBe(false);
  });
});
