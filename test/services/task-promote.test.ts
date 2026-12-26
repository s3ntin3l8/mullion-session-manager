import { describe, it, expect, vi, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { GitHubApiError } from "../../src/services/github.js";
import type * as GithubWrite from "../../src/services/github-write.js";
import type * as HostGit from "../../src/services/host-git.js";
import type * as WorkflowGate from "../../src/services/task-workflow-gate.js";
import {
  git,
  createGitRepoWithRemote,
  createBareRemote,
  baseTask,
  baseProject,
  CLEAN_REMOTE_STATUS,
} from "../helpers/task-promote.js";

const mockGetToken = vi.fn();
const mockResolveRepoRef = vi.fn();
const mockCreatePullRequest = vi.fn();
const mockFindPullRequestByHead = vi.fn();
const mockGetPullRequestByNumber = vi.fn();
const mockMarkPullRequestReadyForReview = vi.fn();
const mockClosePullRequest = vi.fn();
const mockUpdatePullRequestTitle = vi.fn();
const mockRecordGithubSyncError = vi.fn();
const mockClearGithubSyncError = vi.fn();
const mockGetRemoteHostClient = vi.fn();
const mockResolveWorkflowWriteToken = vi.fn();
const mockEvaluateWorkflowGate = vi.fn();
const mockRecordWorkflowHold = vi.fn();
const mockClearWorkflowHold = vi.fn();
const mockBroadcastTaskEvent = vi.fn();
const mockNotifyTaskNeedsAttention = vi.fn();

vi.mock("../../src/services/github-integration.js", () => ({
  resolveGitHubToken: mockGetToken,
  resolveWorkflowWriteToken: mockResolveWorkflowWriteToken,
}));
// The gate reads the worktree's diff and head and writes the task row; mocked
// like every other collaborator here (its own behavior is covered in
// task-workflow-gate.test.ts). Defaults to "clear" in beforeEach.
vi.mock("../../src/services/task-workflow-gate.js", async (importOriginal) => {
  // Only the functions are swapped; the real WORKFLOW_UNVERIFIED_PREFIX stays,
  // so the banner-clearing contract is pinned to the production constant.
  const actual = await importOriginal<typeof WorkflowGate>();
  return {
    ...actual,
    evaluateWorkflowGate: mockEvaluateWorkflowGate,
    recordWorkflowHold: mockRecordWorkflowHold,
    clearWorkflowHold: mockClearWorkflowHold,
  };
});
vi.mock("../../src/services/task-events.js", () => ({
  broadcastTaskEvent: mockBroadcastTaskEvent,
}));
vi.mock("../../src/services/push-delivery.js", () => ({
  notifyTaskNeedsAttention: mockNotifyTaskNeedsAttention,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GithubWrite>();
  return {
    ...actual,
    createPullRequest: mockCreatePullRequest,
    findPullRequestByHead: mockFindPullRequestByHead,
    getPullRequestByNumber: mockGetPullRequestByNumber,
    markPullRequestReadyForReview: mockMarkPullRequestReadyForReview,
    closePullRequest: mockClosePullRequest,
    updatePullRequestTitle: mockUpdatePullRequestTitle,
  };
});
// #485 — recordGithubSyncError/clearGithubSyncError touch app.db, which
// this file's fake `app` (`{ config: {} } as never`) doesn't have; mocked
// here the same way the other collaborators above are, so every existing
// test in this file keeps working without a real DB.
// Writes app.db, which the fake app here lacks.
vi.mock("../../src/services/task-push-record.js", () => ({ recordTaskPush: vi.fn() }));
vi.mock("../../src/services/task-github-sync.js", () => ({
  recordGithubSyncError: mockRecordGithubSyncError,
  clearGithubSyncError: mockClearGithubSyncError,
}));
// host-git.ts's own resolveHostGitStatus/resolveHostBaseRef/pushHostBranch
// stay real (task-promote.ts imports all four of host-git.ts's exports
// from this one module) — only resolveRepoRef is swapped for the mock, via
// `importOriginal`, now that it lives here (moved from github-webhook.ts).
vi.mock("../../src/services/host-git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof HostGit>();
  return {
    ...actual,
    resolveRepoRef: mockResolveRepoRef,
    // Real push, wrapped so a test can assert which token it was handed.
    pushHostBranch: vi.fn(actual.pushHostBranch),
  };
});
// #484 — host-git.ts's remote branch (for a project whose hostId isn't
// "local") resolves a real client via getRemoteHostClient(app, hostId),
// which needs a registered `hosts` row this file's fake `app` doesn't
// have. Mocked here, exactly like every other collaborator above, so a
// "remote-hosted project" test controls what that client returns rather
// than hitting a real DB lookup. Every non-remote test in this file never
// reaches this branch at all (host-git.ts's local path uses the real
// getGitStatus/resolveDefaultBaseRef/pushBranch, unaffected).
vi.mock("../../src/services/remote-host-client.js", () => ({
  getRemoteHostClient: mockGetRemoteHostClient,
  HostRequestError: class extends Error {
    statusCode: number;
    constructor(hostId: string, statusCode: number, body: string) {
      super(`Host ${hostId} rejected the request: HTTP ${statusCode}${body ? ` — ${body}` : ""}`);
      this.name = "HostRequestError";
      this.statusCode = statusCode;
    }
  },
  HostUnreachableError: class extends Error {
    constructor(hostId: string, cause: unknown) {
      super(
        `Host ${hostId} is unreachable: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      this.name = "HostUnreachableError";
    }
  },
}));

const { promoteTaskToPR } = await import("../../src/services/task-promote.js");
const { HostRequestError, HostUnreachableError } =
  await import("../../src/services/remote-host-client.js");

describe("promoteTaskToPR", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEvaluateWorkflowGate.mockResolvedValue({ kind: "clear" });
    mockGetToken.mockReturnValue("ghp_token");
    mockResolveRepoRef.mockResolvedValue({ owner: "test-owner", repo: "test-repo" });
    mockCreatePullRequest.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
    });
    mockUpdatePullRequestTitle.mockResolvedValue(undefined);
  });

  it("refuses when the task has no recorded worktree/branch", async () => {
    const result = await promoteTaskToPR({ config: {} } as never, baseTask(), baseProject());
    expect(result).toMatchObject({ ok: false, reason: "no-worktree" });
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
  });

  it("#484 — promotes a remote-hosted task through the remote host proxy", async () => {
    const mockClient = {
      git: {
        status: vi.fn().mockResolvedValue(CLEAN_REMOTE_STATUS),
        baseRef: vi.fn().mockResolvedValue({ baseRef: "main", sha: null }),
        pushBranch: vi.fn().mockResolvedValue({ ok: true }),
      },
    };
    mockGetRemoteHostClient.mockReturnValue(mockClient);

    const result = await promoteTaskToPR(
      { config: {} } as never,
      baseTask({
        worktreePath: "/remote/project/.mullion-worktrees/mullion-task-1",
        branchName: "mullion/task-1",
      }),
      baseProject({ hostId: "remote-host-1", cwd: "/remote/project" }),
    );

    expect(result).toMatchObject({ ok: true, prNumber: 9 });
    expect(mockClient.git.status).toHaveBeenCalledWith(
      "/remote/project/.mullion-worktrees/mullion-task-1",
      { fresh: true },
    );
    expect(mockClient.git.baseRef).toHaveBeenCalledWith("/remote/project");
    expect(mockClient.git.pushBranch).toHaveBeenCalledWith(
      "/remote/project/.mullion-worktrees/mullion-task-1",
      "mullion/task-1",
      "ghp_token",
    );
    expect(mockCreatePullRequest).toHaveBeenCalled();
  });

  it("#484 — surfaces remote-not-supported (not a generic failure) when the host's agent build predates the promotion proxy routes", async () => {
    mockGetRemoteHostClient.mockReturnValue({
      git: {
        status: vi.fn().mockRejectedValue(new HostRequestError("remote-host-1", 404, "")),
      },
    });

    const result = await promoteTaskToPR(
      { config: {} } as never,
      baseTask({
        worktreePath: "/remote/project/.mullion-worktrees/mullion-task-1",
        branchName: "mullion/task-1",
      }),
      baseProject({ hostId: "remote-host-1", cwd: "/remote/project" }),
    );

    expect(result).toMatchObject({ ok: false, reason: "remote-not-supported" });
    // Never even reaches token resolution/PR creation — the version-skew
    // failure is caught at the very first host-git.ts call.
    expect(mockGetToken).not.toHaveBeenCalled();
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
  });

  it("#484 — surfaces a retryable push-failed (not remote-not-supported) when the host is merely unreachable", async () => {
    mockGetRemoteHostClient.mockReturnValue({
      git: {
        status: vi
          .fn()
          .mockRejectedValue(new HostUnreachableError("remote-host-1", new Error("ECONNREFUSED"))),
      },
    });

    const result = await promoteTaskToPR(
      { config: {} } as never,
      baseTask({
        worktreePath: "/remote/project/.mullion-worktrees/mullion-task-1",
        branchName: "mullion/task-1",
      }),
      baseProject({ hostId: "remote-host-1", cwd: "/remote/project" }),
    );

    // "no-worktree" (-> 502 badGateway, retryable), not the durable-sounding
    // "remote-not-supported" — see preparePromotion's own comment on why
    // these two failure reasons are kept distinct.
    expect(result).toMatchObject({ ok: false, reason: "no-worktree" });
  });

  // Independent review, PR #590 — every prior remote-hosted push test in
  // this file mocks git.pushBranch as a success (or fails earlier, at
  // git.status/git.baseRef); pushForPromotion's own transport-
  // failure branches (host-git.ts's pushHostBranch returning ok:false, as
  // opposed to a git-level push failure) had no coverage until now.
  it("#484 — surfaces push-failed when the push itself hits an unreachable host, after status/base-ref both succeeded", async () => {
    mockGetRemoteHostClient.mockReturnValue({
      git: {
        status: vi.fn().mockResolvedValue(CLEAN_REMOTE_STATUS),
        baseRef: vi.fn().mockResolvedValue({ baseRef: "main", sha: null }),
        pushBranch: vi
          .fn()
          .mockRejectedValue(new HostUnreachableError("remote-host-1", new Error("ECONNREFUSED"))),
      },
    });

    const result = await promoteTaskToPR(
      { config: {} } as never,
      baseTask({
        worktreePath: "/remote/project/.mullion-worktrees/mullion-task-1",
        branchName: "mullion/task-1",
      }),
      baseProject({ hostId: "remote-host-1", cwd: "/remote/project" }),
    );

    expect(result).toMatchObject({ ok: false, reason: "push-failed" });
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(mockRecordGithubSyncError).toHaveBeenCalledWith(
      expect.anything(),
      1,
      expect.stringContaining("Could not reach the task's host"),
    );
  });

  it("#484 — surfaces push-failed (not remote-not-supported) when the push route itself is version-skewed", async () => {
    mockGetRemoteHostClient.mockReturnValue({
      git: {
        status: vi.fn().mockResolvedValue(CLEAN_REMOTE_STATUS),
        baseRef: vi.fn().mockResolvedValue({ baseRef: "main", sha: null }),
        pushBranch: vi.fn().mockRejectedValue(new HostRequestError("remote-host-1", 404, "")),
      },
    });

    const result = await promoteTaskToPR(
      { config: {} } as never,
      baseTask({
        worktreePath: "/remote/project/.mullion-worktrees/mullion-task-1",
        branchName: "mullion/task-1",
      }),
      baseProject({ hostId: "remote-host-1", cwd: "/remote/project" }),
    );

    // The version-skew reason is only meaningful for the FIRST call
    // (preparePromotion's own status check) — by the time push runs, the
    // status/base-ref calls already succeeded against this same host, so a
    // 404 here is surfaced as push-failed, not a re-diagnosed
    // remote-not-supported.
    expect(result).toMatchObject({ ok: false, reason: "push-failed" });
  });

  it("refuses when the worktree has uncommitted changes", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    fs.writeFileSync(path.join(cwd, "dirty.txt"), "uncommitted");

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "dirty-tree" });
    expect(mockCreatePullRequest).not.toHaveBeenCalled();

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses when no GitHub token is connected", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockGetToken.mockReturnValue(null);

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "no-token" });
    // #485 — a promotion failure that reaches (or fails to reach) GitHub
    // now durably records githubSyncError, not just the transient HTTP
    // response the caller returns.
    expect(mockRecordGithubSyncError).toHaveBeenCalledWith(
      expect.anything(),
      task.id,
      expect.stringContaining("No GitHub token"),
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("classifies a 403 push as permanent: push-forbidden with an actionable detail (#2104)", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    fs.writeFileSync(path.join(cwd, "b.txt"), "b");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "work", "--no-verify"]);
    // A pre-receive hook standing in for GitHub's own 403.
    const hook = path.join(remote, "hooks", "pre-receive");
    fs.writeFileSync(
      hook,
      "#!/bin/sh\necho 'remote: Permission to acme/widgets.git denied to mullion-session-manager[bot].' >&2\nexit 1\n",
    );
    fs.chmodSync(hook, 0o755);

    const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({
      ok: false,
      reason: "push-forbidden",
      // Names who was refused and where, instead of assuming it was the App.
      detail: expect.stringMatching(
        /mullion-session-manager\[bot\] has no write access to acme\/widgets.*Contents: write/,
      ),
    });
    expect(mockRecordGithubSyncError).toHaveBeenCalledWith(
      expect.anything(),
      7,
      expect.stringContaining("Contents: write"),
    );
    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("names a multi-word identity in full (an SSH deploy key) in the 403 detail (#2104)", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    fs.writeFileSync(path.join(cwd, "b.txt"), "b");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "work", "--no-verify"]);
    const hook = path.join(remote, "hooks", "pre-receive");
    fs.writeFileSync(
      hook,
      "#!/bin/sh\necho 'ERROR: Permission to acme/widgets.git denied to deploy key.' >&2\nexit 1\n",
    );
    fs.chmodSync(hook, 0o755);

    const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({
      ok: false,
      reason: "push-forbidden",
      detail: expect.stringContaining("deploy key has no write access to acme/widgets"),
    });
    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("keeps a bare HTTP 403 (rate limit, SSO block) as an ordinary push-failed, not permanent (#2104)", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    fs.writeFileSync(path.join(cwd, "b.txt"), "b");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "work", "--no-verify"]);
    const hook = path.join(remote, "hooks", "pre-receive");
    fs.writeFileSync(
      hook,
      "#!/bin/sh\necho 'fatal: unable to access the remote: The requested URL returned error: 403' >&2\nexit 1\n",
    );
    fs.chmodSync(hook, 0o755);

    const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "push-failed" });
    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses when the project's GitHub repo can't be resolved", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockResolveRepoRef.mockResolvedValue(null);

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "no-repo" });

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses when the push fails (e.g. an unreachable/misconfigured remote)", async () => {
    // Base-ref resolution now runs BEFORE the push (Hermes review, PR
    // #475), and resolveDefaultBaseRef can succeed off the LOCAL
    // origin/main tracking ref alone (it only best-effort-fetches, then
    // falls back to whatever's already resolvable locally) — so this test
    // establishes a real remote-tracking ref first via
    // createGitRepoWithRemote's own `git push origin main`, THEN breaks
    // the remote, so resolveDefaultBaseRef still succeeds locally while
    // the actual pushBranch call fails against the now-unreachable origin.
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    git(cwd, ["remote", "set-url", "origin", "/nonexistent/remote/path.git"]);

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "push-failed" });
    expect(mockCreatePullRequest).not.toHaveBeenCalled();

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses cleanly when the default base branch can't be determined at all — nothing pushed yet", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-promote-test-nobase-"));
    git(cwd, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(cwd, "a.txt"), "a");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "initial", "--no-verify"]);
    git(cwd, ["remote", "add", "origin", "/nonexistent/remote/path.git"]);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "pr-create-failed" });
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    // #495 Hermes review, second pass — this is a purely local git
    // resolution failure, not a GitHub write/scope problem; recording it
    // as a "GitHub sync" error would misdirect a user toward re-checking
    // their token.
    expect(mockRecordGithubSyncError).not.toHaveBeenCalled();

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("pushes, creates the PR against the repo's current default branch, and returns its url", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    fs.writeFileSync(path.join(cwd, "b.txt"), "b");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "work", "--no-verify"]);

    const task = baseTask({
      id: 42,
      title: "Fix the thing",
      body: "Detailed description",
      worktreePath: cwd,
      branchName: "mullion/task-1",
    });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toEqual({
      ok: true,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prNumber: 9,
    });
    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      expect.objectContaining({
        title: "Fix the thing",
        head: "mullion/task-1",
        base: "main",
        body: expect.stringContaining("Detailed description"),
        // approve's own fallback create (no draft already open) opens
        // ready-for-review directly — there's nothing left to wait on.
        draft: false,
      }),
    );
    // Landed in the remote — the push actually happened, not just claimed.
    const branches = git(remote, ["branch", "--list", "mullion/task-1"]);
    expect(branches).toContain("mullion/task-1");
    // #485 — a successful promotion clears any stale sync error.
    expect(mockClearGithubSyncError).toHaveBeenCalledWith(expect.anything(), task.id);

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // #761 — the agent-supplied Conventional Commits title, when present,
  // wins over the raw task title.
  it("uses task.prTitle for the PR title when it's set", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({
      title: "Fix the thing",
      prTitle: "fix(widget): stop it exploding on Tuesdays",
      worktreePath: cwd,
      branchName: "mullion/task-1",
    });
    await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      expect.objectContaining({ title: "fix(widget): stop it exploding on Tuesdays" }),
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Absent (feature off, or a malformed/unreadable write that
  // task-reconciler.ts's ingest step already rejected) falls back to the
  // raw task title — never blocks promotion on this.
  it("falls back to the raw task title when task.prTitle is null", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({
      title: "Fix the thing",
      prTitle: null,
      worktreePath: cwd,
      branchName: "mullion/task-1",
    });
    await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      expect.objectContaining({ title: "Fix the thing" }),
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // resolvePrTitle (task-prompt.ts) — an already-conventional issue title
  // wins over a worker-supplied prTitle, not the other way around. This is
  // what makes the release-please auto-enable sweep
  // (project-release-please.ts) safe to write over a stored `0`: a repo
  // whose issue titles were already fine sees no behavior change.
  it("prefers an already-conventional task.title over a set task.prTitle", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({
      title: "fix(tasks): stop it exploding on Tuesdays",
      prTitle: "chore: unrelated worker guess",
      worktreePath: cwd,
      branchName: "mullion/task-1",
    });
    await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      expect.objectContaining({ title: "fix(tasks): stop it exploding on Tuesdays" }),
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("includes 'Closes #N' in the PR body for an issue-linked task, and omits it for a local task", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1", issueNumber: 42 });
    await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      expect.objectContaining({ body: expect.stringContaining("Closes #42") }),
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("still promotes a local task (no linked issue) — it just gets a PR with no 'Closes #N'", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1", issueNumber: null });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result.ok).toBe(true);
    const [, , , params] = mockCreatePullRequest.mock.calls[0];
    expect(params.body).not.toContain("Closes #");

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("surfaces a PR-creation failure (e.g. GitHubWriteScopeError) as pr-create-failed after the branch has already been pushed", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockCreatePullRequest.mockRejectedValue(new Error("HTTP 403 — insufficient scope"));

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "pr-create-failed" });
    expect((result as { detail?: string }).detail).toContain("insufficient scope");
    // The push already landed even though PR creation failed — approve
    // stays retryable rather than the branch getting silently lost.
    const branches = git(remote, ["branch", "--list", "mullion/task-1"]);
    expect(branches).toContain("mullion/task-1");
    // #485 — durably recorded, not just returned in this HTTP response.
    expect(mockRecordGithubSyncError).toHaveBeenCalledWith(
      expect.anything(),
      task.id,
      expect.stringContaining("insufficient scope"),
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("#486 — resolves a createPullRequest 422 (PR already exists) to the existing PR instead of failing, without a second push/create", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockCreatePullRequest.mockRejectedValue(
      new GitHubApiError(
        "A pull request already exists for test-owner:mullion/task-1 (HTTP 422)",
        422,
      ),
    );
    mockFindPullRequestByHead.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
      nodeId: "PR_node9",
      draft: false,
    });

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toEqual({
      ok: true,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prNumber: 9,
    });
    expect(mockCreatePullRequest).toHaveBeenCalledTimes(1);
    expect(mockFindPullRequestByHead).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      "test-owner:mullion/task-1",
    );
    expect(mockMarkPullRequestReadyForReview).not.toHaveBeenCalled();

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Hermes review, PR #574 (finding #1) — approve's 422-recovery can resolve
  // to openDraftPRForTask's own draft PR for the same head branch (a race
  // between the reconciler's best-effort draft-open and approve's fallback
  // create). Approve wants draft: false, so recovering a still-draft PR must
  // mark it ready before returning ok:true — otherwise the task flips to
  // "done" with a PR hermes.yml's draft gate will never let Hermes review.
  it("#486/#574 — a 422-recovered PR that's still a draft gets marked ready when the caller wanted draft: false", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockCreatePullRequest.mockRejectedValue(
      new GitHubApiError(
        "A pull request already exists for test-owner:mullion/task-1 (HTTP 422)",
        422,
      ),
    );
    mockFindPullRequestByHead.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
      nodeId: "PR_node9",
      draft: true,
    });
    mockMarkPullRequestReadyForReview.mockResolvedValue(undefined);

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toEqual({
      ok: true,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prNumber: 9,
    });
    expect(mockMarkPullRequestReadyForReview).toHaveBeenCalledWith("ghp_token", "PR_node9");

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("#486/#574 — a mark-ready failure during 422-recovery surfaces as pr-create-failed instead of a false ok:true", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockCreatePullRequest.mockRejectedValue(
      new GitHubApiError(
        "A pull request already exists for test-owner:mullion/task-1 (HTTP 422)",
        422,
      ),
    );
    mockFindPullRequestByHead.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
      nodeId: "PR_node9",
      draft: true,
    });
    mockMarkPullRequestReadyForReview.mockRejectedValue(new Error("HTTP 403 — insufficient scope"));

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "pr-create-failed" });
    expect(mockRecordGithubSyncError).toHaveBeenCalledWith(
      expect.anything(),
      task.id,
      expect.stringContaining("insufficient scope"),
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // #782 — the 422-adopt path is the one caller of createOrRecoverPR that
  // can land an already-existing PR number without ever having gone
  // through openDraftPRForTask's own re-entry PATCH first (a human's
  // out-of-band PR for the same branch, or a duplicate-create race), so it
  // needs its own compare-then-PATCH — a fresh-review finding on this PR.
  it("PATCHes the title when 422-adopting an existing PR whose title differs from tasks.prTitle (#782)", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockCreatePullRequest.mockRejectedValue(
      new GitHubApiError(
        "A pull request already exists for test-owner:mullion/task-1 (HTTP 422)",
        422,
      ),
    );
    mockFindPullRequestByHead.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
      nodeId: "PR_node9",
      draft: false,
      title: "docs: old title",
    });

    const task = baseTask({
      worktreePath: cwd,
      branchName: "mullion/task-1",
      prTitle: "feat: new title",
    });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toEqual({
      ok: true,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prNumber: 9,
    });
    expect(mockUpdatePullRequestTitle).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      9,
      "feat: new title",
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("does NOT PATCH the title when 422-adopting an existing PR whose title already matches (#782)", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockCreatePullRequest.mockRejectedValue(
      new GitHubApiError(
        "A pull request already exists for test-owner:mullion/task-1 (HTTP 422)",
        422,
      ),
    );
    mockFindPullRequestByHead.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
      nodeId: "PR_node9",
      draft: false,
      title: "feat: same title",
    });

    const task = baseTask({
      worktreePath: cwd,
      branchName: "mullion/task-1",
      prTitle: "feat: same title",
    });
    await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(mockUpdatePullRequestTitle).not.toHaveBeenCalled();

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("#486 — a 422 that findPullRequestByHead can't resolve to an existing PR still falls back to pr-create-failed", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockCreatePullRequest.mockRejectedValue(
      new GitHubApiError("A pull request already exists (HTTP 422)", 422),
    );
    mockFindPullRequestByHead.mockResolvedValue(null);

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "pr-create-failed" });

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
});
