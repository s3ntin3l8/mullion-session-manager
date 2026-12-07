import { describe, it, expect, vi, afterEach } from "vitest";
import type * as ChildProcess from "node:child_process";
import { baseSession } from "./launch-plan-fixture.js";

/**
 * Windows sessions run in Git for Windows' `bash.exe -lc`, whose /etc/profile
 * drops the inherited Windows PATH unless MSYS2_PATH_TYPE=inherit. The plan's
 * env (sessions) and the login-shell probe's env (agent detection) both come
 * from buildSessionEnv(), so both must carry it — and the command string must
 * stay opaque (no quoting changes to it).
 */

const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";

vi.mock("../../src/services/session-shell.js", () => ({
  sessionShell: () => GIT_BASH,
  sessionShellOrNull: () => GIT_BASH,
}));
vi.mock("../../src/services/agent-guide.js", () => ({ writeSessionAgentGuide: vi.fn() }));
vi.mock("../../src/services/project-briefing.js", () => ({ writeSessionBriefing: vi.fn() }));
vi.mock("../../src/services/workflow-conventions.js", () => ({
  writeSessionWorkflowConventions: vi.fn(),
}));
vi.mock("../../src/services/hook-adapters/index.js", () => ({
  applyHookAdapters: (command: string) => ({
    command,
    envAdditions: {},
    matched: false,
    emits: [],
  }),
  getAdapterInitialPromptArgs: () => null,
  resolveForwarderPath: () => "/fake/forwarder.mjs",
}));

const spawnMock = vi.fn();
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, spawn: (...args: unknown[]) => spawnMock(...args) };
});

const { buildLaunchPlan } = await import("../../src/services/launch-plan.js");
const { runLoginShell } = await import("../../src/services/login-shell.js");

const WIN_PATH = "C:\\Windows\\System32;C:\\Users\\x\\.local\\bin;C:\\Program Files (x86)\\Foo";
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const savedPath = process.env.PATH;
const savedWinPath = process.env.Path;

/** A real Windows process spells the variable `Path`, never `PATH`. */
function setWindowsPath(): void {
  delete process.env.PATH;
  process.env.Path = WIN_PATH;
}

function setPlatform(value: string): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedWinPath === undefined) delete process.env.Path;
  else process.env.Path = savedWinPath;
  spawnMock.mockReset();
});

describe("Windows session PATH", () => {
  it("the launch plan inherits the Windows PATH and keeps the command intact", () => {
    setPlatform("win32");
    setWindowsPath();
    const plan = buildLaunchPlan(
      baseSession({
        command: "claude",
        githubAuthMode: "manual",
        socketPath: String.raw`\\.\pipe\mullion-session-42`,
      }),
    );
    expect(plan.env.MSYS2_PATH_TYPE).toBe("inherit");
    // The PATH is passed through verbatim (spaces, parentheses), never rewritten.
    // Exactly one PATH variable, and it carries the Windows PATH.
    expect(Object.keys(plan.env).filter((k) => k.toUpperCase() === "PATH")).toEqual(["PATH"]);
    expect(plan.env.PATH).toContain(WIN_PATH);
    expect(plan.argv.slice(3, 5)).toEqual([GIT_BASH, "-lc"]);
    expect(plan.argv[5]).toBe("claude");
    expect(plan.argv).toHaveLength(6);
  });

  it("agent detection runs in the same environment", async () => {
    setPlatform("win32");
    setWindowsPath();
    const handlers: Record<string, () => void> = {};
    spawnMock.mockImplementation(() => ({
      stdout: { on: vi.fn(), off: vi.fn() },
      on: (event: string, fn: () => void) => {
        handlers[event] = fn;
      },
      kill: vi.fn(),
      exitCode: 0,
      signalCode: null,
    }));
    const promise = runLoginShell("command -v claude");
    handlers.close?.();
    await promise;
    const [shell, args, opts] = spawnMock.mock.calls[0] as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ];
    expect(shell).toBe(GIT_BASH);
    expect(args).toEqual(["-lc", "command -v claude"]);
    expect(opts.env.MSYS2_PATH_TYPE).toBe("inherit");
    expect(opts.env.PATH).toContain(WIN_PATH);
    expect(opts.env).not.toHaveProperty("Path");
  });

  it("a caller's `Path` env cannot re-create a second PATH variable", () => {
    setPlatform("win32");
    setWindowsPath();
    const plan = buildLaunchPlan(
      baseSession({ command: "claude", githubAuthMode: "manual", env: { Path: "C:\\extra" } }),
    );
    expect(Object.keys(plan.env).filter((k) => k.toUpperCase() === "PATH")).toEqual(["PATH"]);
    expect(plan.env.PATH).toContain(WIN_PATH);
  });
});
