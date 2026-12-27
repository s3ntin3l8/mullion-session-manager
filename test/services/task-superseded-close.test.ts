// #4338 — a task that ends as superseded closes its issue only with proof that
// the reviewed head landed. Driven through the reconciler's PR-state sweep
// against a real repo with a real `origin`; only GitHub is mocked.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { gitEnv } from "../../src/services/git-env.js";
import { clearGitDiffStatsCacheForTests } from "../../src/services/git-diff.js";
import { repoRefMocks } from "../helpers/pr-review-defaults.js";

const mockCloseIssue = vi.fn();
const mockCreateComment = vi.fn();
const mockAddLabels = vi.fn();
const mockRemoveLabel = vi.fn();
const mockGetIssueState = vi.fn();
const mockGetPr = vi.fn();
const mockPullsForCommit = vi.fn();
const mockDefaultBranch = vi.fn();

vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveGitHubToken: async () => "ghp_token",
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDefaultBranch: mockDefaultBranch,
}));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...repoRefMocks(async () => ({ owner: "o", repo: "r" })),
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  addLabels: mockAddLabels,
  removeLabel: mockRemoveLabel,
  createComment: mockCreateComment,
  closeIssue: mockCloseIssue,
  getIssueState: mockGetIssueState,
  getPullRequestByNumber: mockGetPr,
  listPullRequestsForCommit: mockPullsForCommit,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { processReviewingPrState } = await import("../../src/services/task-reconciler-pr-state.js");
const { clearClosedPrGraceForTests, CLOSED_PR_GRACE_MS } =
  await import("../../src/services/task-review-end.js");

const BRANCH = "mullion/task-1-x";
const tmpDb = path.join(os.tmpdir(), `task-superseded-close-test-${process.pid}.db`);

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
}

describe("a superseded task's issue (#4338)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let project: typeof projects.$inferSelect;
  let root: string;
  let origin: string;
  let worktree: string;

  const commit = (cwd: string, file: string, content: string, message: string) => {
    fs.writeFileSync(path.join(cwd, file), content);
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", message, "--no-verify"]);
    return git(cwd, ["rev-parse", "HEAD"]);
  };
  /** The worker's commit; `landed` puts the same change on origin's main too.
   * The task branch is then emptied onto the fresh base. */
  const emptiedBranch = (landed: boolean): string => {
    const sha = commit(worktree, "b.txt", "b\n", "worker commit");
    if (landed) {
      git(worktree, ["checkout", "-q", "main"]);
      commit(worktree, "b.txt", "b\n", "same change, another way");
      git(worktree, ["push", "-q", "origin", "main"]);
      git(worktree, ["checkout", "-q", BRANCH]);
    }
    git(worktree, ["reset", "-q", "--hard", "origin/main"]);
    clearGitDiffStatsCacheForTests();
    return sha;
  };
  const insertTask = (over: Partial<typeof tasks.$inferInsert> = {}) =>
    app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        issueNumber: 7,
        title: "reviewing task",
        status: "reviewing",
        prNumber: 5,
        worktreePath: worktree,
        branchName: BRANCH,
        ...over,
      })
      .returning()
      .get();
  const reload = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const comments = () => mockCreateComment.mock.calls.map((c) => c[4] as string);
  const expectLeftOpen = () => {
    expect(mockCloseIssue).not.toHaveBeenCalled();
    expect(comments()).toHaveLength(1);
    expect(comments()[0]).toContain("could not confirm");
    expect(comments()[0]).not.toContain("closes when");
  };

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-superseded-project-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "superseded", cwd },
    });
    project = app.db.select().from(projects).where(eq(projects.id, res.json().id)).get()!;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    clearClosedPrGraceForTests();
    app.db.delete(tasks).run();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "task-superseded-repo-"));
    origin = path.join(root, "origin.git");
    worktree = path.join(root, "wt");
    git(root, ["init", "-q", "--bare", "-b", "main", origin]);
    git(root, ["clone", "-q", origin, worktree]);
    git(worktree, ["checkout", "-q", "-b", "main"]);
    commit(worktree, "a.txt", "a\n", "initial");
    git(worktree, ["push", "-q", "origin", "main"]);
    git(worktree, ["remote", "set-head", "origin", "main"]);
    git(worktree, ["checkout", "-q", "-b", BRANCH]);

    mockGetPr.mockResolvedValue({ state: "closed", merged: false, mergedAt: null });
    mockGetIssueState.mockResolvedValue({ state: "open", labels: [], isPullRequest: false });
    mockDefaultBranch.mockResolvedValue("main");
    mockPullsForCommit.mockResolvedValue([]);
    mockCloseIssue.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("closes once, naming the other merged PR that holds the reviewed head", async () => {
    mockPullsForCommit.mockResolvedValue([
      { number: 5, mergedAt: "2026-01-01T00:00:00Z", baseRef: "main" },
      { number: 8, mergedAt: null, baseRef: "main" },
      { number: 9, mergedAt: "2026-01-01T00:00:00Z", baseRef: "stack" },
      { number: 12, mergedAt: "2026-01-01T00:00:00Z", baseRef: "main" },
    ]);
    const task = insertTask({ lastReviewedHeadSha: emptiedBranch(false) });
    await processReviewingPrState(app);
    await processReviewingPrState(app);

    expect(reload(task.id).status).toBe("done");
    expect(mockCloseIssue).toHaveBeenCalledTimes(1);
    expect(mockCloseIssue).toHaveBeenCalledWith("ghp_token", "o", "r", 7, "completed");
    expect(comments()).toHaveLength(1);
    expect(comments()[0]).toContain("landed via #12");
    expect(comments()[0]).toContain("#5");
    expect(comments()[0]).toContain("reopen");
    expect(mockAddLabels).toHaveBeenCalledWith("ghp_token", "o", "r", 7, ["mullion-done"]);
    expect(mockRemoveLabel).toHaveBeenCalledWith("ghp_token", "o", "r", 7, "mullion-reviewing");
  });

  it("closes when only the containment check passes", async () => {
    const sha = emptiedBranch(true);
    const task = insertTask({ lastReviewedHeadSha: sha });
    await processReviewingPrState(app);

    expect(reload(task.id).status).toBe("done");
    expect(mockCloseIssue).toHaveBeenCalledTimes(1);
    expect(comments()[0]).toContain(`commit ${sha.slice(0, 12)} is already contained in main`);
  });

  it("still closes on containment when the PR lookup fails", async () => {
    mockPullsForCommit.mockRejectedValue(new Error("lookup down"));
    insertTask({ lastReviewedHeadSha: emptiedBranch(true) });
    await processReviewingPrState(app);
    expect(mockCloseIssue).toHaveBeenCalledTimes(1);
  });

  it("closes through the rebase-emptied route too", async () => {
    mockGetPr.mockResolvedValue({ state: "open", merged: false, mergedAt: null });
    const task = insertTask({
      lastReviewedHeadSha: emptiedBranch(true),
      rebaseStartedAt: new Date(Date.now() - 24 * 3600_000),
    });
    await processReviewingPrState(app);
    expect(reload(task.id).status).toBe("done");
    expect(mockCloseIssue).toHaveBeenCalledTimes(1);
  });

  it("leaves it open when the reviewed commit never landed", async () => {
    const task = insertTask({ lastReviewedHeadSha: emptiedBranch(false) });
    await processReviewingPrState(app);
    expect(reload(task.id).status).toBe("done");
    expectLeftOpen();
  });

  it("leaves it open with no reviewed head, even if the change landed", async () => {
    emptiedBranch(true);
    insertTask();
    await processReviewingPrState(app);
    expectLeftOpen();
    expect(mockPullsForCommit).not.toHaveBeenCalled();
  });

  it("leaves it open when the commit is unavailable", async () => {
    emptiedBranch(true);
    insertTask({ lastReviewedHeadSha: "f".repeat(40) });
    await processReviewingPrState(app);
    expectLeftOpen();
  });

  it("leaves it open and records the error when a lookup fails", async () => {
    mockPullsForCommit.mockRejectedValue(new Error("lookup down"));
    const task = insertTask({ lastReviewedHeadSha: emptiedBranch(false) });
    await processReviewingPrState(app);
    expectLeftOpen();
    expect(reload(task.id).githubSyncError).toBe("lookup down");
  });

  it("leaves it open when the clone compares against a branch that is not the default", async () => {
    mockDefaultBranch.mockResolvedValue("develop");
    insertTask({ lastReviewedHeadSha: emptiedBranch(true) });
    await processReviewingPrState(app);
    expectLeftOpen();
  });

  it("leaves it open when the default branch cannot be read", async () => {
    mockDefaultBranch.mockRejectedValue(new Error("repo lookup down"));
    const task = insertTask({ lastReviewedHeadSha: emptiedBranch(true) });
    await processReviewingPrState(app);
    expectLeftOpen();
    expect(reload(task.id).githubSyncError).toBe("repo lookup down");
  });

  it("leaves it open when origin cannot be fetched", async () => {
    const sha = emptiedBranch(true);
    fs.rmSync(origin, { recursive: true, force: true });
    insertTask({ lastReviewedHeadSha: sha });
    await processReviewingPrState(app);
    expectLeftOpen();
  });

  it("does not close for a closed PR whose branch still has commits", async () => {
    const sha = commit(worktree, "b.txt", "b\n", "worker commit");
    clearGitDiffStatsCacheForTests();
    vi.useFakeTimers({ toFake: ["Date"] });
    const task = insertTask({ lastReviewedHeadSha: sha });
    await processReviewingPrState(app);
    vi.setSystemTime(Date.now() + CLOSED_PR_GRACE_MS + 1_000);
    await processReviewingPrState(app);
    expect(reload(task.id).status).toBe("failed");
    expect(mockCloseIssue).not.toHaveBeenCalled();
  });

  it("does not close a tracking epic with open sub-issues", async () => {
    insertTask({
      lastReviewedHeadSha: emptiedBranch(true),
      subIssueTotal: 3,
      subIssueCompleted: 1,
    });
    await processReviewingPrState(app);
    expect(mockCloseIssue).not.toHaveBeenCalled();
    expect(comments()).toHaveLength(1);
    expect(comments()[0]).toContain("2 open sub-issues, so it stays open");
  });

  it("says a tracking epic stays open when nothing proves the work landed", async () => {
    emptiedBranch(true);
    insertTask({ lastReviewedHeadSha: null, subIssueTotal: 3, subIssueCompleted: 2 });
    await processReviewingPrState(app);
    expectLeftOpen();
    expect(comments()[0]).toContain("1 open sub-issue, so it stays open");
  });

  it("leaves an already-closed issue alone", async () => {
    mockGetIssueState.mockResolvedValue({ state: "closed", labels: [], isPullRequest: false });
    insertTask({ lastReviewedHeadSha: emptiedBranch(true) });
    await processReviewingPrState(app);
    expect(mockCloseIssue).not.toHaveBeenCalled();
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  it("records a failed close, posts no comment and still ends done", async () => {
    mockCloseIssue.mockRejectedValue(new Error("403 nope"));
    const task = insertTask({ lastReviewedHeadSha: emptiedBranch(true) });
    await processReviewingPrState(app);
    expect(reload(task.id).status).toBe("done");
    expect(reload(task.id).githubSyncError).toBe("403 nope");
    expect(mockCreateComment).not.toHaveBeenCalled();
  });
});
