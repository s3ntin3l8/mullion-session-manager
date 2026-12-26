import { describe, it, expect, vi, beforeEach } from "vitest";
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
const mockRecordTaskPush = vi.fn();
vi.mock("../../src/services/task-push-record.js", () => ({ recordTaskPush: mockRecordTaskPush }));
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

const { promoteTaskToPR, openDraftPRForTask, closeDraftPRForTask } =
  await import("../../src/services/task-promote.js");
const { HostRequestError } = await import("../../src/services/remote-host-client.js");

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

  describe("when a draft PR is already open (task.prNumber set)", () => {
    beforeEach(() => {
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
        nodeId: "PR_node9",
        draft: true,
      });
      mockMarkPullRequestReadyForReview.mockResolvedValue(undefined);
      mockUpdatePullRequestTitle.mockResolvedValue(undefined);
    });

    it("pushes new commits, then marks the existing PR ready — never calls createPullRequest", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      fs.writeFileSync(path.join(cwd, "round2.txt"), "round 2 fix");
      git(cwd, ["add", "-A"]);
      git(cwd, ["commit", "-m", "address review", "--no-verify"]);

      const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1", prNumber: 9 });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result).toEqual({
        ok: true,
        prUrl: "https://github.com/test-owner/test-repo/pull/9",
        prNumber: 9,
      });
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      expect(mockGetPullRequestByNumber).toHaveBeenCalledWith(
        "ghp_token",
        "test-owner",
        "test-repo",
        9,
      );
      expect(mockMarkPullRequestReadyForReview).toHaveBeenCalledWith("ghp_token", "PR_node9");
      // The round-2 commit actually reached the remote — mark-ready alone
      // (a GraphQL mutation) never pushes anything.
      const log = git(remote, ["log", "mullion/task-1", "--oneline"]);
      expect(log).toContain("address review");
      // #4570 — the commit that reached the remote is what is recorded.
      expect(mockRecordTaskPush).toHaveBeenCalledWith(
        expect.anything(),
        task.id,
        git(cwd, ["rev-parse", "HEAD"]).trim(),
      );

      fs.rmSync(remote, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("surfaces a mark-ready failure as pr-create-failed after the push already landed", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      mockMarkPullRequestReadyForReview.mockRejectedValue(
        new Error("HTTP 403 — insufficient scope"),
      );

      const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1", prNumber: 9 });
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

    // Hermes review, PR #574 — task.prNumber can point at an already
    // ready-for-review PR (a prior approve attempt's mark-ready succeeded
    // but crashed before returning, or a 422-recovery elsewhere resolved to
    // a non-draft). Calling the mutation again errors on GitHub's side.
    it("skips the mark-ready mutation entirely when the PR is already ready for review", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
        nodeId: "PR_node9",
        draft: false,
      });

      const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1", prNumber: 9 });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result).toEqual({
        ok: true,
        prUrl: "https://github.com/test-owner/test-repo/pull/9",
        prNumber: 9,
      });
      expect(mockMarkPullRequestReadyForReview).not.toHaveBeenCalled();

      fs.rmSync(remote, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    // #782 — a later auto-return round can rewrite tasks.prTitle with a
    // changed Conventional Commits type; nothing previously re-synced that
    // to the live GitHub PR title (and therefore the eventual squash-merge
    // commit message). This describe block already fetches `pr` via
    // getPullRequestByNumber, so the fix compares against `pr.title` — zero
    // extra API calls in the common (unchanged) case.
    it("PATCHes the PR title when tasks.prTitle differs from the live GitHub title (#782)", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
        nodeId: "PR_node9",
        draft: true,
        title: "docs: old title",
      });

      const task = baseTask({
        worktreePath: cwd,
        branchName: "mullion/task-1",
        prNumber: 9,
        prTitle: "feat: new title",
      });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result.ok).toBe(true);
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

    it("does NOT PATCH the title when tasks.prTitle already matches the live GitHub title (#782)", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
        nodeId: "PR_node9",
        draft: true,
        title: "feat: same title",
      });

      const task = baseTask({
        worktreePath: cwd,
        branchName: "mullion/task-1",
        prNumber: 9,
        prTitle: "feat: same title",
      });
      await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(mockUpdatePullRequestTitle).not.toHaveBeenCalled();

      fs.rmSync(remote, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("does NOT PATCH the title when tasks.prTitle is null (#782)", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
        nodeId: "PR_node9",
        draft: true,
        title: "raw task title",
      });

      const task = baseTask({
        worktreePath: cwd,
        branchName: "mullion/task-1",
        prNumber: 9,
        prTitle: null,
      });
      await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(mockUpdatePullRequestTitle).not.toHaveBeenCalled();

      fs.rmSync(remote, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    // resolvePrTitle (task-prompt.ts) — a later auto-return round must not
    // PATCH an already-conventional issue title back to a worker-supplied
    // tasks.prTitle. This is the trap the release-please auto-enable sweep
    // (project-release-please.ts) creates if missed: a repo whose issue
    // titles were already conventional would otherwise have its correct
    // title clobbered by the worker's own guess on the very next round.
    it("does NOT PATCH an already-conventional live title back to tasks.prTitle (#782)", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
        nodeId: "PR_node9",
        draft: true,
        title: "fix(tasks): stop it exploding on Tuesdays",
      });

      const task = baseTask({
        title: "fix(tasks): stop it exploding on Tuesdays",
        worktreePath: cwd,
        branchName: "mullion/task-1",
        prNumber: 9,
        prTitle: "chore: unrelated worker guess",
      });
      await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(mockUpdatePullRequestTitle).not.toHaveBeenCalled();

      fs.rmSync(remote, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("a title-PATCH failure doesn't fail the promotion (#782)", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
        nodeId: "PR_node9",
        draft: true,
        title: "docs: old title",
      });
      mockUpdatePullRequestTitle.mockRejectedValue(new Error("HTTP 403 — insufficient scope"));
      const warnSpy = vi.fn();

      const task = baseTask({
        worktreePath: cwd,
        branchName: "mullion/task-1",
        prNumber: 9,
        prTitle: "feat: new title",
      });
      const result = await promoteTaskToPR(
        { config: {}, log: { warn: warnSpy } } as never,
        task,
        baseProject({ cwd }),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: task.id, prNumber: 9 }),
        expect.stringContaining("failed to re-sync the PR title"),
      );

      expect(result).toEqual({
        ok: true,
        prUrl: "https://github.com/test-owner/test-repo/pull/9",
        prNumber: 9,
      });

      fs.rmSync(remote, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    });
  });
});

describe("openDraftPRForTask", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The workflow gate is consulted here too; reset it so these tests do not
    // depend on an earlier describe having set it (order-independent).
    mockEvaluateWorkflowGate.mockResolvedValue({ kind: "clear" });
    mockGetToken.mockReturnValue("ghp_token");
    mockResolveRepoRef.mockResolvedValue({ owner: "test-owner", repo: "test-repo" });
    mockCreatePullRequest.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
    });
    mockUpdatePullRequestTitle.mockResolvedValue(undefined);
  });

  it("opens a draft PR when the task has no prNumber yet", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await openDraftPRForTask({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toEqual({
      ok: true,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prNumber: 9,
    });
    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      expect.objectContaining({ draft: true }),
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("on re-entry (prNumber already set), only pushes — never calls createPullRequest again", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    fs.writeFileSync(path.join(cwd, "round2.txt"), "round 2 fix");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "address review", "--no-verify"]);

    const task = baseTask({
      worktreePath: cwd,
      branchName: "mullion/task-1",
      prNumber: 9,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
    });
    const result = await openDraftPRForTask({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toEqual({
      ok: true,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prNumber: 9,
    });
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    const log = git(remote, ["log", "mullion/task-1", "--oneline"]);
    expect(log).toContain("address review");

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // #782 — this branch makes no other GitHub call (it returns
  // task.prUrl/prNumber straight from the DB row), so it takes a bare
  // PATCH rather than a GET-then-compare like promoteTaskToPR's own branch.
  it("PATCHes the title on re-entry when tasks.prTitle is set (#782)", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({
      worktreePath: cwd,
      branchName: "mullion/task-1",
      prNumber: 9,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prTitle: "feat: new title",
    });
    const result = await openDraftPRForTask({ config: {} } as never, task, baseProject({ cwd }));

    expect(result.ok).toBe(true);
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

  it("does NOT PATCH the title on re-entry when tasks.prTitle is null (#782)", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({
      worktreePath: cwd,
      branchName: "mullion/task-1",
      prNumber: 9,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prTitle: null,
    });
    await openDraftPRForTask({ config: {} } as never, task, baseProject({ cwd }));

    expect(mockUpdatePullRequestTitle).not.toHaveBeenCalled();

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // resolvePrTitle — a re-entry PATCH must use the already-conventional
  // issue title, not the worker's own guess, when both are present.
  it("PATCHes with the already-conventional issue title, not tasks.prTitle, on re-entry", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);

    const task = baseTask({
      title: "fix(tasks): stop it exploding on Tuesdays",
      worktreePath: cwd,
      branchName: "mullion/task-1",
      prNumber: 9,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prTitle: "chore: unrelated worker guess",
    });
    await openDraftPRForTask({ config: {} } as never, task, baseProject({ cwd }));

    expect(mockUpdatePullRequestTitle).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      9,
      "fix(tasks): stop it exploding on Tuesdays",
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("a title-PATCH failure on re-entry doesn't fail the promotion (#782)", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockUpdatePullRequestTitle.mockRejectedValue(new Error("HTTP 403 — insufficient scope"));
    const warnSpy = vi.fn();

    const task = baseTask({
      worktreePath: cwd,
      branchName: "mullion/task-1",
      prNumber: 9,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prTitle: "feat: new title",
    });
    const result = await openDraftPRForTask(
      { config: {}, log: { warn: warnSpy } } as never,
      task,
      baseProject({ cwd }),
    );

    expect(result).toEqual({
      ok: true,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prNumber: 9,
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: task.id, prNumber: 9 }),
      expect.stringContaining("failed to re-sync the PR title"),
    );

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("#484 — opens a draft PR for a remote-hosted task through the remote host proxy", async () => {
    const mockClient = {
      git: {
        status: vi.fn().mockResolvedValue(CLEAN_REMOTE_STATUS),
        baseRef: vi.fn().mockResolvedValue({ baseRef: "main", sha: null }),
        pushBranch: vi.fn().mockResolvedValue({ ok: true }),
      },
    };
    mockGetRemoteHostClient.mockReturnValue(mockClient);

    const result = await openDraftPRForTask(
      { config: {} } as never,
      baseTask({
        worktreePath: "/remote/project/.mullion-worktrees/mullion-task-1",
        branchName: "mullion/task-1",
      }),
      baseProject({ hostId: "remote-host-1", cwd: "/remote/project" }),
    );

    expect(result).toMatchObject({ ok: true, prNumber: 9 });
    expect(mockCreatePullRequest).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      expect.objectContaining({ draft: true }),
    );
  });

  it("#484 — surfaces remote-not-supported without recording a sync error, when the host's agent build predates the proxy routes (version skew, not a real sync problem)", async () => {
    mockGetRemoteHostClient.mockReturnValue({
      git: {
        status: vi.fn().mockRejectedValue(new HostRequestError("remote-host-1", 404, "")),
      },
    });

    const result = await openDraftPRForTask(
      { config: {} } as never,
      baseTask({
        worktreePath: "/remote/project/.mullion-worktrees/mullion-task-1",
        branchName: "mullion/task-1",
      }),
      baseProject({ hostId: "remote-host-1", cwd: "/remote/project" }),
    );
    expect(result).toMatchObject({ ok: false, reason: "remote-not-supported" });
    expect(mockRecordGithubSyncError).not.toHaveBeenCalled();
  });

  it("skips the PR (dirty-tree) rather than failing when the worktree has uncommitted changes", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    fs.writeFileSync(path.join(cwd, "dirty.txt"), "uncommitted");

    const task = baseTask({ worktreePath: cwd, branchName: "mullion/task-1" });
    const result = await openDraftPRForTask({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toMatchObject({ ok: false, reason: "dirty-tree" });
    expect(mockCreatePullRequest).not.toHaveBeenCalled();

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // #972 — a row can still carry prNumber set with prUrl null (a retry
  // that predates retryTask clearing both together). Asserting the null
  // prUrl non-null would hand `null` back to maybeOpenDraftPR, which writes
  // the result straight into tasks.prUrl — re-affirming the bad pair
  // forever instead of repairing it.
  it("fetches the live PR URL to repair a row with prNumber set but prUrl null (#972)", async () => {
    const remote = createBareRemote();
    const cwd = createGitRepoWithRemote(remote);
    git(cwd, ["checkout", "-b", "mullion/task-1"]);
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/test-owner/test-repo/pull/9",
      draft: true,
      title: "old title",
    });

    const task = baseTask({
      worktreePath: cwd,
      branchName: "mullion/task-1",
      prNumber: 9,
      prUrl: null,
    });
    const result = await openDraftPRForTask({ config: {} } as never, task, baseProject({ cwd }));

    expect(result).toEqual({
      ok: true,
      prUrl: "https://github.com/test-owner/test-repo/pull/9",
      prNumber: 9,
    });
    expect(mockGetPullRequestByNumber).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      9,
    );
    expect(mockCreatePullRequest).not.toHaveBeenCalled();

    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
});

describe("closeDraftPRForTask", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetToken.mockReturnValue("ghp_token");
    mockResolveRepoRef.mockResolvedValue({ owner: "test-owner", repo: "test-repo" });
    mockClosePullRequest.mockResolvedValue(undefined);
  });

  it("closes the PR when the task has a recorded prNumber", async () => {
    const task = baseTask({ prNumber: 9 });
    await closeDraftPRForTask({ config: {} } as never, task, baseProject());

    expect(mockClosePullRequest).toHaveBeenCalledWith("ghp_token", "test-owner", "test-repo", 9);
    expect(mockClearGithubSyncError).toHaveBeenCalledWith(expect.anything(), task.id);
  });

  it("no-ops when the task never got a PR", async () => {
    const task = baseTask({ prNumber: null });
    await closeDraftPRForTask({ config: {} } as never, task, baseProject());

    expect(mockClosePullRequest).not.toHaveBeenCalled();
  });

  it("#484 — closes the PR for a remote-hosted project too (a pure GitHub API write, no host guard)", async () => {
    const task = baseTask({ prNumber: 9 });
    await closeDraftPRForTask(
      { config: {} } as never,
      task,
      baseProject({ hostId: "remote-host-1" }),
    );

    expect(mockClosePullRequest).toHaveBeenCalledWith("ghp_token", "test-owner", "test-repo", 9);
  });

  it("records a sync error, rather than throwing, when the close write fails", async () => {
    mockClosePullRequest.mockRejectedValue(new Error("HTTP 403 — insufficient scope"));
    const task = baseTask({ prNumber: 9 });

    await expect(
      closeDraftPRForTask({ config: {} } as never, task, baseProject()),
    ).resolves.toBeUndefined();
    expect(mockRecordGithubSyncError).toHaveBeenCalledWith(
      expect.anything(),
      task.id,
      expect.stringContaining("insufficient scope"),
    );
  });
});
