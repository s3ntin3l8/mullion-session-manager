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

const { promoteTaskToPR, openDraftPRForTask } = await import("../../src/services/task-promote.js");
const { WORKFLOW_UNVERIFIED_PREFIX } = await import("../../src/services/task-workflow-gate.js");
const { pushHostBranch } = await import("../../src/services/host-git.js");
const spiedPushHostBranch = vi.mocked(pushHostBranch);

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

  describe("workflow-change approval gate", () => {
    function workflowRepo() {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      fs.mkdirSync(path.join(cwd, ".github", "workflows"), { recursive: true });
      fs.writeFileSync(path.join(cwd, ".github", "workflows", "ci.yml"), "name: ci\n");
      git(cwd, ["add", "-A"]);
      git(cwd, ["commit", "-m", "touch ci", "--no-verify"]);
      return { remote, cwd };
    }
    const cleanup = (...dirs: string[]) =>
      dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));

    it("holds a workflow edit: records it, pushes nothing, resolves no token", async () => {
      const { remote, cwd } = workflowRepo();
      const change = { sha: "a".repeat(40), files: [".github/workflows/ci.yml"] };
      mockEvaluateWorkflowGate.mockResolvedValue({ kind: "held", change });

      const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result).toMatchObject({ ok: false, reason: "workflow-approval-required" });
      expect(mockRecordWorkflowHold).toHaveBeenCalledWith(expect.anything(), 7, change);
      // A hold is an expected operator gate, not a failed GitHub write: the
      // dedicated workflowChange field carries it, not the sync-error banner.
      expect(mockRecordGithubSyncError).not.toHaveBeenCalled();
      expect(mockGetToken).not.toHaveBeenCalled();
      expect(mockResolveWorkflowWriteToken).not.toHaveBeenCalled();
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      // Nothing reached the remote: the task branch was never pushed.
      expect(git(remote, ["branch", "--list", "mullion/task-1"]).trim()).toBe("");
      cleanup(remote, cwd);
    });

    it("a hold drops only the gate's own unverified banner, not an unrelated sync error", async () => {
      const { remote, cwd } = workflowRepo();
      const change = { sha: "a".repeat(40), files: [".github/workflows/ci.yml"] };
      mockEvaluateWorkflowGate.mockResolvedValue({ kind: "held", change });
      const ctx = { config: {} } as never;

      mockClearGithubSyncError.mockClear();
      await promoteTaskToPR(
        ctx,
        baseTask({
          id: 7,
          worktreePath: cwd,
          branchName: "mullion/task-1",
          githubSyncError: "HTTP 500 from GitHub while labelling",
        }),
        baseProject({ cwd }),
      );
      expect(mockClearGithubSyncError).not.toHaveBeenCalled();

      await promoteTaskToPR(
        ctx,
        baseTask({
          id: 7,
          worktreePath: cwd,
          branchName: "mullion/task-1",
          githubSyncError: `${WORKFLOW_UNVERIFIED_PREFIX} — the diff could not be read`,
        }),
        baseProject({ cwd }),
      );
      expect(mockClearGithubSyncError).toHaveBeenCalledWith(expect.anything(), 7);
      cleanup(remote, cwd);
    });

    it("announces a NEW hold once: doorbell plus one notification, and nothing for a repeat of the same head (#2108)", async () => {
      const { remote, cwd } = workflowRepo();
      const change = { sha: "a".repeat(40), files: [".github/workflows/ci.yml"] };
      mockEvaluateWorkflowGate.mockResolvedValue({ kind: "held", change });
      mockNotifyTaskNeedsAttention.mockReset().mockResolvedValue(undefined);
      mockBroadcastTaskEvent.mockClear();
      const task = baseTask({
        id: 7,
        projectId: 3,
        worktreePath: cwd,
        branchName: "mullion/task-1",
      });

      // First sighting of this head: recordWorkflowHold says it is new.
      mockRecordWorkflowHold.mockReturnValueOnce(true);
      await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));
      expect(mockBroadcastTaskEvent).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: 7, projectId: 3, kind: "workflow-hold" }),
      );
      expect(mockNotifyTaskNeedsAttention).toHaveBeenCalledTimes(1);
      expect(mockNotifyTaskNeedsAttention).toHaveBeenCalledWith(
        expect.anything(),
        7,
        expect.stringContaining("workflow change needs your approval"),
      );

      // The retry sweep re-holds the same head: no second ring, no second push.
      mockRecordWorkflowHold.mockReturnValueOnce(false);
      await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));
      expect(mockBroadcastTaskEvent).toHaveBeenCalledTimes(1);
      expect(mockNotifyTaskNeedsAttention).toHaveBeenCalledTimes(1);
      cleanup(remote, cwd);
    });

    it("a failed notification does not fail the hold", async () => {
      const { remote, cwd } = workflowRepo();
      mockEvaluateWorkflowGate.mockResolvedValue({
        kind: "held",
        change: { sha: "c".repeat(40), files: [".github/workflows/ci.yml"] },
      });
      mockRecordWorkflowHold.mockReturnValueOnce(true);
      mockNotifyTaskNeedsAttention.mockReset().mockRejectedValue(new Error("push service down"));
      const warn = vi.fn();
      const task = baseTask({ id: 8, worktreePath: cwd, branchName: "mullion/task-1" });

      const result = await promoteTaskToPR(
        { config: {}, log: { warn } } as never,
        task,
        baseProject({ cwd }),
      );

      expect(result).toMatchObject({ ok: false, reason: "workflow-approval-required" });
      await vi.waitFor(() => expect(warn).toHaveBeenCalled());
      cleanup(remote, cwd);
    });

    it("an approved head pushes under the elevated token but uses the ordinary token for PR calls", async () => {
      const { remote, cwd } = workflowRepo();
      mockEvaluateWorkflowGate.mockResolvedValue({ kind: "approved", sha: "a".repeat(40) });
      mockResolveWorkflowWriteToken.mockResolvedValue({ ok: true, token: "ghs_elevated" });

      const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result).toMatchObject({ ok: true, prNumber: 9 });
      expect(mockResolveWorkflowWriteToken).toHaveBeenCalledTimes(1);
      // An approval carried forward to a newer head may follow a hold
      // recorded for that head; the approved push drops it.
      expect(mockClearWorkflowHold).toHaveBeenCalledWith(expect.anything(), task);
      // The push itself carried the elevated token, not the ordinary one.
      expect(spiedPushHostBranch).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        cwd,
        "mullion/task-1",
        "ghs_elevated",
      );
      // The elevated token is for the branch push alone, never the PR API calls.
      expect(mockCreatePullRequest).toHaveBeenCalledWith(
        "ghp_token",
        "test-owner",
        "test-repo",
        expect.anything(),
      );
      expect(git(remote, ["branch", "--list", "mullion/task-1"]).trim()).toContain(
        "mullion/task-1",
      );
      cleanup(remote, cwd);
    });

    it.each([
      ["openDraftPRForTask", "a new PR", null],
      ["openDraftPRForTask", "an existing PR", 9],
      ["promoteTaskToPR", "a new PR", null],
      ["promoteTaskToPR", "an existing PR", 9],
    ] as const)(
      "%s pushes %s under the elevated token (all four call sites)",
      async (entry, _label, prNumber) => {
        const { remote, cwd } = workflowRepo();
        mockEvaluateWorkflowGate.mockResolvedValue({ kind: "approved", sha: "a".repeat(40) });
        mockResolveWorkflowWriteToken.mockResolvedValue({ ok: true, token: "ghs_elevated" });
        mockGetPullRequestByNumber.mockResolvedValue({
          state: "open",
          merged: false,
          draft: false,
          title: "t",
        });
        mockMarkPullRequestReadyForReview.mockResolvedValue(undefined);
        spiedPushHostBranch.mockClear();

        const task = baseTask({
          id: 7,
          worktreePath: cwd,
          branchName: "mullion/task-1",
          prNumber,
          prUrl: prNumber === null ? null : "https://github.com/test-owner/test-repo/pull/9",
        });
        const fn = entry === "openDraftPRForTask" ? openDraftPRForTask : promoteTaskToPR;
        await fn({ config: {}, log: { warn: vi.fn() } } as never, task, baseProject({ cwd }));

        expect(spiedPushHostBranch).toHaveBeenCalledTimes(1);
        expect(spiedPushHostBranch).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          cwd,
          "mullion/task-1",
          "ghs_elevated",
        );
        cleanup(remote, cwd);
      },
    );

    it("re-verifies after minting: a commit that lands during the mint voids the approval", async () => {
      const { remote, cwd } = workflowRepo();
      const change = { sha: "b".repeat(40), files: [".github/workflows/ci.yml"] };
      mockEvaluateWorkflowGate
        .mockResolvedValueOnce({ kind: "approved", sha: "a".repeat(40) })
        .mockResolvedValueOnce({ kind: "held", change });
      mockResolveWorkflowWriteToken.mockResolvedValue({ ok: true, token: "ghs_elevated" });

      const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result).toMatchObject({ ok: false, reason: "workflow-approval-required" });
      expect(mockRecordWorkflowHold).toHaveBeenCalledWith(expect.anything(), 7, change);
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      expect(git(remote, ["branch", "--list", "mullion/task-1"]).trim()).toBe("");
      cleanup(remote, cwd);
    });

    it("pushes normally when the workflow edit is removed during the mint", async () => {
      const { remote, cwd } = workflowRepo();
      mockEvaluateWorkflowGate
        .mockResolvedValueOnce({ kind: "approved", sha: "a".repeat(40) })
        .mockResolvedValueOnce({ kind: "clear" });
      mockResolveWorkflowWriteToken.mockResolvedValue({ ok: true, token: "ghs_elevated" });

      const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result).toMatchObject({ ok: true });
      expect(mockClearWorkflowHold).toHaveBeenCalled();
      cleanup(remote, cwd);
    });

    it("does not push, and records a retryable push-failed, when the changed files cannot be verified", async () => {
      const { remote, cwd } = workflowRepo();
      mockEvaluateWorkflowGate.mockResolvedValue({
        kind: "unverified",
        detail: "Could not verify whether this branch changes .github/workflows/",
      });

      const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result).toMatchObject({
        ok: false,
        reason: "push-failed",
        detail: expect.stringContaining("Could not verify"),
      });
      expect(mockRecordWorkflowHold).not.toHaveBeenCalled();
      expect(mockGetToken).not.toHaveBeenCalled();
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      expect(git(remote, ["branch", "--list", "mullion/task-1"]).trim()).toBe("");
      cleanup(remote, cwd);
    });

    it("an approved head fails as no-token, with no PAT fallback, when the elevated mint is refused", async () => {
      const { remote, cwd } = workflowRepo();
      mockEvaluateWorkflowGate.mockResolvedValue({ kind: "approved", sha: "a".repeat(40) });
      mockResolveWorkflowWriteToken.mockResolvedValue({
        ok: false,
        detail: "The GitHub App has not been granted Workflows: write",
      });

      const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result).toMatchObject({
        ok: false,
        reason: "no-token",
        detail: expect.stringContaining("Workflows: write"),
      });
      expect(mockGetToken).not.toHaveBeenCalled();
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      expect(mockRecordGithubSyncError).toHaveBeenCalledWith(
        expect.anything(),
        7,
        expect.stringContaining("Workflows: write"),
      );
      cleanup(remote, cwd);
    });

    it("clears a stale hold once the branch no longer edits workflows", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
      await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));
      expect(mockClearWorkflowHold).toHaveBeenCalledWith(expect.anything(), task);
      cleanup(remote, cwd);
    });

    it("rewrites GitHub's raw workflows-permission rejection into an actionable message", async () => {
      const remote = createBareRemote();
      const cwd = createGitRepoWithRemote(remote);
      git(cwd, ["checkout", "-b", "mullion/task-1"]);
      fs.writeFileSync(path.join(cwd, "b.txt"), "b");
      git(cwd, ["add", "-A"]);
      git(cwd, ["commit", "-m", "work", "--no-verify"]);
      // A pre-receive hook standing in for GitHub's own refusal.
      const hook = path.join(remote, "hooks", "pre-receive");
      fs.writeFileSync(
        hook,
        "#!/bin/sh\necho 'refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission' >&2\nexit 1\n",
      );
      fs.chmodSync(hook, 0o755);

      const task = baseTask({ id: 7, worktreePath: cwd, branchName: "mullion/task-1" });
      const result = await promoteTaskToPR({ config: {} } as never, task, baseProject({ cwd }));

      expect(result).toMatchObject({
        ok: false,
        reason: "push-failed",
        detail: expect.stringMatching(/^(?!.*host agent).*ci\.yml.*behind the default branch/s),
      });
      cleanup(remote, cwd);
    });

    it.each([
      { prNumber: null, rebase: true },
      { prNumber: 9, rebase: false },
    ])(
      "names the workflow file behind long ref names (PR $prNumber)",
      async ({ prNumber, rebase }) => {
        const branch = `mullion/task-1-${"long-slug-".repeat(12)}end`;
        const line = ` ! [remote rejected] ${branch} -> ${branch} (refusing to allow a GitHub App to create or update workflow \`.github/workflows/ci.yml\` without \`workflows\` permission)`;
        const remote = createBareRemote();
        const cwd = createGitRepoWithRemote(remote);
        spiedPushHostBranch.mockResolvedValueOnce({
          ok: true,
          value: { ok: false, detail: line },
        });

        const result = await promoteTaskToPR(
          { config: {} } as never,
          baseTask({ id: 7, worktreePath: cwd, branchName: branch, prNumber }),
          baseProject({ cwd }),
        );

        const detail = (result as { detail: string }).detail;
        expect(detail).toContain("`.github/workflows/ci.yml`");
        expect(detail).not.toContain("remote rejected");
        expect(/rebase/.test(detail)).toBe(rebase);
        expect(detail.includes("compare the two")).toBe(!rebase);
        cleanup(remote, cwd);
      },
    );
  });
});
