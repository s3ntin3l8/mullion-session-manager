// #4488 — an auto-return whose worker restart fails is spaced, counted and
// capped for every trigger. Everything goes through reconcileTasks.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks as m,
  setupReconcilerTestLifecycle,
  getTask,
  openApp,
  setTask,
  createAutoApproveCandidate,
  mockFinishedSessionIds,
  writeFindings,
  mockPr,
  ciRun,
} from "../helpers/task-reconciler-harness.js";

const mockTerminate = vi.fn();

vi.mock("../../src/services/session-backend.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const real = actual.resolveBackend as (...args: unknown[]) => object;
  const resolveBackend = (...args: unknown[]) =>
    new Proxy(real(...args), {
      get(target, prop) {
        if (prop === "terminate") return mockTerminate;
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return { ...actual, resolveBackend };
});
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
const { closeDb } = await import("../../src/db/client.js");
const { PendingReviewReturn } = await import("../../src/db/pending-review-return.js");
const { HostUnreachableError } = await import("../../src/services/remote-host-errors.js");
setupReconcilerTestLifecycle("task-return-retry");

const MINUTE = 60_000;
const COMMENT_AT = "2026-08-20T10:00:00Z";

beforeEach(() => {
  mockTerminate.mockReset().mockRejectedValue(new Error("terminate answered HTTP 500"));
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => vi.useRealTimers());

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

function comments(reviewState: string, body = "Please rename this.") {
  return {
    viewerLogin: "mullion-bot",
    truncated: false,
    threads: [
      {
        id: "t1",
        isResolved: false,
        comments: [
          {
            author: "maintainer",
            authorType: "User",
            authorAssociation: "OWNER",
            createdAt: COMMENT_AT,
            path: "src/x.ts",
            line: 1,
            body,
            reviewState,
          },
        ],
      },
    ],
  };
}

type Trigger = "pr-comment" | "suggestions" | "ci";

/** A reviewing task that `trigger` keeps wanting to send back. */
async function triggered(trigger: Trigger) {
  m.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  m.mockResolveGitHubToken.mockResolvedValue("tok");
  m.mockGetPullRequestByNumber.mockResolvedValue(mockPr());
  m.mockResolveMullionReviewLogins.mockResolvedValue(new Set(["mullion-bot"]));
  m.mockFetchRunsForHead.mockResolvedValue(ciRun(trigger === "ci" ? "failure" : "success"));
  if (trigger === "ci") {
    m.mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI / test", conclusion: "failure" }]);
  }
  m.mockFetchPullRequestReviewThreads.mockResolvedValue(
    trigger === "ci"
      ? { viewerLogin: "mullion-bot", truncated: false, threads: [] }
      : comments(trigger === "suggestions" ? "APPROVED" : "COMMENTED"),
  );
  const app = await openApp();
  const { taskId, projectId } = await createAutoApproveCandidate(app, {
    worktreePath: "/tmp",
    agentCommand: "claude",
  });
  const worker = await app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: { projectId, command: "bash" },
  });
  await setTask(app, taskId, { sessionId: worker.json().id });
  return { app, taskId };
}

async function tick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return getTask(app, taskId);
}

/** Puts the task back before its review, so the gate reads the PR's conflict. */
async function unreviewed(app: TestApp, taskId: number) {
  await setTask(app, taskId, {
    reviewSessionId: null,
    reviewFindingsIngestedSessionId: null,
    lastReviewVerdict: null,
    reviewAgent: "codex",
    rebaseAttempts: 99,
  });
}

/** The transitions logged from now on. */
function transitions(app: TestApp) {
  const info = vi.spyOn(app.log, "info");
  return () => info.mock.calls.filter((c) => (c as unknown[])[1] === "task transition").length;
}

describe.each<Trigger>(["pr-comment", "suggestions", "ci"])(
  "reconcileTasks — a %s return whose restart fails",
  (trigger) => {
    it("waits a minute before the next attempt, touching nothing meanwhile", async () => {
      const { app, taskId } = await triggered(trigger);
      const first = await tick(app, taskId);
      expect(mockTerminate).toHaveBeenCalledTimes(1);
      expect(first).toMatchObject({ status: "reviewing", autoReturnRounds: 0 });
      expect(first.pendingReviewReturn).toMatchObject({ reason: trigger, attempts: 1 });

      const logged = transitions(app);
      later(MINUTE - 1000);
      const waiting = await tick(app, taskId);
      expect(mockTerminate).toHaveBeenCalledTimes(1);
      expect(logged()).toBe(0);
      expect(waiting.lastPrReviewCommentAt).toBeNull();
      expect(m.mockPromoteTaskToPR).not.toHaveBeenCalled();

      later(1000);
      await tick(app, taskId);
      expect(mockTerminate).toHaveBeenCalledTimes(2);
    });

    it("stops after five failures and asks for a human", async () => {
      const { app, taskId } = await triggered(trigger);
      let row = await tick(app, taskId);
      for (let i = 0; i < 7; i++) {
        later(15 * MINUTE);
        row = await tick(app, taskId);
      }
      expect(mockTerminate).toHaveBeenCalledTimes(5);
      expect(row).toMatchObject({
        status: "reviewing",
        needsHumanReason: "review-return-failed",
        autoReturnRounds: 0,
        lastPrReviewCommentAt: null,
      });
      expect(m.mockPromoteTaskToPR).not.toHaveBeenCalled();
      const shown = (await app.inject({ url: `/api/tasks/${taskId}` })).json();
      expect(shown).toMatchObject({ pendingReviewReturn: null, returnFailedHostId: "local" });
    });
  },
);

describe("reconcileTasks — a return whose restart fails (#4488)", () => {
  it("does not count an unreachable host, and goes on when it is back", async () => {
    mockTerminate.mockRejectedValue(
      new HostUnreachableError("h", new Error("Host connection lost")),
    );
    const { app, taskId } = await triggered("pr-comment");
    let row = await tick(app, taskId);
    for (let i = 0; i < 7; i++) {
      later(15 * MINUTE);
      row = await tick(app, taskId);
    }
    expect(mockTerminate).toHaveBeenCalledTimes(8);
    expect(row.pendingReviewReturn).toMatchObject({ reachableFailures: 0, stopped: false });
    expect(row.needsHumanReason).toBeNull();

    mockTerminate.mockResolvedValue(undefined);
    later(15 * MINUTE);
    expect(await tick(app, taskId)).toMatchObject({
      status: "in_progress",
      autoReturnRounds: 1,
      pendingReviewReturn: null,
      lastPrReviewCommentAt: new Date(COMMENT_AT),
    });
  });

  it("keeps the count across a restart", async () => {
    const first = await triggered("pr-comment");
    await tick(first.app, first.taskId);
    await first.app.close();
    closeDb();
    const app = await openApp();
    await tick(app, first.taskId);
    expect(mockTerminate).toHaveBeenCalledTimes(1);
    later(MINUTE);
    const row = await tick(app, first.taskId);
    expect(row.pendingReviewReturn).toMatchObject({ attempts: 2, reachableFailures: 2 });
  });

  it("clears the record on Send back", async () => {
    const { app, taskId } = await triggered("pr-comment");
    await tick(app, taskId);
    const res = await app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/reject`,
      payload: { feedback: "Try again." },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(await getTask(app, taskId)).toMatchObject({
      pendingReviewReturn: null,
      needsHumanReason: null,
    });
  });

  it("does not record or repeat a failed conflict return: the task is parked", async () => {
    const { app, taskId } = await triggered("pr-comment");
    m.mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ mergeable: false, mergeableState: "dirty" }),
    );
    m.mockFetchPullRequestReviewThreads.mockResolvedValue({
      viewerLogin: "mullion-bot",
      truncated: false,
      threads: [],
    });
    await unreviewed(app, taskId);
    const row = await tick(app, taskId);
    expect(mockTerminate).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({
      status: "reviewing",
      pendingReviewReturn: null,
      needsHumanReason: "rebase-exhausted",
    });
  });

  it("does not park a conflicting task while another return's record is not due", async () => {
    const { app, taskId } = await triggered("pr-comment");
    await tick(app, taskId);
    m.mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ mergeable: false, mergeableState: "dirty" }),
    );
    await unreviewed(app, taskId);
    const row = await tick(app, taskId);
    expect(mockTerminate).toHaveBeenCalledTimes(1);
    expect(row.pendingReviewReturn).toMatchObject({ reason: "pr-comment", attempts: 1 });
    expect(row.needsHumanReason).toBeNull();
    expect(row.mergeError).toBeNull();
  });

  it("drops another return's record when a failed conflict restart parks the task", async () => {
    const { app, taskId } = await triggered("ci");
    await tick(app, taskId);
    m.mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
    m.mockFetchCheckRunsForHead.mockResolvedValue([]);
    m.mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ mergeable: false, mergeableState: "dirty" }),
    );
    await unreviewed(app, taskId);
    later(MINUTE);
    const row = await tick(app, taskId);
    expect(mockTerminate).toHaveBeenCalledTimes(2);
    expect(row).toMatchObject({
      status: "reviewing",
      pendingReviewReturn: null,
      needsHumanReason: "rebase-exhausted",
    });
    const shown = (await app.inject({ url: `/api/tasks/${taskId}` })).json();
    expect(shown.pendingReviewReturn).toBeNull();
  });

  it.each([
    ["changes-requested", "in_progress"],
    ["approved", "reviewing"],
  ])("reads a record stored before #4488 (verdict %s)", async (verdict, status) => {
    mockTerminate.mockResolvedValue(undefined);
    const { app, taskId } = await triggered("pr-comment");
    m.mockFetchPullRequestReviewThreads.mockResolvedValue({
      viewerLogin: "mullion-bot",
      truncated: false,
      threads: [],
    });
    const { reviewSessionId, reviewRunId } = await getTask(app, taskId);
    await setTask(app, taskId, {
      lastReviewVerdict: verdict,
      reviewFindingsIngestedSessionId: reviewSessionId,
      pendingReviewReturn: new PendingReviewReturn({
        seedPrompt: "OLD-PROMPT",
        roundStartHeadSha: null,
        reviewSessionId,
        reviewRunId,
        hostId: "local",
        firstFailedAt: Date.now(),
        nextAttemptAt: Date.now(),
        attempts: 1,
        reachableFailures: 1,
        hostUnreachable: false,
        awaitingHost: false,
        stopped: false,
      }),
    });
    const row = await tick(app, taskId);
    expect(row.status).toBe(status);
    expect(row.pendingReviewReturn).toBeNull();
  });

  it("sends an approval's suggestions again, and does not approve meanwhile", async () => {
    const { app, taskId } = await triggered("suggestions");
    m.mockFetchPullRequestReviewThreads.mockResolvedValue({
      viewerLogin: "mullion-bot",
      truncated: false,
      threads: [],
    });
    const { reviewSessionId } = await getTask(app, taskId);
    await setTask(app, taskId, { lastReviewVerdict: null, reviewFindingsIngestedSessionId: null });
    mockFinishedSessionIds(app, reviewSessionId!);
    writeFindings(
      app,
      taskId,
      0,
      JSON.stringify({
        verdict: "approved-with-suggestions",
        summary: "Good.",
        findings: [{ path: "a.ts", line: 1, severity: "suggestion", body: "UNIQUE-SUGGESTION" }],
      }),
    );
    const first = await tick(app, taskId);
    expect(first.pendingReviewReturn).toMatchObject({ reason: "suggestions", replay: true });
    await tick(app, taskId);
    expect(m.mockPromoteTaskToPR).not.toHaveBeenCalled();

    mockTerminate.mockResolvedValue(undefined);
    later(MINUTE);
    const sent = await tick(app, taskId);
    expect(sent).toMatchObject({ status: "in_progress", autoReturnRounds: 0 });
    expect(sent.suggestionsSeedPrompt).toContain("UNIQUE-SUGGESTION");
  });
});
