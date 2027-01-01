// task-ci-blocker.ts: a `ci-unfixable` park that names the issue tracking its
// root cause (`Tracked in #N`), and the sweep that resumes the task when that
// issue closes as completed.

import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  createAutoApproveCandidate,
  mockPr,
  openApp,
  setTask,
} from "../helpers/task-reconciler-harness.js";

const { mockGetIssueClosure, mockAddIssueBlockedBy, mockAttemptAutoRebase } = vi.hoisted(() => ({
  mockGetIssueClosure: vi.fn(),
  mockAddIssueBlockedBy: vi.fn(),
  mockAttemptAutoRebase: vi.fn(),
}));

vi.mock("../../src/services/github-issue-blocker.js", () => ({
  getIssueClosure: mockGetIssueClosure,
  addIssueBlockedBy: mockAddIssueBlockedBy,
}));
vi.mock("../../src/services/task-auto-rebase.js", () => ({
  attemptAutoRebase: mockAttemptAutoRebase,
}));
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

const { holdRedCiWithoutProgress } = await import("../../src/services/task-ci-return-hold.js");
const { parseTrackedIssue, resumeCiBlockedTasks, resetCiBlockerSweepForTests } =
  await import("../../src/services/task-ci-blocker.js");
const { taskCiUnfixablePath } = await import("../../src/services/task-prompt.js");
const { GitHubApiError } = await import("../../src/services/github.js");
const { GitHubWriteScopeError } = await import("../../src/services/github-request.js");
const { projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockUpdatePullRequestBranch,
  mockCreatePullRequestReview,
} = reconcilerMocks;

setupReconcilerTestLifecycle("task-ci-blocker");

const HEAD_SHA = "a".repeat(40);
const open = { id: 777, state: "open", stateReason: null, isPullRequest: false };
const closed = (stateReason: string | null) => ({
  id: 777,
  state: "closed",
  stateReason,
  isPullRequest: false,
});

describe("parseTrackedIssue", () => {
  it.each([
    ["root cause is axe on dockview. Tracked in #4083.", 4083],
    ["tracked in #12 and #13", 12],
    ["Tracked in other/repo#12", null],
    ["Tracked in https://github.com/o/r/issues/12", null],
    ["see #4083", null],
    ["Tracked in #", null],
  ])("%j -> %j", (text, expected) => {
    expect(parseTrackedIssue(text)).toBe(expected);
  });
});

describe("a ci-unfixable declaration that names its root-cause issue", () => {
  beforeEach(() => {
    resetCiBlockerSweepForTests();
    mockGetIssueClosure.mockReset().mockResolvedValue(open);
    mockAddIssueBlockedBy.mockReset().mockResolvedValue(undefined);
    mockAttemptAutoRebase.mockReset().mockResolvedValue("spawned");
    reconcilerMocks.mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: false, status: null },
    });
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: HEAD_SHA, mergedAt: null }));
    mockUpdatePullRequestBranch.mockReset().mockResolvedValue(undefined);
  });

  async function candidate(overrides: Parameters<typeof setTask>[2] = {}, app?: TestApp) {
    const a = app ?? (await openApp());
    const { taskId, projectId } = await createAutoApproveCandidate(a, {
      worktreePath: "/tmp",
      agentCommand: "claude",
    });
    const worker = await a.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    await setTask(a, taskId, {
      sessionId: worker.json().id,
      ciReturnHeadSha: HEAD_SHA,
      issueNumber: 500,
      ...overrides,
    });
    const project = () => a.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
    return { app: a, taskId, project };
  }

  /** Declares `text` for the task's head and runs the same-head red-CI arm once. */
  async function declare(text: string) {
    const c = await candidate();
    fs.writeFileSync(taskCiUnfixablePath(c.app.pty.sessionsDir, c.taskId, HEAD_SHA), text);
    await holdRedCiWithoutProgress(
      c.app,
      await getTask(c.app, c.taskId),
      c.project(),
      { headSha: HEAD_SHA, repoRef: { owner: "o", repo: "r" }, failedRunIds: [] },
      [{ name: "visual / health" }],
    );
    return { ...c, row: await getTask(c.app, c.taskId) };
  }

  it("records the issue, links it as a blocker and says the task resumes when it closes", async () => {
    const { row } = await declare("axe nested-interactive on dockview's tab. Tracked in #4083.");

    expect(mockGetIssueClosure).toHaveBeenCalledWith("tok", "o", "r", 4083);
    expect(row.needsHumanReason).toBe("ci-unfixable");
    expect(row.ciBlockerIssue).toBe(4083);
    expect(row.ciHoldNote).toContain("resumes when #4083 closes");
    expect(mockAddIssueBlockedBy).toHaveBeenCalledWith("tok", "o", "r", 500, 777);
    const body = mockCreatePullRequestReview.mock.calls[0][4].body as string;
    expect(body).toContain("tracked in #4083");
    expect(body).toContain("resumes by itself once that issue closes as completed");
  });

  it("reads the issue with the issues-scoped token (a read token has no Issues access)", async () => {
    await declare("Tracked in #4083");

    const scopes = mockResolveGitHubToken.mock.calls.map((c) => c[2]);
    expect(scopes).toContain("issues");
  });

  it("finds Tracked in #N past the 500-character display cap", async () => {
    const { row } = await declare(`${"x ".repeat(400)}Tracked in #4083`);

    expect(row.ciBlockerIssue).toBe(4083);
  });

  it("still parks when the blocked_by link cannot be added", async () => {
    mockAddIssueBlockedBy.mockRejectedValue(new Error("403"));
    const { row } = await declare("Tracked in #4083");

    expect(row.ciBlockerIssue).toBe(4083);
    expect(row.needsHumanReason).toBe("ci-unfixable");
  });

  it.each([
    [
      "an unknown issue",
      () => mockGetIssueClosure.mockRejectedValue(new GitHubApiError("nf", 404)),
    ],
    ["a closed issue", () => mockGetIssueClosure.mockResolvedValue(closed("completed"))],
    [
      "a pull request",
      () => mockGetIssueClosure.mockResolvedValue({ ...open, isPullRequest: true }),
    ],
    ["the task's own issue", () => undefined],
  ])("ignores %s: the park is the plain one", async (name, arrange) => {
    arrange();
    const { row } = await declare(
      name === "the task's own issue" ? "Tracked in #500" : "Tracked in #4083",
    );

    expect(row.needsHumanReason).toBe("ci-unfixable");
    expect(row.ciBlockerIssue).toBeNull();
    expect(row.ciHoldNote).not.toContain("resumes when");
    expect(mockAddIssueBlockedBy).not.toHaveBeenCalled();
    expect(mockCreatePullRequestReview.mock.calls[0][4].body).not.toContain("resumes by itself");
  });

  it("ignores another repository's issue: it is never looked up", async () => {
    const { row } = await declare("Tracked in other/repo#4083");

    expect(mockGetIssueClosure).not.toHaveBeenCalled();
    expect(row.ciBlockerIssue).toBeNull();
    expect(row.needsHumanReason).toBe("ci-unfixable");
  });
});

describe("resuming a task parked on a root-cause issue", () => {
  beforeEach(() => {
    resetCiBlockerSweepForTests();
    mockGetIssueClosure.mockReset();
    mockAttemptAutoRebase.mockReset().mockResolvedValue("spawned");
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: HEAD_SHA, mergedAt: null }));
    mockUpdatePullRequestBranch.mockReset().mockResolvedValue(undefined);
  });

  async function parked(app: TestApp, overrides: Parameters<typeof setTask>[2] = {}) {
    const { taskId } = await createAutoApproveCandidate(app, { worktreePath: "/tmp" });
    await setTask(app, taskId, {
      status: "reviewing",
      needsHumanReason: "ci-unfixable",
      ciBlockerIssue: 4083,
      autoReturnCapAnnouncedAt: new Date(),
      lastReviewedHeadSha: HEAD_SHA,
      ...overrides,
    });
    return taskId;
  }

  it("updates the branch, guarded by the parked head, when the issue closes as completed", async () => {
    const app = await openApp();
    await parked(app);
    mockGetIssueClosure.mockResolvedValue(closed("completed"));

    await resumeCiBlockedTasks(app);

    expect(mockUpdatePullRequestBranch).toHaveBeenCalledWith("tok", "o", "r", 9, HEAD_SHA);
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
    // The same head is not updated twice while the poller catches up.
    await resumeCiBlockedTasks(app);
    expect(mockUpdatePullRequestBranch).toHaveBeenCalledTimes(1);
  });

  it("lifts the park on a conflict, for the repair round, and starts no rebase worker", async () => {
    const app = await openApp();
    const taskId = await parked(app);
    mockGetIssueClosure.mockResolvedValue(closed("completed"));
    mockUpdatePullRequestBranch.mockRejectedValue(
      new GitHubApiError("merge conflict between base and head", 422),
    );

    await resumeCiBlockedTasks(app);

    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
    expect(await getTask(app, taskId)).toMatchObject({
      status: "reviewing",
      needsHumanReason: null,
      autoReturnCapAnnouncedAt: null,
      ciBlockerIssue: null,
    });
  });

  it.each([
    ["a rate limit", new GitHubApiError("rate limited", 429)],
    ["a server error", new GitHubApiError("bad gateway", 502)],
    ["a network error", new Error("fetch failed")],
  ])("stays parked on %s: the next tick retries the update", async (_n, err) => {
    const app = await openApp();
    const taskId = await parked(app);
    mockGetIssueClosure.mockResolvedValue(closed("completed"));
    mockUpdatePullRequestBranch.mockRejectedValue(err);

    await resumeCiBlockedTasks(app);

    expect((await getTask(app, taskId)).needsHumanReason).toBe("ci-unfixable");
  });

  it("does not rebase on a write-scope refusal either", async () => {
    const app = await openApp();
    await parked(app);
    mockGetIssueClosure.mockResolvedValue(closed("completed"));
    mockUpdatePullRequestBranch.mockRejectedValue(new GitHubWriteScopeError("forbidden", 403));

    await resumeCiBlockedTasks(app);
    await resumeCiBlockedTasks(app);

    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
  });

  it("reads the issue with the issues scope and updates the branch with the write scope", async () => {
    const app = await openApp();
    await parked(app);
    mockGetIssueClosure.mockResolvedValue(closed("completed"));
    mockResolveGitHubToken.mockImplementation(async (_a, _r, scope) =>
      scope === "write" || scope === "issues" ? "tok" : null,
    );
    mockResolveGitHubToken.mockClear();

    await resumeCiBlockedTasks(app);

    const scopes = mockResolveGitHubToken.mock.calls.map((c) => c[2]);
    expect(scopes).toEqual(expect.arrayContaining(["issues", "write"]));
    expect(scopes).not.toContain("read");
    expect(mockUpdatePullRequestBranch).toHaveBeenCalledTimes(1);
  });

  it("waits a tick when the PR moved under the update instead of rebasing", async () => {
    const app = await openApp();
    await parked(app);
    mockGetIssueClosure.mockResolvedValue(closed("completed"));
    mockUpdatePullRequestBranch.mockRejectedValue(
      new GitHubApiError("Expected head sha didn't match current head ref.", 422),
    );

    await resumeCiBlockedTasks(app);

    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
  });

  it("resumes every task that cited the issue on one close", async () => {
    const app = await openApp();
    const a = await parked(app);
    const b = await parked(app);
    mockGetIssueClosure.mockResolvedValue(closed("completed"));

    await resumeCiBlockedTasks(app, { closed: { owner: "o", repo: "r", number: 4083 } });

    // One read of the issue serves both tasks; each gets its own update.
    expect(mockGetIssueClosure).toHaveBeenCalledTimes(1);
    expect(mockUpdatePullRequestBranch).toHaveBeenCalledTimes(2);
    expect((await getTask(app, a)).ciBlockerIssue).toBe(4083);
    expect((await getTask(app, b)).ciBlockerIssue).toBe(4083);
  });

  it.each([
    ["closed as not planned", closed("not_planned")],
    ["still open", open],
  ])("does not resume a task whose issue is %s", async (_name, issue) => {
    const app = await openApp();
    await parked(app);
    mockGetIssueClosure.mockResolvedValue(issue);

    await resumeCiBlockedTasks(app);

    expect(mockUpdatePullRequestBranch).not.toHaveBeenCalled();
    expect(mockAttemptAutoRebase).not.toHaveBeenCalled();
  });

  it("leaves a task alone once its head moved: the human-push re-arm owns it", async () => {
    const app = await openApp();
    await parked(app, { lastReviewedHeadSha: "b".repeat(40) });
    mockGetIssueClosure.mockResolvedValue(closed("completed"));

    await resumeCiBlockedTasks(app);

    expect(mockUpdatePullRequestBranch).not.toHaveBeenCalled();
  });

  it("only looks at the issue a close webhook names", async () => {
    const app = await openApp();
    await parked(app);
    mockGetIssueClosure.mockResolvedValue(closed("completed"));

    await resumeCiBlockedTasks(app, { closed: { owner: "o", repo: "r", number: 1 } });

    expect(mockGetIssueClosure).not.toHaveBeenCalled();
    expect(mockUpdatePullRequestBranch).not.toHaveBeenCalled();
  });
});
