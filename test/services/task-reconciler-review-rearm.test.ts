import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PR_REVIEW_DEFAULTS } from "../helpers/pr-review-defaults.js";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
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
  restorePassThroughMocks,
  getTask,
  mockFinishedSessionIds,
  writeFindings,
  openApp,
  setTask,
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
// Pass through unless a test pins the worktree tip (#3639).
const gitRefsMocks = vi.hoisted(() => ({
  resolveCommitSha: vi.fn(),
  real: {} as Record<string, (...args: never[]) => unknown>,
}));
vi.mock("../../src/services/git-refs.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  gitRefsMocks.real.resolveCommitSha = actual.resolveCommitSha as never;
  gitRefsMocks.resolveCommitSha.mockImplementation(actual.resolveCommitSha as never);
  return { ...actual, resolveCommitSha: gitRefsMocks.resolveCommitSha };
});

const { reconcileTasks, DEFAULT_MAX_AUTO_RETURN_ROUNDS } =
  await import("../../src/services/task-reconciler.js");
const { tasks, projects, sessions } = await import("../../src/db/schema.js");
const { DEFAULT_SETTINGS } = await import("../../src/services/settings.js");
const { eq } = await import("drizzle-orm");
const { setRepoPRsStatus, invalidatePRsCache } = await import("../../src/services/github.js");

const { mockResolveRepoRef, mockResolveGitHubToken, mockGetPullRequestByNumber } = reconcilerMocks;

async function newProject(app: TestApp, name: string) {
  const res = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name, cwd: "/tmp" },
  });
  return res.json().id as number;
}

async function newSession(app: TestApp, projectId: number) {
  const res = await app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: { projectId, command: "bash" },
  });
  return res.json().id as number;
}

/** The poller's cached status for PR #9, at `headSha`. */
function prStatus(headSha: string, prNumber = 9) {
  return {
    prs: [
      {
        number: prNumber,
        title: "test pr",
        htmlUrl: `https://github.com/o/r/pull/${prNumber}`,
        author: "dev",
        ...PR_REVIEW_DEFAULTS,
        headSha,
        headBranch: "feature",
        baseBranch: "main",
        ciStatus: null,
        actionsRuns: [],
      },
    ],
    prSummary: { total: 1, pass: 0, fail: 0, pending: 0, unknown: 1 },
  };
}

setupReconcilerTestLifecycle("task-reconciler-review-rearm");

/** A capped, announced task, one tick after the poller saw the PR at `headSha` (none: cold cache). */
async function cappedAfterTick(
  headSha: string | null,
  overrides: Partial<typeof tasks.$inferInsert> = {},
  stubTerminate = false,
) {
  const app = await openApp();
  const projectId = await newProject(app, `p-rearm-${Date.now()}-${Math.random()}`);
  const sessionId = await newSession(app, projectId);
  const reviewSessionId = await newSession(app, projectId);
  const [task] = app.db
    .insert(tasks)
    .values({
      projectId,
      title: "capped and announced, awaiting a human",
      status: "reviewing",
      sessionId,
      reviewSessionId,
      reviewFindingsIngestedSessionId: reviewSessionId,
      autoReturnRounds: DEFAULT_MAX_AUTO_RETURN_ROUNDS,
      autoReturnCapAnnouncedAt: new Date(Date.now() - 60_000),
      lastReviewedHeadSha: "sha-old",
      // A real parked-capped task carries this: spawnReviewAgentNow's
      // own success write never clears the claim it set before
      // spawning — only the `in_progress -> reviewing` transition and a
      // FAILED spawn do — so it's still non-null from the round that
      // produced this parked state. Seeded fresh (not stale) here so a
      // regression that drops the clear on re-arm can't hide behind
      // REVIEW_SPAWN_CLAIM_STALE_MS aging it out on its own.
      reviewSpawnClaimedAt: new Date(),
      worktreePath: "/tmp",
      agentCommand: "claude",
      prNumber: 9,
      claimedAt: new Date(),
      ...overrides,
    })
    .returning()
    .all();
  if (headSha) setRepoPRsStatus("o", "r", prStatus(headSha));
  const terminate = stubTerminate
    ? vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined)
    : undefined;
  await reconcileTasks(app);
  return { app, task, terminate, row: await getTask(app, task.id) };
}

describe("reconcileTasks — review round cap and re-arm", () => {
  // The round cap is a backstop (project override, else the install-wide
  // setting, 0 = unlimited) a loop that stops converging asks a human
  // before it ever reaches it.
  describe("round cap and stall guard", () => {
    // A worker spell stamps claimedAt after the verdict that sent it back.
    const WORKER_RETURNED_AFTER_VERDICT = {
      lastReviewVerdictAt: new Date(Date.now() - 60 * 60 * 1000),
      claimedAt: new Date(),
    };

    it("keeps the two sources of the default round cap in step", () => {
      expect(DEFAULT_SETTINGS.taskMaster.maxAutoReturnRounds).toBe(DEFAULT_MAX_AUTO_RETURN_ROUNDS);
    });

    const BLOCKER_JSON = JSON.stringify({
      verdict: "changes-requested",
      summary: "One blocker.",
      findings: [{ path: "a.ts", line: 1, severity: "critical", body: "fix this" }],
    });

    // A changes-requested round that reports a.ts:1 still open.
    const stillOpen = (summary: string) =>
      JSON.stringify({
        verdict: "changes-requested",
        summary,
        previous: [{ ref: "a.ts:1", status: "still-open", evidence: "probe fails" }],
      });

    async function seedReviewing(
      app: TestApp,
      project: { maxAutoReturnRounds?: number | null },
      task: Partial<typeof tasks.$inferInsert>,
    ) {
      const projectId = await newProject(app, `p-stall-${Math.random()}`);
      if (project.maxAutoReturnRounds !== undefined) {
        app.db
          .update(projects)
          .set({ maxAutoReturnRounds: project.maxAutoReturnRounds })
          .where(eq(projects.id, projectId))
          .run();
      }
      const worker = await newSession(app, projectId);
      const review = await newSession(app, projectId);
      const [row] = app.db
        .insert(tasks)
        .values({
          projectId,
          title: "stall guard",
          status: "reviewing",
          sessionId: worker,
          reviewSessionId: review,
          worktreePath: "/tmp",
          agentCommand: "claude",
          claimedAt: new Date(),
          ...task,
        })
        .returning()
        .all();
      mockFinishedSessionIds(app, review);
      return row;
    }

    // The install-wide cap lives in the file-wide settings row, so a test
    // that changes it must put it back or every later cap test inherits it.
    async function withInstallCap(app: TestApp, cap: number, run: () => Promise<void>) {
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { taskMaster: { maxAutoReturnRounds: cap } },
      });
      try {
        await run();
      } finally {
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { taskMaster: { maxAutoReturnRounds: 10 } },
        });
      }
    }

    it("never caps a project set to 0 (unlimited)", async () => {
      const app = await openApp();
      const task = await seedReviewing(app, { maxAutoReturnRounds: 0 }, { autoReturnRounds: 50 });
      writeFindings(app, task.id, 50, BLOCKER_JSON);

      await reconcileTasks(app);

      const row = await getTask(app, task.id);
      expect(row.status).toBe("in_progress");
      expect(row.autoReturnRounds).toBe(51);
      expect(row.autoReturnCapAnnouncedAt).toBeNull();
    });

    it("uses the install-wide cap when the project sets none, and parks at it with reason 'cap'", async () => {
      const app = await openApp();
      await withInstallCap(app, 1, async () => {
        const task = await seedReviewing(app, {}, { autoReturnRounds: 1 });
        writeFindings(app, task.id, 1, BLOCKER_JSON);

        await reconcileTasks(app);

        const row = await getTask(app, task.id);
        expect(row.status).toBe("reviewing");
        expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
        expect(row.needsHumanReason).toBe("cap");
      });
    });

    it("treats an install-wide 0 as unlimited when the project sets none", async () => {
      const app = await openApp();
      await withInstallCap(app, 0, async () => {
        const task = await seedReviewing(app, {}, { autoReturnRounds: 30 });
        writeFindings(app, task.id, 30, BLOCKER_JSON);

        await reconcileTasks(app);

        expect((await getTask(app, task.id)).status).toBe("in_progress");
      });
    });

    it("a project's own cap overrides the install-wide one", async () => {
      const app = await openApp();
      await withInstallCap(app, 0, async () => {
        const task = await seedReviewing(app, { maxAutoReturnRounds: 1 }, { autoReturnRounds: 1 });
        writeFindings(app, task.id, 1, BLOCKER_JSON);

        await reconcileTasks(app);

        const row = await getTask(app, task.id);
        expect(row.status).toBe("reviewing");
        expect(row.needsHumanReason).toBe("cap");
      });
    });

    it("parks the task with 'finding-persisted' when the same earlier finding is still open two rounds running", async () => {
      const app = await openApp();
      const task = await seedReviewing(
        app,
        {},
        {
          autoReturnRounds: 1,
          ...WORKER_RETURNED_AFTER_VERDICT,
          lastAutoReturnReason: "review",
          lastReviewVerdict: "changes-requested",
          reviewFindings:
            "## Round 2\n\n**Verdict:** changes requested — s\n\n### Earlier findings\n- **a.ts:1** — still-open: probe fails",
        },
      );
      writeFindings(app, task.id, 1, stillOpen("Still broken."));

      await reconcileTasks(app);

      const row = await getTask(app, task.id);
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(1);
      expect(row.needsHumanReason).toBe("finding-persisted");
      expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
    });

    it("does not park a repeated still-open ref when no worker ran since the last verdict (a human-push re-arm)", async () => {
      const app = await openApp();
      const task = await seedReviewing(
        app,
        {},
        {
          autoReturnRounds: 1,
          claimedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
          lastReviewVerdictAt: new Date(Date.now() - 60 * 60 * 1000),
          lastAutoReturnReason: "review",
          lastReviewVerdict: "changes-requested",
          reviewFindings:
            "## Round 2\n\n**Verdict:** changes requested — s\n\n### Earlier findings\n- **a.ts:1** — still-open: probe fails",
        },
      );
      writeFindings(app, task.id, 1, stillOpen("Still broken after the human's push."));

      await reconcileTasks(app);

      const row = await getTask(app, task.id);
      expect(row.status).toBe("in_progress");
      expect(row.needsHumanReason).toBeNull();
    });

    it("does not park a finding that was only just reported still-open for the first time", async () => {
      const app = await openApp();
      const task = await seedReviewing(
        app,
        {},
        {
          autoReturnRounds: 1,
          lastAutoReturnReason: "review",
          lastReviewVerdict: "changes-requested",
          reviewFindings: "## Round 1\n\n**Verdict:** changes requested — s",
        },
      );
      writeFindings(app, task.id, 1, stillOpen("Not fixed."));

      await reconcileTasks(app);

      const row = await getTask(app, task.id);
      expect(row.status).toBe("in_progress");
      expect(row.needsHumanReason).toBeNull();
    });

    describe("no-progress", () => {
      async function seedNoProgress(app: TestApp, liveHeadSha: string) {
        mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
        mockResolveGitHubToken.mockResolvedValue("tok");
        mockGetPullRequestByNumber.mockResolvedValue({
          number: 9,
          htmlUrl: "https://github.com/o/r/pull/9",
          nodeId: "PR_node9",
          draft: false,
          headSha: liveHeadSha,
        });
        const task = await seedReviewing(
          app,
          {},
          {
            autoReturnRounds: 1,
            prNumber: 9,
            ...WORKER_RETURNED_AFTER_VERDICT,
            lastAutoReturnReason: "review",
            lastReviewVerdict: "changes-requested",
            lastReviewedHeadSha: "sha-reviewed",
          },
        );
        writeFindings(app, task.id, 1, BLOCKER_JSON);
        return task;
      }

      async function noProgressAfterTick(liveHeadSha: string) {
        const app = await openApp();
        const task = await seedNoProgress(app, liveHeadSha);
        await reconcileTasks(app);
        return getTask(app, task.id);
      }

      it("does not record no-progress when the worktree head differs from the pull request", async () => {
        const app = await openApp();
        const task = await seedNoProgress(app, "sha-reviewed");
        await setTask(app, task.id, {
          branchName: "mullion/task-stall",
          worktreePath: "/tmp/stall-worktree",
        });
        gitRefsMocks.resolveCommitSha.mockImplementation(((_cwd: string, ref: string) =>
          Promise.resolve(ref === "refs/heads/mullion/task-stall" ? "sha-local" : null)) as never);

        await reconcileTasks(app);

        const row = await getTask(app, task.id);
        expect(row.needsHumanReason).not.toBe("no-progress");
        expect(row.status).toBe("in_progress");
        gitRefsMocks.resolveCommitSha.mockImplementation(
          gitRefsMocks.real.resolveCommitSha as never,
        );
      });

      it("parks the task when the worker came back and the PR head is the commit last reviewed", async () => {
        const row = await noProgressAfterTick("sha-reviewed");
        expect(row.status).toBe("reviewing");
        expect(row.autoReturnRounds).toBe(1);
        expect(row.needsHumanReason).toBe("no-progress");
        expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
      });

      it("returns the task as usual when the worker did push", async () => {
        const row = await noProgressAfterTick("sha-moved-on");
        expect(row.status).toBe("in_progress");
        expect(row.autoReturnRounds).toBe(2);
      });

      it("does not read the first review after a human-push re-arm as no-progress — no worker ran", async () => {
        const app = await openApp();
        const task = await seedNoProgress(app, "sha-reviewed");
        // The re-arm leaves the last verdict NEWER than the last worker spell.
        await setTask(app, task.id, {
          claimedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
          lastReviewVerdictAt: new Date(Date.now() - 60 * 60 * 1000),
        });

        await reconcileTasks(app);

        const row = await getTask(app, task.id);
        expect(row.status).toBe("in_progress");
        expect(row.needsHumanReason).toBeNull();
      });

      it("fails open when the PR head can't be read", async () => {
        const app = await openApp();
        const task = await seedNoProgress(app, "sha-reviewed");
        mockGetPullRequestByNumber.mockRejectedValue(new Error("GitHub is down"));

        await reconcileTasks(app);

        expect((await getTask(app, task.id)).status).toBe("in_progress");
      });
    });
  });

  // An APPROVED review that left only suggestions: the worker applies them
  // once, the task does NOT spend a round the worker's return skips the
  // review — the nit loop this verdict exists to end.

  // Issue #1039 — the follow-up half of #1038's fix: a capped, parked task
  // ("needs a human") genuinely never gets touched again today unless a
  // human clicks Reject in the UI. This covers reannounceCappedTasksAfter
  // HumanPush, which re-arms exactly one more review when a human instead
  // pushes a fix directly to the PR branch — without spending a round.
  describe("capped-task re-arm after a human push (reannounceCappedTasksAfterHumanPush)", () => {
    beforeEach(() => {
      mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    });

    afterEach(() => {
      restorePassThroughMocks();
      // The PR-status cache (github.ts) is a module-level singleton shared
      // across this whole test file, keyed on the same "o"/"r" pair many
      // other describe blocks use — clear it so a cache entry set by one
      // of this block's tests can't leak into an unrelated later test.
      invalidatePRsCache("o", "r");
    });

    it("re-arms a capped, announced task once the PR's head SHA has moved past what was last reviewed", async () => {
      const { task, row } = await cappedAfterTick("sha-new");
      expect(row.autoReturnCapAnnouncedAt).toBeNull();
      expect(row.reviewSessionId).toBeNull();
      expect(row.reviewSeedDelivered).toBeNull();
      // The bug this regression guards: a successful spawn never clears its
      // own claim (spawnReviewAgentNow), so it's still set from the round
      // that produced this parked state. Left non-null, processPendingReview
      // Spawns' own claim CAS would refuse to spawn the fresh review this
      // re-arm exists to earn — a silent, hard-to-notice no-op rather than
      // an outright failure.
      expect(row.reviewSpawnClaimedAt).toBeNull();
      // The re-arm write itself establishes the new baseline (not just the
      // next ingest) — otherwise a triggered review that happens to ingest
      // while the poller's cache is cold would leave this null again
      // the next sweep tick would re-arm a SECOND time with no further
      // human push. See this function's own doc comment.
      expect(row.lastReviewedHeadSha).toBe("sha-new");
      // Not spent — the human did the work, not the worker.
      expect(row.autoReturnRounds).toBe(DEFAULT_MAX_AUTO_RETURN_ROUNDS);
      expect(row.status).toBe("reviewing");
      // The stall guard's premise: no worker spell started, so claimedAt must
      // stay older than the verdict that parked the task (detectReviewStall
      // only runs when claimedAt is NEWER than lastReviewVerdictAt). A re-arm
      // that refreshed it would silently re-enable no-progress false parks.
      expect(row.claimedAt?.getTime()).toBe(task.claimedAt?.getTime());
    });

    it("clears ciHoldNote alongside needsHumanReason when re-arming a CI-parked task", async () => {
      const { row } = await cappedAfterTick("sha-new", {
        needsHumanReason: "ci-unfixable",
        ciHoldNote: "test-merge — dependency-audit fails on base",
      });
      expect(row.autoReturnCapAnnouncedAt).toBeNull();
      expect(row.needsHumanReason).toBeNull();
      expect(row.ciHoldNote).toBeNull();
    });

    it("clears an external reviewer's run too when it re-arms (#2369)", async () => {
      const { row } = await cappedAfterTick("sha-new", {
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        reviewRunId: "run_capped",
        reviewRunDispatchedAt: new Date(Date.now() - 60 * 60_000),
        reviewRunHeadSha: "sha-old",
        reviewRunIngestedId: "run_capped",
      });
      expect(row.autoReturnCapAnnouncedAt).toBeNull();
      expect(row.reviewRunId).toBeNull();
      expect(row.reviewRunDispatchedAt).toBeNull();
      expect(row.reviewRunHeadSha).toBeNull();
      expect(row.reviewRunIngestedId).toBeNull();
      expect(row.lastReviewedHeadSha).toBe("sha-new");
    });

    it("does not re-arm when the PR's head SHA matches what was last reviewed", async () => {
      const { row } = await cappedAfterTick("sha-old");
      expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
      expect(row.reviewSessionId).not.toBeNull();
      expect(row.reviewSpawnClaimedAt).not.toBeNull();
      expect(row.autoReturnRounds).toBe(DEFAULT_MAX_AUTO_RETURN_ROUNDS);
    });

    it("does not touch a capped task that hasn't been announced yet", async () => {
      const { row } = await cappedAfterTick("sha-new", { autoReturnCapAnnouncedAt: null });
      expect(row.autoReturnCapAnnouncedAt).toBeNull();
      expect(row.reviewSessionId).not.toBeNull();
      expect(row.lastReviewedHeadSha).toBe("sha-old");
    });

    // A null baseline means the poller's cache was cold at the last ingest
    // — genuinely unknown, not "unchanged". Silently backfilling it here
    // would risk recording a SHA that's already the human's fix (cache
    // warmed up AFTER the push, not before it), permanently losing the
    // exact push this feature exists to detect. Re-arming once is the
    // safer direction to be wrong in: it costs one advisory review that
    // simply re-parks if there was nothing new to find.
    it("re-arms (rather than silently backfilling) when there's no prior baseline", async () => {
      const { row } = await cappedAfterTick("sha-first-seen", { lastReviewedHeadSha: null });
      expect(row.autoReturnCapAnnouncedAt).toBeNull();
      expect(row.reviewSessionId).toBeNull();
      expect(row.reviewSpawnClaimedAt).toBeNull();
      // The baseline is established by THIS write, not left for the next
      // ingest to backfill — otherwise a cold-cache ingest after the
      // triggered review would leave it null again and re-arm a second
      // time on its own, no human push required.
      expect(row.lastReviewedHeadSha).toBe("sha-first-seen");
    });

    it("does nothing when the PR isn't in the poller's cache yet", async () => {
      // Deliberately no setRepoPRsStatus call — cold cache.
      const { row } = await cappedAfterTick(null);
      expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
      expect(row.reviewSessionId).not.toBeNull();
      expect(row.lastReviewedHeadSha).toBe("sha-old");
    });
  });

  // Task 409707 — the grace re-arm and the human flag themselves are
  // task-late-findings.ts's, tested in task-late-findings-rearm.test.ts. What
  // stays here is decided elsewhere: the capped-push sweep leaving the flag
  // alone, the Retry route and a fresh ingest clearing it.
  describe("inconclusive-review re-arm after a grace period (reannounceInconclusiveReviewsAfterGrace)", () => {
    /** A spent-budget inconclusive review (flagged on the next tick). */
    async function flaggedTask(overrides: Partial<typeof tasks.$inferInsert> = {}) {
      const app = await openApp();
      const projectId = await newProject(app, `p-inconclusive-rearm-${Math.random()}`);
      const reviewSessionId = await newSession(app, projectId);
      const [task] = app.db
        .insert(tasks)
        .values({
          projectId,
          title: "silently-stalled review, re-arm spent",
          status: "reviewing",
          sessionId: await newSession(app, projectId),
          reviewSessionId,
          reviewFindingsIngestedSessionId: reviewSessionId,
          lastReviewVerdict: "inconclusive",
          lastReviewVerdictAt: new Date(Date.now() - 61 * 60_000),
          inconclusiveReviewRearmCount: 1,
          worktreePath: "/tmp",
          agentCommand: "claude",
          claimedAt: new Date(),
          ...overrides,
        })
        .returning()
        .all();
      const tick = async () => {
        await reconcileTasks(app);
        return getTask(app, task.id);
      };
      return { app, task, tick };
    }

    describe("an external reviewer's run (#2369)", () => {
      // The verdict column still holds the previous round's "inconclusive"
      // while the fresh run is out — re-arming now would stop a healthy run.
      // The overdue run's failed poll ingests it here (task-reconciler-hermes).
      it("does not re-arm a run whose verdict has not been ingested yet", async () => {
        const { tick } = await flaggedTask({
          inconclusiveReviewRearmCount: 0,
          reviewSessionId: null,
          reviewFindingsIngestedSessionId: null,
          reviewRunId: "run_stalled",
          reviewRunDispatchedAt: new Date(Date.now() - 2 * 60 * 60_000),
          reviewRunHeadSha: "sha-1",
          reviewRunIngestedId: null,
        });
        const row = await tick();
        expect(row.reviewRunId).toBe("run_stalled");
        expect(row.inconclusiveReviewRearmCount).toBe(0);
      });
    });

    describe("flagging a review that is still inconclusive after its re-arm", () => {
      it("keeps the flag across ticks when the reviewed head baseline is unknown", async () => {
        const { tick } = await flaggedTask({ prNumber: 9, lastReviewedHeadSha: null });
        // A resolvable repo (so the capped re-announce sweep reaches this row)
        // but a cold PR cache when the flag is set: no baseline can be stamped.
        mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
        invalidatePRsCache("o", "r");

        const first = await tick();
        expect(first.needsHumanReason).toBe("review-inconclusive");
        expect(first.lastReviewedHeadSha).toBeNull();

        // The cache warms up afterwards: a head with nothing to compare to is
        // not a human push, so the sweep must leave the flag alone.
        setRepoPRsStatus("o", "r", prStatus("sha-live"));

        const row = await tick();
        expect(row.needsHumanReason).toBe("review-inconclusive");
        expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
        expect(row.reviewSessionId).not.toBeNull();
      });

      it("stamps the live head as the baseline when the PR cache is warm", async () => {
        const { tick } = await flaggedTask({ prNumber: 9, lastReviewedHeadSha: null });
        mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
        setRepoPRsStatus("o", "r", prStatus("sha-live"));

        const first = await tick();
        expect(first.needsHumanReason).toBe("review-inconclusive");
        expect(first.lastReviewedHeadSha).toBe("sha-live");

        const row = await tick();
        expect(row.needsHumanReason).toBe("review-inconclusive");
        expect(row.lastReviewedHeadSha).toBe("sha-live");
        expect(row.reviewSessionId).toBe(first.reviewSessionId);
      });

      it("is cleared by Retry review", async () => {
        const { app, task, tick } = await flaggedTask();
        expect((await tick()).needsHumanReason).toBe("review-inconclusive");

        const res = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/re-review` });

        expect(res.statusCode).toBe(200);
        const row = await getTask(app, task.id);
        expect(row.needsHumanReason).toBeNull();
        expect(row.autoReturnCapAnnouncedAt).toBeNull();
        expect(row.reviewSessionId).toBeNull();
        expect(row.inconclusiveReviewRearmCount).toBe(2);
      });

      it("is cleared when a later round ingests a conclusive verdict", async () => {
        const { app, task, tick } = await flaggedTask();
        expect((await tick()).needsHumanReason).toBe("review-inconclusive");

        // A retry spawned a new review session that has now written a verdict.
        const freshId = await newSession(app, task.projectId);
        await setTask(app, task.id, {
          reviewSessionId: freshId,
          reviewFindingsIngestedSessionId: null,
        });
        mockFinishedSessionIds(app, freshId);
        writeFindings(
          app,
          task.id,
          task.autoReturnRounds,
          JSON.stringify({ verdict: "clean", summary: "Looks good.", findings: [] }),
        );

        const row = await tick();
        expect(row.lastReviewVerdict).toBe("approved");
        expect(row.needsHumanReason).toBeNull();
        expect(row.autoReturnCapAnnouncedAt).toBeNull();
      });
    });
  });
});

// #2804 — re-arming a capped task after a human push unlinks the parked round's
// review session; that reviewer is an idle TUI that stays alive until something
// ends it, so the re-arm must end it too, but only once its own compare-and-set won.
describe("capped-task re-arm ends the parked review session (#2804)", () => {
  const sessionStatus = (app: TestApp, id: number) =>
    app.db.select().from(sessions).where(eq(sessions.id, id)).get()!.status;

  beforeEach(() => {
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
  });

  afterEach(() => invalidatePRsCache("o", "r"));

  it("ends the review session it unlinks, and leaves the worker alone", async () => {
    const { app, task, terminate, row } = await cappedAfterTick("sha-new", {}, true);
    const review = task.reviewSessionId!;
    expect(row.reviewSessionId).toBeNull();
    // killSession is fire-and-forget in the reconciler: wait for it to settle.
    await vi.waitFor(() => expect(sessionStatus(app, review)).toBe("killed"));
    expect(terminate).toHaveBeenCalledWith(String(review));
    expect(sessionStatus(app, task.sessionId!)).toBe("active");
  });

  it("leaves the review session alone while the PR head has not moved", async () => {
    const { app, task, terminate, row } = await cappedAfterTick("sha-old", {}, true);
    expect(row.reviewSessionId).toBe(task.reviewSessionId);
    expect(terminate).not.toHaveBeenCalled();
    expect(sessionStatus(app, task.reviewSessionId!)).toBe("active");
  });
});
