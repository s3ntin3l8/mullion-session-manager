// #4468 — a task worktree behind its pull request: what a session reviewer is
// given, which commit is recorded as reviewed, and the no-progress stall. The
// worktrees are real git repos, so the comparison and fast-forward are too.
import { describe, it, expect, vi, afterEach } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";
import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createGitRepo, fixtureGit } from "../helpers/git-fixture-repo.js";
import { gitEnv } from "../../src/services/git-env.js";
import type { TestApp } from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
// The harness stubs every spawn; `git` has to run for these worktrees.
vi.mock("node:child_process", async (io) => {
  const actual = await io<typeof ChildProcess>();
  const stubbed = await h.mockChildProcessFactory(io);
  const spawn = (...args: Parameters<typeof actual.spawn>) =>
    path.basename(args[0]).startsWith("git") ? actual.spawn(...args) : stubbed.spawn();
  return { ...actual, spawn };
});
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => h.mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
const mockGetPRsStatus = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/github.js", async (io) => ({
  ...(await h.mockGithubFactory(io)),
  getPRsStatus: mockGetPRsStatus,
}));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { detectReviewStall } = await import("../../src/services/task-review-stall.js");
const { BEHIND_HOLD_ERROR_PREFIX } = await import("../../src/services/task-behind-worktree.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockPromoteTaskToPR,
} = h.reconcilerMocks;

const BRANCH = "mullion/task-1";
const CLEAN_JSON = JSON.stringify({ verdict: "clean", summary: "Fine.", findings: [] });
const repos: string[] = [];

h.setupReconcilerTestLifecycle("task-behind-worktree");

afterEach(() => {
  mockGetPRsStatus.mockReset();
  for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
});

const head = (cwd: string): string =>
  execFileSync("git", ["rev-parse", "HEAD"], { cwd, env: gitEnv() }).toString().trim();

function commit(cwd: string, file: string): string {
  fs.writeFileSync(path.join(cwd, file), file);
  fixtureGit(cwd, ["add", "-A"]);
  fixtureGit(cwd, ["commit", "-m", file, "--no-verify"]);
  return head(cwd);
}

/** A worktree on the task branch at `behind`, with `prHead` one commit on. */
function behindWorktree() {
  const cwd = createGitRepo();
  repos.push(cwd);
  fixtureGit(cwd, ["checkout", "-b", BRANCH]);
  const behind = head(cwd);
  const prHead = commit(cwd, "remote.txt");
  fixtureGit(cwd, ["reset", "--hard", behind]);
  return { cwd, behind, prHead };
}

function mockPr(prHead: string) {
  const pr = {
    number: 9,
    htmlUrl: "https://github.com/o/r/pull/9",
    nodeId: "PR_node9",
    draft: false,
    headSha: prHead,
    baseRef: "main",
    state: "open",
    merged: false,
    mergedAt: null,
    mergeable: true,
    mergeableState: "clean",
  };
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockGetPullRequestByNumber.mockResolvedValue(pr);
  mockGetPRsStatus.mockReturnValue({ prs: [pr] });
}

async function seed(app: TestApp, cwd: string, extra: Record<string, unknown> = {}) {
  const ids = await h.createSessionAndTaskWithReviewAgent(app, "in_progress", "codex");
  await h.setTask(app, ids.taskId, {
    status: "reviewing",
    worktreePath: cwd,
    branchName: BRANCH,
    prNumber: 9,
    reviewingAt: new Date(),
    ...extra,
  });
  return ids;
}

describe("a session review of a worktree behind the pull request (#4468)", () => {
  it("fast-forwards the worktree first and records a commit the reviewer had", async () => {
    const app = await h.openApp();
    const { cwd, prHead } = behindWorktree();
    mockPr(prHead);
    const { taskId } = await seed(app, cwd);

    await reconcileTasks(app);
    const spawned = await h.getTask(app, taskId);
    expect(spawned.reviewSessionId).not.toBeNull();
    expect(head(cwd)).toBe(prHead);

    h.writeFindings(app, taskId, 0, CLEAN_JSON);
    h.mockFinishedSessionIds(app, spawned.reviewSessionId!);
    await reconcileTasks(app);

    const row = await h.getTask(app, taskId);
    expect(row.lastReviewVerdict).toBe("approved");
    expect(row.lastReviewedHeadSha).toBe(prHead);
  });

  it("records the worktree's commit when the head moved during the review", async () => {
    const app = await h.openApp();
    const { cwd, behind, prHead } = behindWorktree();
    mockPr(behind);
    const { taskId } = await seed(app, cwd);

    await reconcileTasks(app);
    const spawned = await h.getTask(app, taskId);
    expect(spawned.reviewSessionId).not.toBeNull();

    mockPr(prHead);
    h.writeFindings(app, taskId, 0, CLEAN_JSON);
    h.mockFinishedSessionIds(app, spawned.reviewSessionId!);
    await reconcileTasks(app);

    const row = await h.getTask(app, taskId);
    expect(row.lastReviewVerdict).toBe("approved");
    expect(row.lastReviewedHeadSha).toBe(behind);
  });

  it("holds the review while uncommitted changes block the fast-forward", async () => {
    const app = await h.openApp();
    const { cwd, behind, prHead } = behindWorktree();
    mockPr(prHead);
    const { taskId } = await seed(app, cwd);
    const scratch = path.join(cwd, "scratch.txt");
    fs.writeFileSync(scratch, "x");

    await reconcileTasks(app);
    let row = await h.getTask(app, taskId);
    expect(row.reviewSessionId).toBeNull();
    expect(row.reviewSpawnClaimedAt).toBeNull();
    expect(row.githubSyncError).toContain(BEHIND_HOLD_ERROR_PREFIX);
    expect(head(cwd)).toBe(behind);

    fs.rmSync(scratch);
    await reconcileTasks(app);
    row = await h.getTask(app, taskId);
    expect(row.reviewSessionId).not.toBeNull();
    expect(row.githubSyncError).toBeNull();
    expect(head(cwd)).toBe(prHead);
  });
});

describe("auto-approve after the head moved during a session review (#4544)", () => {
  /** A spawned reviewer's clean verdict on an auto-approve project with green CI. */
  async function cleanReview(
    cwd: string,
    spawnHead: string,
    headAtIngest: string,
    beforeIngest?: () => void,
  ) {
    const app = await h.openApp();
    mockPr(spawnHead);
    mockFetchRunsForHead.mockResolvedValue(h.ciRun("success"));
    mockPromoteTaskToPR.mockResolvedValue({
      ok: true,
      prUrl: "https://github.com/o/r/pull/9",
      prNumber: 9,
    });
    const { taskId } = await seed(app, cwd);
    const { projectId } = await h.getTask(app, taskId);
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { autoApprove: true },
    });
    await reconcileTasks(app);
    const reviewer = (await h.getTask(app, taskId)).reviewSessionId!;

    // The poller's cache still shows the old head; only a live read sees the push.
    mockPr(headAtIngest);
    mockGetPRsStatus.mockReturnValue({ prs: [{ number: 9, headSha: spawnHead }] });
    h.writeFindings(app, taskId, 0, CLEAN_JSON);
    h.mockFinishedSessionIds(app, reviewer);
    // Long enough ago that an inherited CI wait would already have run out.
    await h.setTask(app, taskId, { reviewingAt: new Date(0), inconclusiveReviewRearmCount: 1 });
    beforeIngest?.();
    await reconcileTasks(app);
    return { app, taskId, reviewer };
  }

  it("does not approve, and starts a fresh review of the new head", async () => {
    const { cwd, behind, prHead } = behindWorktree();
    const { app, taskId, reviewer } = await cleanReview(cwd, behind, prHead);

    const row = await h.getTask(app, taskId);
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
    expect(row.status).toBe("reviewing");
    expect(row.lastReviewedHeadSha).toBe(behind);
    expect(row.reviewSessionId).not.toBeNull();
    expect(row.reviewSessionId).not.toBe(reviewer);
    expect(row.autoReturnRounds).toBe(0);
    expect(row.reviewingAt!.getTime()).toBeGreaterThan(0);
    expect(row.inconclusiveReviewRearmCount).toBe(0);
    // The new reviewer reads the new head.
    expect(head(cwd)).toBe(prHead);
  });

  it.each([
    [
      "the pull request cannot be read",
      () => mockGetPullRequestByNumber.mockRejectedValue(new Error("404")),
    ],
    ["there is no token", () => mockResolveGitHubToken.mockResolvedValue(null)],
    ["there is no repository", () => mockResolveRepoRef.mockResolvedValue(null)],
  ])("leaves the verdict unrecorded while %s, then ingests it", async (_name, breakRead) => {
    const { cwd, behind, prHead } = behindWorktree();
    const { app, taskId, reviewer } = await cleanReview(cwd, behind, prHead, breakRead);

    let row = await h.getTask(app, taskId);
    expect(row.lastReviewVerdict).toBeNull();
    expect(row.reviewSessionId).toBe(reviewer);
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();

    mockPr(prHead);
    await reconcileTasks(app);
    row = await h.getTask(app, taskId);
    expect(row.lastReviewVerdict).toBe("approved");
    expect(row.lastReviewedHeadSha).toBe(behind);
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
  });

  it("leaves the verdict unrecorded while the worktree cannot be compared", async () => {
    const { cwd, behind } = behindWorktree();
    const { app, taskId, reviewer } = await cleanReview(cwd, behind, behind, () => {
      fixtureGit(cwd, ["checkout", "--detach"]);
      fixtureGit(cwd, ["branch", "-D", BRANCH]);
    });

    const row = await h.getTask(app, taskId);
    expect(row.lastReviewVerdict).toBeNull();
    expect(row.reviewSessionId).toBe(reviewer);
    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
  });

  it("approves when the reviewed commit is the head", async () => {
    const { cwd, behind } = behindWorktree();
    const { app, taskId } = await cleanReview(cwd, behind, behind);

    expect(mockPromoteTaskToPR).toHaveBeenCalled();
    expect((await h.getTask(app, taskId)).status).toBe("done");
  });
});

describe("no-progress on a worktree behind the pull request (#4468)", () => {
  async function stall(cwd: string, prHead: string) {
    const app = await h.openApp();
    mockPr(prHead);
    const { taskId } = await seed(app, cwd, {
      lastAutoReturnReason: "review",
      lastReviewVerdict: "changes-requested",
      lastReviewedHeadSha: prHead,
      lastReviewVerdictAt: new Date(Date.now() - 60_000),
      claimedAt: new Date(),
    });
    return detectReviewStall(
      app,
      await h.getTask(app, taskId),
      { id: 1 } as never,
      { verdict: "changes-requested", previous: [] } as never,
    );
  }

  it("is a stall when the round added no commit", async () => {
    const { cwd, prHead } = behindWorktree();
    expect(await stall(cwd, prHead)).toBe("no-progress");
  });

  it("is not a stall when the worktree has a commit the push did not land", async () => {
    const { cwd, behind } = behindWorktree();
    commit(cwd, "local.txt");
    expect(await stall(cwd, behind)).toBeNull();
  });
});
