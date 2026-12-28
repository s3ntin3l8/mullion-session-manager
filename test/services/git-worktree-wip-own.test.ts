// #4578 — the salvage commit must never land on the main checkout.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { commitWipChanges } from "../../src/services/git-worktree.js";
import { brokenWorktreeFixture as fixture } from "../helpers/broken-worktree.js";
import { git } from "../helpers/git-worktree-fixture.js";

/** The user's own unfinished work in the main checkout: one staged change, one
 * unstaged, one untracked file. */
function userWork(cwd: string) {
  fs.writeFileSync(path.join(cwd, "staged.txt"), "staged");
  git(cwd, ["add", "staged.txt"]);
  fs.writeFileSync(path.join(cwd, "staged.txt"), "edited after staging");
  fs.writeFileSync(path.join(cwd, "untracked.txt"), "mine");
}

describe("commitWipChanges in a folder that is not its own worktree (#4578)", () => {
  it.each([
    ["lost its .git", (w: string) => fs.rmSync(path.join(w, ".git"))],
    ["is gone", (w: string) => fs.rmSync(w, { recursive: true })],
    [
      "points at the main checkout's git directory",
      (w: string) => fs.writeFileSync(path.join(w, ".git"), "gitdir: ../../.git\n"),
    ],
  ])("leaves the main checkout alone when the task folder %s", async (_name, breakIt) => {
    const t = fixture();
    userWork(t.cwd);
    breakIt(t.worktree);
    const before = t.main();

    const result = await commitWipChanges(t.worktree);

    expect(result.committed).toBe(false);
    expect(result.error).toContain(t.worktree);
    expect(t.main()).toEqual(before);
  });

  it("refuses the main checkout itself", async () => {
    const t = fixture();
    userWork(t.cwd);
    const before = t.main();

    expect((await commitWipChanges(t.cwd)).error).toContain(t.cwd);
    expect(t.main()).toEqual(before);
  });

  it("still salvages an intact task worktree, and only that", async () => {
    const t = fixture();
    userWork(t.cwd);
    fs.writeFileSync(path.join(t.worktree, "work.txt"), "uncommitted");
    fs.writeFileSync(path.join(t.worktree, "new.txt"), "untracked");
    const before = t.main();

    expect(await commitWipChanges(t.worktree)).toEqual({ committed: true });

    expect(git(t.worktree, ["status", "--porcelain"])).toBe("");
    expect(git(t.worktree, ["show", "--name-only", "--format=", "HEAD"])).toBe("new.txt\nwork.txt");
    expect(t.main()).toEqual(before);
  });
});
