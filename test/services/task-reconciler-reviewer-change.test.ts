// #4624 — the reviewer of a claimed task can be changed between reviews: the
// next review uses it, and a change that lands while a review start is waiting
// for CI does not start the old one.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  restorePassThroughMocks,
  getTask,
  openApp,
} from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => h.mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { tasks, projects, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const {
  mockHermesUsable,
  mockDispatchTaskReview,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
} = reconcilerMocks;

const ciRuns = [
  {
    name: "CI",
    status: "completed",
    conclusion: "success",
    htmlUrl: "https://x/1",
    headSha: "sha1",
  },
];

setupReconcilerTestLifecycle("task-reconciler-reviewer-change");

describe("changing the reviewer of a task in review (#4624)", () => {
  beforeEach(() => {
    mockHermesUsable.mockReset().mockReturnValue(true);
    mockDispatchTaskReview.mockReset().mockResolvedValue({
      runId: "run_new",
      status: "queued",
      replayed: false,
      idempotencyKey: "k",
      sessionId: "s",
    });
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://x/pull/9",
      nodeId: "n",
      draft: true,
      headSha: "sha1",
    });
    mockFetchRunsForHead.mockResolvedValue(ciRuns);
  });

  afterEach(() => {
    mockHermesUsable.mockReset().mockReturnValue(false);
    restorePassThroughMocks();
  });

  async function reviewingTask(values: Partial<typeof tasks.$inferInsert>) {
    const app = await openApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p-change", cwd: "/tmp" },
    });
    const projectId = project.json().id as number;
    app.db
      .update(projects)
      .set({ defaultReviewAgent: "none" })
      .where(eq(projects.id, projectId))
      .run();
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "reviewed",
        body: "some spec",
        status: "reviewing",
        reviewingAt: new Date(),
        prNumber: 9,
        worktreePath: "/tmp",
        agentCommand: "claude",
        ...values,
      })
      .returning()
      .all();
    return { app, taskId: row.id };
  }

  const inconclusive = {
    lastReviewVerdict: "inconclusive",
    lastReviewVerdictAt: new Date(),
    needsHumanReason: "review-inconclusive",
    inconclusiveReviewRearmCount: 1,
  } as const;

  async function changeAndRetry(app: TestApp, taskId: number, reviewAgent: string) {
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/tasks/${taskId}`,
      payload: { reviewAgent },
    });
    expect(patched.statusCode).toBe(200);
    // Saving starts nothing.
    await reconcileTasks(app);
    expect(mockDispatchTaskReview).not.toHaveBeenCalled();
    const retried = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/re-review` });
    expect(retried.statusCode).toBe(200);
    await reconcileTasks(app);
  }

  const reviewerSessions = (app: TestApp, taskId: number) =>
    app.db.select().from(sessions).where(eq(sessions.taskId, taskId)).all();

  it("dispatches a Hermes run, and no Codex session, after codex is changed to hermes", async () => {
    const app0 = await reviewingTask({ reviewAgent: "codex", ...inconclusive });
    const { app, taskId } = app0;
    const [old] = app.db
      .insert(sessions)
      .values({ projectId: (await getTask(app, taskId)).projectId, command: "codex", cwd: "/tmp" })
      .returning()
      .all();
    app.db
      .update(tasks)
      .set({ reviewSessionId: old.id, reviewFindingsIngestedSessionId: old.id })
      .where(eq(tasks.id, taskId))
      .run();

    await changeAndRetry(app, taskId, "hermes");

    const row = await getTask(app, taskId);
    expect(mockDispatchTaskReview).toHaveBeenCalledTimes(1);
    expect(row.reviewRunId).toBe("run_new");
    expect(row.reviewSessionId).toBeNull();
    expect(reviewerSessions(app, taskId)).toHaveLength(0);
  });

  it("starts the CLI reviewer after hermes is changed to codex", async () => {
    const { app, taskId } = await reviewingTask({
      reviewAgent: "hermes",
      reviewRunId: "run_old",
      reviewRunDispatchedAt: new Date(),
      reviewRunHeadSha: "sha1",
      reviewRunIngestedId: "run_old",
      ...inconclusive,
    });

    await changeAndRetry(app, taskId, "codex");

    const row = await getTask(app, taskId);
    expect(mockDispatchTaskReview).not.toHaveBeenCalled();
    expect(row.reviewRunId).toBeNull();
    expect(row.reviewSessionId).not.toBeNull();
    const [session] = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, row.reviewSessionId!))
      .all();
    expect(session.command).toContain("codex");
  });

  it.each(["codex", "hermes"])(
    "does not start %s when the reviewer changes while the start waits for CI",
    async (reviewAgent) => {
      const { app, taskId } = await reviewingTask({ reviewAgent });
      mockFetchRunsForHead.mockImplementationOnce(async () => {
        app.db.update(tasks).set({ reviewAgent: "claude" }).where(eq(tasks.id, taskId)).run();
        return ciRuns;
      });

      await reconcileTasks(app);

      // The Hermes pass runs after the session pass, so it may already have
      // picked up the new choice; the old one is what must not have started.
      const row = await getTask(app, taskId);
      expect(row.reviewRunId).toBeNull();
      expect(row.reviewSessionId).toBeNull();
      expect(mockDispatchTaskReview).not.toHaveBeenCalled();

      await reconcileTasks(app);
      expect(reviewerSessions(app, taskId).map((s) => s.command)).toEqual([
        expect.stringContaining("claude"),
      ]);
    },
  );
});
