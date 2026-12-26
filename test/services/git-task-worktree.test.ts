// #4379 — what git says about a dead `.git` differs by release, and the suite
// runs one release. These are the wordings the check has to read as broken.
import { describe, it, expect, vi, onTestFinished } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const git = vi.hoisted(() => ({ stderr: "" }));
vi.mock("../../src/services/git-run.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runGitResult: async (opts: { args: string[] }) =>
    opts.args.includes("--show-toplevel")
      ? { code: 128, stdout: "", stderr: git.stderr }
      : { code: 0, stdout: ".git\n", stderr: "" },
}));

const { checkTaskWorktree } = await import("../../src/services/git-task-worktree.js");

describe("checkTaskWorktree on a dead .git", () => {
  it.each([
    ["fatal: not a git repository: /p/.git/worktrees/w", "broken"],
    ["fatal: gitfile does not point to a valid repository: /p/w/.git", "broken"],
    ["fatal: invalid gitfile format: /p/w/.git", "broken"],
    ["fatal: detected dubious ownership in repository at '/p/w'", "unknown"],
  ])("reads %j as %s", async (stderr, state) => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "dead-dot-git-"));
    onTestFinished(() => fs.rmSync(project, { recursive: true, force: true }));
    const worktree = path.join(project, ".mullion-worktrees", "w");
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: /gone\n");
    git.stderr = stderr;

    expect((await checkTaskWorktree(worktree, project)).state).toBe(state);
  });
});
