import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { projects, tasks } from "../../src/db/schema.js";
import { repoRefMocks } from "../helpers/pr-review-defaults.js";
import { closeOpenApps, openApp, setTask } from "../helpers/task-reconciler-harness.js";
import type { TestApp } from "../helpers/task-reconciler-harness.js";

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHeadChecked,
  mockFetchCheckRunsForHead,
  mockWorktreeAheadOfPr,
  mockBroadcastTaskEvent,
} = vi.hoisted(() => ({
  mockResolveRepoRef: vi.fn(),
  mockResolveGitHubToken: vi.fn(),
  mockGetPullRequestByNumber: vi.fn(),
  mockFetchRunsForHeadChecked: vi.fn(),
  mockFetchCheckRunsForHead: vi.fn(),
  mockWorktreeAheadOfPr: vi.fn(),
  mockBroadcastTaskEvent: vi.fn(),
}));

// #4636 — reads the same tasks on the same tick; it has its own suite, and
// these tests count the lookups of the other sweeps.
vi.mock("../../src/services/task-pr-blocked.js", () => ({ processBlockedPrs: vi.fn() }));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...repoRefMocks(mockResolveRepoRef),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
  resolveReviewerToken: vi.fn().mockResolvedValue(null),
  resolveMullionReviewLogins: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchRunsForHeadChecked: mockFetchRunsForHeadChecked,
  fetchCheckRunsForHead: mockFetchCheckRunsForHead,
}));
vi.mock("../../src/services/task-worktree-ahead.js", () => ({
  worktreeAheadOfPr: mockWorktreeAheadOfPr,
}));
vi.mock("../../src/services/task-events.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  broadcastTaskEvent: mockBroadcastTaskEvent,
}));

import { reconcileTasks } from "../../src/services/task-reconciler.js";
import { resetPrCheckRunsWarningsForTests } from "../../src/services/pr-check-runs.js";
import { resetStaleNeedsHumanChecksForTests } from "../../src/services/task-stale-needs-human.js";

const PR_BASE = {
  number: 42,
  htmlUrl: "https://github.com/o/r/pull/42",
  nodeId: "PR_node",
  draft: false,
  headSha: "abc123",
  headRef: "mullion/task-42",
  baseRef: "main",
  title: "fix: example",
  state: "open" as const,
  merged: false,
  mergedAt: null,
  mergeable: true as boolean | null,
  mergeableState: "clean",
};

function makeProjectAndTask(
  app: TestApp,
  overrides: Partial<typeof tasks.$inferInsert>,
): { taskId: number; projectId: number } {
  const project = app.db
    .insert(projects)
    .values({
      name: "stale-test",
      cwd: "/tmp/stale-test",
      autoApprove: false,
    })
    .returning()
    .get();
  const task = app.db
    .insert(tasks)
    .values({
      projectId: project.id,
      title: "Example task",
      status: "reviewing",
      prNumber: 42,
      worktreePath: "/tmp/wt",
      branchName: "mullion/task-42",
      ...overrides,
    })
    .returning()
    .get();
  return { taskId: task.id, projectId: project.id };
}

function getTask(app: TestApp, taskId: number) {
  return app.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
}

describe("clearStaleNeedsHumanReasons via reconcileTasks", () => {
  const savedEnabled = process.env.MULLION_TASK_MASTER_ENABLED;
  let app: TestApp;

  beforeAll(() => {
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });
  afterAll(() => {
    if (savedEnabled === undefined) delete process.env.MULLION_TASK_MASTER_ENABLED;
    else process.env.MULLION_TASK_MASTER_ENABLED = savedEnabled;
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    resetPrCheckRunsWarningsForTests();
    resetStaleNeedsHumanChecksForTests();
    app = await openApp();
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockFetchRunsForHeadChecked.mockResolvedValue({ ok: true, runs: [] });
  });

  afterEach(async () => {
    app.db.delete(tasks).run();
    app.db.delete(projects).run();
    await closeOpenApps();
  });

  describe("rebase-exhausted", () => {
    it("clears when PR is mergeable with CI running and emits task event", async () => {
      const { taskId, projectId } = makeProjectAndTask(app, {
        status: "done",
        needsHumanReason: "rebase-exhausted",
        mergeError: "Conflicts with main — auto-rebase gave up",
      });
      mockGetPullRequestByNumber.mockResolvedValue({
        ...PR_BASE,
        mergeable: true,
        mergeableState: "unstable",
      });

      await reconcileTasks(app);

      const row = getTask(app, taskId);
      expect(row.needsHumanReason).toBeNull();
      expect(row.mergeError).toBeNull();
      expect(mockBroadcastTaskEvent).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, projectId, kind: "ingested" }),
      );
    });

    it("keeps reason when PR still conflicts", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "rebase-exhausted",
        mergeError: "Conflicts with main",
      });
      mockGetPullRequestByNumber.mockResolvedValue({
        ...PR_BASE,
        mergeable: false,
        mergeableState: "dirty",
      });

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("rebase-exhausted");
      expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
    });

    it("keeps reason when mergeability is unknown/computing", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "rebase-exhausted",
      });
      mockGetPullRequestByNumber.mockResolvedValue({
        ...PR_BASE,
        mergeable: null,
        mergeableState: "unknown",
      });

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("rebase-exhausted");
    });

    it("keeps reason when PR lookup fails (502)", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "rebase-exhausted",
      });
      mockGetPullRequestByNumber.mockRejectedValue(new Error("GitHub 502 Bad Gateway"));

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("rebase-exhausted");
    });
  });

  describe("head-diverged", () => {
    it("clears when local head equals PR head and emits task event", async () => {
      const { taskId, projectId } = makeProjectAndTask(app, {
        needsHumanReason: "head-diverged",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockWorktreeAheadOfPr.mockResolvedValue({
        ahead: false,
        tip: "abc123",
        carriesCommits: false,
        sameTree: true,
      });

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBeNull();
      expect(mockBroadcastTaskEvent).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, projectId, kind: "ingested" }),
      );
    });

    it("keeps reason when local head differs from PR head", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "head-diverged",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockWorktreeAheadOfPr.mockResolvedValue({
        ahead: false,
        tip: "different-sha",
        carriesCommits: true,
        sameTree: false,
      });

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("head-diverged");
    });

    it("keeps reason when PR lookup fails", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "head-diverged",
      });
      mockGetPullRequestByNumber.mockRejectedValue(new Error("429 rate limit"));

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("head-diverged");
    });
  });

  describe("ci-failed holds", () => {
    it("keeps ci-unfixable while a re-run is still pending", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "ci-unfixable",
        ciHoldNote: "build — upstream issue",
        lastReviewedHeadSha: "abc123",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockFetchCheckRunsForHead.mockResolvedValue([
        { id: 2, name: "build", status: "in_progress", conclusion: null },
        { id: 1, name: "build", status: "completed", conclusion: "failure" },
      ]);

      await reconcileTasks(app);

      const row = getTask(app, taskId);
      expect(row.needsHumanReason).toBe("ci-unfixable");
      expect(row.ciHoldNote).toBe("build — upstream issue");
      expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
    });

    it("clears ci-still-red when all latest checks are green and emits task event", async () => {
      const { taskId, projectId } = makeProjectAndTask(app, {
        needsHumanReason: "ci-still-red",
        ciHoldNote: "tests",
        lastReviewedHeadSha: "abc123",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockFetchRunsForHeadChecked.mockResolvedValue({
        ok: true,
        runs: [{ id: 10, name: "CI", status: "completed", conclusion: "success" }],
      });
      mockFetchCheckRunsForHead.mockResolvedValue([
        { id: 3, name: "tests", status: "completed", conclusion: "success" },
      ]);

      await reconcileTasks(app);

      const row = getTask(app, taskId);
      expect(row.needsHumanReason).toBeNull();
      expect(row.ciHoldNote).toBeNull();
      expect(mockBroadcastTaskEvent).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, projectId, kind: "ingested" }),
      );
    });

    it("keeps ci-unfixable when workflow aggregate is still failing even if check runs are green", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "ci-unfixable",
        ciHoldNote: "deploy",
        lastReviewedHeadSha: "abc123",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockFetchRunsForHeadChecked.mockResolvedValue({
        ok: true,
        runs: [{ id: 10, name: "Deploy", status: "completed", conclusion: "failure" }],
      });
      mockFetchCheckRunsForHead.mockResolvedValue([
        { id: 3, name: "lint", status: "completed", conclusion: "success" },
      ]);

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("ci-unfixable");
      expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
    });

    it("keeps ci-unfixable when workflow runs lookup fails", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "ci-unfixable",
        lastReviewedHeadSha: "abc123",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockFetchRunsForHeadChecked.mockResolvedValue({ ok: false, runs: [] });

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("ci-unfixable");
    });

    it("leaves a park made on another head to the human-push re-arm", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "ci-still-red",
        lastReviewedHeadSha: "old-head",
        autoReturnCapAnnouncedAt: new Date(),
      });
      mockGetPullRequestByNumber.mockResolvedValue({ ...PR_BASE, headSha: "new-head" });
      mockFetchCheckRunsForHead.mockResolvedValue([
        { id: 3, name: "tests", status: "completed", conclusion: "success" },
      ]);

      await reconcileTasks(app);

      const row = getTask(app, taskId);
      expect(row.needsHumanReason).toBe("ci-still-red");
      expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
      expect(mockFetchRunsForHeadChecked).not.toHaveBeenCalled();
    });

    it("keeps ci-unfixable when check is still failing", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "ci-unfixable",
        ciHoldNote: "build",
        lastReviewedHeadSha: "abc123",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockFetchCheckRunsForHead.mockResolvedValue([
        { id: 1, name: "build", status: "completed", conclusion: "failure" },
      ]);

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("ci-unfixable");
    });

    it("keeps ci-cancelled when check is still cancelled or pending, clears when passing", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "ci-cancelled",
        lastReviewedHeadSha: "abc123",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockFetchCheckRunsForHead.mockResolvedValue([
        { id: 1, name: "ci", status: "completed", conclusion: "cancelled" },
      ]);

      await reconcileTasks(app);
      expect(getTask(app, taskId).needsHumanReason).toBe("ci-cancelled");

      resetStaleNeedsHumanChecksForTests();
      mockFetchCheckRunsForHead.mockResolvedValue([
        { id: 2, name: "ci", status: "queued", conclusion: null },
      ]);
      await reconcileTasks(app);
      expect(getTask(app, taskId).needsHumanReason).toBe("ci-cancelled");

      resetStaleNeedsHumanChecksForTests();
      mockFetchCheckRunsForHead.mockResolvedValue([
        { id: 3, name: "ci", status: "completed", conclusion: "success" },
      ]);
      await reconcileTasks(app);
      expect(getTask(app, taskId).needsHumanReason).toBeNull();
    });

    it("clears code-scanning-alerts when all latest checks pass on parked head", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "code-scanning-alerts",
        lastReviewedHeadSha: "abc123",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockFetchCheckRunsForHead.mockResolvedValue([
        { id: 4, name: "CodeQL", status: "completed", conclusion: "success" },
      ]);

      await reconcileTasks(app);
      expect(getTask(app, taskId).needsHumanReason).toBeNull();
    });

    it("keeps ci-still-red when check-runs lookup fails (502)", async () => {
      const { taskId } = makeProjectAndTask(app, {
        needsHumanReason: "ci-still-red",
        lastReviewedHeadSha: "abc123",
      });
      mockGetPullRequestByNumber.mockResolvedValue(PR_BASE);
      mockFetchCheckRunsForHead.mockRejectedValue(new Error("502 Bad Gateway"));

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("ci-still-red");
    });

    it("throttles repeat checks for the same task within the interval", async () => {
      const { taskId } = makeProjectAndTask(app, {
        status: "done",
        needsHumanReason: "rebase-exhausted",
      });
      mockGetPullRequestByNumber.mockResolvedValue({
        ...PR_BASE,
        mergeable: false,
        mergeableState: "dirty",
      });

      await reconcileTasks(app);
      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("rebase-exhausted");
      expect(mockGetPullRequestByNumber).toHaveBeenCalledTimes(1);
    });

    it("leaves unrelated reasons alone", async () => {
      const { taskId } = makeProjectAndTask(app, {
        status: "done",
        completedAt: new Date(),
        needsHumanReason: "cap",
        prNumber: 999,
      });
      setTask(app, taskId, { needsHumanReason: "cap" });

      await reconcileTasks(app);

      expect(getTask(app, taskId).needsHumanReason).toBe("cap");
      expect(mockGetPullRequestByNumber).not.toHaveBeenCalled();
    });
  });
});
