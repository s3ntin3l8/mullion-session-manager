// The auto-approve sweep (processAutoApprovals): when it approves a reviewing
// task, when it holds, the auto-rebase of a conflicted one, its retry backoff,
// and a dirty-tree refusal streak that parks the task (#3553). What it does
// with a red check or a new PR review comment instead (#755, #757) is in
// task-reconciler-ci-hold.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import { runTaskWork } from "../../src/services/task-slow-work.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  mockSessionInfo,
  openApp,
  setTask,
  createAutoApproveCandidate,
  mockPr,
  ciRun,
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

const { reconcileTasks, autoReturnTask, resetAutoApproveBackoff } =
  await import("../../src/services/task-reconciler.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const reviewEnd = await import("../../src/services/task-review-end.js");
const { resetCiApprovalGateLogsForTests } =
  await import("../../src/services/task-ci-approval-gate.js");
const { GitHubApiError, setRepoPRsStatus, invalidatePRsCache } =
  await import("../../src/services/github.js");
const { recordGitHubRateLimit, resetGitHubRateLimitForTests } =
  await import("../../src/services/github-fetch.js");

const {
  mockStopHermesRun,
  mockPromoteTaskToPR,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockFetchCheckRunsForHead,
  mockResolveChecksReadToken,
  mockResumeTaskWorktree,
} = reconcilerMocks;

type CandidateOverrides = Parameters<typeof createAutoApproveCandidate>[1];

// Every app in this file binds the SAME hooks.sock path (the sessions dir is
// per test FILE, not per test), so an app left open by a test that failed or
// timed out before reaching its own close() makes every LATER test fail with
// SocketAlreadyListeningError (seen on PR #3446). openApp() registers the app
// and the lifecycle's afterEach closes it whatever the test did.
setupReconcilerTestLifecycle("task-reconciler-auto-approve");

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

const inProgressRun = () => [workflowRun("CI", null, { status: "in_progress" as const })];

/** An app with an auto-approve candidate whose PR reads `pr` and whose CI reads `runs`. */
async function candidate(
  overrides: CandidateOverrides = {},
  pr: Partial<Record<string, unknown>> = {},
  runs: unknown = ciRun("success"),
) {
  const app = await openApp();
  const created = await createAutoApproveCandidate(app, overrides);
  mockGetPullRequestByNumber.mockResolvedValue(mockPr(pr));
  mockFetchRunsForHead.mockResolvedValue(runs);
  return { app, ...created };
}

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

/** One tick that must neither approve nor move the task. */
async function expectHeld(app: TestApp, taskId: number) {
  const row = await tick(app, taskId);
  expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
  expect(row.status).toBe("reviewing");
  return row;
}

const promoteOk = () =>
  mockPromoteTaskToPR.mockResolvedValueOnce({
    ok: true,
    prUrl: "https://github.com/o/r/pull/9",
    prNumber: 9,
  });

/** Toggles Task Master off for `body`, back to inherit afterwards. */
async function withTaskMasterOff(app: TestApp, body: () => Promise<void>) {
  const setEnabled = (enabled: string) =>
    app.inject({ method: "PATCH", url: "/api/settings", payload: { taskMaster: { enabled } } });
  try {
    await setEnabled("off");
    await body();
  } finally {
    await setEnabled("inherit");
  }
}

describe("reconcileTasks — auto-approve sweep", () => {
  describe("auto-approve sweep (processAutoApprovals)", () => {
    // Every field an auto-approve candidate needs already set — mirrors
    // exactly what processReviewingTasks' own ingestion write leaves
    // behind for a "clean" verdict. Individual tests override just the
    // field(s) they're testing.
    beforeEach(() => resetCiApprovalGateLogsForTests());

    /**
     * A conflicted (dirty) candidate whose worktree resumes (or not, with
     * `resumed: null`), review-session terminate stubbed (or failing).
     */
    async function dirtyCandidate(
      overrides: CandidateOverrides,
      { terminateError, resumed = true }: { terminateError?: Error; resumed?: boolean } = {},
    ) {
      const app = await openApp();
      const terminate = vi.spyOn(app.pty, "terminate");
      if (terminateError) terminate.mockRejectedValueOnce(terminateError);
      else terminate.mockResolvedValue(undefined);
      const created = await createAutoApproveCandidate(app, {
        branchName: "mullion/task-x",
        agentCommand: "claude",
        ...overrides,
      });
      mockGetPullRequestByNumber.mockResolvedValue(
        mockPr({ mergeable: false, mergeableState: "dirty" }),
      );
      mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
      mockResumeTaskWorktree.mockResolvedValue(
        resumed
          ? { path: "/tmp/.mullion-worktrees/mullion-task-x", branch: "mullion/task-x" }
          : null,
      );
      return { app, ...created };
    }

    describe("a reviewing task whose PR ended (#2103)", () => {
      // #2140 — a closed-without-merge PR ends the task only on an observation
      // at least CLOSED_PR_GRACE_MS after the first one; the reconciler reads
      // Date.now(), so only Date is faked to step past the window.
      beforeEach(() => reviewEnd.clearClosedPrGraceForTests());
      afterEach(() => vi.useRealTimers());
      const tickPastGrace = async (app: TestApp) => {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + reviewEnd.CLOSED_PR_GRACE_MS });
        await reconcileTasks(app);
      };
      const closedPr = { state: "closed" as const, merged: false };

      it("holds a closed PR through its grace window without approving, then fails the task and clears its rebase bookkeeping", async () => {
        const { app, taskId } = await candidate({}, closedPr);
        await setTask(app, taskId, {
          rebaseStartedAt: new Date(),
          mergeError: "Conflicts with main — an auto-rebase attempt is in progress",
        });

        // Nothing past the PR-state check may act on a closed PR.
        await expectHeld(app, taskId);

        await tickPastGrace(app);

        const row = await getTask(app, taskId);
        expect(row.status).toBe("failed");
        expect(row.failureReason).toBe("PR closed without merging");
        expect(row.rebaseStartedAt).toBeNull();
        expect(row.mergeError).toBeNull();
      });

      it("a PR closed and reopened inside the window leaves the task reviewing", async () => {
        const { app, taskId } = await candidate({ autoApprove: false }, closedPr);
        await reconcileTasks(app);
        mockGetPullRequestByNumber.mockResolvedValue(mockPr());
        await tickPastGrace(app);

        expect((await getTask(app, taskId)).status).toBe("reviewing");
        expect(reviewEnd.closedPrFirstSeenAtForTests(taskId)).toBeUndefined();
      });

      it("the slow sweep finishes a webhook-started window for an autoApprove task the per-tick sweep skips", async () => {
        const { app, taskId } = await candidate({}, closedPr);
        // A held review post makes processAutoApprovals skip the task.
        await setTask(app, taskId, { needsHumanReason: "review-post-failed" });
        const task = await getTask(app, taskId);
        const project = app.db
          .select()
          .from(projects)
          .where(eq(projects.id, task.projectId))
          .get()!;
        await reviewEnd.endReviewingOnPrState(app, task, project, closedPr, { closeEvent: true });

        await tickPastGrace(app);

        expect((await getTask(app, taskId)).status).toBe("failed");
      });

      it("marks a task done and merged when its PR was merged out of band", async () => {
        const { app, taskId } = await candidate({}, { state: "closed", merged: true });

        const row = await tick(app, taskId);

        expect(row.status).toBe("done");
        expect(row.mergedAt).not.toBeNull();
        expect(row.archivedAt).not.toBeNull();
      });

      it.each([false, null])(
        "the slow sweep ends a closed PR after its window in a project whose autoApprove is %s",
        async (autoApprove) => {
          const { app, taskId, projectId } = await candidate({ autoApprove: false }, closedPr);
          app.db.update(projects).set({ autoApprove }).where(eq(projects.id, projectId)).run();

          await reconcileTasks(app);
          expect((await getTask(app, taskId)).status).toBe("reviewing");
          await tickPastGrace(app);

          expect((await getTask(app, taskId)).status).toBe("failed");
        },
      );

      it("records the PR's own merge time, not the moment the sweep noticed", async () => {
        const { app, taskId } = await candidate(
          {},
          { state: "closed", merged: true, mergedAt: "2026-01-02T03:04:05Z" },
        );

        const row = await tick(app, taskId);

        expect(row.mergedAt?.toISOString()).toBe("2026-01-02T03:04:05.000Z");
        expect(row.archivedAt?.toISOString()).toBe("2026-01-02T03:04:05.000Z");
      });

      it("the slow sweep re-reads an open PR at most once per interval", async () => {
        const { app, taskId } = await candidate({ autoApprove: false });
        mockGetPullRequestByNumber.mockClear();

        await reconcileTasks(app);
        const afterFirst = mockGetPullRequestByNumber.mock.calls.length;
        await reconcileTasks(app);

        expect(afterFirst).toBeGreaterThan(0);
        // The sweep's own throttle: the second tick adds no PR read for this task.
        const callsForTask = mockGetPullRequestByNumber.mock.calls.length;
        expect(callsForTask).toBe(afterFirst);
        expect((await getTask(app, taskId)).status).toBe("reviewing");
      });
    });

    it("auto-approves once the latest verdict is clean and CI reads success", async () => {
      const { app, taskId } = await candidate();
      promoteOk();

      const row = await tick(app, taskId);

      expect(row.status).toBe("done");
      expect(row.prUrl).toBe("https://github.com/o/r/pull/9");
    });

    // #4281 — a private repository's check runs 403 under the read scope.
    it("reads check runs with the checks-read token, so a read token that 403s still auto-approves", async () => {
      const { app, taskId } = await candidate();
      mockResolveChecksReadToken.mockResolvedValue("checks-tok");
      mockFetchCheckRunsForHead.mockImplementation(async (token: string) => {
        if (token !== "checks-tok") throw new GitHubApiError("HTTP 403", 403);
        return [{ name: "CI / test", conclusion: "success" }];
      });
      promoteOk();

      const row = await tick(app, taskId);

      expect(row.status).toBe("done");
      expect(mockFetchCheckRunsForHead).toHaveBeenCalledWith("checks-tok", "o", "r", "sha-head");
    });

    // #4161 — the review can now approve while CI is still running.
    it("holds an approval given while CI ran, and sends the worker back when CI then fails", async () => {
      const app = await openApp();
      const { taskId, projectId } = await returnableCandidate(app);
      app.db.update(projects).set({ mergeOnApprove: true }).where(eq(projects.id, projectId)).run();
      mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
      mockFetchRunsForHead.mockResolvedValue(inProgressRun());

      const held = await expectHeld(app, taskId);
      expect(held.mergeRequestedAt).toBeNull();

      mockFetchRunsForHead.mockResolvedValue(ciRun("failure"));
      mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI", conclusion: "failure" }]);
      reconcilerMocks.mockReseedTaskIfSessionExited.mockResolvedValueOnce(true);
      resetAutoApproveBackoff(taskId);

      const row = await tick(app, taskId);

      expect(row.status).toBe("in_progress");
      expect(row.lastAutoReturnReason).toBe("ci");
      expect(row.approvalCarriedAt).not.toBeNull();
      expect(row.mergeRequestedAt).toBeNull();
      expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
      expect(reconcilerMocks.mockMergePullRequest).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "hands the in-flight reviewer to the re-seed to end on a red-CI return (reviewDuringCi %s)",
      async (reviewDuringCi) => {
        const app = await openApp();
        const { taskId, projectId } = await returnableCandidate(app);
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { taskMaster: { reviewDuringCi } },
        });
        const reviewer = await app.inject({
          method: "POST",
          url: "/api/sessions",
          payload: { projectId, command: "bash" },
        });
        const reviewSessionId = reviewer.json().id as number;
        await setTask(app, taskId, {
          reviewSessionId,
          lastReviewVerdict: null,
          reviewFindingsIngestedSessionId: null,
        });
        mockGetPullRequestByNumber.mockResolvedValue(mockPr({ mergeableState: "blocked" }));
        mockFetchRunsForHead.mockResolvedValue(ciRun("failure"));
        mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI", conclusion: "failure" }]);
        reconcilerMocks.mockReseedTaskIfSessionExited.mockResolvedValueOnce(true);

        expect((await tick(app, taskId)).status).toBe("in_progress");
        expect(reconcilerMocks.mockReseedTaskIfSessionExited.mock.calls[0]?.[5]).toEqual({
          force: true,
          endReviewSessionId: reviewSessionId,
          roundReason: "ci",
          worktree: expect.objectContaining({ outcome: "ready" }),
          onFailure: expect.any(Function),
        });
      },
    );

    it.each([
      { reason: "ci", reseeded: true, ingested: false, stops: 1 },
      { reason: "ci", reseeded: false, ingested: false, stops: 0 },
      { reason: "pr-comment", reseeded: true, ingested: false, stops: 1 },
      // The ingest path's row is older than the marker it just wrote.
      { reason: "review", reseeded: true, ingested: true, stops: 0 },
    ] as const)(
      "stops only a still-running Hermes run, once the $reason round starts (re-seeded $reseeded)",
      async ({ reason, reseeded, ingested, stops }) => {
        const app = await openApp();
        const { taskId } = await returnableCandidate(app);
        await setTask(app, taskId, {
          reviewSessionId: null,
          reviewRunId: "run-1",
          lastReviewVerdict: null,
          reviewFindingsIngestedSessionId: null,
        });
        const task = await getTask(app, taskId);
        const project = app.db
          .select()
          .from(projects)
          .where(eq(projects.id, task.projectId))
          .get()!;
        reconcilerMocks.mockReseedTaskIfSessionExited.mockResolvedValueOnce(reseeded);
        if (ingested) await setTask(app, taskId, { reviewRunIngestedId: "run-1" });

        await autoReturnTask(app, task, project, { reason, seedPrompt: "go again" });

        expect(mockStopHermesRun).toHaveBeenCalledTimes(stops);
      },
    );

    it.each([
      { latest: "cancelled", older: "success", expectedStatus: "reviewing" },
      { latest: "success", older: "cancelled", expectedStatus: "done" },
    ])(
      "a lost workflow run with a latest $latest check and superseded $older check leaves the task $expectedStatus",
      async ({ latest, older, expectedStatus }) => {
        const { app, taskId } = await candidate({}, {}, [workflowRun("CodeQL", "failure")]);
        // GitHub returns the newest run first, including superseded attempts.
        mockFetchCheckRunsForHead.mockResolvedValue([
          { name: "test-node / lint-and-test", conclusion: latest },
          { name: "test-node / lint-and-test", conclusion: older },
          { name: "analyze / setup", conclusion: "success" },
        ]);
        if (expectedStatus === "done") {
          promoteOk();
        }
        const infoSpy = vi.spyOn(app.log, "info");
        const warnSpy = vi.spyOn(app.log, "warn");

        expect((await tick(app, taskId)).status).toBe(expectedStatus);
        const allGreen = expect.stringContaining(
          "the latest run of every check name on the head is green",
        );
        if (latest === "cancelled") {
          expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
          expect(infoSpy).toHaveBeenCalledWith(
            expect.objectContaining({ taskId, reason: "check-run-cancelled" }),
            expect.stringContaining("waiting on CI"),
          );
          expect(warnSpy).not.toHaveBeenCalledWith(expect.anything(), allGreen);
        } else {
          expect(mockPromoteTaskToPR).toHaveBeenCalled();
          expect(warnSpy).toHaveBeenCalledWith(
            expect.objectContaining({ taskId, failedRuns: ["CodeQL"] }),
            allGreen,
          );
        }
      },
    );

    // #3591 — `computeCiStatus` EXCLUDES a cancelled workflow run from its
    // aggregate, so a cancelled CI/CD next to a green CodeQL leaves the
    // aggregate `success`. GitHub's merge gate reads the CHECK RUNS, where
    // the cancelled required check is still cancelled — so the gate must
    // read them before approving a head GitHub will refuse to merge.
    const cancelledCiCd = () => [
      workflowRun("CI/CD", "cancelled"),
      workflowRun("CodeQL", "success"),
    ];

    it("does not auto-approve a head whose cancelled CI/CD leaves the workflow-run aggregate green", async () => {
      const { app, taskId } = await candidate({}, {}, cancelledCiCd());
      mockFetchCheckRunsForHead.mockResolvedValue([
        { name: "test-node / lint-and-test", conclusion: "cancelled" },
        { name: "analyze / setup", conclusion: "success" },
      ]);
      const infoSpy = vi.spyOn(app.log, "info");

      await expectHeld(app, taskId);

      expect(infoSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, reason: "check-run-cancelled" }),
        expect.stringContaining("waiting on CI"),
      );
    });

    it("auto-approves when a newer passing check supersedes the cancelled one of the same name", async () => {
      const { app, taskId } = await candidate({}, {}, cancelledCiCd());
      // GitHub returns the newest run of a name first, superseded attempts
      // included: the cancelled attempt must not speak for the head.
      mockFetchCheckRunsForHead.mockResolvedValue([
        { name: "test-node / lint-and-test", conclusion: "success" },
        { name: "test-node / lint-and-test", conclusion: "cancelled" },
        { name: "analyze / setup", conclusion: "success" },
      ]);
      promoteOk();

      const row = await tick(app, taskId);

      expect(mockPromoteTaskToPR).toHaveBeenCalled();
      expect(row.status).toBe("done");
      expect(row.prUrl).toBe("https://github.com/o/r/pull/9");
    });

    it("records the transition via 'auto-approve', distinct from a human's 'approve'", async () => {
      const { app, taskId } = await candidate();
      promoteOk();
      const infoSpy = vi.spyOn(app.log, "info");

      await reconcileTasks(app);

      expect(infoSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, via: "auto-approve" }),
        "task transition",
      );
    });

    it("does not approve while Task Master is disabled", async () => {
      const app = await openApp();
      await createAutoApproveCandidate(app);
      await withTaskMasterOff(app, async () => {
        await reconcileTasks(app);

        expect(mockGetPullRequestByNumber).not.toHaveBeenCalled();
      });
    });

    it("does not approve on a stale ingested verdict from an earlier review round", async () => {
      const { app, taskId, projectId } = await candidate();
      // Simulates a fresh review round spawned after the ingested one —
      // reviewSessionId has moved on, but reviewFindingsIngestedSessionId
      // (and the "clean" verdict it produced) still point at the OLD round.
      const freshSession = await app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId, command: "bash" },
      });
      await setTask(app, taskId, { reviewSessionId: freshSession.json().id });

      await expectHeld(app, taskId);
    });

    // #755 — the CI fetch is now hoisted ABOVE these gates (so a red
    // REQUIRED check can return the task even when one of them would
    // otherwise block forever), so `getPullRequestByNumber` genuinely IS
    // called now. CI is mocked to "success" unless the case is about CI —
    // `attemptReturnRedCiToWorker`'s own very first check is
    // `current.status !== "failure"`, so a passing CI status makes it a
    // no-op immediately and these tests still isolate exactly the gate
    // they're named for. The slow reviewing-PR-state sweep (#2103) may read
    // the PR of any reviewing task; what autoApprove-off must never do is
    // approve it.
    for (const [title, overrides, runs] of [
      ["does not approve when the project's autoApprove is off", { autoApprove: false }],
      [
        "does not approve when no review round has been ingested yet",
        { reviewFindingsIngestedSessionId: null },
      ],
      [
        "does not approve on a 'changes-requested' verdict",
        { lastReviewVerdict: "changes-requested" },
      ],
      ["does not approve on a 'inconclusive' verdict", { lastReviewVerdict: "inconclusive" }],
      ["waits (does not approve) while CI is still in progress", {}, inProgressRun()],
      ["waits (does not approve) while CI status is red", {}, ciRun("failure")],
    ] as [string, CandidateOverrides, unknown?][]) {
      it(title, async () => {
        const { app, taskId } = await candidate(overrides, {}, runs ?? ciRun("success"));
        await expectHeld(app, taskId);
      });
    }

    // #1334 — `mergeable: null` ("unknown", GitHub still computing after a
    // push) must not be treated as "not blocked" just because it's `!==
    // false`. It also must not be recorded as a hard mergeError: this is a
    // common, transient window right after a push it resolves on its
    // own within a tick or two.
    it("waits (does not approve, records no error) while mergeable is unknown (null)", async () => {
      const { app, taskId } = await candidate({}, { mergeable: null, mergeableState: "unknown" });

      expect((await expectHeld(app, taskId)).mergeError).toBeNull();
    });

    it("attempts auto-rebase when reviewing task has merge conflicts and autoApprove is enabled", async () => {
      const { app, taskId, reviewSessionId } = await dirtyCandidate({});

      const row = await tick(app, taskId);

      expect(mockResumeTaskWorktree).toHaveBeenCalledWith("/tmp", "mullion/task-x");
      expect(row.rebaseAttempts).toBe(1);
      expect(row.rebaseStartedAt).not.toBeNull();
      expect(row.sessionId).not.toBeNull();
      expect(row.mergeError).toContain("in progress");

      const { sessions } = await import("../../src/db/schema.js");
      const [reviewSessionRow] = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, reviewSessionId))
        .all();
      expect(reviewSessionRow.status).toBe("killed");
      expect(row.reviewSessionId).toBeNull();
    });

    // #2369 — the auto-approve gate must see an external reviewer's run as an
    // ingested review (or it never reaches the conflict branch at all) the
    // rebase must clear the whole run handle so the next round dispatches fresh.
    it("auto-rebases a reviewing task whose approved review is an external run, and clears the run (#2369)", async () => {
      const { app, taskId } = await dirtyCandidate({
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        reviewRunId: "run_approved",
        reviewRunDispatchedAt: new Date(Date.now() - 60 * 60_000),
        reviewRunHeadSha: "sha-1",
        reviewRunIngestedId: "run_approved",
      });

      mockStopHermesRun.mockClear();
      const row = await tick(app, taskId);

      expect(mockStopHermesRun).toHaveBeenCalledWith(expect.anything(), "run_approved");
      expect(row.rebaseAttempts).toBe(1);
      expect(row.rebaseStartedAt).not.toBeNull();
      expect(row.reviewRunId).toBeNull();
      expect(row.reviewRunDispatchedAt).toBeNull();
      expect(row.reviewRunHeadSha).toBeNull();
      expect(row.reviewRunIngestedId).toBeNull();
    });

    it("does not spawn reviewer while auto-rebase is in flight, then spawns reviewer once conflict is resolved", async () => {
      const { app, taskId } = await dirtyCandidate({
        reviewAgent: "claude",
      });

      // First tick: auto-rebase worker is spawned, reviewSessionId is null rebaseStartedAt is set.
      let row = await tick(app, taskId);
      expect(row.rebaseStartedAt).not.toBeNull();
      expect(row.reviewSessionId).toBeNull();

      // Second tick with conflict still present: processPendingReviewSpawns must NOT spawn a reviewer.
      row = await tick(app, taskId);
      expect(row.reviewSessionId).toBeNull();

      // Third tick: GitHub returns mergeable:null (unknown — recomputing after push).
      // rebaseStartedAt must NOT be cleared: null is not yet confirmed clean.
      mockGetPullRequestByNumber.mockResolvedValue(
        mockPr({ mergeable: null, mergeableState: "unknown" }),
      );
      row = await tick(app, taskId);
      expect(row.rebaseStartedAt).not.toBeNull();
      expect(row.reviewSessionId).toBeNull();

      // Fourth tick: PR is now confirmed cleanly mergeable (mergeable === true).
      // attemptAutoApprove clears mergeError and resets the backoff, but
      // deliberately leaves rebaseStartedAt set: GitHub can report
      // mergeable: true before the rebase worker's own session has actually
      // finished touching the worktree, so clearing it here would let
      // processPendingReviewSpawns spawn a second agent into the same
      // worktree while the worker might still be running. reviewSessionId
      // must stay null — no reviewer spawns on this tick.
      mockGetPullRequestByNumber.mockResolvedValue(
        mockPr({ mergeable: true, mergeableState: "clean" }),
      );
      row = await tick(app, taskId);
      expect(row.rebaseStartedAt).not.toBeNull();
      expect(row.mergeError).toBeNull();
      expect(row.reviewSessionId).toBeNull();

      // Fifth tick: rebaseStartedAt has aged past REBASE_ATTEMPT_STALE_MS —
      // the same time-based staleness check every other in-flight-rebase
      // gate in this file trusts — so processPendingReviewSpawns now treats
      // the attempt as no longer in flight and spawns the fresh reviewer.
      await setTask(app, taskId, { rebaseStartedAt: new Date(Date.now() - 31 * 60_000) });
      row = await tick(app, taskId);
      expect(row.reviewSessionId).not.toBeNull();
    }, 60_000); // five reconcile passes (~2-4s each on a busy host): timed out at the 20s default on PR #3446's CI

    describe("ending the auto-rebase review hold-back early", () => {
      // Drives tick one (dirty PR → rebase worker spawned, rebaseStartedAt
      // set), then flips the PR to cleanly mergeable, and makes the session
      // report `info` (if given).
      async function rebasedTask(info?: () => Partial<Record<string, unknown>>) {
        const { app, taskId } = await dirtyCandidate({ reviewAgent: "claude" });
        const row = await tick(app, taskId);
        expect(row.rebaseStartedAt).not.toBeNull();
        mockGetPullRequestByNumber.mockResolvedValue(
          mockPr({ mergeable: true, mergeableState: "clean" }),
        );
        if (info) mockSessionInfo(app, info);
        return { app, taskId };
      }

      const finishedNow = () => ({
        lastTurnEndedAt: Date.now() + 1000,
        workFinishedAt: Date.now() + 1000,
      });

      /** One tick after which the hold-back is still in place and no reviewer spawned. */
      async function expectStillHeld(app: TestApp, taskId: number) {
        const row = await tick(app, taskId);
        expect(row.rebaseStartedAt).not.toBeNull();
        expect(row.reviewSessionId).toBeNull();
      }

      it("clears rebaseStartedAt and spawns the reviewer once the rebase worker's work finished", async () => {
        const { app, taskId } = await rebasedTask(finishedNow);

        expect((await tick(app, taskId)).rebaseStartedAt).toBeNull();
        expect((await tick(app, taskId)).reviewSessionId).not.toBeNull();
      });

      it("keeps rebaseStartedAt when workFinishedAt predates the rebase", async () => {
        const { app, taskId } = await rebasedTask(() => ({
          lastTurnEndedAt: Date.now(),
          workFinishedAt: Date.now() - 60_000,
        }));

        await reconcileTasks(app);
        await expectStillHeld(app, taskId);
      });

      it("keeps rebaseStartedAt while the PR is still dirty", async () => {
        const { app, taskId } = await rebasedTask(finishedNow);
        mockGetPullRequestByNumber.mockResolvedValue(
          mockPr({ mergeable: false, mergeableState: "dirty" }),
        );

        await expectStillHeld(app, taskId);
      });

      it("keeps rebaseStartedAt and does not throw when liveStatus rejects", async () => {
        const { app, taskId } = await rebasedTask();
        const sessionBackendModule = await import("../../src/services/session-backend.js");
        const realResolveBackend = sessionBackendModule.resolveBackend;
        const warnSpy = vi.spyOn(app.log, "warn");
        vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((appArg, hId) => {
          const real = realResolveBackend(appArg, hId);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === "liveStatus")
                return async () => Promise.reject(new Error("unreachable"));
              return Reflect.get(target, prop, receiver);
            },
          });
        });

        await expect(reconcileTasks(app)).resolves.not.toThrow();
        const row = await getTask(app, taskId);
        expect(row.rebaseStartedAt).not.toBeNull();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({ taskId }),
          "task reconcile: host unreachable, keeping the auto-rebase review hold-back",
        );
        vi.restoreAllMocks();
      });

      it("keeps rebaseStartedAt while the derived status is not finished", async () => {
        const { app, taskId } = await rebasedTask(() => ({
          ...finishedNow(),
          outstandingBackgroundTasks: ["bg-1"],
        }));

        await expectStillHeld(app, taskId);
      });

      it("falls back to the 30-minute window when no finish signal exists", async () => {
        const { app, taskId } = await rebasedTask(() => ({
          lastTurnEndedAt: null,
          workFinishedAt: null,
        }));

        await expectStillHeld(app, taskId);
        await setTask(app, taskId, { rebaseStartedAt: new Date(Date.now() - 31 * 60_000) });
        expect((await tick(app, taskId)).reviewSessionId).not.toBeNull();
      });
    });

    it("aborts auto-rebase when terminating the active review session fails", async () => {
      const { app, taskId, reviewSessionId } = await dirtyCandidate(
        {},
        { terminateError: new Error("pty kill failed") },
      );
      const warnSpy = vi.spyOn(app.log, "warn");

      const row = await tick(app, taskId);

      expect(row.rebaseAttempts).toBe(0);
      expect(row.rebaseStartedAt).toBeNull();
      expect(row.mergeError).toContain(
        "active review session appears stuck and could not be stopped",
      );
      expect(mockResumeTaskWorktree).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, reviewSessionId }),
        "task auto-rebase: active review session appears stuck and could not be stopped, leaving it for a later tick",
      );
    });

    it("clears reviewSessionId when resumeTaskWorktree fails during auto-rebase of a reviewing task", async () => {
      const { app, taskId } = await dirtyCandidate({}, { resumed: false });

      const row = await tick(app, taskId);

      expect(row.reviewSessionId).toBeNull();
      expect(row.mergeError).toContain("could not recreate the worktree");
    });

    describe("retry backoff is per review round", () => {
      it("keeps backing off across repeated CI-pending attempts within one round", async () => {
        const { app, taskId } = await candidate({}, {}, inProgressRun());

        await reconcileTasks(app);
        const callsAfterFirst = mockFetchRunsForHead.mock.calls.length;
        expect(callsAfterFirst).toBeGreaterThan(0);

        // Second tick inside the 1-minute window: skipped, no new CI lookup.
        await reconcileTasks(app);
        expect(mockFetchRunsForHead.mock.calls.length).toBe(callsAfterFirst);
        expect((await getTask(app, taskId)).status).toBe("reviewing");
      });

      it("starts the next reviewing stint from zero attempts after autoReturnTask", async () => {
        const app = await openApp();
        const { taskId, reviewSessionId } = await returnableCandidate(app);
        mockGetPullRequestByNumber.mockResolvedValue(mockPr());
        mockFetchRunsForHead.mockResolvedValue(inProgressRun());

        // Tick 1 records an attempt (CI pending), so the task is now backed off.
        await reconcileTasks(app);
        const callsAfterFirst = mockFetchRunsForHead.mock.calls.length;

        // Bounce through the worker, then straight back to reviewing.
        const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
        const [project] = app.db
          .select()
          .from(projects)
          .where(eq(projects.id, row.projectId))
          .all();
        const returned = await autoReturnTask(app, row, project, {
          reason: "suggestions",
          seedPrompt: "apply the nits",
        });
        expect(returned.ok).toBe(true);
        await setTask(app, taskId, {
          status: "reviewing",
          reviewSessionId,
          reviewFindingsIngestedSessionId: reviewSessionId,
          lastReviewVerdict: "clean",
        });
        mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
        promoteOk();

        await reconcileTasks(app);

        expect(mockFetchRunsForHead.mock.calls.length).toBeGreaterThan(callsAfterFirst);
        expect((await getTask(app, taskId)).status).toBe("done");
      });
    });

    const conflicted = { branchName: "mullion/task-x", agentCommand: "claude" };
    const dirtyPr = { mergeable: false, mergeableState: "dirty" };

    it("records mergeError when reviewing task has merge conflicts and rebaseAttempts has reached maximum", async () => {
      const { app, taskId } = await candidate({ ...conflicted, rebaseAttempts: 2 }, dirtyPr);

      const row = await tick(app, taskId);

      expect(mockResumeTaskWorktree).not.toHaveBeenCalled();
      expect(row.rebaseAttempts).toBe(2);
      expect(row.mergeError).toContain("needs manual resolution");
    });

    it("does not auto-rebase a reviewing task while its review is still in progress", async () => {
      const { app, taskId } = await candidate(
        { ...conflicted, reviewFindingsIngestedSessionId: null },
        dirtyPr,
      );

      const row = await tick(app, taskId);

      expect(mockResumeTaskWorktree).not.toHaveBeenCalled();
      expect(row.status).toBe("reviewing");
      expect(row.rebaseStartedAt).toBeNull();
    });
  });
});

describe("reconcileTasks — auto-approve new PR review comments (#757)", () => {
  it("waits forever (no deadline) when no CI is found at all — unlike the review-spawn gate", async () => {
    const { app, taskId } = await candidate({}, {}, []);

    await expectHeld(app, taskId);
  });

  it("backs off and retries when the CI lookup itself throws", async () => {
    const app = await openApp();
    await createAutoApproveCandidate(app);
    mockGetPullRequestByNumber.mockRejectedValue(new Error("network blip"));

    await reconcileTasks(app);

    expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
  });

  it("does not treat a concurrent human approve/reject (cas-lost) as an error", async () => {
    const { app, taskId } = await candidate();
    // Simulates a human's reject landing while promoteTaskToPR's own
    // network call is still in flight.
    mockPromoteTaskToPR.mockImplementationOnce(async () => {
      await setTask(app, taskId, { status: "in_progress" });
      return { ok: true, prUrl: "https://github.com/o/r/pull/9", prNumber: 9 };
    });

    await expect(reconcileTasks(app)).resolves.toBeUndefined();

    expect((await getTask(app, taskId)).status).toBe("in_progress");
  });

  it("backs off after an attempt instead of re-checking CI on every tick", async () => {
    const { app } = await candidate({}, {}, ciRun("failure"));

    await reconcileTasks(app);
    await reconcileTasks(app);

    // Second tick lands well inside the 1-minute TTL — no second lookup.
    expect(mockGetPullRequestByNumber).toHaveBeenCalledTimes(1);
  });

  // Hermes review, PR #768 — attemptAutoApprove's switch on
  // ApproveOutcome's failure reasons originally omitted "no-worktree"
  // entirely (no case, no default), so it fell through silently: no log,
  // no named disposition, directly contradicting the function's own
  // "every reason needs a named disposition" contract. Proves the task
  // stays in "reviewing" (retried, not marked failed) and that the
  // disposition is now actually logged.
  it("backs off and logs on a 'no-worktree' promotion failure, instead of falling through silently", async () => {
    const { app, taskId } = await candidate();
    mockPromoteTaskToPR.mockResolvedValueOnce({
      ok: false,
      reason: "no-worktree",
      detail: "Task has no worktree to promote",
    });
    const warnSpy = vi.spyOn(app.log, "warn");

    expect((await tick(app, taskId)).status).toBe("reviewing");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ taskId, reason: "no-worktree" }),
      "task reconcile: auto-approve attempt failed — retrying",
    );
  });

  it("a 403 push (push-forbidden) warns once and skips straight to the slowest retry cadence (#2104)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { app, taskId } = await candidate();
      mockPromoteTaskToPR.mockReset().mockResolvedValue({
        ok: false,
        reason: "push-forbidden",
        detail: "GitHub refused the push (403)",
      });
      const warnSpy = vi.spyOn(app.log, "warn");

      await reconcileTasks(app);
      expect(mockPromoteTaskToPR).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId }),
        expect.stringContaining("auto-approve push refused (403)"),
      );
      expect((await getTask(app, taskId)).status).toBe("reviewing");

      // The ordinary ramp would retry after a minute or two; the ceiling is 30 minutes.
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await reconcileTasks(app);
      expect(mockPromoteTaskToPR).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 25 * 60_000);
      await reconcileTasks(app);
      expect(mockPromoteTaskToPR).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("#759 — does not attempt an auto-approve while the install-wide GitHub rate-limit budget is in effect", async () => {
    const app = await openApp();
    try {
      // The sweep skips a repository by its own credential, so it needs one.
      reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
      reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("t");
      await createAutoApproveCandidate(app);
      recordGitHubRateLimit("Bearer t", Date.now() + 60_000);

      await reconcileTasks(app);

      expect(mockFetchRunsForHead).not.toHaveBeenCalled();
    } finally {
      resetGitHubRateLimitForTests();
    }
  });
});

describe("auto-approve hold reason on the task", () => {
  /** What the board reads for the task. */
  const apiTask = async (app: TestApp, taskId: number) =>
    (await app.inject({ method: "GET", url: `/api/tasks/${taskId}` })).json();

  it("reports unreadable check runs, and clears once the task leaves reviewing", async () => {
    const { app, taskId } = await candidate();
    mockFetchCheckRunsForHead.mockRejectedValue(new Error("GitHub API error (HTTP 403)"));

    await expectHeld(app, taskId);
    expect(await apiTask(app, taskId)).toMatchObject({
      approvalState: "auto-pending",
      autoApproveHold: "check-runs-unreadable",
    });

    await setTask(app, taskId, { status: "in_progress" });
    expect((await getTask(app, taskId)).autoApproveHold).toBeNull();
  });

  it.each([
    ["mergeability-pending", { mergeable: null }, ciRun("success")],
    ["merge-conflict", { mergeable: false }, ciRun("success")],
    ["ci-pending", {}, inProgressRun()],
    ["pr-closed", { state: "closed" }, ciRun("success")],
  ])("records %s, and a new verdict clears it", async (reason, pr, runs) => {
    const { app, taskId } = await candidate({}, pr, runs);

    expect((await expectHeld(app, taskId)).autoApproveHold).toBe(reason);

    await setTask(app, taskId, { lastReviewVerdict: "changes-requested" });
    expect((await getTask(app, taskId)).autoApproveHold).toBeNull();
  });

  it("says CI is pending for a running check run with no workflow runs", async () => {
    const { app, taskId } = await candidate({}, {}, []);
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI", conclusion: null }]);

    expect((await expectHeld(app, taskId)).autoApproveHold).toBe("ci-pending");
  });

  /** An app holding on unreadable check runs, with a PR poller cache to set. */
  async function heldWithPoller(pollerHead: string | null) {
    const { app, taskId } = await candidate({}, { headSha: "sha-b" });
    mockFetchCheckRunsForHead.mockRejectedValue(new Error("GitHub API error (HTTP 403)"));
    const prNumber = (await getTask(app, taskId)).prNumber!;
    const pollerSees = (headSha: string) =>
      setRepoPRsStatus("o", "r", {
        prs: [{ number: prNumber, headSha }],
      } as unknown as Parameters<typeof setRepoPRsStatus>[2]);
    if (pollerHead) pollerSees(pollerHead);
    await expectHeld(app, taskId);
    // No backoff reset from here on: the next visit is not due yet.
    const nextHold = async () => (await tick(app, taskId)).autoApproveHold;
    return { app, taskId, pollerSees, nextHold };
  }

  afterEach(() => invalidatePRsCache("o", "r"));

  it.each([
    ["after a tick on the same head", 1],
    ["before the next tick", 0],
  ])("clears the hold on a new head pushed %s, ahead of the backoff", async (_, sameHead) => {
    const { pollerSees, nextHold } = await heldWithPoller("sha-b");
    for (let i = 0; i < sameHead; i++) expect(await nextHold()).toBe("check-runs-unreadable");

    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: "sha-c" }));
    pollerSees("sha-c");
    expect(await nextHold()).toBeNull();
  });

  it("keeps the hold while the poller cache lags the head the visit read", async () => {
    const { pollerSees, nextHold } = await heldWithPoller("sha-a");
    expect(await nextHold()).toBe("check-runs-unreadable");
    pollerSees("sha-b");
    expect(await nextHold()).toBe("check-runs-unreadable");
  });

  it("clears the hold on a new head when the poller had nothing cached at record time", async () => {
    const { pollerSees, nextHold } = await heldWithPoller(null);
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: "sha-c" }));
    pollerSees("sha-c");
    expect(await nextHold()).toBeNull();
  });

  it("keeps the hold when the suspected new head cannot be confirmed", async () => {
    const { pollerSees, nextHold } = await heldWithPoller("sha-b");
    mockGetPullRequestByNumber.mockRejectedValue(new Error("GitHub API error (HTTP 502)"));
    pollerSees("sha-c");
    expect(await nextHold()).toBe("check-runs-unreadable");
  });

  it("leaves the hold of a task busy with slow work alone", async () => {
    const { app, taskId, pollerSees, nextHold } = await heldWithPoller("sha-b");
    let finish = () => {};
    const work = runTaskWork(app, taskId, () => new Promise<void>((done) => (finish = done)));
    mockGetPullRequestByNumber.mockClear().mockResolvedValue(mockPr({ headSha: "sha-c" }));
    pollerSees("sha-c");

    expect(await nextHold()).toBe("check-runs-unreadable");
    expect(mockGetPullRequestByNumber).not.toHaveBeenCalled();

    finish();
    await work;
    expect(await nextHold()).toBeNull();
  });

  it("keeps a hold recorded for the new head while the head was being confirmed", async () => {
    const { app, taskId, pollerSees, nextHold } = await heldWithPoller("sha-b");
    mockGetPullRequestByNumber.mockImplementation(async () => {
      await setTask(app, taskId, { autoApproveHoldHeadSha: "sha-c" });
      return mockPr({ headSha: "sha-c" });
    });
    pollerSees("sha-c");

    expect(await nextHold()).toBe("check-runs-unreadable");
  });

  it("records a sweep skipped for a GitHub rate limit", async () => {
    // The sweep skips a repository by its own credential, so it needs one.
    reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("t");
    const { app, taskId } = await candidate();
    recordGitHubRateLimit("Bearer t", Date.now() + 60_000);
    try {
      expect((await expectHeld(app, taskId)).autoApproveHold).toBe("github-rate-limited");
    } finally {
      resetGitHubRateLimitForTests();
    }
  });
});

describe("auto-approve and a feature build (#4619)", () => {
  it("leaves an approved, green feature task open for a person", async () => {
    const { app, taskId } = await candidate({ featureMode: true });

    await expectHeld(app, taskId);

    const listed = await app.inject({ method: "GET", url: "/api/tasks" });
    expect(listed.json()[0]).toMatchObject({ approvalState: "awaiting-human" });
  });
});

describe("auto-approve dirty-tree streak (#3553)", () => {
  // Three consecutive dirty-tree auto-approve refusals park the task; a later
  // clean attempt clears the reason. The promote outcome is mocked — the
  // streak, not git, is what this block checks.
  beforeEach(() => {
    mockGetPullRequestByNumber.mockResolvedValue(mockPr());
    mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
  });

  async function ticks(app: TestApp, taskId: number, n = 1) {
    for (let i = 0; i < n; i++) {
      resetAutoApproveBackoff(taskId);
      await reconcileTasks(app);
    }
  }

  const reasonOf = async (app: TestApp, taskId: number) =>
    (await getTask(app, taskId)).needsHumanReason;

  const refuse = (reason: "dirty-tree" | "no-worktree") =>
    mockPromoteTaskToPR.mockResolvedValueOnce({ ok: false, reason });

  it("parks after three consecutive dirty-tree refusals and clears on a clean approve", async () => {
    const app = await openApp();
    const { taskId } = await createAutoApproveCandidate(app);
    mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "dirty-tree" });

    await ticks(app, taskId, 2);
    expect(await reasonOf(app, taskId)).toBeNull();
    await ticks(app, taskId);

    expect((await getTask(app, taskId)).status).toBe("reviewing");
    expect(await reasonOf(app, taskId)).toBe("dirty-worktree");

    promoteOk();
    await ticks(app, taskId);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("done");
    expect(row.needsHumanReason).toBeNull();
  });

  it("does not count a refusal that never read the tree, and does not clobber another reason", async () => {
    const app = await openApp();
    const { taskId } = await createAutoApproveCandidate(app);
    await setTask(app, taskId, { needsHumanReason: "cap" });
    mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "dirty-tree" });

    await ticks(app, taskId, 3);

    expect(await reasonOf(app, taskId)).toBe("cap");

    const broken = (await createAutoApproveCandidate(app)).taskId;
    refuse("dirty-tree");
    await ticks(app, broken);
    refuse("dirty-tree");
    await ticks(app, broken);
    refuse("no-worktree");
    await ticks(app, broken);
    mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "dirty-tree" });
    await ticks(app, broken, 2);
    expect(await reasonOf(app, broken)).toBeNull();
    await ticks(app, broken);
    expect(await reasonOf(app, broken)).toBe("dirty-worktree");
  });
});
