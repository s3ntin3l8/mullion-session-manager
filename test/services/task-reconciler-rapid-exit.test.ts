// A worker whose agent dies within seconds must not spend a rebase attempt
// (src/services/worker-rapid-exit.ts). Its own file: the reconciler's test file is at its file-size ceiling.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import {
  closeOpenApps,
  mockChildProcessFactory,
  mockNodePtyFactory,
  mockSessionInfo,
  setTask,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";
import { rebaseFixture } from "../helpers/task-rebase-fixture.js";

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockResume,
  mockHermesUsable,
  mockDispatchTaskReview,
} = vi.hoisted(() => ({
  mockResolveRepoRef: vi.fn(),
  mockResolveGitHubToken: vi.fn(),
  mockGetPullRequestByNumber: vi.fn(),
  mockResume: vi.fn(),
  mockHermesUsable: vi.fn().mockReturnValue(false),
  mockDispatchTaskReview: vi.fn(),
}));

// Hermes is the network edge only; the dispatch sweep itself runs for real.
vi.mock("../../src/services/hermes-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hermesTaskReviewerUsable: mockHermesUsable,
}));
vi.mock("../../src/services/hermes-task-review.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  dispatchTaskReview: mockDispatchTaskReview,
}));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkHostTaskWorktree: (await import("../helpers/unchecked-worktree.js")).checkHostTaskWorktree,
  resolveRepoRef: mockResolveRepoRef,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
  fetchPullRequestReviewThreads: vi.fn().mockResolvedValue({ threads: [], truncated: false }),
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchRunsForHeadChecked: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
}));
vi.mock("../../src/services/git-worktree.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resumeTaskWorktree: mockResume,
}));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

// Load the app up front: openApp() imports it lazily, and the first test
// would otherwise pay that import inside its own timeout.
await import("../../src/app.js");

describe("a worker that exits within seconds", () => {
  // test/setup.ts gives every test file its own temp DATABASE_URL.
  beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
  afterAll(() => {
    closeDb();
    vi.unstubAllEnvs();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeOpenApps();
  });

  const { mockPr, getTask, addSession, setupProject, rebaseTask } = rebaseFixture({
    repo: mockResolveRepoRef,
    token: mockResolveGitHubToken,
    getPr: mockGetPullRequestByNumber,
    resume: mockResume,
  });
  const reviewAgent = (app: TestApp, projectId: number, agent: string) =>
    app.db
      .update(projects)
      .set({ defaultReviewAgent: agent })
      .where(eq(projects.id, projectId))
      .run();

  it("spawns no reviewer during the backoff, and one once the backoff ends", async () => {
    const { app, task } = await rebaseTask("p-rapid-no-reviewer", { ranMs: 3_000 });
    const create = vi.spyOn(lifecycle, "createSessionRecord");
    reviewAgent(app, task.projectId, "claude");

    await reconcileTasks(app); // aborts the rapid-exit rebase, starts the backoff
    expect(getTask(app, task.id).rebaseStartedAt).toBeNull();
    expect(getTask(app, task.id).rapidExitRetryAfter).not.toBeNull();

    // Mergeable: a conflicting PR is never reviewed (#3339).
    mockPr("sha-head", { mergeable: true, mergeableState: "clean" });
    // The shape the abort leaves behind: rebaseStartedAt is null, so only the
    // backoff stamp can hold the reviewer spawn back.
    await setTask(app, task.id, {
      status: "reviewing",
      reviewingAt: new Date(Date.now() - 3_600_000), // past the CI wait
      completedAt: null,
      worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
      reviewSessionId: null,
      reviewRunId: null,
    });

    await reconcileTasks(app); // a sweep inside the backoff
    expect(create).not.toHaveBeenCalled();
    expect(getTask(app, task.id).reviewSessionId).toBeNull();
    expect(getTask(app, task.id).reviewSpawnClaimedAt).toBeNull();

    await setTask(app, task.id, { rapidExitRetryAfter: new Date(Date.now() - 1000) });
    await reconcileTasks(app); // past the backoff the held reviewer is eligible again
    expect(create).toHaveBeenCalled();
  });

  // A reviewing task with an approved review whose PR conflicted, and whose
  // rebase worker was spawned at `spawnedAt`.
  async function reviewingRebase(name: string, title: string, spawnedAt: Date) {
    const { app, projectId, session } = await setupProject(name);
    const reviewer = addSession(app, projectId);
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title,
        status: "reviewing",
        claimedAt: spawnedAt,
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        branchName: "mullion/task-x",
        agentCommand: "claude",
        sessionId: session.id,
        reviewSessionId: reviewer.id,
        reviewFindingsIngestedSessionId: reviewer.id,
        lastReviewVerdict: "approved",
        lastReviewVerdictAt: new Date(spawnedAt.getTime() - 60_000),
        lastReviewedHeadSha: "sha-head",
        rebaseAttempts: 1,
        rebaseStartedAt: spawnedAt,
        rebaseSpawnHeadSha: "sha-head",
      })
      .returning()
      .all();
    return { app, session, task };
  }

  // Not a rapid exit: the CI lookup on the auto-approve path fails BEFORE a
  // rebase worker's exit is judged, so the task just waits for a later tick.
  describe("a reviewing rebase worker whose auto-approve CI lookup fails", () => {
    it("waits to retry a reviewing task whose CI lookup fails", async () => {
      const { app, task } = await reviewingRebase("p-ci-lookup-fails", "ci lookup", new Date());
      mockSessionInfo(app, { workFinishedAt: null });
      mockGetPullRequestByNumber.mockRejectedValue(new Error("github down"));
      const warn = vi.spyOn(app.log, "warn");

      await reconcileTasks(app);

      expect(getTask(app, task.id).status).toBe("reviewing");
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: task.id }),
        "task reconcile: auto-approve CI lookup failed — waiting to retry",
      );
    });
  });

  it("starts no Hermes run during the rapid-exit backoff, and one once it ends", async () => {
    mockHermesUsable.mockReturnValue(true);
    mockDispatchTaskReview.mockRejectedValue(new Error("stop after dispatch"));
    const { app, task } = await rebaseTask("p-rapid-no-hermes", { ranMs: 3_000 });
    // Mergeable: a conflicting PR is never dispatched at all (#3339), which
    // would hide the backoff this test is about.
    mockPr("sha-head", { mergeable: true, mergeableState: "clean" });
    reviewAgent(app, task.projectId, "hermes");
    await setTask(app, task.id, {
      status: "reviewing",
      reviewingAt: new Date(Date.now() - 3_600_000),
      completedAt: null,
      worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
      rebaseStartedAt: null,
      rebaseSpawnHeadSha: null,
      reviewSessionId: null,
      reviewRunId: null,
      rapidExitRetryAfter: new Date(Date.now() + 5 * 60_000),
    });

    await reconcileTasks(app);
    expect(mockDispatchTaskReview).not.toHaveBeenCalled();

    await setTask(app, task.id, { rapidExitRetryAfter: new Date(Date.now() - 1000) });
    await reconcileTasks(app);
    expect(mockDispatchTaskReview).toHaveBeenCalled();
    mockHermesUsable.mockReturnValue(false);
  });
});
