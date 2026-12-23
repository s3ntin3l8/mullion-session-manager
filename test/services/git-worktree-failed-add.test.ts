import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  checkoutBranchWorktree,
  clearOrphanedTaskWorktree,
  createWorktree,
  deriveWorktreePath,
  gitStderrTail,
  isCheckoutFailure,
} from "../../src/services/git-worktree.js";
import { gitEnv, longPathArgs } from "../../src/services/git-env.js";
import { removeFailedAdd } from "../../src/services/git-worktree-failed-add.js";

// Issue #4272 — a failed `git worktree add -b` must not leave a branch (or a
// directory) behind that blocks every later attempt.

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString();
}

describe("a failed worktree add", () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-failed-add-"));
    git(repo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repo, ".gitattributes"), "a.txt filter=boom\n");
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "initial", "--no-verify"]);
  });
  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  const branches = () => git(repo, ["branch", "--format=%(refname:short)"]).trim().split("\n");
  const registrations = () => git(repo, ["worktree", "list", "--porcelain"]);
  const breakCheckout = () => {
    git(repo, ["config", "filter.boom.smudge", "false"]);
    git(repo, ["config", "filter.boom.required", "true"]);
  };
  const add = (seed: string) =>
    createWorktree({ cwd: repo, baseRef: "main", seed, branchName: seed });

  it("leaves no branch after a failed checkout, and the next call succeeds", async () => {
    breakCheckout();
    expect(await add("mullion/task-1")).toMatchObject({ created: false });
    expect(branches()).toEqual(["main"]);
    expect(fs.existsSync(deriveWorktreePath(repo, "mullion/task-1"))).toBe(false);

    git(repo, ["config", "--unset", "filter.boom.required"]);
    git(repo, ["config", "--unset", "filter.boom.smudge"]);
    expect(await add("mullion/task-1")).toMatchObject({ created: true });
  });

  // A failing post-checkout hook is the case where git keeps everything.
  it("removes the directory, the registration and the branch git leaves behind", async () => {
    fs.writeFileSync(path.join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    expect(await add("mullion/task-2")).toMatchObject({ created: false });
    expect(branches()).toEqual(["main"]);
    expect(fs.existsSync(deriveWorktreePath(repo, "mullion/task-2"))).toBe(false);
    expect(registrations()).not.toContain("task-2");
  });

  it("keeps a branch that existed before the call", async () => {
    git(repo, ["branch", "mullion/task-3"]);
    breakCheckout();
    expect(await add("mullion/task-3")).toMatchObject({ created: false, reason: "branch-exists" });
    expect(branches()).toContain("mullion/task-3");
  });

  it("keeps a directory that was there before the call", async () => {
    const dir = deriveWorktreePath(repo, "mullion/task-4");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "keep.txt"), "not ours");
    expect(await add("mullion/task-4")).toMatchObject({ created: false, reason: "path-exists" });
    expect(fs.existsSync(path.join(dir, "keep.txt"))).toBe(true);
    expect(branches()).toEqual(["main"]);
  });

  it("keeps a leftover worktree's branch when it holds commits", async () => {
    const created = await add("mullion/task-5");
    git(created.path!, ["commit", "--allow-empty", "-m", "work", "--no-verify"]);
    expect(await clearOrphanedTaskWorktree(repo, created.path!, "mullion/task-5")).toMatchObject({
      cleared: false,
    });
    expect(branches()).toContain("mullion/task-5");
  });

  it("clears a branch whose registration outlived its directory", async () => {
    const created = await add("mullion/task-6");
    fs.rmSync(created.path!, { recursive: true, force: true });
    expect(await clearOrphanedTaskWorktree(repo, created.path!, "mullion/task-6")).toEqual({
      cleared: true,
    });
    expect(branches()).toEqual(["main"]);
  });

  it("deletes an unregistered leftover directory only inside baseDir", async () => {
    const baseDir = path.join(repo, ".mullion-worktrees");
    const inside = path.join(baseDir, "leftover");
    const outside = path.join(repo, "elsewhere");
    fs.mkdirSync(inside, { recursive: true });
    fs.mkdirSync(outside);
    for (const worktreePath of [inside, outside, baseDir]) {
      await removeFailedAdd(repo, { baseDir, worktreePath, branch: null, baseSha: null });
    }
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.existsSync(baseDir)).toBe(true);
  });

  describe("on win32", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    beforeEach(() => {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    });
    afterEach(() => {
      Object.defineProperty(process, "platform", platform);
    });

    it("passes core.longpaths to worktree add without touching the config", async () => {
      const created = await createWorktree({ cwd: repo, baseRef: "no-such-ref", seed: "s" });
      expect(created.command).toMatch(/^git -c core\.longpaths=true worktree add /);
      const checkout = await checkoutBranchWorktree(repo, "no-such-branch");
      expect(isCheckoutFailure(checkout) && checkout.command).toMatch(
        /^git -c core\.longpaths=true worktree add --detach /,
      );
      expect(() => git(repo, ["config", "--get", "core.longpaths"])).toThrow();
    });
  });
});

describe("longPathArgs", () => {
  it("is empty off Windows", () => {
    expect(longPathArgs("linux")).toEqual([]);
    expect(longPathArgs("win32")).toEqual(["-c", "core.longpaths=true"]);
  });
});

describe("gitStderrTail with progress output", () => {
  it("drops carriage-return progress and keeps the errors", () => {
    const progress = Array.from({ length: 40 }, (_, i) => `Updating files:  ${i}% (${i}/40)`);
    const stderr =
      `Preparing worktree (new branch 'x')\n${progress.join("\r")}\r` +
      "error: unable to create file a/b: Filename too long\n" +
      "Updating files: 100% (40/40)\rUpdating files: 100% (40/40), done.\n" +
      "fatal: Could not reset index file to revision 'HEAD'.\r\n";
    expect(gitStderrTail(stderr)).toBe(
      "Preparing worktree (new branch 'x')\n" +
        "error: unable to create file a/b: Filename too long\n" +
        "fatal: Could not reset index file to revision 'HEAD'.",
    );
  });
});
