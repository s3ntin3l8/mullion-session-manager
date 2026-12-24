import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import type * as ChildProcessModule from "node:child_process";
import type * as FsModule from "node:fs";
import type * as FsPromisesModule from "node:fs/promises";

// Issue #4329 — a `git worktree add` on a loaded host gets 120 s, a timeout is
// reported as one whatever git had printed, and clearing an orphan never blocks
// the process. The add (and Windows' taskkill) are faked; every other git call
// is real.
const fake = vi.hoisted(() => ({
  /** Takes over `git worktree add` and `taskkill` while set. */
  active: false,
  events: [] as string[],
  adds: [] as { child: EventEmitter; args: string[] }[],
  killers: [] as EventEmitter[],
  rmSync: [] as string[],
  rmFails: false,
}));

function fakeChild(pid: number) {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(child, {
    pid,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  });
  return child;
}

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>();
  return {
    ...real,
    spawn: (command: string, args: string[], opts: object) => {
      if (fake.active && command === "taskkill") {
        const killer = fakeChild(2);
        fake.events.push(`taskkill ${args.join(" ")} ${JSON.stringify(opts)}`);
        fake.killers.push(killer);
        return killer;
      }
      if (fake.active && command === "git" && args.includes("add") && args.includes("worktree")) {
        const child = fakeChild(424242);
        fake.adds.push({ child, args });
        return child;
      }
      if (command === "git" && args.includes("worktree")) {
        fake.events.push(`git ${args.slice(args.indexOf("worktree")).join(" ")}`);
      }
      return real.spawn(command, args, opts);
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof FsModule>();
  const rmSync = (...args: Parameters<typeof real.rmSync>) => {
    fake.rmSync.push(String(args[0]));
    real.rmSync(...args);
  };
  return { ...real, rmSync, default: { ...real, rmSync } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof FsPromisesModule>();
  const rm = async (...args: Parameters<typeof real.rm>) => {
    if (fake.rmFails) throw new Error("EBUSY: resource busy or locked");
    await real.rm(...args);
  };
  return { ...real, rm, default: { ...real, rm } };
});

const { checkoutBranchWorktree, clearOrphanedTaskWorktree, createWorktree, deriveWorktreePath } =
  await import("../../src/services/git-worktree.js");
const { gitEnv } = await import("../../src/services/git-env.js");
const { WORKTREE_ADD_TIMEOUT_MS } = await import("../../src/services/git-worktree-timeouts.js");

const realPlatform = process.platform;
const setPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value, configurable: true });

describe("a slow or impossible worktree add", () => {
  let repo: string;
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: repo, stdio: "pipe", env: gitEnv() }).toString();

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-timeout-"));
    git(["init", "-b", "main"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    git(["add", "-A"]);
    git(["commit", "-m", "initial", "--no-verify"]);
    Object.assign(fake, { active: false, events: [], adds: [], killers: [], rmFails: false });
    fake.rmSync = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setPlatform(realPlatform);
    fake.active = false;
    fs.rmSync(repo, { recursive: true, force: true });
  });

  /** Fakes the add and the clock; the real git calls around it still run. */
  function stallAdd() {
    fake.active = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The fake pid's process group must never reach the real kill.
    return vi.spyOn(process, "kill").mockImplementation(() => true);
  }
  async function spawnedAdd() {
    await vi.waitFor(() => expect(fake.adds).toHaveLength(1), { timeout: 10_000, interval: 5 });
    const add = fake.adds[0]!;
    (add.child as EventEmitter & { stderr: EventEmitter }).stderr.emit(
      "data",
      Buffer.from("Preparing worktree (new branch 'x')\nUpdating files:  12% (3/25)\r"),
    );
    return add;
  }
  const create = () => createWorktree({ cwd: repo, baseRef: "main", seed: "slow" });

  it("lets an add that needs 60 s succeed", async () => {
    stallAdd();
    const result = create();
    const { child } = await spawnedAdd();
    await vi.advanceTimersByTimeAsync(60_000);
    child.emit("close", 0);
    await expect(result).resolves.toMatchObject({ created: true });
  });

  it("reports a timeout as one, not as git's progress output", async () => {
    const kill = stallAdd();
    const result = create();
    await spawnedAdd();
    await vi.advanceTimersByTimeAsync(WORKTREE_ADD_TIMEOUT_MS);
    await expect(result).resolves.toMatchObject({
      created: false,
      reason: "timeout",
      detail: "git worktree add did not finish within 120 s; the host may be overloaded",
    });
    expect(kill).toHaveBeenCalledWith(-424242, "SIGKILL");
  });

  it("reports a missing git binary as create-failed, with the detail", async () => {
    const searchPath = process.env.PATH;
    process.env.PATH = path.join(repo, "no-such-dir");
    try {
      const result = await create();
      expect(result).toMatchObject({ created: false, reason: "create-failed" });
      expect(result.detail).toContain("ENOENT");
    } finally {
      process.env.PATH = searchPath;
    }
  });

  it("on Windows stops the whole tree before the cleanup starts", async () => {
    stallAdd();
    setPlatform("win32");
    const result = create();
    const { child } = await spawnedAdd();
    fake.events.length = 0;
    await vi.advanceTimersByTimeAsync(WORKTREE_ADD_TIMEOUT_MS);

    expect(fake.events).toEqual([
      'taskkill /T /F /PID 424242 {"stdio":"ignore","windowsHide":true}',
    ]);
    // git's own exit must not start the cleanup while taskkill is still at work.
    child.emit("close", 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.events).toHaveLength(1);

    fake.killers[0]!.emit("close", 0);
    await expect(result).resolves.toMatchObject({ created: false, reason: "timeout" });
    expect(fake.events[1]).toContain("git worktree remove");
  });

  it("removes what a timed-out preview checkout left behind", async () => {
    git(["branch", "feature"]);
    stallAdd();
    const result = checkoutBranchWorktree(repo, "feature");
    const { args } = await spawnedAdd();
    const target = args.at(-2)!;
    fs.mkdirSync(target, { recursive: true });
    await vi.advanceTimersByTimeAsync(WORKTREE_ADD_TIMEOUT_MS);
    await expect(result).resolves.toMatchObject({
      failed: true,
      detail: expect.stringContaining("did not finish within 120 s"),
    });
    expect(fs.existsSync(target)).toBe(false);
  });

  it("removes a half-written checkout without blocking when git cannot", async () => {
    stallAdd();
    const result = create();
    const { args } = await spawnedAdd();
    const target = args.find((arg) => arg.includes(".mullion-worktrees"))!;
    // Not registered with git, so `git worktree remove` fails.
    fs.mkdirSync(target, { recursive: true });
    await vi.advanceTimersByTimeAsync(WORKTREE_ADD_TIMEOUT_MS);
    await expect(result).resolves.toMatchObject({ created: false, reason: "timeout" });
    expect(fs.existsSync(target)).toBe(false);
    expect(fake.rmSync).not.toContain(target);
  });

  describe("clearing an orphan that is not a repository", () => {
    const branch = "mullion/task-1-x";
    const orphan = (dir: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "half.txt"), "half");
      return dir;
    };

    it("removes it without the synchronous call", async () => {
      const dir = orphan(deriveWorktreePath(repo, branch));
      await expect(clearOrphanedTaskWorktree(repo, dir, branch)).resolves.toEqual({
        cleared: true,
      });
      expect(fs.existsSync(dir)).toBe(false);
      expect(fake.rmSync).not.toContain(dir);
    });

    it("refuses a path outside .mullion-worktrees", async () => {
      const dir = orphan(path.join(repo, "elsewhere"));
      await expect(clearOrphanedTaskWorktree(repo, dir, branch)).resolves.toEqual({
        cleared: false,
        reason: "path outside .mullion-worktrees",
      });
      expect(fs.existsSync(dir)).toBe(true);
    });

    it("reports a removal that fails instead of throwing", async () => {
      const dir = orphan(deriveWorktreePath(repo, branch));
      fake.rmFails = true;
      await expect(clearOrphanedTaskWorktree(repo, dir, branch)).resolves.toMatchObject({
        cleared: false,
        reason: expect.stringContaining("EBUSY"),
      });
    });
  });
});
