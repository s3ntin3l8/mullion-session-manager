// Shared harness for the test/services/git-worktree*.test.ts suites: a real
// throwaway git repo driven with the repo's sanitised git environment.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";

export function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
}

export function initRepo(cwd: string) {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-b", "main"]);
}

export function commitAll(cwd: string, message: string) {
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", message, "--no-verify"]);
}

export function revParse(cwd: string, ref: string): string {
  return execFileSync("git", ["rev-parse", ref], { cwd, stdio: "pipe", env: gitEnv() })
    .toString()
    .trim();
}
