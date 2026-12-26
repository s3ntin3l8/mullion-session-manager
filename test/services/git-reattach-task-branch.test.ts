// reattachTaskBranch (#4523) on a real repository.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reattachTaskBranch } from "../../src/services/git-reattach-task-branch.js";
import { commitFile, git, initTaskWorktree, refState } from "../helpers/off-branch-repo.js";

const roots: string[] = [];
function setup() {
  const fixture = initTaskWorktree();
  roots.push(fixture.repo);
  return fixture;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const detach = (worktree: string, at = "HEAD") => git(worktree, ["checkout", "-q", "--detach", at]);
const headRef = (worktree: string) => git(worktree, ["rev-parse", "--symbolic-full-name", "HEAD"]);

describe("reattachTaskBranch", () => {
  it("does nothing on the task branch", async () => {
    const { worktree, branch } = setup();
    expect(await reattachTaskBranch(worktree, branch)).toEqual({ outcome: "on-branch" });
  });

  it("moves the branch to a commit made on a detached HEAD", async () => {
    const { worktree, branch, tip } = setup();
    detach(worktree);
    const fix = commitFile(worktree, "fix.txt");

    expect(await reattachTaskBranch(worktree, branch)).toEqual({
      outcome: "reattached",
      previousSha: tip,
      newSha: fix,
    });
    expect(headRef(worktree)).toBe(`refs/heads/${branch}`);
    expect(git(worktree, ["rev-parse", branch])).toBe(fix);
    expect(git(worktree, ["status", "--porcelain"])).toBe("");
  });

  it("leaves staged and unstaged changes as they are", async () => {
    const { worktree, branch } = setup();
    detach(worktree);
    commitFile(worktree, "fix.txt");
    fs.writeFileSync(path.join(worktree, "staged.txt"), "staged\n");
    git(worktree, ["add", "staged.txt"]);
    fs.writeFileSync(path.join(worktree, "work.txt"), "edited\n");
    fs.writeFileSync(path.join(worktree, "loose.txt"), "loose\n");
    const before = git(worktree, ["status", "--porcelain"]);

    expect((await reattachTaskBranch(worktree, branch)).outcome).toBe("reattached");
    expect(git(worktree, ["status", "--porcelain"])).toBe(before);
  });

  it("reattaches a HEAD detached at the branch tip", async () => {
    const { worktree, branch, tip } = setup();
    detach(worktree);
    expect(await reattachTaskBranch(worktree, branch)).toEqual({
      outcome: "reattached",
      previousSha: tip,
      newSha: tip,
    });
    expect(headRef(worktree)).toBe(`refs/heads/${branch}`);
  });

  it.each([
    [
      "diverged",
      (w: string, base: string) => {
        detach(w, base);
        commitFile(w, "other.txt");
      },
    ],
    ["behind", (w: string, base: string) => detach(w, base)],
    ["other-branch", (w: string) => git(w, ["checkout", "-q", "-b", "side"])],
  ])("refuses a HEAD that is %s and writes nothing", async (reason, move) => {
    const { repo, worktree, branch, base } = setup();
    move(worktree, base);
    const before = refState(repo, worktree);

    expect(await reattachTaskBranch(worktree, branch)).toMatchObject({
      outcome: "refused",
      reason,
      head: git(worktree, ["rev-parse", "HEAD"]),
    });
    expect(refState(repo, worktree)).toBe(before);
  });

  it("refuses when another worktree has the branch checked out", async () => {
    const { repo, worktree, branch } = setup();
    detach(worktree);
    git(repo, ["worktree", "add", "-q", path.join(repo, "holder"), branch]);
    expect(await reattachTaskBranch(worktree, branch)).toMatchObject({
      outcome: "refused",
      reason: "checked-out",
    });
  });

  it("sees a rebase that stopped on a clean detached HEAD", async () => {
    const { repo, worktree, branch } = setup();
    commitFile(worktree, "second.txt");
    // `break` stops with a clean tree and no REBASE_HEAD.
    git(worktree, ["-c", "sequence.editor=sed -i '1i break'", "rebase", "-i", "main"]);
    expect(git(worktree, ["status", "--porcelain"])).toBe("");
    const before = refState(repo, worktree);

    expect(await reattachTaskBranch(worktree, branch)).toMatchObject({
      outcome: "refused",
      reason: "operation-in-progress",
    });
    expect(refState(repo, worktree)).toBe(before);
  });

  it("refuses when the branch moves between the check and the update", async () => {
    const { repo, worktree, branch, tip } = setup();
    detach(worktree);
    const fix = commitFile(worktree, "fix.txt");
    let moved = "";

    const result = await reattachTaskBranch(worktree, branch, {
      beforeUpdate: async () => {
        moved = git(repo, ["commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "someone else"]);
        git(repo, ["update-ref", `refs/heads/${branch}`, moved]);
      },
    });

    expect(result).toMatchObject({ outcome: "refused", reason: "diverged" });
    expect(git(worktree, ["rev-parse", branch])).toBe(moved);
    expect(git(worktree, ["rev-parse", "HEAD"])).toBe(fix);
  });

  it("leaves a main checkout alone, even one named like the task branch", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "off-branch-main-"));
    roots.push(parent);
    const branch = "mullion/task-7-off-branch";
    const repo = path.join(parent, "mullion-task-7-off-branch");
    git(parent, ["init", "-q", "-b", "main", repo]);
    commitFile(repo, "README.md");
    git(repo, ["branch", branch]);
    detach(repo);
    commitFile(repo, "fix.txt");
    const before = refState(repo, repo);

    expect((await reattachTaskBranch(repo, branch)).outcome).toBe("unknown");
    expect(refState(repo, repo)).toBe(before);
  });

  it("never writes outside the task's own worktree", async () => {
    const { repo, worktree, branch } = setup();
    detach(worktree);
    git(repo, ["checkout", "-q", "--detach"]);
    const before = refState(repo, worktree);

    // The main checkout, a folder with no .git of its own, and a missing one.
    const broken = path.join(repo, ".mullion-worktrees", "broken", "mullion-task-7-off-branch");
    fs.mkdirSync(broken, { recursive: true });
    const missing = path.join(repo, "gone", path.basename(worktree));
    for (const target of [repo, broken, missing]) {
      expect((await reattachTaskBranch(target, branch)).outcome).toBe("unknown");
    }
    expect((await reattachTaskBranch(worktree, "main")).outcome).toBe("unknown");
    expect(refState(repo, worktree)).toBe(before);
  });
});
