// A clone with a task branch that added `task.txt`, plus a way to move the
// origin's main under it (#4352).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitEnv } from "../../src/services/git-env.js";
import { fixtureGit } from "./git-fixture-repo.js";

export const CONFLICT_BRANCH = "mullion/task-x";

function commitFile(cwd: string, file: string, content: string): void {
  fs.writeFileSync(path.join(cwd, file), content);
  fixtureGit(cwd, ["add", "-A"]);
  fixtureGit(cwd, ["commit", "-q", "-m", file, "--no-verify"]);
}

export function makeConflictRepo(): { root: string; repo: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "base-conflict-"));
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const repo = path.join(root, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: gitEnv() });
  fs.mkdirSync(seed);
  fixtureGit(seed, ["init", "-q", "-b", "main"]);
  commitFile(seed, "a.txt", "a\n");
  fixtureGit(seed, ["remote", "add", "origin", origin]);
  fixtureGit(seed, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  execFileSync("git", ["clone", "-q", origin, repo], { env: gitEnv() });
  fixtureGit(repo, ["checkout", "-q", "-b", CONFLICT_BRANCH]);
  commitFile(repo, "task.txt", "task\n");
  return { root, repo };
}

/** A commit on origin/main adding `file`, which the task branch lacks. */
export function advanceBase(repo: string, file: string): void {
  fixtureGit(repo, ["checkout", "-q", "main"]);
  commitFile(repo, file, "base\n");
  fixtureGit(repo, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  fixtureGit(repo, ["checkout", "-q", CONFLICT_BRANCH]);
}

export function branchTip(repo: string): string {
  return execFileSync("git", ["rev-parse", `refs/heads/${CONFLICT_BRANCH}`], {
    cwd: repo,
    env: gitEnv(),
    encoding: "utf8",
  }).trim();
}
