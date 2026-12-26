// #4379 — what the check calls a task worktree, on real git.
import { describe, it, expect, onTestFinished } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { checkTaskWorktree, repairTaskWorktree } from "../../src/services/git-task-worktree.js";
import { BRANCH, brokenWorktreeFixture as fixture } from "../helpers/broken-worktree.js";
import { git } from "../helpers/off-branch-repo.js";

describe("checkTaskWorktree (#4379)", () => {
  it("calls an intact worktree usable, dirty or mid-rebase, and touches nothing", async () => {
    const t = fixture();
    fs.writeFileSync(path.join(t.worktree, "work.txt"), "uncommitted");
    expect(await checkTaskWorktree(t.worktree, t.cwd)).toEqual({ state: "usable" });

    git(t.worktree, ["commit", "-am", "second", "--no-verify"]);
    // Stops at the first commit, leaving a detached HEAD.
    git(t.worktree, ["-c", "sequence.editor=sed -i.bak 1s/pick/edit/", "rebase", "-i", "HEAD~2"]);
    expect(git(t.worktree, ["branch", "--show-current"])).toBe("");
    expect(await checkTaskWorktree(t.worktree, t.cwd)).toEqual({ state: "usable" });
  });

  it("is not fooled by a folder that only sits inside the project checkout", async () => {
    const t = fixture();
    const plain = path.join(t.cwd, ".mullion-worktrees", "plain");
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, "f"), "x");
    expect(await checkTaskWorktree(plain, t.cwd)).toMatchObject({
      state: "broken",
      content: "files",
    });
    expect(await checkTaskWorktree(t.cwd, t.cwd)).toEqual({
      state: "broken",
      content: "main-checkout",
    });
    const link = path.join(t.cwd, ".mullion-worktrees", "link");
    fs.symlinkSync(t.worktree, link);
    expect(await checkTaskWorktree(link, t.cwd)).toEqual({ state: "usable" });
  });

  it("does not look into or move a folder outside .mullion-worktrees", async () => {
    const t = fixture();
    const outside = path.join(t.cwd, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "f"), "x");
    expect(await checkTaskWorktree(outside, t.cwd)).toEqual({
      state: "broken",
      content: "files",
      entries: [],
    });
    expect(await repairTaskWorktree(t.cwd, outside, "mullion/task-1-x")).toEqual({
      outcome: "failed",
      detail: "it is not the folder of this task's worktree",
    });
    expect(fs.readdirSync(outside)).toEqual(["f"]);
  });

  it("compares paths the way the host does, through a linked project folder", async () => {
    const t = fixture();
    const alias = `${t.cwd}-alias`;
    fs.symlinkSync(t.cwd, alias);
    onTestFinished(() => fs.rmSync(alias, { force: true }));
    const spelled = path.join(alias, path.relative(t.cwd, t.worktree));
    expect(await checkTaskWorktree(t.worktree, alias)).toEqual({ state: "usable" });
    expect(await checkTaskWorktree(spelled, t.cwd)).toEqual({ state: "usable" });
    fs.rmSync(t.worktree, { recursive: true, force: true });
    expect(await repairTaskWorktree(alias, t.worktree, BRANCH)).toMatchObject({
      outcome: "ready",
    });
  });

  it("does not call a broken folder usable when the project folder is gone", async () => {
    const t = fixture();
    const gone = path.join(t.cwd, "no-such-project");
    const worktree = path.join(gone, ".mullion-worktrees", "w");
    expect(await checkTaskWorktree(worktree, gone)).toEqual({ state: "no-repository" });
  });
});
