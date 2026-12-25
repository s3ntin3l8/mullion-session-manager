// A real repository with a task worktree, for the off-branch tests (#4523).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitEnv } from "../../src/services/git-env.js";

export const OFF_BRANCH_TASK_BRANCH = "mullion/task-7-off-branch";

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
}

export function commitFile(cwd: string, name: string, content = name): string {
  fs.writeFileSync(path.join(cwd, name), `${content}\n`);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", name]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

/** `main` checked out in `repo`, the task branch one commit past it in `worktree`. */
export function initTaskWorktree(under = os.tmpdir()) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(under, "off-branch-")));
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv() });
  const base = commitFile(repo, "README.md");
  const worktree = path.join(repo, ".mullion-worktrees", "mullion-task-7-off-branch");
  git(repo, ["worktree", "add", "-q", "-b", OFF_BRANCH_TASK_BRANCH, worktree, "main"]);
  const tip = commitFile(worktree, "work.txt");
  return { repo, worktree, base, tip, branch: OFF_BRANCH_TASK_BRANCH };
}

/** Every ref and every worktree HEAD, to show that nothing moved. */
export function refState(repo: string, worktree: string): string {
  return [
    git(repo, ["for-each-ref", "--format=%(refname) %(objectname)"]),
    git(repo, ["rev-parse", "--symbolic-full-name", "HEAD"]),
    git(worktree, ["rev-parse", "HEAD"]),
    git(worktree, ["rev-parse", "--symbolic-full-name", "HEAD"]),
  ].join("\n");
}
