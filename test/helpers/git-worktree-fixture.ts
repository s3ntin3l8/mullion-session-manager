// Shared harness for the test/services/git-worktree*.test.ts suites: real
// throwaway git repos driven with the repo's sanitised git environment.
import { afterEach, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";
import { createWorktree } from "../../src/services/git-worktree.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A temp folder, removed after the current test. */
export function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-")));
  tempDirs.push(dir);
  return dir;
}

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv(), encoding: "utf8" }).trim();
}

export function initRepo(cwd: string) {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-b", "main"]);
}

export function commitAll(cwd: string, message: string) {
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", message, "--no-verify"]);
}

export function commitFile(cwd: string, name: string, content: string, message = name) {
  fs.writeFileSync(path.join(cwd, name), content);
  commitAll(cwd, message);
}

/** A repo on `main` with one commit (`a.txt`). It sits one level inside its
 * temp folder, so a test's sibling paths (`${repo}-x`) are cleaned up too. */
export function createRepo(): string {
  const repo = path.join(tempDir(), "repo");
  initRepo(repo);
  commitFile(repo, "a.txt", "a", "initial");
  return repo;
}

/** `createRepo` with a bare `origin` that has `main`. */
export function createRepoWithOrigin(): { repo: string; origin: string } {
  const repo = createRepo();
  const origin = `${repo}-origin.git`;
  git(repo, ["init", "--bare", "-b", "main", origin]);
  git(repo, ["remote", "add", "origin", origin]);
  git(repo, ["push", "origin", "main"]);
  return { repo, origin };
}

/** A worktree off `main` that the test expects to be created; its path. */
export async function addWorktree(cwd: string, seed: string, branchName?: string) {
  const result = await createWorktree({ cwd, baseRef: "main", seed, branchName });
  expect(result).toMatchObject({ created: true });
  return result.path!;
}

export function revParse(cwd: string, ref: string): string {
  return git(cwd, ["rev-parse", ref]);
}

/** Makes every `git status` in `worktreePath` exit non-zero, leaving its files
 * alone. Returns the undo. */
export function breakGitStatus(worktreePath: string): () => void {
  const index = git(worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  const saved = fs.readFileSync(index);
  fs.writeFileSync(index, "not an index");
  return () => fs.writeFileSync(index, saved);
}
