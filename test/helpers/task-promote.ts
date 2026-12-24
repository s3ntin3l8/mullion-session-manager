import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";
import type { tasks, projects } from "../../src/db/schema.js";

// Shared by the promote suites (`test/services/task-promote.test.ts`,
// `task-promote-workflow-gate.test.ts`, `task-promote-draft-pr.test.ts`),
// split from one file in #3702. Each suite keeps its own `vi.mock` calls.

export function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString();
}

// Pushes `main` to the remote as part of setup (plain `git push`, no
// pushBranch/auth involved) — resolveDefaultBaseRef needs `origin/main`
// to already exist on the remote to resolve a real default branch, same
// as a genuine GitHub repo always has one before any task branch exists.
export function createGitRepoWithRemote(remotePath: string): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-promote-test-work-"));
  git(cwd, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(cwd, "a.txt"), "a");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "initial", "--no-verify"]);
  git(cwd, ["remote", "add", "origin", remotePath]);
  git(cwd, ["push", "origin", "main"]);
  return cwd;
}

export function createBareRemote(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-promote-test-remote-"));
  git(dir, ["init", "--bare", "-b", "main"]);
  return dir;
}

export function baseTask(overrides: Partial<typeof tasks.$inferSelect> = {}) {
  return {
    id: 1,
    projectId: 1,
    issueNumber: null,
    title: "Some task",
    body: "task body",
    htmlUrl: null,
    status: "reviewing",
    boardOrder: 0,
    placedByHand: false,
    doNextAt: null,
    sessionId: null,
    reviewSessionId: null,
    reviewSeedDelivered: null,
    worktreePath: null,
    branchName: null,
    agentCommand: null,
    prUrl: null,
    prNumber: null,
    prTitle: null,
    assignee: null,
    failureReason: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    claimedAt: new Date(),
    startedAt: null,
    reviewingAt: new Date(),
    completedAt: null,
    ...overrides,
  } as typeof tasks.$inferSelect;
}

export function baseProject(overrides: Partial<typeof projects.$inferSelect> = {}) {
  return {
    id: 1,
    hostId: "local",
    cwd: "/tmp/does-not-matter",
    ...overrides,
  } as typeof projects.$inferSelect;
}

// A remote task worktree's clean `git.status` read.
export const CLEAN_REMOTE_STATUS = {
  isRepo: true,
  status: {
    branch: "mullion/task-1",
    hash: "abc123",
    ahead: 0,
    behind: 0,
    files: [],
    isClean: true,
    hasConflicts: false,
  },
};
