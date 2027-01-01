// A conflicting PR (mergeableState "dirty") gets no review (#3339): the
// next-step sweep sends it back to its worker in a repair round.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  mockPushDeliveryFactory,
  mockHermesIntegrationFactory,
  mockHermesTaskReviewFactory,
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  mockTaskReseedFactory,
  mockHostGitFactory,
  mockGitWorktreeFactory,
  mockGithubIntegrationFactory,
  mockGithubWriteFactory,
  mockGithubFactory,
  setupReconcilerTestLifecycle,
  getTask,
  mockPr,
  ciRun,
  openApp,
} from "../helpers/task-reconciler-harness.js";

const { mockReadBranchTip, mockBaseAdvanced, mockAttemptAutoRebase } = vi.hoisted(() => ({
  mockAttemptAutoRebase: vi.fn(),
  mockReadBranchTip: vi.fn(),
  mockBaseAdvanced: vi.fn(),
}));

vi.mock("../../src/services/task-auto-rebase.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  attemptAutoRebase: mockAttemptAutoRebase,
}));
vi.mock("../../src/services/task-rebase-ancestry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readBranchTip: mockReadBranchTip,
  baseAdvancedOnHost: mockBaseAdvanced,
}));
vi.mock("../../src/services/push-delivery.js", (io) => mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { MAX_REBASE_ATTEMPTS } = await import("../../src/services/task-auto-rebase.js");
const worktreeRepair = await import("../../src/services/task-worktree-repair.js");
const { enqueueRetry } = await import("../../src/services/task-retry.js");
const { resetAutoApproveBackoff } = await import("../../src/services/task-reconciler-shared.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockReseedTaskIfSessionExited,
  mockHermesUsable,
  mockDispatchTaskReview,
  mockPromoteTaskToPR,
} = reconcilerMocks;

type App = TestApp;

const DIRTY = { mergeable: false, mergeableState: "dirty" };
const UNKNOWN = { mergeable: null, mergeableState: "unknown" };
async function createReviewingTask(
  app: App,
  agent: "codex" | "hermes",
  opts: { autoApprove?: boolean; task?: Partial<typeof tasks.$inferInsert> } = {},
): Promise<number> {
  const project = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name: `p-${agent}`, cwd: "/tmp" },
  });
  const projectId = project.json().id as number;
  app.db
    .update(projects)
    .set({ defaultReviewAgent: agent, autoApprove: opts.autoApprove ?? true })
    .where(eq(projects.id, projectId))
    .run();
  const [row] = app.db
    .insert(tasks)
    .values({
      projectId,
      title: "conflicting",
      body: "some spec",
      status: "reviewing",
      reviewingAt: new Date(),
      prNumber: 9,
      worktreePath: "/tmp",
      agentCommand: "codex",
      autoReturnRounds: 3,
      ...opts.task,
    })
    .returning()
    .all();
  return row.id;
}

/** A dirty PR, an app and a reviewing task. */
async function dirtyTask(
  agent: "codex" | "hermes",
  opts: Parameters<typeof createReviewingTask>[2] = {},
) {
  mockGetPullRequestByNumber.mockResolvedValue(mockPr(DIRTY));
  const app = await openApp();
  return { app, taskId: await createReviewingTask(app, agent, opts) };
}

/** One reconcile tick, then the task's row. */
async function tick(app: TestApp, taskId: number) {
  // The DB and its ids restart per suite; an earlier one's backoff would not.
  resetAutoApproveBackoff(taskId);
  await reconcileTasks(app);
  return getTask(app, taskId);
}
/** The prompt of the one round that was started. */
function onlyPrompt(): string {
  expect(mockReseedTaskIfSessionExited).toHaveBeenCalledTimes(1);
  return mockReseedTaskIfSessionExited.mock.calls[0][3] as string;
}

function mockRepo() {
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
  mockGetPullRequestByNumber.mockResolvedValue(mockPr());
  mockReseedTaskIfSessionExited.mockReset().mockResolvedValue(true);
}

describe.each([
  {
    agent: "codex" as const,
    dispatched: async (app: App, taskId: number) =>
      (await getTask(app, taskId)).reviewSessionId !== null,
  },
  {
    agent: "hermes" as const,
    dispatched: async () => mockDispatchTaskReview.mock.calls.length > 0,
  },
])("reconcileTasks — conflicting PR before review dispatch ($agent)", ({ agent, dispatched }) => {
  setupReconcilerTestLifecycle(`task-reconciler-review-conflict-${agent}`);

  beforeEach(() => {
    vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true");
    mockHermesUsable.mockReset().mockReturnValue(true);
    mockDispatchTaskReview.mockReset().mockResolvedValue({
      runId: "run_1",
      status: "queued",
      replayed: false,
      idempotencyKey: "k",
      sessionId: "s",
    });
    mockRepo();
  });

  it("dispatches as before when the PR is mergeable", async () => {
    const app = await openApp();
    const taskId = await createReviewingTask(app, agent);

    await tick(app, taskId);

    expect(await dispatched(app, taskId)).toBe(true);
  });

  it("starts neither a review nor a worker for a dirty PR", async () => {
    // Past the CI wait deadline, so only the conflict holds the review back.
    const { app, taskId } = await dirtyTask(agent, {
      task: { reviewingAt: new Date(Date.now() - 60 * 60_000) },
    });
    mockAttemptAutoRebase.mockReset();

    const row = await tick(app, taskId);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(row.reviewSpawnClaimedAt).toBeNull();
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
  });

  it("sends a dirty PR back in one round that spends none, past the round cap", async () => {
    const { app, taskId } = await dirtyTask(agent);

    const row = await tick(app, taskId);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(row).toMatchObject({
      status: "in_progress",
      lastAutoReturnReason: "conflict",
      autoReturnRounds: 3,
      approvalCarriedAt: null,
      rebaseAttempts: 0,
    });
    expect(onlyPrompt()).toContain("conflicts with main");
    expect(onlyPrompt()).toContain("origin/main");
  });

  it("waits while GitHub is still computing mergeability, even with CI finished", async () => {
    mockGetPullRequestByNumber.mockResolvedValue(mockPr(UNKNOWN));
    const app = await openApp();
    const taskId = await createReviewingTask(app, agent);

    const row = await tick(app, taskId);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(row.status).toBe("reviewing");
  });

  it("dispatches as before once an unknown mergeable state outlasts the wait deadline", async () => {
    mockGetPullRequestByNumber.mockResolvedValue(mockPr(UNKNOWN));
    const app = await openApp();
    const taskId = await createReviewingTask(app, agent, {
      task: { reviewingAt: new Date(Date.now() - 16 * 60_000) },
    });

    await tick(app, taskId);

    expect(await dispatched(app, taskId)).toBe(true);
  });

  it("clears a conflict note once the PR is mergeable again", async () => {
    const app = await openApp();
    const taskId = await createReviewingTask(app, agent, {
      task: { mergeError: "Conflicts with main — needs manual resolution" },
    });

    const row = await tick(app, taskId);

    expect(await dispatched(app, taskId)).toBe(true);
    expect(row.mergeError).toBeNull();
  });
});

describe("reconcileTasks — a conflict as a point of the repair round", () => {
  setupReconcilerTestLifecycle("task-reconciler-conflict-round");

  beforeEach(() => {
    vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true");
    mockRepo();
  });

  const approved = {
    reviewRunId: "r",
    reviewRunIngestedId: "r",
    lastReviewVerdict: "approved" as const,
    autoReturnRounds: 0,
  };

  it("takes a red check and review findings along in one normal round", async () => {
    mockFetchRunsForHead.mockResolvedValue(ciRun("failure"));
    const { app, taskId } = await dirtyTask("codex", {
      task: {
        ...approved,
        lastReviewVerdict: "changes-requested",
        openReviewPoints: "The retry loop never backs off.",
      },
    });

    const row = await tick(app, taskId);

    expect(row).toMatchObject({
      status: "in_progress",
      lastAutoReturnReason: "review",
      autoReturnRounds: 1,
      approvalCarriedAt: null,
    });
    for (const heading of ["## Merge conflict", "## Failing CI", "## Review findings"]) {
      expect(onlyPrompt()).toContain(heading);
    }
  });

  it.each([true, false])(
    "carries an approval through the round and needs no new review (autoApprove %s)",
    async (autoApprove) => {
      const { app, taskId } = await dirtyTask("codex", { autoApprove, task: approved });

      const returned = await tick(app, taskId);
      expect(returned.status).toBe("in_progress");
      expect(returned.approvalCarriedAt).not.toBeNull();

      mockGetPullRequestByNumber.mockResolvedValue(mockPr());
      app.db.update(tasks).set({ status: "reviewing" }).where(eq(tasks.id, taskId)).run();
      mockPromoteTaskToPR.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
      const row = await tick(app, taskId);

      expect(row.status).toBe(autoApprove ? "done" : "reviewing");
      expect(row.reviewSessionId).toBeNull();
      expect(row.reviewRunId).toBe("r");
    },
  );

  it.each([
    ["alone", "success" as const, null],
    ["beside a red check that drops out of the round", "failure" as const, "sha-head"],
  ])("parks a conflict round that made no progress, %s", async (_what, ci, ciReturnHeadSha) => {
    mockFetchRunsForHead.mockResolvedValue(ciRun(ci));
    const { app, taskId } = await dirtyTask("codex", {
      task: { lastAutoReturnReason: "conflict", ciReturnHeadSha },
    });

    await tick(app, taskId);
    const row = await tick(app, taskId);

    expect(row).toMatchObject({ status: "reviewing", needsHumanReason: "rebase-exhausted" });
    expect(row.mergeError).toContain("already sent back once");
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
  });

  it("leaves a task with no worker that can take the round to a person", async () => {
    const { app, taskId } = await dirtyTask("codex", { task: { agentCommand: "pi" } });

    const row = await tick(app, taskId);

    expect(row).toMatchObject({ status: "reviewing", needsHumanReason: "review-return-failed" });
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
  });

  it("never carries a feature build's approval, even over a red check alone", async () => {
    mockFetchRunsForHead.mockResolvedValue(ciRun("failure"));
    const app = await openApp();
    const taskId = await createReviewingTask(app, "codex", {
      task: { ...approved, featureMode: true },
    });

    expect(await tick(app, taskId)).toMatchObject({
      status: "in_progress",
      lastAutoReturnReason: "ci",
      approvalCarriedAt: null,
    });
  });

  it("waits, unparked, while the worktree folder is still in use (#4643)", async () => {
    const { app, taskId } = await dirtyTask("codex");
    const ensure = vi
      .spyOn(worktreeRepair, "ensureTaskWorktree")
      .mockResolvedValue({ outcome: "unknown", detail: "in use", inUse: true });

    expect(await tick(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: null,
      lastAutoReturnReason: null,
    });
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();

    ensure.mockRestore();
    expect((await tick(app, taskId)).status).toBe("in_progress");
  });
});

// #4353 — a conflict round that got the branch onto a newer base, with the base
// moving again since.
describe("reconcileTasks — the budget after a conflict return that made progress", () => {
  setupReconcilerTestLifecycle("task-reconciler-conflict-budget");

  const START = "a".repeat(40);
  const HEAD = "b".repeat(40);
  const HANDED_OFF = {
    lastAutoReturnReason: "conflict" as const,
    resumeRoundReason: "conflict" as const,
    branchName: "mullion/task-1",
    roundStartHeadSha: START,
    rebaseAttempts: MAX_REBASE_ATTEMPTS,
  };

  beforeEach(() => {
    vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true");
    mockReadBranchTip.mockReset().mockResolvedValue(HEAD);
    mockBaseAdvanced.mockReset().mockResolvedValue(true);
    mockRepo();
  });

  /** A task whose conflict round was just handed to review, on a PR that conflicts again. */
  async function handedOff(
    opts: { autoApprove?: boolean; task?: Partial<typeof tasks.$inferInsert> } = {},
    prHead = HEAD,
  ) {
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ ...DIRTY, headSha: prHead }));
    const app = await openApp();
    const taskId = await createReviewingTask(app, "codex", {
      autoApprove: opts.autoApprove,
      task: { ...HANDED_OFF, ...opts.task },
    });
    return { app, taskId };
  }

  it("sends the conflict back again instead of parking, and refunds once", async () => {
    const { app, taskId } = await handedOff();

    const row = await tick(app, taskId);

    expect(row.status).toBe("in_progress");
    expect(row.needsHumanReason).toBeNull();
    expect(row.conflictReturnProgress).toBeNull();
    expect(row.rebaseAttempts).toBe(0);
    expect(row.rebaseOutrunCount).toBe(1);
    expect(mockReseedTaskIfSessionExited).toHaveBeenCalledTimes(1);
    expect(mockBaseAdvanced).toHaveBeenCalledTimes(1);
    expect(mockBaseAdvanced.mock.calls[0].slice(2)).toEqual(["/tmp", START, HEAD]);
  });

  it.each([
    ["has no newer base", false],
    ["cannot be checked", null],
  ])("parks as before when the head %s", async (_what, advanced) => {
    mockBaseAdvanced.mockResolvedValue(advanced);
    const { app, taskId } = await handedOff();

    const row = await tick(app, taskId);

    expect(row.needsHumanReason).toBe("rebase-exhausted");
    expect(row.mergeError).toContain("already sent back once");
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(row.rebaseOutrunCount).toBe(0);
    expect(row.conflictReturnProgress).toBe(false);
  });

  it("parks when the check throws", async () => {
    mockBaseAdvanced.mockRejectedValue(new Error("no git"));
    const { app, taskId } = await handedOff();

    const row = await tick(app, taskId);

    expect(row.needsHumanReason).toBe("rebase-exhausted");
    expect(row.conflictReturnProgress).toBe(false);
  });

  it("does not judge a head the pull request does not carry", async () => {
    const { app, taskId } = await handedOff({}, START);

    const row = await tick(app, taskId);

    expect(mockBaseAdvanced).not.toHaveBeenCalled();
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(row.conflictReturnProgress).toBeNull();
  });

  it("does not judge a later reject or retry round", async () => {
    const { app, taskId } = await handedOff({ task: { resumeRoundReason: null } });

    const row = await tick(app, taskId);

    expect(mockBaseAdvanced).not.toHaveBeenCalled();
    expect(row.rebaseOutrunCount).toBe(0);
    expect(row.needsHumanReason).toBe("rebase-exhausted");
  });

  it("does not judge the round of a failed task that was retried", async () => {
    const { app, taskId } = await handedOff({
      task: { status: "failed", branchName: null, completedAt: new Date() },
    });

    expect((await enqueueRetry(app, taskId)).ok).toBe(true);

    const row = await getTask(app, taskId);
    expect(row.conflictReturnProgress).toBe(false);
    expect(row.resumeRoundReason).toBe("conflict");
  });

  it.each([true, false])(
    "parks at the outrun limit and says the base kept moving (autoApprove %s)",
    async (autoApprove) => {
      const { app, taskId } = await handedOff({
        autoApprove,
        task: { rebaseOutrunCount: 5 },
      });

      const row = await tick(app, taskId);

      expect(row.status).toBe("reviewing");
      expect(row.needsHumanReason).toBe("rebase-exhausted");
      expect(row.mergeError).toContain("the base branch kept moving ahead of the rebases");
      expect(row.rebaseOutrunCount).toBe(5);
      expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    },
  );
});
