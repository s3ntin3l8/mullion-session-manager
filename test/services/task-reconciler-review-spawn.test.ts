// The reconciler's half of the review agent: the finished worker's move into
// `reviewing`, processPendingReviewSpawns gating the spawn on CI, the branch
// tip and its claim, and processReviewingTasks ingesting the review's
// findings (folded in from task-reconciler-review-findings.test.ts, #3734,
// to share this preamble). What spawnReviewAgentNow itself decides (naming,
// seed delivery, findings path, orphan cleanup) is in task-review-spawn.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  restorePassThroughMocks,
  fakeInfo,
  claimIntoReviewing,
  writeFindings,
  getTask,
  createSessionAndTask,
  createSessionAndTaskWithReviewAgent,
  mockFinishedSessionIds,
  openApp,
  setTask,
  mockSessionInfo,
} from "../helpers/task-reconciler-harness.js";

// #4636 — reads the same tasks on the same tick; it has its own suite, and
// these tests count the lookups of the other sweeps.
vi.mock("../../src/services/task-pr-blocked.js", () => ({ processBlockedPrs: vi.fn() }));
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
// Pass through to the real resolvers unless a test pins the branch tip.
const gitRefsMocks = vi.hoisted(() => ({
  resolveCommitSha: vi.fn(),
  isAncestorOf: vi.fn(),
  real: {} as Record<string, (...args: never[]) => unknown>,
}));
vi.mock("../../src/services/git-refs.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  gitRefsMocks.real.resolveCommitSha = actual.resolveCommitSha as never;
  gitRefsMocks.real.isAncestorOf = actual.isAncestorOf as never;
  gitRefsMocks.resolveCommitSha.mockImplementation(actual.resolveCommitSha as never);
  gitRefsMocks.isAncestorOf.mockImplementation(actual.isAncestorOf as never);
  return {
    ...actual,
    resolveCommitSha: gitRefsMocks.resolveCommitSha,
    isAncestorOf: gitRefsMocks.isAncestorOf,
  };
});

const { reconcileTasks, resetDraftPrRetryBackoff } =
  await import("../../src/services/task-reconciler.js");
const sessionsModule = await import("../../src/services/session-lifecycle.js");
const { sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockOpenDraftPRForTask,
  mockReseedTaskIfSessionExited,
  mockResolveMullionReviewLogins,
  mockFetchPullRequestReviewThreads,
  mockResolveReviewThread,
} = reconcilerMocks;

const setTaskMaster = (app: TestApp, enabled: string) =>
  app.inject({ method: "PATCH", url: "/api/settings", payload: { taskMaster: { enabled } } });

/** One reconcile tick, then the task's row. */
async function tick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return getTask(app, taskId);
}

setupReconcilerTestLifecycle("task-reconciler-review-spawn");

describe("reconcileTasks — review agent", () => {
  describe("review agent (this phase's binding design)", () => {
    // "in_progress", not "claimed" — task-claim queueing (rate-limit-storm
    // fix) removed the claimed -> reviewing edge, so the in_progress ->
    // reviewing path is the only one left to reach.
    async function finishedWorker(agent: string) {
      const app = await openApp();
      const ids = await createSessionAndTaskWithReviewAgent(app, "in_progress", agent);
      mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));
      return { app, ...ids };
    }

    it.each([
      [
        "spawns the configured review agent when a task enters reviewing, recording reviewSessionId",
        "codex",
      ],
      ["spawns the review agent on the in_progress -> reviewing path too", "agy"],
    ])("%s", async (_title, agent) => {
      const { app, taskId, sessionId: workerSessionId } = await finishedWorker(agent);

      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).not.toBeNull();
      expect(row.reviewSessionId).not.toBe(workerSessionId);
    });

    it("does not spawn a review agent when none is configured", async () => {
      const app = await openApp();
      const { taskId } = await createSessionAndTask(app, "in_progress");
      mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));

      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).toBeNull();
    });

    it("logs and swallows a review agent spawn failure without affecting the reviewing transition", async () => {
      const { app, taskId } = await finishedWorker("codex");
      vi.spyOn(sessionsModule, "createSessionRecord").mockResolvedValueOnce({
        ok: false,
        reason: "spawn-failed",
      });

      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).toBeNull();
    });

    // Hermes review, PR #480, second pass — a finished task is held in
    // in_progress while Task Master is off, so approve/reject's own gate
    // never strands it, and moves on once it is re-enabled.
    for (const reenabled of [false, true]) {
      it(
        reenabled
          ? "transitions the held-back task into reviewing (and spawns its review agent) once Task Master is re-enabled"
          : "does not transition a finished task into reviewing (or spawn a review agent) while Task Master is disabled — avoids stranding it past approve/reject's own gate (Hermes review, PR #480, second pass)",
        async () => {
          const app = await openApp();
          try {
            await setTaskMaster(app, "off");
            const { taskId } = await createSessionAndTaskWithReviewAgent(
              app,
              "in_progress",
              "codex",
            );
            mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));
            const createSessionSpy = vi.spyOn(sessionsModule, "createSessionRecord");

            let row = await tick(app, taskId);
            expect(row.status).toBe("in_progress");
            if (!reenabled) {
              expect(row.reviewSessionId).toBeNull();
              expect(createSessionSpy).not.toHaveBeenCalled();
              return;
            }

            await setTaskMaster(app, "on");
            row = await tick(app, taskId);
            expect(row.status).toBe("reviewing");
            expect(row.reviewSessionId).not.toBeNull();
          } finally {
            await setTaskMaster(app, "inherit");
          }
        },
      );
    }
  });
});

describe("reconcileTasks — CI-gated review spawn", () => {
  describe("CI-gated review spawn (processPendingReviewSpawns)", () => {
    // One Actions run on the PR head.
    const ciRun = (status: string, conclusion: string | null) => ({
      name: "CI",
      status,
      conclusion,
      htmlUrl: "https://x/1",
      headSha: "sha1",
    });
    const setCiWait = (app: TestApp, reviewCiWaitMinutes: number) =>
      app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { taskMaster: { reviewCiWaitMinutes } },
      });

    // The wait cases below are `reviewDuringCi: false`; the setting outlives
    // the test that wrote it, so every claim states it.
    const setReviewDuringCi = (app: TestApp, reviewDuringCi: boolean) =>
      app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { taskMaster: { reviewDuringCi } },
      });

    // "in_progress", not "claimed" (see above). Targeted, not a blanket
    // "every session is finished" mock: once a review session spawns, a
    // blanket mock would make IT look "finished" too on the very next tick,
    // dragging processReviewingTasks into ingesting it — and a REAL
    // createPullRequestReview network call. Only the worker is finished here.
    async function claimWithPR(app: TestApp, reviewDuringCi = false) {
      await setReviewDuringCi(app, reviewDuringCi);
      const { taskId, sessionId: workerSessionId } = await createSessionAndTaskWithReviewAgent(
        app,
        "in_progress",
        "codex",
      );
      await setTask(app, taskId, { prNumber: 9 });
      mockFinishedSessionIds(app, workerSessionId);
      mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
      mockResolveGitHubToken.mockResolvedValue("tok");
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://x/pull/9",
        nodeId: "n",
        draft: true,
        headSha: "sha1",
      });
      return { taskId, workerSessionId };
    }

    async function openAndClaimWithPR() {
      const app = await openApp();
      return { app, ...(await claimWithPR(app)) };
    }

    it("does not spawn into a head-diverged park when the head cannot be read", async () => {
      const { app, taskId } = await openAndClaimWithPR();
      mockResolveRepoRef.mockResolvedValue(null);
      // Already reviewing: entering it from `in_progress` would reset the park.
      await setTask(app, taskId, {
        status: "reviewing",
        reviewingAt: new Date(),
        needsHumanReason: "head-diverged",
      });

      await reconcileTasks(app);
      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).toBeNull();
      expect(row.reviewSpawnClaimedAt).toBeNull();

      await setTask(app, taskId, { needsHumanReason: null });
      expect((await tick(app, taskId)).reviewSessionId).not.toBeNull();
    });

    // The first CI lookup on the head: no runs yet, a run still going, or the
    // lookup itself throwing (with the warning it logs while waiting, and the
    // one it logs once it spawns anyway past the deadline).
    const lookups = {
      noRuns: { first: () => mockFetchRunsForHead.mockResolvedValueOnce([]) },
      inProgress: {
        first: () => mockFetchRunsForHead.mockResolvedValueOnce([ciRun("queued", null)]),
      },
      throws: {
        first: () => mockFetchRunsForHead.mockRejectedValueOnce(new Error("GitHub is down")),
        waitWarn: "CI lookup for review spawn failed — waiting to retry",
        deadlineWarn: "still failing past the wait deadline",
      },
    } as const;

    it.each([
      ["no runs registered yet", lookups.noRuns],
      ["a run still going", lookups.inProgress],
    ] as const)(
      "with reviewDuringCi on, spawns the review on the first tick with %s (#4161)",
      async (_title, lookup) => {
        const app = await openApp();
        try {
          const { taskId } = await claimWithPR(app, true);
          lookup.first();

          const row = await tick(app, taskId);

          expect(row.status).toBe("reviewing");
          expect(row.reviewSessionId).not.toBeNull();
        } finally {
          await setReviewDuringCi(app, true);
        }
      },
    );

    // Hermes review, PR #742 — no runs (GitHub has not registered the
    // just-pushed head's runs yet), a run in progress, and a thrown lookup
    // (a transient blip in the same just-pushed window) all wait up to the
    // deadline rather than spawning without CI (#213782).
    it.each([
      [
        "waits when CI resolves to null (no runs yet) and before the deadline, then spawns once it's terminal on a later tick",
        lookups.noRuns,
      ],
      [
        "waits while CI is in_progress and before the deadline, then spawns once it's terminal on a later tick",
        lookups.inProgress,
      ],
      [
        "waits when the CI lookup itself throws and before the deadline, then spawns once it succeeds on a later tick",
        lookups.throws,
      ],
    ] as const)("%s", async (_title, lookup) => {
      const { app, taskId, workerSessionId } = await openAndClaimWithPR();
      lookup.first();
      const warnSpy = vi.spyOn(app.log, "warn");

      let row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).toBeNull();
      expect(row.reviewSpawnClaimedAt).toBeNull(); // never claimed — nothing to wait for is not the same as failed
      if ("waitWarn" in lookup) {
        expect(warnSpy).toHaveBeenCalledWith(
          expect.objectContaining({ taskId }),
          expect.stringContaining(lookup.waitWarn),
        );
      }

      mockFetchRunsForHead.mockResolvedValueOnce([ciRun("completed", "success")]);
      row = await tick(app, taskId);
      expect(row.reviewSessionId).not.toBeNull();
      // Only the review AGENT's spawn was gated, not the worker's own completion.
      expect(row.sessionId).toBe(workerSessionId);
    });

    // waitMinutes: 0 means "never wait" — `now - reviewingAt` is always
    // `>= 0`, so the deadline is already past on the very first check.
    it.each([
      [
        "spawns anyway once reviewCiWaitMinutes is exceeded, even while CI still resolves to null (no runs)",
        lookups.noRuns,
      ],
      [
        "spawns anyway once reviewCiWaitMinutes is exceeded, even while CI is still in_progress",
        lookups.inProgress,
      ],
      [
        "spawns without CI context once a persistently throwing CI lookup passes the wait deadline",
        lookups.throws,
      ],
    ] as const)("%s", async (_title, lookup) => {
      const app = await openApp();
      try {
        await setCiWait(app, 0);
        const { taskId } = await claimWithPR(app);
        lookup.first();
        const warnSpy = vi.spyOn(app.log, "warn");

        const row = await tick(app, taskId);
        expect(row.status).toBe("reviewing");
        expect(row.reviewSessionId).not.toBeNull();
        if ("deadlineWarn" in lookup) {
          expect(warnSpy).toHaveBeenCalledWith(
            expect.objectContaining({ taskId }),
            expect.stringContaining(lookup.deadlineWarn),
          );
        }
      } finally {
        await setCiWait(app, -1);
      }
    });

    it("holds a session review while the worktree is ahead, then spawns once the pull request carries the tip", async () => {
      const { app, taskId } = await openAndClaimWithPR();
      const branch = "mullion/task-spawn-held";
      await setTask(app, taskId, { branchName: branch, worktreePath: "/tmp/spawn-held" });
      const pinTip = (tip: string) =>
        gitRefsMocks.resolveCommitSha.mockImplementation(((_cwd: string, ref: string) =>
          Promise.resolve(ref === `refs/heads/${branch}` ? tip : null)) as never);
      pinTip("tip-spawn");
      gitRefsMocks.isAncestorOf.mockResolvedValue(true);
      mockOpenDraftPRForTask.mockResolvedValue({
        ok: false,
        reason: "dirty-tree",
        detail: "uncommitted changes",
      });
      mockFetchRunsForHead.mockResolvedValue([ciRun("completed", "success")]);

      let row = await tick(app, taskId);
      expect(row.reviewSessionId).toBeNull();
      expect(row.reviewSpawnClaimedAt).toBeNull();
      expect(mockOpenDraftPRForTask).toHaveBeenCalled();

      pinTip("sha1");
      resetDraftPrRetryBackoff(taskId);
      row = await tick(app, taskId);
      expect(row.reviewSessionId).not.toBeNull();
      gitRefsMocks.resolveCommitSha.mockImplementation(gitRefsMocks.real.resolveCommitSha as never);
      gitRefsMocks.isAncestorOf.mockImplementation(gitRefsMocks.real.isAncestorOf as never);
      mockOpenDraftPRForTask.mockReset();
    });

    // Hermes review, PR #742 — a terminal conclusion (failure included)
    // spawns at once, in the same tick as the → reviewing transition.
    it("spawns in the same tick as the transition once CI is already terminal (failure)", async () => {
      const { app, taskId } = await openAndClaimWithPR();
      mockFetchRunsForHead.mockResolvedValueOnce([ciRun("completed", "failure")]);

      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).not.toBeNull();
    });

    // The claim write's own CAS (re-checking status = "reviewing") must refuse
    // rather than spawn a reviewer for a task a human's Reject moved on while
    // the CI lookup was in flight.
    it("refuses to spawn when a concurrent reject flips the task away from reviewing mid-CI-lookup", async () => {
      const { app, taskId } = await openAndClaimWithPR();
      mockFetchRunsForHead.mockImplementationOnce(async () => {
        await setTask(app, taskId, { status: "in_progress" });
        return [ciRun("completed", "success")];
      });

      const row = await tick(app, taskId);
      expect(row.status).toBe("in_progress"); // the concurrent reject wins
      expect(row.reviewSessionId).toBeNull(); // no reviewer spawned for it
    });

    it("does not spawn a review agent while Task Master is disabled, even for a task already in 'reviewing'", async () => {
      const app = await openApp();
      try {
        const { taskId } = await claimWithPR(app);
        mockFetchRunsForHead.mockResolvedValueOnce([ciRun("queued", null)]);
        // -> reviewing; CI still in_progress, so nothing spawns yet either way
        let row = await tick(app, taskId);
        expect(row.status).toBe("reviewing");
        expect(row.reviewSessionId).toBeNull();

        await setTaskMaster(app, "off");

        row = await tick(app, taskId);
        expect(row.status).toBe("reviewing");
        expect(row.reviewSessionId).toBeNull();
        expect(mockFetchRunsForHead).toHaveBeenCalledTimes(1);
      } finally {
        await setTaskMaster(app, "inherit");
      }
    });

    // A claim older than REVIEW_SPAWN_CLAIM_STALE_MS (a crashed prior attempt)
    // is reclaimed; a fresher one is still somebody's live attempt.
    it.each([
      [
        "reclaims a review-spawn claim abandoned by a crashed prior attempt once it's stale",
        11 * 60_000,
        true,
      ],
      [
        "does not reclaim a review-spawn claim that's still within the staleness window",
        60_000,
        false,
      ],
    ] as const)("%s", async (_title, claimAgeMs, reclaimed) => {
      const { app, taskId } = await openAndClaimWithPR();
      mockFetchRunsForHead.mockResolvedValueOnce([ciRun("queued", null)]);
      await reconcileTasks(app); // -> reviewing, waits on CI, never claimed
      expect((await getTask(app, taskId)).reviewSpawnClaimedAt).toBeNull();

      await setTask(app, taskId, { reviewSpawnClaimedAt: new Date(Date.now() - claimAgeMs) });
      mockFetchRunsForHead.mockResolvedValueOnce([ciRun("completed", "success")]);

      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      if (reclaimed) expect(row.reviewSessionId).not.toBeNull();
      else expect(row.reviewSessionId).toBeNull();
    });
  });
});

describe("reconcileTasks — review-findings loop", () => {
  // The review session reads as fakeInfo(overrides); every other session as
  // plain fakeInfo().
  function mockReviewSessionInfo(
    app: TestApp,
    reviewSessionId: number,
    overrides: Partial<Record<string, unknown>> = {},
  ) {
    vi.spyOn(app.pty, "get").mockImplementation(
      (id: string) =>
        ({
          toInfo: () => (String(id) === String(reviewSessionId) ? fakeInfo(overrides) : fakeInfo()),
        }) as never,
    );
  }
  // Backdates the review session past the findings grace window.
  async function ageReviewSession(app: TestApp, reviewSessionId: number) {
    await app.db
      .update(sessions)
      .set({ createdAt: new Date(Date.now() - 31 * 60_000) })
      .where(eq(sessions.id, reviewSessionId));
  }
  function setSessionStatus(app: TestApp, id: number, status: "exited" | "killed") {
    app.db.update(sessions).set({ status }).where(eq(sessions.id, id)).run();
  }
  // A review thread of [author, line, body, createdAt] comments on src/foo.ts.
  function reviewThread(id: string, ...comments: [string, number, string, string?][]) {
    return {
      id,
      isResolved: false,
      comments: comments.map(([author, line, body, createdAt = "2026-08-20T10:00:00Z"]) => ({
        author,
        createdAt,
        path: "src/foo.ts",
        line,
        body,
      })),
    };
  }

  // openApp() + claimIntoReviewing(app, "codex").
  async function reviewing() {
    const app = await openApp();
    return { app, ...(await claimIntoReviewing(app, "codex")) };
  }

  describe("review-findings loop (processReviewingTasks)", () => {
    // Only the given session ids report "finished" — every other id (in
    // particular a worker session freshly re-spawned by THIS SAME
    // reconcileTasks() call's own processReviewingTasks pass, before the
    // claimed/in_progress loop's own SELECT runs) reports plain idle
    // silence. A blanket "everyone is finished" mock would make that
    // brand-new session look already-finished too the claimed/
    // in_progress loop — which reads its rows AFTER processReviewingTasks
    // runs, in the same call — would immediately flip it straight back to
    // "reviewing" a second time, a false cascade this mock exists to avoid
    // (a real freshly-spawned session has no Stop hook fired yet).

    // Doubles as the freeform/legacy-text regression test: this findings
    // file is plain text, not JSON, so it only reaches this behavior via
    // parseReviewFindings's tolerant fallback to `changes-requested` (see
    // that function's own doc comment in task-prompt.ts). If a future
    // change ever narrowed the fallback verdict, this is the test that
    // would catch it — tied here explicitly so a failure points at the
    // right place.
    it("ingests non-empty freeform findings (parsed as changes-requested via the tolerant fallback), appends them, and auto-returns to in_progress exactly once", async () => {
      const { app, taskId, workerSessionId, reviewSessionId } = await reviewing();
      writeFindings(app, taskId, 0, "Fix the null check on line 42.");

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("in_progress");
      expect(row.autoReturnRounds).toBe(1);
      expect(row.reviewFindings).toContain("Fix the null check on line 42.");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      // The worker session was force-terminated and replaced — nobody was
      // watching the idle survivor to type the findings in themselves.
      expect(row.sessionId).not.toBe(workerSessionId);
      expect(row.sessionId).not.toBeNull();
    });

    // Task Master trial 220921 / PR #743's incident — a "finished" review
    // session with no findings file yet must NOT be ingested as
    // inconclusive the instant that's observed: the review prompt now asks
    // the agent to run the repo's whole verification gate before writing
    // anything, so a few minutes of silence is normal. Only once the
    // review SESSION (not the current turn) has been alive past
    // REVIEW_FINDINGS_GRACE_MS is a still-missing file treated as
    // genuinely absent — see that constant's own doc comment.
    it("does NOT ingest a 'finished' review with no findings file yet — still within the grace window", async () => {
      const { app, taskId, workerSessionId } = await reviewing();
      // Deliberately no writeFindings call the review session was just
      // created by claimIntoReviewing above — well within the grace window.

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
      expect(row.reviewFindings).toBeNull();
      expect(row.reviewFindingsIngestedSessionId).toBeNull();
      expect(row.sessionId).toBe(workerSessionId);
    });

    // The regression guard this whole PR exists for: task 220921 / PR
    // #743's real incident — a review agent's genuine `verdict: "clean"`
    // file landed 21 seconds after a tick had already observed "finished"
    // with no file yet. Before this PR, that first tick would have latched
    // `reviewFindingsIngestedSessionId` immediately and permanently,
    // making the real file (written on tick 2 here) unreadable forever.
    it("ingests the REAL findings file on a later tick, after an earlier tick observed 'finished' with no file yet", async () => {
      const { app, taskId, workerSessionId, reviewSessionId } = await reviewing();

      // Tick 1 — "finished", no file yet, still within the grace window:
      // must NOT latch anything (pinned by the test just above too).
      await reconcileTasks(app);
      const afterTick1 = await getTask(app, taskId);
      expect(afterTick1.reviewFindings).toBeNull();
      expect(afterTick1.reviewFindingsIngestedSessionId).toBeNull();

      // The real review finishes its work and writes its verdict — this is
      // the "21 seconds later" moment from the actual incident.
      writeFindings(app, taskId, 0, JSON.stringify({ verdict: "clean", summary: "All good." }));

      // Tick 2 — the SAME review session, now with a real file on disk.
      await reconcileTasks(app);
      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewFindings).toContain("All good.");
      expect(row.reviewFindings).not.toContain("inconclusive");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      expect(row.sessionId).toBe(workerSessionId);
    });

    // D1 — a live dry run (2026-08-27) confirmed this exact deadlock: a
    // "clean" verdict ingests fine, but Mullion's own anchored finding from
    // an earlier round left a GitHub review thread unresolved nothing
    // in the codebase ever resolved it — `attemptMerge` then read
    // `mergeable_state: "blocked"` forever, even with green CI. This is the
    // fix's corroboration bound: a "clean" verdict resolves Mullion's own
    // remaining unresolved threads, but never a human's.
    describe("resolves Mullion's own review threads on a clean verdict (D1)", () => {
      beforeEach(() => {
        mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
        mockResolveGitHubToken.mockResolvedValue("tok");
      });

      afterEach(() => {
        restorePassThroughMocks();
      });

      // A clean verdict on PR #9, whose review threads are `threads`.
      async function cleanVerdictWithThreads(threads: ReturnType<typeof reviewThread>[]) {
        const { app, taskId } = await reviewing();
        await setTask(app, taskId, { prNumber: 9 });
        writeFindings(app, taskId, 0, JSON.stringify({ verdict: "clean", summary: "All good." }));
        mockFetchPullRequestReviewThreads.mockResolvedValue({
          viewerLogin: "mullion-bot[bot]",
          threads,
          truncated: false,
        });
        mockResolveMullionReviewLogins.mockResolvedValue(
          new Set(["mullion-bot[bot]", "mullion-reviewer[bot]"]),
        );

        await reconcileTasks(app);
        return { app, taskId };
      }

      it("resolves a thread authored by Mullion's own reviewer identity, never a human's", async () => {
        const { app, taskId } = await cleanVerdictWithThreads([
          reviewThread("thread-own", ["mullion-reviewer[bot]", 1, "Fix this."]),
          reviewThread("thread-human", ["octocat", 2, "Also fix this."]),
        ]);

        expect(mockResolveReviewThread).toHaveBeenCalledExactlyOnceWith("tok", "thread-own");
        expect(mockResolveReviewThread).not.toHaveBeenCalledWith("tok", "thread-human");
        const row = await getTask(app, taskId);
        expect(row.lastReviewVerdict).toBe("approved");
      });

      it("does not attempt to resolve anything on a changes-requested verdict", async () => {
        const { app, taskId } = await reviewing();
        await setTask(app, taskId, { prNumber: 9, agentCommand: "codex" });
        writeFindings(
          app,
          taskId,
          0,
          JSON.stringify({
            verdict: "changes-requested",
            summary: "Needs work.",
            findings: [{ path: "src/foo.ts", line: 1, severity: "blocker", body: "Fix this." }],
          }),
        );

        await reconcileTasks(app);

        expect(mockFetchPullRequestReviewThreads).not.toHaveBeenCalled();
        expect(mockResolveReviewThread).not.toHaveBeenCalled();
      });

      it("does not attempt to resolve anything on an inconclusive verdict (a crashed reviewer confirms nothing)", async () => {
        const { app, taskId, reviewSessionId } = await reviewing();
        await setTask(app, taskId, { prNumber: 9 });
        // No writeFindings call at all — the grace window elapsing with no
        // file is what produces "inconclusive" (see the dedicated test
        // above this describe block).
        await ageReviewSession(app, reviewSessionId);

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        expect(row.lastReviewVerdict).toBe("inconclusive");
        expect(mockFetchPullRequestReviewThreads).not.toHaveBeenCalled();
        expect(mockResolveReviewThread).not.toHaveBeenCalled();
      });

      // Independent review, round 3 — ownership must be judged across
      // EVERY comment in a thread, not just the first. A thread that
      // started as Mullion's own finding but later got a human reply
      // pushing back inside it must stay unresolved: auto-resolving on
      // comments[0] alone would dismiss that human objection right along
      // with the original finding.
      it("does not resolve a thread Mullion started if a human later replied inside it", async () => {
        await cleanVerdictWithThreads([
          reviewThread(
            "thread-contested",
            ["mullion-reviewer[bot]", 1, "Fix this."],
            ["octocat", 1, "Disagree, this is intentional.", "2026-08-20T10:05:00Z"],
          ),
        ]);

        expect(mockResolveReviewThread).not.toHaveBeenCalled();
      });
    });

    it("records an inconclusive entry once the grace window elapses with still no findings file", async () => {
      const { app, taskId, workerSessionId, reviewSessionId } = await reviewing();
      // Deliberately no writeFindings call — the prompt now tells the agent
      // to ALWAYS write the file, so a missing one can no longer be read as
      // a confident "clean" review; it's reported as inconclusive instead,
      // once the review session has been alive long enough that the file
      // genuinely isn't coming.
      await ageReviewSession(app, reviewSessionId);

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
      expect(row.reviewFindings).toContain("inconclusive");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      expect(row.sessionId).toBe(workerSessionId);
    });

    // Hermes review, PR #754 — grace-elapsed alone must not be enough for a
    // session that's demonstrably still doing something. A genuinely slow
    // verification-gate run (severity "busy": working/compacting/subagent/
    // background) past 30 minutes is not a hung session; ingesting it as
    // inconclusive would permanently latch reviewFindingsIngestedSessionId
    // out from under a real verdict that's still coming — new-vs-main
    // behavior main never had (main never ingested a still-active session
    // at all) the exact dead end this PR exists to fix, just
    // relocated to the 30-minute mark.
    it("does NOT ingest past the grace window while the session is still actively working", async () => {
      const { app, taskId, workerSessionId, reviewSessionId } = await reviewing();
      mockReviewSessionInfo(app, reviewSessionId, { activity: "working" });
      await ageReviewSession(app, reviewSessionId);

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewFindings).toBeNull();
      expect(row.reviewFindingsIngestedSessionId).toBeNull();
      expect(row.sessionId).toBe(workerSessionId);
    });

    // The genuinely-stuck counterpart to the "still working" test above —
    // a session that's gone quiet (never latched "finished," not
    // "working"/"busy" either) past the grace window IS treated as
    // "nothing more is coming," but with wording that doesn't falsely
    // claim it "finished" (Hermes review, PR #754's other finding).
    it("ingests past the grace window with a third, non-'finished' wording when the session has gone quiet without ever finishing", async () => {
      const { app, taskId, reviewSessionId } = await reviewing();
      mockReviewSessionInfo(app, reviewSessionId);
      await ageReviewSession(app, reviewSessionId);

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewFindings).toContain("produced no findings file within the expected time");
      expect(row.reviewFindings).not.toContain("finished but wrote no findings file");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
    });

    // The regression guard Change 1 exists for. Under the old "a findings
    // file means act on it" rule, always writing a file (this prompt's own
    // change) would have made a clean review indistinguishable from one
    // requesting changes — auto-returning and burning the task's one round
    // on a worker that has nothing to fix.
    it("does NOT auto-return, and stays in reviewing, when the review agent's JSON verdict is clean", async () => {
      const { app, taskId, workerSessionId, reviewSessionId } = await reviewing();
      writeFindings(
        app,
        taskId,
        0,
        JSON.stringify({
          verdict: "clean",
          summary: "Reviewed the diff and ran the test suite; no issues found.",
        }),
      );

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
      expect(row.reviewFindings).toContain("no issues found");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      expect(row.sessionId).toBe(workerSessionId);
    });

    it("auto-returns exactly once, and renders anchored findings, when the review agent's JSON verdict is changes-requested", async () => {
      const { app, taskId, workerSessionId, reviewSessionId } = await reviewing();
      writeFindings(
        app,
        taskId,
        0,
        JSON.stringify({
          verdict: "changes-requested",
          summary: "One errcheck failure.",
          findings: [
            {
              path: "cmd/branchdam/main_test.go",
              line: 669,
              body: "occupied.Close()'s error return is unchecked.",
            },
          ],
        }),
      );

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("in_progress");
      expect(row.autoReturnRounds).toBe(1);
      expect(row.reviewFindings).toContain("cmd/branchdam/main_test.go:669");
      expect(row.reviewFindings).toContain("error return is unchecked");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      expect(row.sessionId).not.toBe(workerSessionId);
    });

    // Hermes review, PR #576, finding #2 — a review agent that ends its
    // process right after its turn (instead of staying running) derives
    // "exited", not "finished". Accepting "exited" unconditionally would
    // also ingest a session a human killed, or one that crashed, as a false
    // "no findings" — only accept it when a findings file actually exists.
    describe("a review session that derives 'exited' instead of 'finished'", () => {
      it("still ingests its findings when the findings file exists", async () => {
        const { app, taskId, reviewSessionId } = await reviewing();
        writeFindings(app, taskId, 0, "Found via an agent that exited right after its turn.");
        mockReviewSessionInfo(app, reviewSessionId, { endedReason: "process-exit", exitCode: 0 });
        const [reviewSessionRow] = app.db
          .update(sessions)
          .set({ status: "exited" })
          .where(eq(sessions.id, reviewSessionId))
          .returning()
          .all();
        expect(reviewSessionRow.status).toBe("exited");

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        expect(row.reviewFindings).toContain("exited right after its turn");
        expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      });

      // Task Master trial 220921 / PR #743's fix, PR 4 of 4 — "exited" is
      // now an unconditional usable signal (see `isUsableSignal`'s own doc
      // comment in task-reconciler.ts): a session that has genuinely exited
      // can't write anything more no matter how long is waited, so there's
      // nothing to gain by NOT ingesting it. This closes a pre-existing gap
      // this test used to pin the OPPOSITE of: a killed/crashed session
      // with no findings file used to leave the task stalled in "reviewing"
      // silently forever, with no comment ever posted at all.
      it("IS ingested as inconclusive when no findings file exists for a killed/crashed session — no more silent-forever stall", async () => {
        const { app, taskId, reviewSessionId } = await reviewing();
        // Deliberately no writeFindings call.
        mockReviewSessionInfo(app, reviewSessionId, { endedReason: "signal", exitCode: null });
        setSessionStatus(app, reviewSessionId, "killed");

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        expect(row.reviewFindings).toContain("inconclusive");
        expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      });
    });

    // Hermes review, PR #576, finding #5 — reseedTaskIfSessionExited delivers
    // the findings as an argv initial prompt only; a non-seed-capable worker
    // adapter (e.g. gemini, which has no adapter at all) would auto-return
    // to a fresh session with NO instructions, burning the task's one round
    // for nothing and leaving it to ride its budget out. Findings must
    // still be recorded/commented; only the auto-return itself is skipped.
    // (OpenCode used to be this test's example too, but it gained
    // `initialPromptArgs` — see hook-adapters/opencode.ts.)
    it("records and comments findings but does not auto-return when the worker's agent can't receive a seeded prompt", async () => {
      const { app, taskId, workerSessionId, reviewSessionId } = await reviewing();
      // gemini matches no adapter at all, so no initialPromptArgs — see
      // task-agent-resolve.ts's commandSupportsSeed.
      await setTask(app, taskId, { agentCommand: "gemini" });
      writeFindings(app, taskId, 0, "This should reach the drawer and the PR, not the worker.");

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
      expect(row.reviewFindings).toContain("should reach the drawer and the PR");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      expect(row.sessionId).toBe(workerSessionId);
    });

    // Hermes review, PR #580 — accepting "exited" for ingestion (finding #2
    // of the PR #576 round) opened a narrower gap: a review agent that
    // crashes AFTER writing a partial findings file also derives "exited"
    // with a non-null file. Auto-returning on that signal would spend the
    // task's one round on a half-written review. Only a genuine "finished"
    // may drive auto-return; "exited" is ingest-and-comment only.
    it("ingests and comments an 'exited' review session's findings but does NOT spend the auto-return round on them", async () => {
      const { app, taskId, workerSessionId, reviewSessionId } = await reviewing();
      writeFindings(app, taskId, 0, "Possibly a partial review — the agent crashed right after.");
      mockReviewSessionInfo(app, reviewSessionId, { endedReason: "process-exit", exitCode: 1 });
      setSessionStatus(app, reviewSessionId, "exited");

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
      expect(row.reviewFindings).toContain("Possibly a partial review");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      expect(row.sessionId).toBe(workerSessionId);
    });

    // Coverage gap flagged in this PR's own review: every other "exited"
    // test above uses freeform text, which the tolerant fallback always
    // parses as changes-requested — none of them actually exercise a
    // genuine JSON `verdict: "clean"` on a non-"finished" session. Auto-
    // return is already gated on `derived.status === "finished"`
    // independent of the verdict, so this can't currently misfire — this
    // test pins that guarantee explicitly rather than leaving it implicit.
    it("ingests and comments a JSON 'clean' verdict from an exited review session, and does not auto-return", async () => {
      const { app, taskId, workerSessionId, reviewSessionId } = await reviewing();
      writeFindings(
        app,
        taskId,
        0,
        JSON.stringify({ verdict: "clean", summary: "Looked clean right before the crash." }),
      );
      mockReviewSessionInfo(app, reviewSessionId, { endedReason: "process-exit", exitCode: 0 });
      setSessionStatus(app, reviewSessionId, "exited");

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
      expect(row.reviewFindings).toContain("Looked clean right before the crash.");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      expect(row.sessionId).toBe(workerSessionId);
      // #3348 — `exited` is not the Hermes turn cap. `finished` is false here,
      // but the flag stays false so auto-approve keeps today's behavior for an
      // agent that ends its process at the end of the turn (#576). Auto-return
      // still refuses this signal on its own (#580).
      expect(row.lastReviewUnfinished).toBe(false);
    });

    // Hermes review, PR #580 — autoReturnRounds is spent in the same CAS that
    // flips status to in_progress, before the re-seed's own outcome is
    // known. A re-seed failure (terminate/spawn error, or a lost race —
    // see reseedTaskIfSessionExited's own doc comment) previously left the
    // task's one auto-return round permanently spent with nobody having
    // received the findings.
    //
    // Issue #973 — `status` now rolls back to "reviewing" alongside the
    // round, not just the round: task 258971 (PR #136) shows why leaving it
    // at "in_progress" (pointing at a `sessionId` this same call just failed
    // to replace) is dangerous, not just cosmetically wrong — a later,
    // unrelated session-death detection for that stale session flipped the
    // task straight to "failed" with a misleading reason.
    it("rolls back the spent auto-return round AND status when the re-seed itself fails", async () => {
      const { app, taskId, reviewSessionId } = await reviewing();
      const originalClaimedAt = (await getTask(app, taskId)).claimedAt;
      writeFindings(app, taskId, 0, "This should not cost the task its one round.");
      mockReseedTaskIfSessionExited.mockResolvedValueOnce(false);
      const warnSpy = vi.spyOn(app.log, "warn");
      const infoSpy = vi.spyOn(app.log, "info");

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
      expect(row.reviewFindings).toContain("should not cost the task its one round");
      expect(row.reviewFindingsIngestedSessionId).toBe(reviewSessionId);
      // Fresh subagent review, PR #774 — a rolled-back attempt means no
      // auto-return round actually completed, so lastAutoReturnReason must
      // roll back to whatever it was before too (null, here), not linger
      // at "review" for a round that never happened.
      expect(row.lastAutoReturnReason).toBeNull();
      // Issue #1357 — a rolled-back attempt didn't actually start a new
      // worker spell either, so claimedAt must roll back too, not stay at
      // whatever autoReturnTask's own forward CAS bumped it to.
      expect(row.claimedAt?.getTime()).toBe(originalClaimedAt?.getTime());
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, rolledBack: true }),
        expect.stringContaining("rolled back the spent auto-return round"),
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, from: "in_progress", to: "reviewing", via: "reconcile" }),
        "task transition",
      );
    });

    // Issue #973 — the CAS above (`status = "in_progress"`) is a real
    // semantic change, not just a tighter guard: this is the scenario it
    // exists for. task 258971's actual incident was a session-death
    // detection racing this exact rollback and flipping status to "failed"
    // out from under it. Simulates that race by mutating the row's status
    // out from under the rollback, inside the re-seed mock — mirroring
    // session-reconciler.ts's session-death handler landing between the
    // forward CAS and this rollback. The rollback CAS must lose (status
    // stays "failed", not resurrected to "reviewing") and must NOT spend
    // the round back onto a task nobody is tracking as "reviewing" anymore.
    it("does not resurrect a task a concurrent transition already moved off in_progress", async () => {
      const { app, taskId } = await reviewing();
      writeFindings(app, taskId, 0, "Findings that already got recorded.");
      mockReseedTaskIfSessionExited.mockImplementationOnce(async () => {
        await setTask(app, taskId, { status: "failed" });
        return false;
      });
      const warnSpy = vi.spyOn(app.log, "warn");

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("failed");
      expect(row.autoReturnRounds).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId, rolledBack: false }),
        expect.stringContaining("rolled back the spent auto-return round"),
      );
    });
  });
});
