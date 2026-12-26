// A real repository with a task worktree below it, as Task Master cuts one.
import { onTestFinished } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { deriveWorktreePath } from "../../src/services/git-worktree.js";
import { git } from "./off-branch-repo.js";
import { createTaskGitRepo } from "./task-retry-fixture.js";

export const BRANCH = "mullion/task-1-broken";

export function brokenWorktreeFixture() {
  const cwd = fs.realpathSync(createTaskGitRepo("tasks-broken-wt-"));
  onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), "/.mullion-worktrees/\n");
  const worktree = deriveWorktreePath(cwd, BRANCH);
  git(cwd, ["worktree", "add", "-b", BRANCH, worktree]);
  fs.writeFileSync(path.join(worktree, "work.txt"), "unpushed");
  git(worktree, ["add", "-A"]);
  git(worktree, ["commit", "-m", "work", "--no-verify"]);
  const main = () => ({
    branch: git(cwd, ["branch", "--show-current"]),
    head: git(cwd, ["rev-parse", "HEAD"]),
    status: git(cwd, ["status", "--porcelain"]),
  });
  return { cwd, worktree, tip: git(worktree, ["rev-parse", "HEAD"]), main };
}
