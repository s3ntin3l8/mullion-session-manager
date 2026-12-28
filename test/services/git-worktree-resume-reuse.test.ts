import { describe, it, expect, beforeEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { resumeTaskWorktree } from "../../src/services/git-worktree.js";
import { addWorktree, createRepo } from "../helpers/git-worktree-fixture.js";
import { buildWorkerPrompt } from "../../src/services/task-prompt.js";

// A failed task whose worktree was dirty keeps it on disk (removeWorktreeIfClean
// never discards work), so Retry must adopt that checkout rather than collide
// with it on `git worktree add`.
describe("resumeTaskWorktree adopting a leftover worktree", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createRepo();
  });

  it("returns the existing worktree as reused, keeping its uncommitted changes", async () => {
    const branch = "mullion/task-8-test";
    const worktreePath = await addWorktree(tmpDir, branch, branch);
    fs.writeFileSync(path.join(worktreePath, "wip.txt"), "uncommitted");

    const result = await resumeTaskWorktree(tmpDir, branch);

    expect(result).toEqual({ path: worktreePath, branch, reused: true });
    expect(fs.readFileSync(path.join(result!.path, "wip.txt"), "utf8")).toBe("uncommitted");
  });
});

describe("buildWorkerPrompt reusedWorktree", () => {
  const base = {
    task: { id: 1, title: "T", body: null, issueNumber: null, comments: [] },
    branchName: "mullion/task-1-t",
    worktreePath: "/tmp/wt",
    budgetMinutes: 0,
    hasSetupRecipe: false,
  } as unknown as Parameters<typeof buildWorkerPrompt>[0];

  it("mentions uncommitted changes only when the retry adopted a leftover worktree", () => {
    const reused = buildWorkerPrompt({ ...base, mode: "retry", reusedWorktree: true });
    const fresh = buildWorkerPrompt({ ...base, mode: "retry" });
    expect(reused).toContain("may hold uncommitted changes");
    expect(fresh).not.toContain("may hold uncommitted changes");
  });
});

describe("resumeTaskWorktree with a prunable registration", () => {
  it("prunes a registration whose directory was deleted, then checks the branch out", async () => {
    const root = createRepo();
    const branch = "mullion/task-5-test";
    const worktreePath = await addWorktree(root, branch, branch);
    fs.rmSync(worktreePath, { recursive: true, force: true });

    const result = await resumeTaskWorktree(root, branch);

    expect(result).toEqual({ path: worktreePath, branch });
    expect(fs.existsSync(worktreePath)).toBe(true);
  });
});
