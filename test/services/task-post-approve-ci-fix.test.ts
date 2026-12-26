// A red NON-required check that first ran after approve (a check that skips
// draft PRs runs for the first time on the un-draft) holds the merge of a `done`
// task. The merge sweep sends one fix worker per head, capped per task, instead
// of only recording "Held" (branchDAM #710/#713, a red `visual / health`).
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockResume,
  mockFetchCheckRunsForHead,
  mockFetchRunsForHeadChecked,
  mockSyncTaskTransition,
  mockForceRemoveCheckout,
} = vi.hoisted(() => ({
  mockResolveRepoRef: vi.fn(),
  mockResolveGitHubToken: vi.fn(),
  mockGetPullRequestByNumber: vi.fn(),
  mockResume: vi.fn(),
  mockFetchCheckRunsForHead: vi.fn(),
  mockFetchRunsForHeadChecked: vi.fn(),
  mockSyncTaskTransition: vi.fn(),
  mockForceRemoveCheckout: vi.fn(),
}));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Made-up worktree paths: see unchecked-worktree.ts.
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
  fetchCheckRunsForHead: mockFetchCheckRunsForHead,
  fetchRunsForHeadChecked: mockFetchRunsForHeadChecked,
}));
vi.mock("../../src/services/task-github-sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  syncTaskTransition: mockSyncTaskTransition,
}));
vi.mock("../../src/services/checkout-removal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  forceRemoveCheckout: mockForceRemoveCheckout,
}));
vi.mock("../../src/services/git-worktree.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resumeTaskWorktree: mockResume,
}));
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      setImmediate(() => {
        ee.emit("exit", 0);
        ee.stdout = new EventEmitter();
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks, resetMergeBackoff } = await import("../../src/services/task-reconciler.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const { MAX_POST_APPROVE_CI_FIXES, reopenForPostApproveRedCheck } =
  await import("../../src/services/task-post-approve-ci-fix.js");
const { projects } = await import("../../src/db/schema.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-post-approve-ci-fix-${process.pid}.db`);
const HEAD = "a".repeat(40);
const RED_VISUAL = {
  name: "visual / health",
  conclusion: "failure",
  detail: "4 shot(s) with new findings",
  url: "https://github.com/o/r/actions/runs/1/job/2",
};

describe("a done task held by a non-required check that first ran after approve", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    mockResolveRepoRef.mockReset().mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockReset().mockResolvedValue("tok");
    mockGetPullRequestByNumber.mockReset().mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/o/r/pull/9",
      nodeId: "PR_node9",
      draft: false,
      headSha: HEAD,
      headRef: "mullion/task-x",
      baseRef: "main",
      title: "feat: do the thing",
      state: "open",
      merged: false,
      mergeable: true,
      mergeableState: "unstable",
    });
    mockFetchCheckRunsForHead
      .mockReset()
      .mockResolvedValue([{ name: "test", conclusion: "success" }, RED_VISUAL]);
    // The Visual check is its own Actions workflow, and it failed.
    mockFetchRunsForHeadChecked.mockReset().mockResolvedValue({
      ok: true,
      runs: [
        {
          id: 1,
          name: "Visual check",
          status: "completed",
          conclusion: "failure",
          htmlUrl: "https://github.com/o/r/actions/runs/1",
          headSha: HEAD,
        },
      ],
    });
    mockSyncTaskTransition.mockReset().mockResolvedValue(undefined);
    mockForceRemoveCheckout.mockReset().mockResolvedValue(undefined);
    mockResume.mockReset().mockResolvedValue({
      path: "/tmp/.mullion-worktrees/mullion-task-x",
      branch: "mullion/task-x",
    });
  });

  async function setup(
    name: string,
    opts: { autoApprove?: boolean; task?: Partial<typeof tasks.$inferInsert> } = {},
  ) {
    const app = await buildApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name, cwd: "/tmp" },
    });
    const projectId = created.json().id as number;
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { autoApprove: opts.autoApprove ?? true },
    });
    // An approved task as approve leaves it: its worker and review sessions
    // killed, the approving review ingested, the worktree removed.
    const [worker, review] = app.db
      .insert(sessions)
      .values([
        { projectId, command: "claude", cwd: "/tmp", status: "killed" },
        { projectId, command: "claude", cwd: "/tmp", status: "killed" },
      ])
      .returning()
      .all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "smart collections",
        status: "done",
        claimedAt: new Date(),
        reviewingAt: new Date(),
        completedAt: new Date(),
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        mergeRequestedAt: new Date(),
        branchName: "mullion/task-x",
        worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
        agentCommand: "claude",
        sessionId: worker.id,
        reviewSessionId: review.id,
        reviewFindingsIngestedSessionId: review.id,
        lastReviewVerdict: "clean",
        ...opts.task,
      })
      .returning()
      .all();
    const create = vi.spyOn(lifecycle, "createSessionRecord").mockImplementation(async () => {
      const [row] = app.db
        .insert(sessions)
        .values({ projectId, command: "claude", cwd: "/tmp", status: "active" })
        .returning()
        .all();
      return { ok: true, row, initialPromptApplied: true } as never;
    });
    const getTask = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    return { app, task, create, getTask };
  }

  it("puts the task back into review, where the red-CI return sends its worker", async () => {
    const { app, create, getTask } = await setup("p-post-approve-reopen", {
      task: { staleBaseRefreshes: 2 },
    });

    const before = Date.now();
    // Tick 1: the merge sweep reopens it (done -> reviewing).
    await reconcileTasks(app);
    expect(getTask().status).toBe("reviewing");
    expect(getTask().staleBaseRefreshes).toBe(0);
    expect(create).not.toHaveBeenCalled();
    // Re-entering review restamps reviewingAt, as every path into it does
    // (whole seconds in the column, so compare at that resolution).
    expect(getTask().reviewingAt!.getTime()).toBeGreaterThanOrEqual(
      Math.floor(before / 1000) * 1000,
    );
    // The linked issue swaps mullion-done back to mullion-reviewing, naming the check.
    const reopened = mockSyncTaskTransition.mock.calls.find((c) => c[3] === "reopened");
    expect(reopened?.[4]?.message).toContain("visual / health");

    // Tick 2: the ordinary red-CI return sends the worker, approval carried.
    await reconcileTasks(app);

    const row = getTask();
    expect(row.postApproveCiFixHeadSha).toBe(HEAD);
    expect(row.postApproveCiFixAttempts).toBe(1);
    expect(row.completedAt).toBeNull();
    expect(row.mergeRequestedAt).toBeNull();
    expect(row.worktreePath).toBe("/tmp/.mullion-worktrees/mullion-task-x");
    expect(mockResume).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("in_progress");
    expect(row.lastAutoReturnReason).toBe("ci");
    expect(row.ciReturnHeadSha).toBe(HEAD);
    expect(row.approvalCarriedAt).not.toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    const prompt = create.mock.calls[0][1].initialPrompt as string;
    expect(prompt).toContain("visual / health");
    expect(prompt).toContain("not required for merging still counts");
    await app.close();
  });

  it("does not reopen for a code-scanning check, which no worker can clear", async () => {
    const { app, task, getTask } = await setup("p-post-approve-code-scanning");
    const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;

    const outcome = await reopenForPostApproveRedCheck(app, task, project, {
      headSha: HEAD,
      redChecks: [{ name: "CodeQL", app: "github-advanced-security" }],
    });

    expect(outcome).toBe("skipped");
    expect(getTask().status).toBe("done");
    await app.close();
  });

  it("does not reopen twice for the same head", async () => {
    const { app, task, getTask } = await setup("p-post-approve-same-head", {
      task: { postApproveCiFixHeadSha: HEAD, postApproveCiFixAttempts: 1 },
    });

    await reconcileTasks(app);
    resetMergeBackoff(task.id);
    await reconcileTasks(app);

    const row = getTask();
    expect(row.status).toBe("done");
    expect(row.postApproveCiFixAttempts).toBe(1);
    expect(row.mergeError).toContain("Held: a non-required check is red — visual / health");
    await app.close();
  });

  it("stops at the per-task cap and keeps the plain hold", async () => {
    const { app, getTask } = await setup("p-post-approve-cap", {
      task: {
        postApproveCiFixHeadSha: "b".repeat(40),
        postApproveCiFixAttempts: MAX_POST_APPROVE_CI_FIXES,
      },
    });

    await reconcileTasks(app);

    const row = getTask();
    expect(row.status).toBe("done");
    expect(mockResume).not.toHaveBeenCalled();
    expect(row.mergeError).toContain("Held: a non-required check is red");
    await app.close();
  });

  it("respects a human's Merge anyway on this head", async () => {
    const { app, getTask } = await setup("p-post-approve-override", {
      task: { mergeOverrideHeadSha: HEAD },
    });

    await reconcileTasks(app);

    expect(getTask().status).not.toBe("reviewing");
    expect(getTask().postApproveCiFixAttempts).toBe(0);
    expect(mockResume).not.toHaveBeenCalled();
    await app.close();
  });

  it("leaves a head the worker already had a CI round for to the human who approved it", async () => {
    const { app, getTask } = await setup("p-post-approve-already-returned", {
      task: { ciReturnHeadSha: HEAD },
    });

    await reconcileTasks(app);

    expect(getTask().status).toBe("done");
    expect(getTask().postApproveCiFixAttempts).toBe(0);
    expect(mockResume).not.toHaveBeenCalled();
    await app.close();
  });

  it("does not reopen a task that has spent its auto-return rounds (the red-CI return could not act on it)", async () => {
    const { app, getTask } = await setup("p-post-approve-capped", {
      task: { autoReturnRounds: 10 },
    });

    await reconcileTasks(app);

    const row = getTask();
    expect(row.status).toBe("done");
    expect(row.postApproveCiFixAttempts).toBe(0);
    expect(mockResume).not.toHaveBeenCalled();
    // The plain hold stays, so "Merge anyway" (which needs `done`) still works.
    expect(row.mergeError).toContain("Held: a non-required check is red");
    await app.close();
  });

  describe("a reopen that loses its CAS", () => {
    // Drives the reopen directly with a stale row: the stored row moved on
    // (attempts counted elsewhere) after this caller read it.
    async function loseRace(name: string, winner: Partial<typeof tasks.$inferInsert>) {
      const { app, task } = await setup(name);
      const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
      app.db
        .update(tasks)
        .set({ postApproveCiFixAttempts: 1, ...winner })
        .where(eq(tasks.id, task.id))
        .run();
      const outcome = await reopenForPostApproveRedCheck(app, task, project, {
        headSha: HEAD,
        redChecks: [{ name: "visual / health" }],
      });
      return { app, outcome };
    }
    const RECREATED = "/tmp/.mullion-worktrees/mullion-task-x";
    const removedRecreated = () =>
      mockForceRemoveCheckout.mock.calls.filter((c) => c[3] === RECREATED).length;

    it("leaves the worktree to a concurrent reopen that won (its worker uses it)", async () => {
      const { app, outcome } = await loseRace("p-post-approve-race-reopen", {
        status: "reviewing",
      });
      expect(outcome).toBe("skipped");
      // Only the stale-path clear before recreating it, never after the loss.
      expect(removedRecreated()).toBe(1);
      await app.close();
    });

    it("removes the recreated worktree when a merge won instead", async () => {
      const { app, outcome } = await loseRace("p-post-approve-race-merge", {
        mergedAt: new Date(),
      });
      expect(outcome).toBe("skipped");
      expect(removedRecreated()).toBe(2);
      await app.close();
    });
  });

  it("leaves a project without auto-approve to a human", async () => {
    const { app, getTask } = await setup("p-post-approve-manual", { autoApprove: false });

    await reconcileTasks(app);

    expect(getTask().status).toBe("done");
    expect(getTask().postApproveCiFixAttempts).toBe(0);
    await app.close();
  });

  it("does not compete with an auto-rebase worker that is still running", async () => {
    const { app, getTask } = await setup("p-post-approve-rebase", {
      task: { rebaseStartedAt: new Date(), rebaseAttempts: 1 },
    });

    await reconcileTasks(app);

    expect(getTask().status).toBe("done");
    expect(mockResume).not.toHaveBeenCalled();
    await app.close();
  });

  it("keeps the plain hold when the worktree cannot be recreated", async () => {
    mockResume.mockResolvedValue(null);
    const { app, getTask } = await setup("p-post-approve-no-worktree");

    await reconcileTasks(app);

    expect(getTask().status).toBe("done");
    expect(getTask().postApproveCiFixAttempts).toBe(0);
    expect(getTask().mergeError).toContain("Held: a non-required check is red");
    await app.close();
  });

  it("keeps the plain hold when recreating the worktree throws", async () => {
    mockResume.mockRejectedValue(new Error("host unreachable"));
    const { app, getTask } = await setup("p-post-approve-throws");

    await reconcileTasks(app);

    expect(getTask().status).toBe("done");
    expect(getTask().mergeError).toContain("Held: a non-required check is red");
    await app.close();
  });
});
