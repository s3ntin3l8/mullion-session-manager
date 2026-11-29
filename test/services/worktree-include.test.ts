// `.worktreeinclude` in Mullion's own worktrees (git-worktree.ts), against
// real git: a session worktree or a Dock branch preview gets the listed
// gitignored files from the MAIN checkout when it asks for them; a task
// worktree never does; and the copy survives what the rest of the lifecycle
// does to a worktree (the clean-status check, the preview's live sync).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  checkoutBranchWorktree,
  isCheckoutFailure,
  createWorktree,
  removeWorktreeIfClean,
  resumeTaskWorktree,
  syncWorktree,
} from "../../src/services/git-worktree.js";
import {
  copyWorktreeIncludeFromMain,
  mainCheckoutRoot,
} from "../../src/services/worktree-include.js";
import { gitEnv } from "../../src/services/git-env.js";
import { checkoutOk } from "../helpers/preview-worktree.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
}

let tmp: string;
let repo: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-include-svc-")));
  repo = path.join(tmp, "repo");
  git(tmp, ["init", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
  fs.writeFileSync(path.join(repo, ".worktreeinclude"), ".env\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "a");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "init", "--no-verify"]);
  git(repo, ["branch", "feature"]);
  fs.writeFileSync(path.join(repo, ".env"), "SECRET=1");
  fs.chmodSync(path.join(repo, ".env"), 0o600);
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const envIn = (dir: string) => path.join(dir, ".env");

describe("mainCheckoutRoot", () => {
  it("names the main checkout from itself and from a linked worktree", async () => {
    expect(await mainCheckoutRoot(repo)).toBe(repo);
    const linked = path.join(tmp, "linked");
    git(repo, ["worktree", "add", linked, "-b", "linked"]);
    expect(await mainCheckoutRoot(linked)).toBe(repo);
  });

  it("is null outside a repository and for a bare one", async () => {
    expect(await mainCheckoutRoot(tmp)).toBeNull();
    const bare = path.join(tmp, "bare.git");
    git(tmp, ["init", "--bare", "-b", "main", bare]);
    expect(await mainCheckoutRoot(bare)).toBeNull();
    expect(await copyWorktreeIncludeFromMain(bare, tmp)).toEqual([]);
  });
});

describe("createWorktree", () => {
  it("copies the listed files when asked, keeping the mode, and stays clean", async () => {
    const res = await createWorktree({
      cwd: repo,
      baseRef: "main",
      seed: "session-1",
      copyWorktreeInclude: true,
    });
    expect(res.created).toBe(true);
    const wt = res.path as string;
    expect(fs.readFileSync(envIn(wt), "utf8")).toBe("SECRET=1");
    expect(fs.statSync(envIn(wt)).mode & 0o777).toBe(0o600);
    expect(git(wt, ["status", "--porcelain"])).toBe("");
    // checkout-removal.ts's clean check: a gitignored copy is not "dirty".
    expect(await removeWorktreeIfClean(wt, repo)).toEqual({ removed: true });
  });

  it("copies from the main checkout when cut from inside another worktree", async () => {
    const linked = path.join(tmp, "linked");
    git(repo, ["worktree", "add", linked, "-b", "linked"]);
    const res = await createWorktree({
      cwd: linked,
      baseRef: "main",
      seed: "from-linked",
      copyWorktreeInclude: true,
    });
    expect(fs.readFileSync(envIn(res.path as string), "utf8")).toBe("SECRET=1");
  });

  it("copies nothing unless asked — the default every Task Master path takes", async () => {
    const res = await createWorktree({
      cwd: repo,
      baseRef: "main",
      seed: "mullion/task-1-x",
      branchName: "mullion/task-1-x",
    });
    expect(res.created).toBe(true);
    expect(fs.existsSync(envIn(res.path as string))).toBe(false);
  });

  it("copies nothing when git refuses the worktree", async () => {
    const res = await createWorktree({
      cwd: repo,
      baseRef: "no-such-ref",
      seed: "bad",
      copyWorktreeInclude: true,
    });
    expect(res.created).toBe(false);
  });
});

describe("resumeTaskWorktree", () => {
  it("never copies (a task's retry)", async () => {
    git(repo, ["branch", "mullion/task-2-y"]);
    const res = await resumeTaskWorktree(repo, "mullion/task-2-y");
    expect(res).not.toBeNull();
    expect(fs.existsSync(envIn(res!.path))).toBe(false);
  });
});

describe("checkoutBranchWorktree (Dock branch previews)", () => {
  it("copies when asked, and the preview's live sync leaves the copy alone", async () => {
    const res = await checkoutOk(repo, "feature", { copyWorktreeInclude: true });
    expect(res).not.toBeNull();
    const wt = res!.path;
    expect(fs.readFileSync(envIn(wt), "utf8")).toBe("SECRET=1");

    // worktreeRefresh: a new commit on the branch, then `git reset --hard`.
    git(repo, ["checkout", "feature"]);
    fs.writeFileSync(path.join(repo, "b.txt"), "b");
    git(repo, ["add", "b.txt"]);
    git(repo, ["commit", "-m", "more", "--no-verify"]);
    git(repo, ["checkout", "main"]);
    expect(await syncWorktree(wt, "feature")).toBe(true);
    expect(fs.existsSync(path.join(wt, "b.txt"))).toBe(true);
    expect(fs.readFileSync(envIn(wt), "utf8")).toBe("SECRET=1");
  });

  it("does not copy over a preview that is already there", async () => {
    const first = await checkoutOk(repo, "feature", { copyWorktreeInclude: true });
    fs.writeFileSync(envIn(first!.path), "EDITED=1");
    // A second checkout of the same branch lands on the same path: git refuses
    // it, so nothing is re-copied over the edited file.
    expect(
      isCheckoutFailure(
        await checkoutBranchWorktree(repo, "feature", { copyWorktreeInclude: true }),
      ),
    ).toBe(true);
    expect(fs.readFileSync(envIn(first!.path), "utf8")).toBe("EDITED=1");
  });

  it("copies nothing by default", async () => {
    const res = await checkoutOk(repo, "feature");
    expect(fs.existsSync(envIn(res!.path))).toBe(false);
  });
});
