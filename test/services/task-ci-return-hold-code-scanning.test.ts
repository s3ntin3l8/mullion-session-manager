// Open code-scanning alerts as a fact of the next-step decision: the hold, what
// ends it, and the red non-Actions checks it stands beside.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  runsLookup,
  getTask,
  openApp,
  setTask,
  createAutoApproveCandidate,
  mockPr,
  ciRun,
} from "../helpers/task-reconciler-harness.js";

const { mockRerunFailedJobs } = vi.hoisted(() => ({ mockRerunFailedJobs: vi.fn() }));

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
vi.mock("../../src/services/github-write.js", async (io) => ({
  ...(await h.mockGithubWriteFactory(io)),
  rerunFailedJobs: mockRerunFailedJobs,
}));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks, resetAutoApproveBackoff } =
  await import("../../src/services/task-reconciler.js");
const { processAutoApprovals } = await import("../../src/services/task-reconciler-auto-approve.js");
const repairPrompt = await import("../../src/services/task-repair-prompt.js");
const { resetCiRerunSettleForTests } = await import("../../src/services/task-ci-return-hold.js");

const {
  mockPromoteTaskToPR,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockFetchCheckRunsForHead,
  mockCreatePullRequestReview,
  mockFetchPullRequestReviewThreads,
} = reconcilerMocks;

type CandidateOverrides = Parameters<typeof createAutoApproveCandidate>[1];

// Every app in this file binds the SAME hooks.sock path (the sessions dir is
// per test FILE, not per test), so an app left open by a test that failed or
// timed out before reaching its own close() makes every LATER test fail with
// SocketAlreadyListeningError (seen on PR #3446). openApp() registers the app
// and the lifecycle's afterEach closes it whatever the test did.
setupReconcilerTestLifecycle("task-ci-return-hold-code-scanning");

beforeEach(() => {
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockResolvedValue("tok");
});

/** One completed workflow run (or one with `status`/`conclusion` overridden). */
function workflowRun(name: string, conclusion: string | null, extra: object = {}) {
  return {
    name,
    status: "completed" as const,
    conclusion,
    htmlUrl: "https://x/1",
    headSha: "sha-head",
    ...extra,
  };
}

/** A check run's `details_url`: it names the workflow run that owns the check. */
const actionsUrl = (runId: number, job = 1) =>
  `https://github.com/o/r/actions/runs/${runId}/job/${job}`;

/** A candidate with a worktree and a still-existing worker session: one the sweep can return. */
async function returnableCandidate(app: TestApp, overrides: CandidateOverrides = {}) {
  const created = await createAutoApproveCandidate(app, {
    worktreePath: "/tmp",
    agentCommand: "claude",
    ...overrides,
  });
  const workerSession = await app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: { projectId: created.projectId, command: "bash" },
  });
  await setTask(app, created.taskId, { sessionId: workerSession.json().id });
  return created;
}

/** One reconcile tick, then the task's row. */
async function tick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return getTask(app, taskId);
}

// A green Actions aggregate beside a red required check from another app
// (#4001): GitHub reads `blocked` (`draft` on a draft PR), never `unstable`.
describe("a red non-Actions check beside green Actions runs", () => {
  const codeScanning = (conclusion: string) => ({
    name: "CodeQL",
    conclusion,
    app: "github-advanced-security",
    detail: "26 new alerts including 13 high severity security vulnerabilities",
  });
  const external = { name: "ci/external", conclusion: "failure", app: "some-status-app" };

  async function redHead(
    checks: unknown[],
    pr: Partial<Record<string, unknown>> = { mergeableState: "blocked" },
    runs: unknown = ciRun("success"),
  ) {
    resetCiRerunSettleForTests();
    const app = await openApp();
    const created = await returnableCandidate(app);
    mockGetPullRequestByNumber.mockResolvedValue(mockPr(pr));
    mockFetchRunsForHead.mockResolvedValue(runs);
    mockFetchCheckRunsForHead.mockResolvedValue(checks);
    mockCreatePullRequestReview.mockClear();
    return { app, ...created };
  }

  it.each(["blocked", "draft"])(
    "parks a red code-scanning check without returning the worker (%s)",
    async (mergeableState) => {
      const { app, taskId } = await redHead([codeScanning("failure")], { mergeableState });
      await tick(app, taskId);
      resetAutoApproveBackoff(taskId);
      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
      expect(row.needsHumanReason).toBe("code-scanning-alerts");
      expect(row.ciHoldNote).toBe(
        "CodeQL — 26 new alerts including 13 high severity security vulnerabilities",
      );
      // The card links the alerts: no PR comment.
      expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    },
  );

  it("prefixes each alert title with its check when two code-scanning checks are red", async () => {
    const snyk = { ...codeScanning("failure"), name: "Snyk", detail: "2 new alerts" };
    const { app, taskId } = await redHead([codeScanning("failure"), snyk]);
    const row = await tick(app, taskId);
    expect(row.needsHumanReason).toBe("code-scanning-alerts");
    expect(row.ciHoldNote).toBe(
      `CodeQL, Snyk — CodeQL: ${codeScanning("failure").detail}; Snyk: 2 new alerts`,
    );
  });

  it("takes over an approved task's round-cap stamp, so a reason is shown", async () => {
    const { app, taskId } = await redHead([codeScanning("failure")]);
    await setTask(app, taskId, {
      autoReturnCapAnnouncedAt: new Date(),
      needsHumanReason: "cap",
      lastReviewVerdict: "clean",
    });
    expect((await tick(app, taskId)).needsHumanReason).toBe("code-scanning-alerts");
  });

  /** A task parked on this head with its re-runs spent, then a new PR comment. */
  async function parkedWithComment(reason: "ci-still-red" | "code-scanning-alerts", check: object) {
    const { app, taskId } = await redHead([check]);
    await setTask(app, taskId, {
      needsHumanReason: reason,
      autoReturnCapAnnouncedAt: new Date(),
      lastReviewedHeadSha: "sha-head",
      ciReturnHeadSha: "sha-head",
      ciRerunCount: 2,
    });
    const threads = alertThread(false);
    Object.assign(threads.threads[0].comments[0], {
      author: "octocat",
      authorType: "User",
      authorAssociation: "COLLABORATOR",
      body: "Fix this.",
      createdAt: new Date().toISOString(),
    });
    mockFetchPullRequestReviewThreads.mockResolvedValue(threads);
    return tick(app, taskId);
  }

  it("keeps an alert park while a PR comment is still settling", async () => {
    const row = await parkedWithComment("code-scanning-alerts", codeScanning("failure"));
    expect(row).toMatchObject({
      status: "reviewing",
      needsHumanReason: "code-scanning-alerts",
      ciRerunCount: 2,
    });
  });

  it("keeps the spent re-runs when a red-check park yields to a comment round", async () => {
    const row = await parkedWithComment("ci-still-red", external);
    expect(row).toMatchObject({ status: "in_progress", ciRerunCount: 2 });
  });

  it("still hands a new PR comment to the worker once the alerts are parked", async () => {
    const { app, taskId } = await redHead([codeScanning("failure")]);
    await tick(app, taskId);
    mockFetchPullRequestReviewThreads.mockResolvedValue({
      viewerLogin: "mullion-bot[bot]",
      truncated: false,
      threads: [
        {
          isResolved: false,
          comments: [
            {
              author: "octocat",
              authorType: "User",
              authorAssociation: "COLLABORATOR",
              reviewState: null,
              body: "Fix this.",
              path: "a.ts",
              line: 1,
              createdAt: "2026-08-20T10:00:00Z",
            },
          ],
        },
      ],
    });
    resetAutoApproveBackoff(taskId);
    const row = await tick(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.lastAutoReturnReason).toBe("pr-comment");
  });

  it("re-runs a cancelled check beside the parked alerts, so the park can lift", async () => {
    mockRerunFailedJobs.mockClear();
    mockRerunFailedJobs.mockResolvedValue(true);
    const cancelled = { name: "build", conclusion: "cancelled", url: actionsUrl(7) };
    const { app, taskId } = await redHead([codeScanning("failure"), cancelled]);
    await setTask(app, taskId, { lastReviewVerdict: "clean" });
    await tick(app, taskId);
    resetAutoApproveBackoff(taskId);
    await tick(app, taskId);
    expect(mockRerunFailedJobs).toHaveBeenCalled();
  });

  it("returns the worker once for another app's red check, then parks on the same head", async () => {
    const { app, taskId } = await redHead([external]);
    const returned = await tick(app, taskId);
    expect(returned.status).toBe("in_progress");
    await setTask(app, taskId, { status: "reviewing" });
    resetAutoApproveBackoff(taskId);
    const parked = await tick(app, taskId);
    expect(parked.status).toBe("reviewing");
    expect(parked.needsHumanReason).toBe("ci-still-red");
    expect(parked.ciHoldNote).toBe("ci/external");
  });

  it("returns the worker for the other failure only, leaving the alerts for a human", async () => {
    const prompt = vi.spyOn(repairPrompt, "buildRepairPrompt");
    const { app, taskId } = await redHead([codeScanning("failure"), external]);
    expect((await tick(app, taskId)).status).toBe("in_progress");
    expect(prompt.mock.calls[0]?.[0].points.ci?.failingChecks?.map((c) => c.name)).toEqual([
      "ci/external",
    ]);
    prompt.mockRestore();
  });

  it("lifts the park once the latest run of every check passes, then approves", async () => {
    const { app, taskId } = await redHead([codeScanning("failure")]);
    await tick(app, taskId);
    // Re-run on the same head: the superseded red run stays listed after it.
    mockFetchCheckRunsForHead.mockResolvedValue([codeScanning("success"), codeScanning("failure")]);
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "draft" }));
    mockPromoteTaskToPR.mockResolvedValueOnce({ ok: true, prUrl: "https://x/pr", prNumber: 9 });
    resetAutoApproveBackoff(taskId);
    await tick(app, taskId);
    resetAutoApproveBackoff(taskId);
    const row = await tick(app, taskId);
    expect(row.needsHumanReason).toBeNull();
    expect(row.ciHoldNote).toBeNull();
    expect(row.status).toBe("done");
  });

  const alertThread = (isResolved: boolean) => ({
    viewerLogin: "mullion-bot[bot]",
    truncated: false,
    threads: [
      {
        isResolved,
        comments: [
          {
            author: "github-advanced-security",
            authorType: "Bot",
            authorAssociation: "NONE",
            reviewState: "COMMENTED",
            body: "## Path injection\n[Show more](https://github.com/o/r/security/code-scanning/7)",
            path: "src/x.ts",
            line: 52,
            createdAt: "2026-08-20T10:00:00Z",
          },
        ],
      },
    ],
  });

  /** One visit of the sweep, `minutes` after the last one. */
  async function visit(app: TestApp, taskId: number, minutes = 10) {
    vi.setSystemTime(Date.now() + minutes * 60_000);
    await processAutoApprovals(app);
    return getTask(app, taskId);
  }

  /** A medium alert: the check is green, the conversation is open, and the
   * worker has been sent back for it once and returned. */
  async function heldForConversation() {
    const created = await redHead([codeScanning("success")]);
    mockFetchPullRequestReviewThreads.mockResolvedValue(alertThread(false));
    const sent = await visit(created.app, created.taskId);
    expect(sent.lastAutoReturnReason).toBe("pr-comment");
    await setTask(created.app, created.taskId, { status: "reviewing" });
    const held = await visit(created.app, created.taskId);
    return { ...created, held };
  }

  describe("an open code-scanning conversation", () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => vi.useRealTimers());

    it("holds the task in review, and lets go within 10 minutes of its resolution", async () => {
      const { app, taskId, held } = await heldForConversation();
      expect(held).toMatchObject({
        status: "reviewing",
        needsHumanReason: "code-scanning-alerts",
        ciHoldNote: "src/x.ts:52 — Path injection",
      });
      // Many visits later the delay has not grown.
      for (let i = 0; i < 6; i++) await visit(app, taskId);

      mockFetchPullRequestReviewThreads.mockResolvedValue(alertThread(true));
      const row = await visit(app, taskId);

      expect(row.needsHumanReason).toBeNull();
      expect(row.ciHoldNote).toBeNull();
    });

    it.each(["threads", "check runs"])("keeps the hold when the %s read fails", async (read) => {
      const { app, taskId } = await heldForConversation();
      mockFetchPullRequestReviewThreads.mockResolvedValue(alertThread(true));
      const failing =
        read === "threads" ? mockFetchPullRequestReviewThreads : mockFetchCheckRunsForHead;
      failing.mockRejectedValue(new Error("HTTP 502"));

      expect((await visit(app, taskId)).needsHumanReason).toBe("code-scanning-alerts");
    });

    it("keeps the hold when the thread list is truncated", async () => {
      const { app, taskId } = await heldForConversation();
      mockFetchPullRequestReviewThreads.mockResolvedValue({
        ...alertThread(true),
        truncated: true,
      });

      expect((await visit(app, taskId)).needsHumanReason).toBe("code-scanning-alerts");
    });

    it("takes over a red-check hold of the same head that no longer stands", async () => {
      const { app, taskId } = await heldForConversation();
      await setTask(app, taskId, { needsHumanReason: "ci-still-red", ciHoldNote: "ci/external" });

      expect(await visit(app, taskId)).toMatchObject({
        needsHumanReason: "code-scanning-alerts",
        ciHoldNote: "src/x.ts:52 — Path injection",
      });
    });

    it("is cleared by a person's approval", async () => {
      const { app, taskId } = await heldForConversation();
      mockPromoteTaskToPR.mockResolvedValueOnce({ ok: true, prUrl: "https://x/pr", prNumber: 9 });

      const res = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/approve` });

      expect(res.statusCode).toBe(200);
      expect(await getTask(app, taskId)).toMatchObject({
        status: "done",
        needsHumanReason: null,
        ciHoldNote: null,
      });
    });
  });

  it("lets a red-check park go once the check is green on the same head", async () => {
    const { app, taskId } = await redHead([external]);
    await tick(app, taskId);
    await setTask(app, taskId, { status: "reviewing" });
    resetAutoApproveBackoff(taskId);
    expect((await tick(app, taskId)).needsHumanReason).toBe("ci-still-red");

    mockFetchCheckRunsForHead.mockResolvedValue([{ ...external, conclusion: "success" }]);
    resetAutoApproveBackoff(taskId);
    await processAutoApprovals(app);

    expect((await getTask(app, taskId)).needsHumanReason).toBeNull();
  });

  it("neither returns nor parks while Actions runs are in progress", async () => {
    const { app, taskId } = await redHead(
      [codeScanning("failure"), external],
      { mergeableState: "blocked" },
      [workflowRun("CI", null, { status: "in_progress" })],
    );
    const row = await tick(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBeNull();
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });

  it.each(["runs", "check runs"])(
    "neither returns nor parks when the %s lookup did not answer",
    async (lookup) => {
      const { app, taskId } = await redHead([codeScanning("failure"), external]);
      if (lookup === "runs") runsLookup.failed = true;
      else mockFetchCheckRunsForHead.mockRejectedValue(new Error("HTTP 502"));
      const row = await tick(app, taskId);
      expect(row.autoReturnRounds).toBe(0);
      expect(row.needsHumanReason).toBeNull();
      expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    },
  );

  it("names the alerts when the other red check parks the head", async () => {
    const { app, taskId } = await redHead([codeScanning("failure"), external]);
    await tick(app, taskId);
    await setTask(app, taskId, { status: "reviewing" });
    resetAutoApproveBackoff(taskId);
    const parked = await tick(app, taskId);
    expect(parked.needsHumanReason).toBe("ci-still-red");
    expect(parked.ciHoldNote).toBe("ci/external, CodeQL");
  });

  it("ignores a red run a later passing run of the same name superseded", async () => {
    const { app, taskId } = await redHead([codeScanning("success"), codeScanning("failure")]);
    const row = await tick(app, taskId);
    expect(row.autoReturnRounds).toBe(0);
    expect(row.needsHumanReason).toBeNull();
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });
});
