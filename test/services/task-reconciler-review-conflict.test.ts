// A conflicting PR (mergeableState "dirty") gets no review: the dispatch passes
// hand it to the auto-rebase flow, and once that gives up (or is off) back to
// its worker (#3339).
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

const { mockAttemptAutoRebase, mockReadBranchTip, mockBaseAdvanced } = vi.hoisted(() => ({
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
} = reconcilerMocks;

type App = TestApp;

const DIRTY = { mergeable: false, mergeableState: "dirty" };
const UNKNOWN = { mergeable: null, mergeableState: "unknown" };
const PARKED_NOTE =
  "Conflicts with main — no worker to send it back to, needs manual resolution (Mullion will not retry automatically)";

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

/** A dirty PR, an app and a reviewing task; auto-rebase answers `rebase` when given. */
async function dirtyTask(
  agent: "codex" | "hermes",
  opts: Parameters<typeof createReviewingTask>[2] = {},
  rebase?: string,
) {
  mockGetPullRequestByNumber.mockResolvedValue(mockPr(DIRTY));
  if (rebase) mockAttemptAutoRebase.mockResolvedValue(rebase);
  const app = await openApp();
  return { app, taskId: await createReviewingTask(app, agent, opts) };
}

/** One reconcile tick, then the task's row. */
async function tick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return getTask(app, taskId);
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
    mockAttemptAutoRebase.mockReset().mockResolvedValue("spawned");
    mockHermesUsable.mockReset().mockReturnValue(true);
    mockDispatchTaskReview.mockReset().mockResolvedValue({
      runId: "run_1",
      status: "queued",
      replayed: false,
      idempotencyKey: "k",
      sessionId: "s",
    });
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
    mockGetPullRequestByNumber.mockResolvedValue(mockPr());
    mockReseedTaskIfSessionExited.mockReset().mockResolvedValue(true);
  });

  it("dispatches as before when the PR is mergeable", async () => {
    const app = await openApp();
    const taskId = await createReviewingTask(app, agent);

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(true);
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
  });

  it("does not dispatch a review for a dirty PR; it hands the task to auto-rebase", async () => {
    const { app, taskId } = await dirtyTask(agent);

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(1);
    expect(mockAttemptAutoRebase.mock.calls[0][3]).toBe("main");
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.reviewSpawnClaimedAt).toBeNull();
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
  });

  it("dirty past the CI wait deadline still gets no review", async () => {
    const { app, taskId } = await dirtyTask(agent, {
      task: { reviewingAt: new Date(Date.now() - 60 * 60_000) },
    });

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(1);
  });

  it("leaves a task whose rebase worker is still running alone", async () => {
    const { app, taskId } = await dirtyTask(agent, {
      task: { rebaseStartedAt: new Date(), rebaseAttempts: 1 },
    });

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
  });

  it("sends the task back to its worker once auto-rebase has given up, spending no round", async () => {
    const { app, taskId } = await dirtyTask(agent, {
      task: { rebaseAttempts: MAX_REBASE_ATTEMPTS, inconclusiveReviewRearmCount: 1 },
    });

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
    const row = await getTask(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.lastAutoReturnReason).toBe("conflict");
    expect(row.autoReturnRounds).toBe(3);
    expect(row.inconclusiveReviewRearmCount).toBe(1);
    expect(row.approvalCarriedAt).toBeNull();
    expect(mockReseedTaskIfSessionExited).toHaveBeenCalledTimes(1);
    const prompt = mockReseedTaskIfSessionExited.mock.calls[0][3] as string;
    expect(prompt).toContain("conflicts with main");
    expect(prompt).toContain("git merge");
    expect(prompt).toContain("origin/main");
  });

  it("waits, unparked, while the worktree folder is still in use (#4643)", async () => {
    const { app, taskId } = await dirtyTask(agent, {
      task: { rebaseAttempts: MAX_REBASE_ATTEMPTS },
    });
    const ensure = vi
      .spyOn(worktreeRepair, "ensureTaskWorktree")
      .mockResolvedValue({ outcome: "unknown", detail: "in use", inUse: true });

    expect(await tick(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: null,
      lastAutoReturnReason: null,
    });
    expect((await getTask(app, taskId)).mergeError ?? "").not.toContain("will not retry");
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();

    ensure.mockRestore();
    expect((await tick(app, taskId)).status).toBe("in_progress");
  });

  it("sends the task back to its worker when auto-rebase declines before reaching the cap", async () => {
    const { app, taskId } = await dirtyTask(agent, { task: { rebaseAttempts: 0 } }, "declined");

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(1);
    const row = await getTask(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.lastAutoReturnReason).toBe("conflict");
    expect(row.autoReturnRounds).toBe(3);
    const prompt = mockReseedTaskIfSessionExited.mock.calls[0][3] as string;
    expect(prompt).toContain("git merge");
    expect(prompt).toContain("origin/main");
  });

  it("leaves the task reviewing while a rebase is waiting", async () => {
    const { app, taskId } = await dirtyTask(agent, { task: { rebaseAttempts: 0 } }, "waiting");

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.lastAutoReturnReason).toBeNull();
  });

  it("parks a task whose blocking session cannot be stopped, once", async () => {
    const { app, taskId } = await dirtyTask(agent, { task: { rebaseAttempts: 0 } }, "blocked");

    await reconcileTasks(app);
    await reconcileTasks(app);

    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(1);
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
    expect(await dispatched(app, taskId)).toBe(false);
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("rebase-exhausted");
  });

  it("parks the task after one failed return instead of retrying every tick", async () => {
    mockReseedTaskIfSessionExited.mockResolvedValue(false);
    const { app, taskId } = await dirtyTask(agent, { task: { rebaseAttempts: 0 } }, "declined");

    await reconcileTasks(app);
    await reconcileTasks(app);

    expect(mockReseedTaskIfSessionExited).toHaveBeenCalledTimes(1);
    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(1);
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("rebase-exhausted");
  });

  it("parks once even when the row already carries a review-loop needs-human reason", async () => {
    const { app, taskId } = await dirtyTask(
      agent,
      {
        task: { rebaseAttempts: 0, needsHumanReason: "no-progress" },
      },
      "blocked",
    );

    await reconcileTasks(app);
    await reconcileTasks(app);

    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(1);
    expect((await getTask(app, taskId)).needsHumanReason).toBe("no-progress");
  });

  it("rebases again once a human reject cleared the reason of a parked task", async () => {
    const { app } = await dirtyTask(
      agent,
      {
        task: {
          rebaseAttempts: 0,
          needsHumanReason: null,
          mergeError: PARKED_NOTE,
        },
      },
      "spawned",
    );

    await reconcileTasks(app);
    await reconcileTasks(app);

    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(2);
  });

  it("re-parks a lifted park at the attempt cap without rebasing again", async () => {
    const { app, taskId } = await dirtyTask(agent, {
      task: {
        rebaseAttempts: MAX_REBASE_ATTEMPTS,
        needsHumanReason: null,
        lastAutoReturnReason: "conflict",
        mergeError: PARKED_NOTE,
      },
    });

    await reconcileTasks(app);

    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
    const row = await getTask(app, taskId);
    expect(row.needsHumanReason).toBe("rebase-exhausted");
    expect(row.mergeError).toMatch(/\(Mullion will not retry automatically\)$/);
  });

  it("drops the stale park note when a lifted park is retried", async () => {
    const { app, taskId } = await dirtyTask(
      agent,
      {
        task: {
          rebaseAttempts: 0,
          needsHumanReason: null,
          mergeError: PARKED_NOTE,
        },
      },
      "spawned",
    );

    await reconcileTasks(app);

    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(1);
    expect((await getTask(app, taskId)).mergeError).toBeNull();
  });

  it("stops rebasing a task already parked after a conflict return", async () => {
    const { app } = await dirtyTask(
      agent,
      {
        task: { rebaseAttempts: 0, lastAutoReturnReason: "conflict" },
      },
      "declined",
    );

    await reconcileTasks(app);
    await reconcileTasks(app);

    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(1);
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
  });

  it("parks a task whose worker agent cannot take a seed prompt", async () => {
    const { app, taskId } = await dirtyTask(
      agent,
      {
        task: { rebaseAttempts: 0, agentCommand: "gemini" },
      },
      "declined",
    );

    const row = await tick(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("rebase-exhausted");
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
  });

  it("sends the task back directly when the project has auto-rebase off", async () => {
    const { app, taskId } = await dirtyTask(agent, { autoApprove: false });

    await reconcileTasks(app);

    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
    const row = await getTask(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.autoReturnRounds).toBe(3);
    expect(mockReseedTaskIfSessionExited.mock.calls[0][3]).toContain("Automatic rebase is off");
  });

  it("parks a task for a human when its worker was already sent back for a conflict", async () => {
    const { app, taskId } = await dirtyTask(agent, {
      task: { rebaseAttempts: MAX_REBASE_ATTEMPTS, lastAutoReturnReason: "conflict" },
    });

    const row = await tick(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("rebase-exhausted");
    expect(row.mergeError).toContain("already sent back once");
    expect(mockReseedTaskIfSessionExited).not.toHaveBeenCalled();
    expect(await dispatched(app, taskId)).toBe(false);
  });

  it("waits while GitHub is still computing mergeability, even with CI finished", async () => {
    mockGetPullRequestByNumber.mockResolvedValue(mockPr(UNKNOWN));
    const app = await openApp();
    const taskId = await createReviewingTask(app, agent);

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(false);
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
    expect((await getTask(app, taskId)).status).toBe("reviewing");
  });

  it("dispatches as before once an unknown mergeable state outlasts the wait deadline", async () => {
    mockGetPullRequestByNumber.mockResolvedValue(mockPr(UNKNOWN));
    const app = await openApp();
    const taskId = await createReviewingTask(app, agent, {
      task: { reviewingAt: new Date(Date.now() - 16 * 60_000) },
    });

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(true);
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
  });

  it("clears the conflict note the rebase flow left once the PR is mergeable again", async () => {
    const app = await openApp();
    const taskId = await createReviewingTask(app, agent, {
      task: { mergeError: "Conflicts with main — an auto-rebase attempt is in progress" },
    });

    await reconcileTasks(app);

    expect(await dispatched(app, taskId)).toBe(true);
    expect((await getTask(app, taskId)).mergeError).toBeNull();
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
    mockAttemptAutoRebase.mockReset().mockResolvedValue("spawned");
    mockReadBranchTip.mockReset().mockResolvedValue(HEAD);
    mockBaseAdvanced.mockReset().mockResolvedValue(true);
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
    mockReseedTaskIfSessionExited.mockReset().mockResolvedValue(true);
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

  it("spawns a new auto-rebase attempt instead of parking, and refunds once", async () => {
    const { app, taskId } = await handedOff();

    await tick(app, taskId);
    const row = await tick(app, taskId);

    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBeNull();
    expect(row.rebaseAttempts).toBe(0);
    expect(row.rebaseOutrunCount).toBe(1);
    expect(row.conflictReturnProgress).toBe(true);
    expect(row.lastAutoReturnReason).toBe("conflict");
    expect(mockAttemptAutoRebase).toHaveBeenCalled();
    expect(mockBaseAdvanced).toHaveBeenCalledTimes(1);
    expect(mockBaseAdvanced.mock.calls[0].slice(2)).toEqual(["/tmp", START, HEAD]);
  });

  it("sends the conflict back a second time with auto-approve off, clearing the record", async () => {
    const { app, taskId } = await handedOff({ autoApprove: false });

    const row = await tick(app, taskId);

    expect(row.status).toBe("in_progress");
    expect(row.needsHumanReason).toBeNull();
    expect(row.conflictReturnProgress).toBeNull();
    expect(row.rebaseOutrunCount).toBe(1);
    expect(mockReseedTaskIfSessionExited).toHaveBeenCalledTimes(1);
  });

  it("gives an approved task its attempts back before auto-approve sees the conflict", async () => {
    // The auto-approve sweep runs only with Task Master on.
    vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true");
    const { app, taskId } = await handedOff({
      task: { reviewRunId: "r", reviewRunIngestedId: "r", lastReviewVerdict: "approved" },
    });
    // An earlier suite's sweep left a backoff entry under this task id.
    resetAutoApproveBackoff(taskId);

    const row = await tick(app, taskId);
    vi.unstubAllEnvs();

    expect(row.needsHumanReason).toBeNull();
    expect(row.rebaseAttempts).toBe(0);
    expect(mockAttemptAutoRebase).toHaveBeenCalledTimes(1);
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
