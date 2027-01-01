import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as GithubWrite from "../../src/services/github-write.js";
import type * as HostGit from "../../src/services/host-git.js";
import type * as WorkflowGate from "../../src/services/task-workflow-gate.js";
import {
  git,
  createGitRepoWithRemote,
  createBareRemote,
  baseTask,
  baseProject,
} from "../helpers/task-promote.js";

// The REAL workflow gate and rebase run against real repos here: a bare remote,
// the task worktree (a clone cut before the default branch moved), and a second
// clone that plays "someone landed a commit on main since". Only GitHub is faked.
const mockGetToken = vi.fn();
const mockResolveRepoRef = vi.fn();
const mockCreatePullRequest = vi.fn();
const mockRecordGithubSyncError = vi.fn();
const mockClearGithubSyncError = vi.fn();
const mockAttemptAutoRebase = vi.fn();
const mockRecordWorkflowHold = vi.fn();

vi.mock("../../src/services/github-integration.js", () => ({
  resolveGitHubToken: mockGetToken,
  resolveWorkflowWriteToken: vi.fn(),
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GithubWrite>();
  return {
    ...actual,
    createPullRequest: mockCreatePullRequest,
    findPullRequestByHead: vi.fn(),
    updatePullRequestTitle: vi.fn(),
  };
});
// Writes app.db, which the fake app here lacks.
vi.mock("../../src/services/task-push-record.js", () => ({ recordTaskPush: vi.fn() }));
vi.mock("../../src/services/task-github-sync.js", () => ({
  recordGithubSyncError: mockRecordGithubSyncError,
  clearGithubSyncError: mockClearGithubSyncError,
}));
// Only the hold's DB write is faked (the fake app has no db); the gate's
// evaluation, the part under test, stays real.
vi.mock("../../src/services/task-workflow-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof WorkflowGate>();
  return { ...actual, recordWorkflowHold: mockRecordWorkflowHold };
});
vi.mock("../../src/services/task-auto-rebase.js", () => ({
  attemptAutoRebase: mockAttemptAutoRebase,
}));
vi.mock("../../src/services/host-git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof HostGit>();
  return { ...actual, resolveRepoRef: mockResolveRepoRef };
});

const { openDraftPRForTask } = await import("../../src/services/task-promote.js");
const { clearGitDiffStatsCacheForTests } = await import("../../src/services/git-diff.js");

const app = { config: {}, log: { info() {}, warn() {}, error() {}, debug() {} } } as never;
const BRANCH = "mullion/task-1";

describe("openDraftPRForTask: a branch behind the default branch's workflow changes", () => {
  let remote: string;
  let cwd: string;
  let other: string;
  const dirs: string[] = [];

  function commit(dir: string, file: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", `edit ${file}`, "--no-verify"]);
  }
  /** Lands a commit on the remote's main from a second clone. */
  function landOnMain(file: string, content: string) {
    commit(other, file, content);
    git(other, ["push", "origin", "main"]);
  }
  const open = (project = baseProject({ cwd })) =>
    openDraftPRForTask(app, baseTask({ worktreePath: cwd, branchName: BRANCH }), project);

  beforeEach(() => {
    vi.clearAllMocks();
    clearGitDiffStatsCacheForTests();
    mockGetToken.mockReturnValue("ghp_token");
    mockResolveRepoRef.mockResolvedValue({ owner: "test-owner", repo: "test-repo" });
    mockCreatePullRequest.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
    });
    remote = createBareRemote();
    cwd = createGitRepoWithRemote(remote);
    other = fs.mkdtempSync(path.join(os.tmpdir(), "task-promote-rebase-other-"));
    git(other, ["clone", remote, "."]);
    dirs.push(remote, cwd, other);
    git(cwd, ["checkout", "-b", BRANCH]);
  });

  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("rebases onto the fetched default branch, pushes the rewritten branch and passes the gate", async () => {
    commit(cwd, "work.txt", "work\n");
    landOnMain(".github/workflows/ci.yml", "name: ci\n");

    const result = await open();

    expect(result).toMatchObject({ ok: true, prNumber: 9 });
    // The pushed tip sits on the new main (it carries the workflow file) and
    // keeps the task's commit.
    expect(git(remote, ["rev-parse", BRANCH]).trim()).toBe(git(cwd, ["rev-parse", "HEAD"]).trim());
    expect(git(remote, ["ls-tree", "-r", "--name-only", BRANCH])).toContain(
      ".github/workflows/ci.yml",
    );
    expect(git(remote, ["log", BRANCH, "--format=%s"])).toContain("edit work.txt");
    expect(mockRecordGithubSyncError).not.toHaveBeenCalled();
  });

  it("reports rebase needed, pushes nothing and holds nothing when the rebase conflicts", async () => {
    commit(cwd, "a.txt", "task side\n");
    git(other, ["pull", "origin", "main"]);
    commit(other, "a.txt", "main side\n");
    commit(other, ".github/workflows/ci.yml", "name: ci\n");
    git(other, ["push", "origin", "main"]);
    const before = git(cwd, ["rev-parse", "HEAD"]).trim();

    const result = await open();

    expect(result).toMatchObject({ ok: false, reason: "rebase-needed" });
    expect((result as { detail: string }).detail).toContain(
      "Rebase needed: default branch changed workflows",
    );
    expect(mockRecordGithubSyncError).toHaveBeenCalledWith(
      app,
      1,
      expect.stringContaining("Rebase needed"),
    );
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(git(remote, ["branch", "--list", BRANCH]).trim()).toBe("");
    // The aborted rebase left the worktree on its own commit, not mid-rebase.
    expect(git(cwd, ["rev-parse", "HEAD"]).trim()).toBe(before);
    expect(git(cwd, ["status", "--porcelain"]).trim()).toBe("");
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
  });

  it.each([
    ["done" as const, 1],
    ["reviewing" as const, 0],
  ])("hands a %s task's conflicting rebase to %i auto-rebase", async (status, calls) => {
    commit(cwd, "a.txt", "task side\n");
    git(other, ["pull", "origin", "main"]);
    commit(other, "a.txt", "main side\n");
    commit(other, ".github/workflows/ci.yml", "name: ci\n");
    git(other, ["push", "origin", "main"]);

    const result = await openDraftPRForTask(
      app,
      baseTask({ worktreePath: cwd, branchName: BRANCH, status }),
      baseProject({ cwd, autoApprove: true }),
    );

    expect(result).toMatchObject({ ok: false, reason: "rebase-needed" });
    expect(mockAttemptAutoRebase.mock.calls.map((c) => c[3])).toEqual(Array(calls).fill("main"));
  });

  it("does not rebase a branch that is behind only by changes outside .github/workflows/", async () => {
    commit(cwd, "work.txt", "work\n");
    landOnMain("docs/readme.md", "docs\n");
    const before = git(cwd, ["rev-parse", "HEAD"]).trim();

    const result = await open();

    expect(result).toMatchObject({ ok: true });
    // Pushed exactly as it was: no rewrite.
    expect(git(remote, ["rev-parse", BRANCH]).trim()).toBe(before);
    expect(git(cwd, ["rev-parse", "HEAD"]).trim()).toBe(before);
  });

  it("leaves a branch that edits workflows itself on the approval-hold path", async () => {
    commit(cwd, ".github/workflows/own.yml", "name: own\n");
    landOnMain(".github/workflows/ci.yml", "name: ci\n");
    const before = git(cwd, ["rev-parse", "HEAD"]).trim();

    const result = await open();

    expect(result).toMatchObject({ ok: false, reason: "workflow-approval-required" });
    expect(git(cwd, ["rev-parse", "HEAD"]).trim()).toBe(before);
    expect(git(remote, ["branch", "--list", BRANCH]).trim()).toBe("");
    expect(mockRecordWorkflowHold).toHaveBeenCalledTimes(1);
  });

  it("does not hand an in-flight worker's own push to the auto-rebase", async () => {
    commit(cwd, "a.txt", "task side\n");
    git(other, ["pull", "origin", "main"]);
    commit(other, "a.txt", "main side\n");
    commit(other, ".github/workflows/ci.yml", "name: ci\n");
    git(other, ["push", "origin", "main"]);

    const result = await openDraftPRForTask(
      app,
      baseTask({ worktreePath: cwd, branchName: BRANCH, status: "in_progress" }),
      baseProject({ cwd, autoApprove: true }),
    );

    expect(result).toMatchObject({ ok: false, reason: "rebase-needed" });
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
  });

  it("does not rebase a branch that already has a PR (an update, not a new branch)", async () => {
    commit(cwd, "work.txt", "work\n");
    landOnMain(".github/workflows/ci.yml", "name: ci\n");
    const before = git(cwd, ["rev-parse", "HEAD"]).trim();

    const result = await openDraftPRForTask(
      app,
      baseTask({
        worktreePath: cwd,
        branchName: BRANCH,
        prNumber: 9,
        prUrl: "https://github.com/test-owner/test-repo/pull/9",
      }),
      baseProject({ cwd }),
    ).catch((err) => err);

    expect(git(cwd, ["rev-parse", "HEAD"]).trim()).toBe(before);
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, prNumber: 9 });
    expect(git(remote, ["rev-parse", BRANCH]).trim()).toBe(before);
  });

  it("does not rebase a branch already on origin whose PR was never created", async () => {
    commit(cwd, "a.txt", "task side\n");
    git(cwd, ["push", "origin", BRANCH]);
    git(other, ["pull", "origin", "main"]);
    commit(other, "a.txt", "main side\n");
    commit(other, ".github/workflows/ci.yml", "name: ci\n");
    git(other, ["push", "origin", "main"]);
    const before = git(cwd, ["rev-parse", "HEAD"]).trim();

    const result = await open();

    expect(result).toMatchObject({ ok: true, prNumber: 9 });
    expect(git(cwd, ["rev-parse", "HEAD"]).trim()).toBe(before);
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
  });

  it("gates on the cached ref and still pushes when the fetch fails", async () => {
    commit(cwd, "work.txt", "work\n");
    landOnMain(".github/workflows/ci.yml", "name: ci\n");
    // Let the clone see the workflow commit once, so the cached origin/main
    // carries it: only the failed-fetch guard keeps the gate from rebasing.
    git(cwd, ["fetch", "origin"]);
    // Break only the fetch: the push (to the push URL) still works.
    git(cwd, ["config", "remote.origin.url", "/nonexistent/remote.git"]);
    git(cwd, ["config", "remote.origin.pushurl", remote]);
    const before = git(cwd, ["rev-parse", "HEAD"]).trim();

    const result = await open();

    // The cached ref does show the upstream workflow change, but a failed fetch
    // must not be trusted to propose a rebase, so nothing is rebased
    // and the promotion is not failed by the fetch alone.
    expect(result).toMatchObject({ ok: true });
    expect(git(remote, ["rev-parse", BRANCH]).trim()).toBe(before);
  });
});
