import { describe, it, expect, vi, afterEach } from "vitest";
import type * as ChildProcess from "node:child_process";
import type * as UserShellEnv from "../../src/services/user-shell-env.js";

// `runLoginShell` is what every agent probe goes through. The deadline and kill
// machinery belongs to shell-spawn.test.ts.

const spawnMock = vi.fn();
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, spawn: (...args: unknown[]) => spawnMock(...args) };
});

let shellResult: () => string | null = () => "/bin/bash";
vi.mock("../../src/services/session-shell.js", () => ({
  sessionShellOrNull: () => shellResult(),
}));

let userPath: string | null = null;
vi.mock("../../src/services/user-shell-env.js", async (importOriginal) => {
  const actual = await importOriginal<typeof UserShellEnv>();
  return { ...actual, getUserShellPath: () => userPath };
});

import { runLoginShell, runLoginShellDetailed } from "../../src/services/login-shell.js";

// Not pinned across tests (#2439): the env cases set PATH themselves.
const savedPath = process.env.PATH;

afterEach(() => {
  // `process.env.PATH = undefined` would store the string "undefined".
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  userPath = null;
  shellResult = () => "/bin/bash";
  spawnMock.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The next spawn returns a child the test drives by hand. */
function fakeSpawn() {
  const handlers: Record<string, (arg?: unknown) => void> = {};
  const data: Array<(chunk: Buffer) => void> = [];
  spawnMock.mockImplementation(() => ({
    stdout: {
      on: (_event: string, fn: (chunk: Buffer) => void) => data.push(fn),
      off: vi.fn(),
    },
    on: (event: string, fn: (arg?: unknown) => void) => {
      handlers[event] = fn;
    },
    kill: vi.fn(),
    exitCode: 0,
    signalCode: null,
  }));
  return {
    print: (text: string) => data.forEach((fn) => fn(Buffer.from(text))),
    close: () => handlers.close?.(),
    fail: () => handlers.error?.(new Error("spawn ENOENT")),
  };
}

type Fake = ReturnType<typeof fakeSpawn>;

describe("runLoginShell", () => {
  it.each([
    ["output", (c: Fake) => (c.print("hello\n"), c.close()), "hello", null],
    ["no output", (c: Fake) => c.close(), null, null],
    ["a shell that cannot be launched", (c: Fake) => c.fail(), null, "error"],
    ["a hung shell", () => vi.advanceTimersByTime(5_000), null, "timeout"],
  ])("reports %s", async (_name, drive, stdout, failure) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    const child = fakeSpawn();
    const detailed = runLoginShellDetailed("command -v claude");
    drive(child);
    await expect(detailed).resolves.toEqual({ stdout, failure });
  });

  it("resolves the bare stdout for callers that need no failure", async () => {
    const child = fakeSpawn();
    const result = runLoginShell("echo hello");
    child.print("hello\n");
    child.close();
    expect(await result).toBe("hello");
  });

  // Issue #1728 — a host with no session shell (Windows without Git Bash).
  it.each([
    ["no session shell", () => null, null],
    [
      "a shell that cannot be resolved",
      () => {
        throw new Error("EACCES");
      },
      "error",
    ],
  ])("spawns nothing and never rejects with %s", async (_name, resolveShell, failure) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    shellResult = resolveShell;
    await expect(runLoginShellDetailed("command -v claude")).resolves.toEqual({
      stdout: null,
      failure,
    });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual(
      failure
        ? [
            [
              expect.stringContaining("could not resolve the session shell"),
              expect.objectContaining({ message: "EACCES" }),
            ],
          ]
        : [],
    );
  });

  // The interactive-rc PATH only reaches the probes through this env: swap it
  // for `process.env` and detection silently misses what only ~/.zshrc adds.
  it.each([
    ["/home/u/.minimax-code/bin:/usr/bin", "/home/u/.minimax-code/bin:/usr/bin:/bin"],
    [null, "/usr/bin:/bin"],
  ])("hands the probe the interactive PATH %j merged in front", async (resolved, expected) => {
    process.env.PATH = "/usr/bin:/bin";
    userPath = resolved;
    const child = fakeSpawn();
    const result = runLoginShell("command -v mcode");
    child.close();
    await result;
    expect((spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env.PATH).toBe(expected);
  });
});
