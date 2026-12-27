import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import type * as FetchOrphans from "../../src/services/git-fetch-orphans.js";
import {
  GIT_NO_AUTO_GC,
  GIT_STRICT_HISTORY,
  GIT_STRICT_HISTORY_ENV,
  gitEnv,
  gitReadOnlyEnv,
} from "../../src/services/git-env.js";

// Issue #3692 — the characterization test for the git-invocation contract.
//
// Every module below used to spawn git through its own private helper. This
// file pins, through each module's PUBLIC entry point, what that helper did
// at the spawn boundary: the exact argv and spawn options (stdio, env,
// native `timeout`, `detached`), the timeout budget and the kill policy, and
// what a spawn error, a timeout or an oversize output turns into at the
// caller. It was written against the per-file helpers, and passes against the
// one contract (src/services/git-run.ts) they now share with exactly two
// assertions changed, both deliberate and stated in the PR (#3692):
//
// - runGitCommand now detaches its output listeners once it has an answer,
//   like every other helper already did (not visible to a caller);
// - git-status's spawn-error bookkeeping is asserted with a realistic child
//   ('error' alone). The old handler had no settled-guard, so an 'error'
//   arriving AFTER 'close' or a timeout overwrote the recorded failure with
//   "failed"; now whichever event settles the call decides it.
//
// What a SUCCESSFUL run returns is the job of each module's own real-git
// suite, which spawns an actual git binary; a fake child cannot do that, but
// it can ignore SIGTERM on demand, so those halves live here.

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = { end: vi.fn(), on: vi.fn().mockReturnThis() };
  exitCode: number | null = null;
  signalCode: string | null = null;
  pid: number | undefined = undefined;
  killSpy = vi.fn();
  // Never exits on its own: models a process that ignores every signal, so the
  // escalation can be asserted deterministically.
  kill(signal?: string) {
    this.killSpy(signal);
  }
}

interface SpawnCall {
  command: string;
  argv: string[];
  options: Record<string, unknown>;
  child: FakeChild;
}

let calls: SpawnCall[] = [];
let autoFailFollowUps = true;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((command: string, argv: string[], options: Record<string, unknown>) => {
      const child = new FakeChild();
      calls.push({ command, argv, options, child });
      // Every spawn after the first fails at once, so an entry point that
      // goes on to a second git call finishes instead of hanging.
      if (autoFailFollowUps && calls.length > 1) queueMicrotask(() => child.emit("close", 1));
      return child;
    }),
  };
});

// A fetch registers an orphan-cleanup window (real git, real processes) before it
// spawns; this suite's fake children cannot have one. git-fetch-orphans.test.ts
// covers the window itself.
vi.mock("../../src/services/git-fetch-orphans.js", async (importOriginal) => ({
  ...(await importOriginal<typeof FetchOrphans>()),
  openFetchWindow: async () => null,
}));

const { getCommitLog } = await import("../../src/services/git-log.js");
const { listWorktrees } = await import("../../src/services/git-refs.js");
const { deleteBranch } = await import("../../src/services/git-branch-delete.js");
const { pruneWorktreeMetadata } = await import("../../src/services/git-worktree.js");
const { checkoutBranch } = await import("../../src/services/git-branch-ops.js");
const { runGitPull } = await import("../../src/services/git-pull.js");
const { getDiffStats, clearGitDiffStatsCacheForTests } =
  await import("../../src/services/git-diff.js");
const { getGitStatus, getGitStatusFailure, clearGitStatusCacheForTests } =
  await import("../../src/services/git-status.js");
const { runGitFetch } = await import("../../src/services/git-fetch.js");
const { runGitInit } = await import("../../src/services/git-init.js");
const { runGitCommand, runGit, GIT_LOCK_RETRY_DELAYS_MS } =
  await import("../../src/services/git-run.js");
const { inspectGitClone } = await import("../../src/services/git-doctor.js");

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-run-contract-"));
  fs.mkdirSync(path.join(dir, ".git"));
  calls = [];
  autoFailFollowUps = true;
  clearGitStatusCacheForTests();
  clearGitDiffStatsCacheForTests();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const STDOUT_ONLY = ["ignore", "pipe", "ignore"];
const STDOUT_STDERR = ["ignore", "pipe", "pipe"];

/** How a call that outruns its budget is stopped. */
type KillPolicy =
  // resolves at the deadline, SIGTERMs, SIGKILLs 2 s later if still alive
  | "settle-then-escalate"
  // SIGTERMs at the deadline, keeps waiting for 'close', SIGKILLs 2 s later
  | "await-close-escalate"
  // node's own `timeout` spawn option: no timer of ours at all
  | "native"
  // SIGKILLs at once (the whole process group when there is a pid), resolves
  | "settle-sigkill";

interface Case {
  name: string;
  run: () => Promise<unknown>;
  argv: () => string[];
  options: () => Record<string, unknown>;
  timeoutMs: number;
  policy: KillPolicy;
  /** What the entry point returns when the first git call times out. */
  onTimeout?: unknown;
  /** What the entry point returns when the first git call cannot start. */
  onSpawnError: unknown;
}

const SPAWN_ERROR = new Error("spawn git ENOENT");

const cases: Case[] = [
  {
    name: "git-log (getCommitLog)",
    run: () => getCommitLog(dir),
    argv: () => ["-C", dir, "-c", "log.showSignature=false", "rev-parse", "--show-prefix"],
    options: () => ({ stdio: STDOUT_ONLY, env: gitEnv() }),
    timeoutMs: 10_000,
    policy: "settle-then-escalate",
    onTimeout: null,
    onSpawnError: null,
  },
  {
    name: "git-refs (listWorktrees)",
    run: () => listWorktrees(dir),
    argv: () => ["-C", dir, "worktree", "list", "--porcelain"],
    options: () => ({ stdio: STDOUT_ONLY, env: gitEnv() }),
    timeoutMs: 10_000,
    policy: "settle-then-escalate",
    onTimeout: null,
    onSpawnError: null,
  },
  {
    name: "git-branch-delete (deleteBranch)",
    run: () => deleteBranch(dir, "feature"),
    argv: () => [
      "-C",
      dir,
      "for-each-ref",
      "--format=%(HEAD)%09%(refname:short)",
      "refs/heads/feature",
    ],
    options: () => ({ stdio: STDOUT_STDERR, env: gitEnv() }),
    timeoutMs: 10_000,
    policy: "settle-then-escalate",
    onTimeout: { deleted: false, reason: "delete-failed" },
    onSpawnError: { deleted: false, reason: "delete-failed", detail: String(SPAWN_ERROR) },
  },
  {
    name: "git-worktree (pruneWorktreeMetadata)",
    run: () => pruneWorktreeMetadata(dir),
    argv: () => ["-C", dir, "worktree", "prune"],
    options: () => ({ stdio: STDOUT_STDERR, env: gitEnv() }),
    timeoutMs: 15_000,
    policy: "settle-then-escalate",
    onTimeout: { pruned: false },
    onSpawnError: { pruned: false },
  },
  {
    name: "git-branch-ops (checkoutBranch)",
    run: () => checkoutBranch(dir, "feature"),
    argv: () => ["-C", dir, "status", "--porcelain=v2", "--branch"],
    options: () => ({ stdio: STDOUT_STDERR, env: gitEnv() }),
    timeoutMs: 10_000,
    policy: "settle-then-escalate",
    onTimeout: { ok: false, reason: "failed", detail: "Failed to inspect git status" },
    onSpawnError: { ok: false, reason: "failed", detail: String(SPAWN_ERROR) },
  },
  {
    name: "git-pull (runGitPull's read-only pre-flight)",
    run: () => runGitPull(dir),
    argv: () => ["-C", dir, "status", "--porcelain=v2", "--branch", "-z"],
    options: () => ({ stdio: STDOUT_STDERR, env: gitReadOnlyEnv() }),
    timeoutMs: 5_000,
    policy: "settle-then-escalate",
    onTimeout: { pulled: false, reason: "pull-failed", detail: "Failed to inspect git status" },
    onSpawnError: { pulled: false, reason: "pull-failed", detail: String(SPAWN_ERROR) },
  },
  {
    name: "git-diff (getDiffStats, cached poll)",
    run: () => getDiffStats(dir),
    argv: () => ["-C", dir, "diff", "HEAD", "--numstat"],
    options: () => ({ stdio: STDOUT_ONLY, env: { ...gitEnv(), ...GIT_STRICT_HISTORY_ENV } }),
    timeoutMs: 5_000,
    policy: "settle-then-escalate",
    onTimeout: null,
    onSpawnError: null,
  },
  {
    name: "git-diff (getDiffStats, fresh: strict history)",
    run: () => getDiffStats(dir, "origin/main", { fresh: true }),
    argv: () => [...GIT_STRICT_HISTORY, "-C", dir, "diff", "origin/main...HEAD", "--numstat"],
    options: () => ({ stdio: STDOUT_ONLY, env: { ...gitEnv(), ...GIT_STRICT_HISTORY_ENV } }),
    timeoutMs: 5_000,
    policy: "settle-then-escalate",
    onTimeout: null,
    onSpawnError: null,
  },
  {
    name: "git-status (getGitStatus)",
    run: () => getGitStatus(dir, { forceFresh: true }),
    argv: () => [
      "-C",
      dir,
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain=v2",
      "--branch",
      "-uall",
    ],
    options: () => ({ stdio: STDOUT_STDERR, env: gitReadOnlyEnv() }),
    timeoutMs: 5_000,
    policy: "settle-then-escalate",
    onTimeout: null,
    onSpawnError: null,
  },
  {
    name: "git-fetch (runGitFetch, no token)",
    run: () => runGitFetch(dir),
    argv: () => ["-C", dir, "fetch", "--quiet", "--prune"],
    // A fetch is detached (its own group) and has no native `timeout`: a timeout
    // stops the whole group and waits for the exit (issue #4061).
    options: () => ({ env: gitEnv(), stdio: "ignore", detached: true }),
    timeoutMs: 300_000,
    policy: "await-close-escalate",
    onSpawnError: { success: false, error: SPAWN_ERROR.message },
  },
  {
    name: "git-init (runGitInit)",
    run: () => runGitInit(dir),
    argv: () => ["-C", dir, "init", "--quiet"],
    options: () => ({ env: gitEnv(), stdio: "ignore", timeout: 10_000 }),
    timeoutMs: 10_000,
    policy: "native",
    onSpawnError: { success: false, error: SPAWN_ERROR.message },
  },
  {
    name: "git-run (runGitCommand, with a credential header)",
    run: () => runGitCommand(dir, ["fetch", "--prune"], "AUTH: x", "tok", "enc", 7_000),
    argv: () => ["-C", dir, "-c", "http.extraHeader=AUTH: x", "fetch", "--prune"],
    options: () => ({ stdio: STDOUT_STDERR, env: gitEnv(), detached: true }),
    timeoutMs: 7_000,
    policy: "settle-sigkill",
    onTimeout: { ok: false, detail: "git fetch timed out", timedOut: true },
    onSpawnError: { ok: false, detail: `git fetch failed to start: ${SPAWN_ERROR.message}` },
  },
  {
    name: "git-doctor (inspectGitClone)",
    run: () => inspectGitClone(dir),
    argv: () => ["-C", dir, "rev-parse", "--git-common-dir"],
    options: () => ({ stdio: STDOUT_STDERR, env: gitEnv() }),
    timeoutMs: 30_000,
    policy: "await-close-escalate",
    onSpawnError: {
      gitDir: null,
      zeroByteObjects: [],
      otherZeroByteFiles: [],
      fsckErrors: [],
      healthy: false,
      timedOut: false,
    },
  },
];

/** Resolves to `{ value }` once `promise` settles, or "pending" if it has not. */
async function peek(promise: Promise<unknown>): Promise<{ value: unknown } | "pending"> {
  let state: { value: unknown } | "pending" = "pending";
  void promise.then((value) => {
    state = { value };
  });
  await vi.advanceTimersByTimeAsync(0);
  return state;
}

describe.each(cases)("$name", (c) => {
  it("spawns git with the same argv and spawn options", async () => {
    const result = c.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.length).toBeGreaterThan(0);
    const [first] = calls;
    expect(first.command).toBe("git");
    expect(first.argv).toEqual([...GIT_NO_AUTO_GC, ...c.argv()]);
    expect(first.options).toStrictEqual(c.options());
    first.child.emit("error", SPAWN_ERROR);
    await result;
  });

  it("maps a spawn error the same way", async () => {
    const result = c.run();
    await vi.advanceTimersByTimeAsync(0);
    calls[0].child.emit("error", SPAWN_ERROR);
    expect(await result).toEqual(c.onSpawnError);
  });

  it("stops a call that outruns its budget the same way", async () => {
    const result = c.run();
    await vi.advanceTimersByTimeAsync(0);
    const { child } = calls[0];

    await vi.advanceTimersByTimeAsync(c.timeoutMs - 1);
    expect(child.killSpy).not.toHaveBeenCalled();
    expect(await peek(result)).toBe("pending");

    await vi.advanceTimersByTimeAsync(1);
    switch (c.policy) {
      case "settle-then-escalate": {
        expect(child.killSpy.mock.calls).toEqual([[undefined]]);
        expect(await peek(result)).toEqual({ value: c.onTimeout });
        await vi.advanceTimersByTimeAsync(2_000);
        expect(child.killSpy.mock.calls).toEqual([[undefined], ["SIGKILL"]]);
        break;
      }
      case "await-close-escalate": {
        expect(child.killSpy.mock.calls).toEqual([["SIGTERM"]]);
        expect(await peek(result)).toBe("pending");
        await vi.advanceTimersByTimeAsync(2_000);
        expect(child.killSpy.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
        child.emit("close", null);
        await result;
        break;
      }
      case "native": {
        // node's own timer does the killing; ours never fires.
        expect(child.killSpy).not.toHaveBeenCalled();
        expect(await peek(result)).toBe("pending");
        child.emit("close", null);
        expect(await result).toEqual({
          success: false,
          error: `git ${c.argv()[2]} exited with code null`,
        });
        break;
      }
      case "settle-sigkill": {
        expect(child.killSpy.mock.calls).toEqual([["SIGKILL"]]);
        expect(await peek(result)).toEqual({ value: c.onTimeout });
        break;
      }
    }
  });

  it("detaches its output listeners once it is done", async () => {
    const result = c.run();
    await vi.advanceTimersByTimeAsync(0);
    const { child } = calls[0];
    child.emit("error", SPAWN_ERROR);
    await result;
    // runGitCommand used to keep its listeners (the one helper without B9's
    // detach); it shares the contract's detach now, which no caller can see.
    expect(child.stdout.listenerCount("data")).toBe(0);
    expect(child.stderr.listenerCount("data")).toBe(0);
  });
});

describe("git-status's failure bookkeeping", () => {
  it("records a timeout and a spawn error the way it did", async () => {
    autoFailFollowUps = false;
    const timedOut = getGitStatus(dir, { forceFresh: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await timedOut).toBeNull();
    expect(getGitStatusFailure(dir)).toEqual({
      reason: "timeout",
      message: "git status timed out",
    });

    const failed = getGitStatus(dir, { forceFresh: true });
    await vi.advanceTimersByTimeAsync(0);
    calls[1].child.emit("error", SPAWN_ERROR);
    expect(await failed).toBeNull();
    expect(getGitStatusFailure(dir)).toEqual({
      reason: "failed",
      message: "git could not be started",
    });
  });

  it("records a non-zero exit from its stderr, and clears it on success", async () => {
    autoFailFollowUps = false;
    const bare = getGitStatus(dir, { forceFresh: true });
    await vi.advanceTimersByTimeAsync(0);
    calls[0].child.stderr.emit(
      "data",
      Buffer.from("fatal: this operation must be run in a work tree\n"),
    );
    calls[0].child.emit("close", 128);
    expect(await bare).toBeNull();
    expect(getGitStatusFailure(dir)?.reason).toBe("bare-repo");

    const ok = getGitStatus(dir, { forceFresh: true });
    await vi.advanceTimersByTimeAsync(0);
    calls[1].child.stdout.emit("data", Buffer.from("# branch.oid (initial)\n# branch.head main\n"));
    calls[1].child.emit("close", 0);
    expect(await ok).not.toBeNull();
    expect(getGitStatusFailure(dir)).toBeNull();
  });
});

describe("git-log's output cap", () => {
  it("kills the process and resolves null once stdout passes the cap", async () => {
    const result = getCommitLog(dir);
    await vi.advanceTimersByTimeAsync(0);
    const { child } = calls[0];
    // isRepo's probe is capped at 4096 bytes.
    child.stdout.emit("data", Buffer.alloc(4096, "a"));
    expect(child.killSpy).not.toHaveBeenCalled();
    child.stdout.emit("data", Buffer.from("b"));
    expect(child.killSpy.mock.calls).toEqual([[undefined]]);
    expect(await result).toBeNull();
    expect(child.stdout.listenerCount("data")).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(child.killSpy.mock.calls).toEqual([[undefined], ["SIGKILL"]]);
  });
});

describe("git-doctor's timeout", () => {
  it("adds a timed-out line to stderr, which its callers read as UNKNOWN", async () => {
    autoFailFollowUps = false;
    const result = inspectGitClone(dir, { fsckTimeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    calls[0].child.stdout.emit("data", Buffer.from(".git\n"));
    calls[0].child.emit("close", 0);
    await vi.advanceTimersByTimeAsync(0);
    const fsck = calls[1].child;
    expect(calls[1].argv).toContain("fsck");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fsck.killSpy.mock.calls).toEqual([["SIGTERM"]]);
    fsck.emit("close", null);
    await vi.advanceTimersByTimeAsync(0);
    // The storage numbers come after fsck: answer count-objects.
    expect(calls[2].argv).toContain("count-objects");
    calls[2].child.stdout.emit(
      "data",
      Buffer.from("packs: 0\nsize-pack: 0\ngarbage: 0\nsize-garbage: 0\n"),
    );
    calls[2].child.emit("close", 0);
    const health = await result;
    expect(health).toMatchObject({
      gitDir: path.join(dir, ".git"),
      timedOut: true,
      healthy: false,
    });
  });
});

describe("git-run (runGitCommand) without a pid", () => {
  it("redacts the token from a non-zero exit's stderr", async () => {
    const result = runGitCommand(dir, ["push"], null, "tok", "enc", 7_000);
    await vi.advanceTimersByTimeAsync(0);
    calls[0].child.stderr.emit("data", Buffer.from("remote: bad tok and enc\n"));
    calls[0].child.emit("close", 1);
    expect(await result).toEqual({ ok: false, detail: "remote: bad [redacted] and [redacted]" });
    expect(calls[0].argv).toEqual([...GIT_NO_AUTO_GC, "-C", dir, "push"]);
  });
});

describe("the contract's named options", () => {
  it("pipes stdin for input, and merges extraEnv over the env", async () => {
    const result = runGit({
      cwd: null,
      args: ["hash-object", "--stdin"],
      timeoutMs: 1_000,
      capture: "none",
      input: "x",
      extraEnv: { GIT_TEST_MARK: "1" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[0].argv).toEqual([...GIT_NO_AUTO_GC, "hash-object", "--stdin"]);
    expect(calls[0].options).toStrictEqual({
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...gitEnv(), GIT_TEST_MARK: "1" },
    });
    expect(calls[0].child.stdin.end).toHaveBeenCalledWith("x");
    calls[0].child.emit("close", 0);
    expect(await result).toMatchObject({ code: 0, timedOut: false, spawnError: null });
  });

  it("retries a lock failure after each pause, and stops on success", async () => {
    autoFailFollowUps = false;
    const result = runGit({
      cwd: dir,
      args: ["merge", "--ff-only"],
      timeoutMs: 10_000,
      lockRetryDelaysMs: GIT_LOCK_RETRY_DELAYS_MS,
    });
    const lockFails = async (n: number) => {
      await vi.advanceTimersByTimeAsync(0);
      calls[n].child.stderr.emit(
        "data",
        Buffer.from("fatal: Unable to create 'x/.git/index.lock'\n"),
      );
      calls[n].child.emit("close", 128);
    };
    await lockFails(0);
    await vi.advanceTimersByTimeAsync(GIT_LOCK_RETRY_DELAYS_MS[0] - 1);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await lockFails(1);
    await vi.advanceTimersByTimeAsync(GIT_LOCK_RETRY_DELAYS_MS[1]);
    calls[2].child.emit("close", 0);
    expect(await result).toMatchObject({ code: 0 });
    expect(calls).toHaveLength(3);
  });

  it("does not retry a failure that is not about a lock", async () => {
    const result = runGit({
      cwd: dir,
      args: ["merge"],
      timeoutMs: 10_000,
      lockRetryDelaysMs: GIT_LOCK_RETRY_DELAYS_MS,
    });
    await vi.advanceTimersByTimeAsync(0);
    calls[0].child.stderr.emit("data", Buffer.from("fatal: Not possible to fast-forward\n"));
    calls[0].child.emit("close", 128);
    expect(await result).toMatchObject({ code: 128 });
    expect(calls).toHaveLength(1);
  });

  it("SIGKILLs the whole process group on a kill-group timeout", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const result = runGit({
        cwd: dir,
        args: ["push"],
        timeoutMs: 1_000,
        onTimeout: "kill-group",
      });
      await vi.advanceTimersByTimeAsync(0);
      calls[0].child.pid = 4242;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL");
      expect(calls[0].child.killSpy).not.toHaveBeenCalled();
      expect(await result).toMatchObject({ code: null, timedOut: true });
    } finally {
      kill.mockRestore();
    }
  });
});

describe("runGit split characters (#4448)", () => {
  it("reassembles characters split between two chunks of either stream", async () => {
    const { runGit } = await import("../../src/services/git-run.js");
    const bytes = Buffer.from("─ 😀.txt");
    const running = runGit({ args: ["status"], cwd: os.tmpdir(), timeoutMs: 1000 });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const { child } = calls[0]!;
    for (const stream of [child.stdout, child.stderr]) {
      stream.emit("data", bytes.subarray(0, 1));
      stream.emit("data", bytes.subarray(1, 6));
      stream.emit("data", bytes.subarray(6));
    }
    child.emit("close", 0);
    await expect(running).resolves.toMatchObject({ stdout: "─ 😀.txt", stderr: "─ 😀.txt" });
  });
});
