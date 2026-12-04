import { describe, it, expect, vi } from "vitest";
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
  gitStatus,
  mockFinishedSessionIds,
  writeFindings,
} from "../helpers/task-reconciler-harness.js";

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

const { buildApp } = await import("../../src/app.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { detectReviewStall } = await import("../../src/services/task-review-stall.js");
const { tasks } = await import("../../src/db/schema.js");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockResolveHostGitStatus,
} = reconcilerMocks;

const BLOCKER_JSON = JSON.stringify({
  verdict: "changes-requested",
  summary: "One blocker.",
  findings: [{ path: "a.ts", line: 1, severity: "critical", body: "fix this" }],
});

describe("detectReviewStall — a rate-limited round is not a stall (#3807)", () => {
  setupReconcilerTestLifecycle("task-review-stall");

  async function seed(app: Awaited<ReturnType<typeof buildApp>>, extra: Record<string, unknown>) {
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/o/r/pull/9",
      nodeId: "PR_node9",
      draft: false,
      headSha: "sha-reviewed",
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: `p-stall-${Math.random()}`,
        cwd: "/tmp",
      },
    });
    const projectId = created.json().id as number;
    const worker = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    const review = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "stall",
        status: "reviewing",
        sessionId: worker.json().id,
        reviewSessionId: review.json().id,
        worktreePath: "/tmp",
        agentCommand: "claude",
        autoReturnRounds: 1,
        prNumber: 9,
        lastAutoReturnReason: "review",
        lastReviewVerdict: "changes-requested",
        lastReviewedHeadSha: "sha-reviewed",
        // The head this spell was seeded against. Ingest rewrites
        // lastReviewedHeadSha; this column is what the empty check reads.
        roundStartHeadSha: "sha-reviewed",
        lastReviewVerdictAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
        claimedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        ...extra,
      })
      .returning()
      .all();
    writeFindings(app, row.id, 1, BLOCKER_JSON);
    mockFinishedSessionIds(app, review.json().id);
    return row;
  }

  it("does not label no-progress or spend a round when the worker round ended in a rate limit", async () => {
    const app = await buildApp();
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const task = await seed(app, {
      claimedAt,
      lastRateLimitAt: new Date(claimedAt.getTime() + 60_000),
      reviewingAt: new Date(claimedAt.getTime() + 120_000),
    });
    // HEAD is still the reviewed head: this round added nothing. An unreadable
    // worktree fails open and must not be what keeps the round from returning.
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("sha-reviewed", true));

    await reconcileTasks(app);

    const row = await getTask(app, task.id);
    expect(row.reviewFindings).not.toBeNull();
    expect(row.status).toBe("reviewing");
    expect(row.autoReturnRounds).toBe(1);
    expect(row.needsHumanReason).not.toBe("no-progress");
    await app.close();
  });

  it("auto-returns a committed rate-limited round whose lastReviewedHeadSha equals the worktree HEAD", async () => {
    const app = await buildApp();
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    // The inconclusive pass already recorded this round's commit as the
    // reviewed head. The spell still started from sha-reviewed; that must
    // not read as "added nothing" and strand the changes-requested return.
    const task = await seed(app, {
      claimedAt,
      lastRateLimitAt: new Date(claimedAt.getTime() + 10 * 60_000),
      reviewingAt: new Date(claimedAt.getTime() + 30 * 60_000),
      lastReviewedHeadSha: "bbbbbbb",
      roundStartHeadSha: "sha-reviewed",
      lastReviewVerdictAt: new Date(Date.now() - 60_000),
    });
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("bbbbbbb", true));
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/o/r/pull/9",
      nodeId: "PR_node9",
      draft: false,
      headSha: "bbbbbbb",
    });

    await reconcileTasks(app);

    const row = await getTask(app, task.id);
    expect(row.status).toBe("in_progress");
    expect(row.autoReturnRounds).toBe(2);
    expect(row.needsHumanReason).toBeNull();
    // The next spell starts from the head this review covered, not from the
    // head the inconclusive pass left on lastReviewedHeadSha alone.
    expect(row.roundStartHeadSha).toBe("bbbbbbb");
    await app.close();
  });

  it("does not spend a round when a human-push head was written into lastReviewedHeadSha", async () => {
    const app = await buildApp();
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    // The worktree never moved. A human-push re-arm wrote a different head
    // into lastReviewedHeadSha; that must not read as this round's progress.
    const task = await seed(app, {
      claimedAt,
      lastRateLimitAt: new Date(claimedAt.getTime() + 60_000),
      reviewingAt: new Date(claimedAt.getTime() + 120_000),
      lastReviewedHeadSha: "human-push-head",
      roundStartHeadSha: "sha-reviewed",
    });
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("sha-reviewed", true));

    await reconcileTasks(app);

    const row = await getTask(app, task.id);
    expect(row.status).toBe("reviewing");
    expect(row.autoReturnRounds).toBe(1);
    expect(row.needsHumanReason).not.toBe("no-progress");
    await app.close();
  });

  it("records the worktree head when it disagrees with the supplied and reviewed heads", async () => {
    const app = await buildApp();
    const task = await seed(app, {
      lastReviewedHeadSha: "row-head",
      roundStartHeadSha: "old-start",
    });
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("wt-head", true));
    reconcilerMocks.mockReseedTaskIfSessionExited.mockResolvedValue(true);
    const { projects } = await import("../../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get();
    const { autoReturnTask } = await import("../../src/services/task-reconciler-auto-return.js");

    const result = await autoReturnTask(app, task, project!, {
      reason: "review",
      seedPrompt: "fix the blocker",
      roundStartHeadSha: "supplied-head",
    });

    expect(result.ok).toBe(true);
    const row = await getTask(app, task.id);
    // A refactor that prefers the supplied head, or the row's
    // lastReviewedHeadSha, would land one of those two instead.
    expect(row.roundStartHeadSha).toBe("wt-head");
    await app.close();
  });

  it("auto-returns a committed rate-limited round whose review requests changes", async () => {
    const app = await buildApp();
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const task = await seed(app, {
      claimedAt,
      lastRateLimitAt: new Date(claimedAt.getTime() + 10 * 60_000),
      reviewingAt: new Date(claimedAt.getTime() + 30 * 60_000),
    });
    // The worker committed, then the turn ended in the limit. The stamp is
    // before the handoff; that must not swallow the changes-requested return.
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("bbbbbbb", true));
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/o/r/pull/9",
      nodeId: "PR_node9",
      draft: false,
      headSha: "sha-moved-on",
    });

    await reconcileTasks(app);

    const row = await getTask(app, task.id);
    expect(row.status).toBe("in_progress");
    expect(row.autoReturnRounds).toBe(2);
    expect(row.needsHumanReason).toBeNull();
    await app.close();
  });

  it("still auto-returns when the rate-limit stamp is the review agent's, after the handoff", async () => {
    const app = await buildApp();
    const reviewingAt = new Date(Date.now() - 60 * 60 * 1000);
    const task = await seed(app, {
      reviewingAt,
      lastRateLimitAt: new Date(reviewingAt.getTime() + 60_000),
    });
    // The worker did push. A quota blip during the review itself must not
    // swallow the changes-requested auto-return. Set after seed, which
    // pins the pull request to the reviewed head.
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/o/r/pull/9",
      nodeId: "PR_node9",
      draft: false,
      headSha: "sha-moved-on",
    });

    await reconcileTasks(app);

    const row = await getTask(app, task.id);
    expect(row.status).toBe("in_progress");
    expect(row.autoReturnRounds).toBe(2);
    expect(row.needsHumanReason).toBeNull();
    await app.close();
  });

  it("skips the stall inside detectReviewStall for an empty rate-limited handoff", async () => {
    const app = await buildApp();
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    // HEAD, the seed head and the pull-request head are the same commit, so
    // the no-progress arm would fire. The guard must answer first. A stub
    // app fails open inside the lookup and hides that.
    const task = await seed(app, {
      claimedAt,
      lastRateLimitAt: new Date(claimedAt.getTime() + 60_000),
      reviewingAt: new Date(claimedAt.getTime() + 120_000),
    });
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("sha-reviewed", true));
    const row = await getTask(app, task.id);

    const reason = await detectReviewStall(
      app,
      row,
      { id: row.projectId } as never,
      { verdict: "changes-requested", previous: [] } as never,
    );

    expect(reason).toBeNull();
    await app.close();
  });
});
