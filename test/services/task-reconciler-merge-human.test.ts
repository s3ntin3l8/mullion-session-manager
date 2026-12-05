// #2750 — a merge that only a human can unblock is flagged with
// `tasks.needsHumanReason` (`rebase-exhausted` / `blocked-threads`), and the
// flag goes away with its cause. Small harness on purpose: the reconciler's
// own test file is at its file-size ceiling.

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import {
  closeOpenApps,
  mockChildProcessFactory,
  mockNodePtyFactory,
  openApp,
} from "../helpers/task-reconciler-harness.js";

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockResolveMullionReviewLogins,
  mockGetPullRequestByNumber,
  mockMergePullRequest,
  mockFetchPullRequestReviewThreads,
  mockGetPullRequestReviewDecision,
  mockGetMergedClosingPullRequest,
} = vi.hoisted(() => ({
  mockResolveRepoRef: vi.fn(),
  mockResolveGitHubToken: vi.fn(),
  mockResolveMullionReviewLogins: vi.fn(),
  mockGetPullRequestByNumber: vi.fn(),
  mockMergePullRequest: vi.fn(),
  mockFetchPullRequestReviewThreads: vi.fn(),
  mockGetPullRequestReviewDecision: vi.fn(),
  mockGetMergedClosingPullRequest: vi.fn(),
}));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRepoRef: mockResolveRepoRef,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
  resolveMullionReviewLogins: mockResolveMullionReviewLogins,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
  mergePullRequest: mockMergePullRequest,
  fetchPullRequestReviewThreads: mockFetchPullRequestReviewThreads,
  getPullRequestReviewDecision: mockGetPullRequestReviewDecision,
  getMergedClosingPullRequest: mockGetMergedClosingPullRequest,
}));
vi.mock("node-pty", () => mockNodePtyFactory());
// Never let a real systemd-run fire (test/global-setup.ts, issue #2003).
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

// Loaded here, not inside the first test: openApp() imports it lazily.
await import("../../src/app.js");
const { closeDb, getDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { markTaskMerged } = await import("../../src/services/task-merged.js");
const { syncUnlabeledIssueToLocal } = await import("../../src/services/task-github-sync.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

function mockPr(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    number: 9,
    state: "open",
    title: "chore: something",
    baseRef: "main",
    headRef: "mullion/task-x",
    headSha: "sha-head",
    mergeable: true,
    mergeableState: "clean",
    merged: false,
    mergedAt: null,
    ...overrides,
  };
}

function thread(id: string, author: string, isResolved: boolean) {
  return {
    id,
    isResolved,
    comments: [{ author, createdAt: "2026-08-20T10:00:00Z", path: "a.ts", line: 1, body: "x" }],
  };
}

/** The PR reads back "blocked", with these review threads. */
function blockedOn(threads: unknown[], truncated = false) {
  mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
  mockFetchPullRequestReviewThreads.mockResolvedValue({
    viewerLogin: "mullion-bot",
    threads,
    truncated,
  });
}

describe("#2750 — merges that need a human", () => {
  // test/setup.ts gives this file its own temp database.
  beforeAll(() => {
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });

  afterAll(() => {
    closeDb();
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(() => {
    mockResolveRepoRef.mockReset().mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockReset().mockResolvedValue("tok");
    mockResolveMullionReviewLogins.mockReset().mockResolvedValue(new Set(["mullion-bot"]));
    mockGetPullRequestByNumber.mockReset();
    mockMergePullRequest.mockReset().mockResolvedValue(undefined);
    mockFetchPullRequestReviewThreads.mockReset();
    mockGetPullRequestReviewDecision.mockReset().mockResolvedValue(null);
    mockGetMergedClosingPullRequest.mockReset().mockResolvedValue(null);
  });

  afterEach(async () => {
    await closeOpenApps();
    vi.restoreAllMocks();
    try {
      getDb().delete(tasks).run();
    } catch {
      // No DB yet (the very first beforeEach runs before any buildApp()).
    }
  });

  /** An app with a "done" task that has a PR and a pending merge. */
  async function createTask(overrides: Partial<typeof tasks.$inferInsert> = {}) {
    const app = await openApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: `p-${Math.random()}`, cwd: "/tmp" },
    });
    const projectId = project.json().id as number;
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { autoApprove: true },
    });
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "merge-pending",
        status: "done",
        claimedAt: new Date(),
        completedAt: new Date(),
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        mergeRequestedAt: new Date(),
        branchName: "mullion/task-x",
        agentCommand: "claude",
        ...overrides,
      })
      .returning()
      .all();
    return { app, id: row.id };
  }

  const getTask = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const projectOf = (app: TestApp, task: { projectId: number }) =>
    app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;

  /** One reconcile tick, then the task's row. */
  async function tick(app: TestApp, id: number) {
    await reconcileTasks(app);
    return getTask(app, id);
  }

  it("flags rebase-exhausted when the rebase budget is spent and the PR still conflicts", async () => {
    const { app, id } = await createTask({ rebaseAttempts: 2 });
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "dirty" }));

    const row = await tick(app, id);

    expect(row.mergeError).toContain("gave up after 2 attempt(s)");
    expect(row.needsHumanReason).toBe("rebase-exhausted");
  });

  it("does not flag a conflict while the rebase budget is not spent", async () => {
    // No agent command: the rebase cannot spawn, so only an error is recorded.
    const { app, id } = await createTask({ rebaseAttempts: 0, agentCommand: null });
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "dirty" }));

    expect((await tick(app, id)).needsHumanReason).toBeNull();
  });

  it("clears rebase-exhausted when the error changes to a different cause", async () => {
    const { app, id } = await createTask({
      rebaseAttempts: 2,
      mergeError: "Conflicts with main — auto-rebase gave up after 2 attempt(s)",
      needsHumanReason: "rebase-exhausted",
    });
    blockedOn([]);

    const row = await tick(app, id);

    expect(row.mergeError).not.toContain("gave up");
    expect(row.needsHumanReason).toBeNull();
  });

  it.each([
    [
      "flags blocked-threads when a thread Mullion did not open blocks the merge",
      thread("codeql", "github-advanced-security", false),
      "blocked-threads",
    ],
    [
      "does not flag blocked-threads for Mullion's own unresolved thread",
      thread("own", "mullion-bot", false),
      null,
    ],
  ])("%s", async (_title, blocking, reason) => {
    const { app, id } = await createTask();
    blockedOn([blocking]);

    const row = await tick(app, id);

    expect(row.mergeError).toBe("Blocked on 1 unresolved review conversation");
    expect(row.needsHumanReason).toBe(reason);
  });

  it("records the open thread detail for a code-scanning bot thread and a human thread", async () => {
    const { app, id } = await createTask();
    blockedOn([
      {
        id: "codeql",
        isResolved: false,
        comments: [
          {
            author: "github-advanced-security",
            createdAt: "2026-08-20T10:00:00Z",
            path: "src/services/fs-dirs.ts",
            line: 52,
            body: "## Uncontrolled data used in path expression\n\nmore\n[Show more details](https://github.com/o/r/security/code-scanning/520)",
            url: "https://github.com/o/r/pull/1#discussion_r1",
          },
        ],
      },
      {
        id: "human",
        isResolved: false,
        comments: [
          {
            author: "alice",
            createdAt: "2026-08-20T10:00:00Z",
            path: "b.ts",
            line: null,
            body: "Please rename this",
          },
        ],
      },
      thread("own", "mullion-bot", false),
    ]);

    const row = await tick(app, id);

    expect(row.needsHumanReason).toBe("blocked-threads");
    const detail = JSON.parse(row.mergeBlockedThreads!);
    expect(detail.total).toBe(2);
    expect(detail.threads[0]).toEqual({
      author: "github-advanced-security",
      location: "src/services/fs-dirs.ts:52",
      excerpt: "Uncontrolled data used in path expression",
      url: "https://github.com/o/r/pull/1#discussion_r1",
      alert: { number: 520, url: "https://github.com/o/r/security/code-scanning/520" },
    });
    expect(detail.threads[1]).toMatchObject({
      author: "alice",
      location: "b.ts",
      excerpt: "Please rename this",
      alert: null,
    });
  });

  it("records no detail (generic message) when the threads were truncated", async () => {
    const { app, id } = await createTask();
    blockedOn([thread("codeql", "github-advanced-security", false)], true);

    const row = await tick(app, id);

    expect(row.mergeBlockedThreads).toBeNull();
    expect(row.needsHumanReason).toBeNull();
  });

  it("keeps a review-loop reason that is already parked on the task", async () => {
    const { app, id } = await createTask({
      needsHumanReason: "cap",
      autoReturnCapAnnouncedAt: new Date(),
    });
    blockedOn([thread("codeql", "github-advanced-security", false)]);

    expect((await tick(app, id)).needsHumanReason).toBe("cap");
  });

  it("clears blocked-threads once the threads are resolved", async () => {
    const { app, id } = await createTask({
      mergeError: "Blocked on 1 unresolved review conversation",
      needsHumanReason: "blocked-threads",
    });
    blockedOn([thread("codeql", "github-advanced-security", true)]);

    const row = await tick(app, id);

    expect(row.mergeError).not.toMatch(/unresolved review conversation/);
    expect(row.needsHumanReason).toBeNull();
  });

  it("clears a merge reason when the task merges", async () => {
    const { app, id } = await createTask({ needsHumanReason: "blocked-threads" });
    const task = getTask(app, id);

    expect(markTaskMerged(app, task, projectOf(app, task))).toBe(true);

    expect(getTask(app, id).needsHumanReason).toBeNull();
  });

  const reviewPostFailed = {
    needsHumanReason: "review-post-failed",
    reviewPostPending: "review-post-failed",
  } as const;

  it("clears a review-post-failed hold when the task merges", async () => {
    const { app, id } = await createTask(reviewPostFailed);
    const task = getTask(app, id);

    expect(markTaskMerged(app, task, projectOf(app, task))).toBe(true);

    expect(getTask(app, id).needsHumanReason).toBeNull();
    expect(getTask(app, id).reviewPostPending).toBeNull();
  });

  it("polling a merged PR clears review-post-failed without autoApprove", async () => {
    const { app, id } = await createTask({
      status: "reviewing",
      mergeRequestedAt: null,
      ...reviewPostFailed,
    });
    const task = getTask(app, id);
    app.db
      .update(projects)
      .set({ autoApprove: false })
      .where(eq(projects.id, task.projectId))
      .run();
    mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ state: "closed", merged: true, mergedAt: "2026-10-31T09:00:00Z" }),
    );

    const row = await tick(app, id);

    expect(row.status).toBe("done");
    expect(row.mergedAt).not.toBeNull();
    expect(row.archivedAt).not.toBeNull();
    expect(row.needsHumanReason).toBeNull();
    expect(row.reviewPostPending).toBeNull();
  });

  it("archive-merged clears review-post-failed after confirming the PR merged", async () => {
    const { app, id } = await createTask(reviewPostFailed);
    const task = getTask(app, id);
    mockGetPullRequestByNumber.mockResolvedValue({
      merged: true,
      mergedAt: "2026-10-31T09:00:00Z",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/tasks/archive-merged",
      payload: { projectIds: [task.projectId] },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ archived: [id], failed: [], remaining: 0 });
    expect(getTask(app, id).needsHumanReason).toBeNull();
    expect(getTask(app, id).reviewPostPending).toBeNull();
  });

  it("closing-PR backfill clears review-post-failed", async () => {
    const { app, id } = await createTask({
      status: "backlog",
      issueNumber: 701,
      prNumber: null,
      ...reviewPostFailed,
    });
    const task = getTask(app, id);
    mockGetMergedClosingPullRequest.mockResolvedValue({
      number: 77,
      mergedAt: "2026-10-31T09:00:00Z",
    });

    await syncUnlabeledIssueToLocal(app, task, projectOf(app, task), "GitHub issue was closed");

    const row = getTask(app, id);
    expect(row).toMatchObject({
      status: "done",
      prNumber: 77,
      needsHumanReason: null,
      reviewPostPending: null,
    });
    expect(row.mergedAt).toEqual(new Date("2026-10-31T09:00:00Z"));
    expect(row.archivedAt).not.toBeNull();
  });
});
