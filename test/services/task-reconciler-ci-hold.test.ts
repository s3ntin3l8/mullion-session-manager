// What the auto-approve sweep does with a reviewing task instead of approving
// it: a red check or a new PR review comment returns it to its worker (#755,
// #757); a red check on a head the worker was already returned for is handed
// to task-ci-return-hold.ts (whose own decisions are tested in
// task-ci-return-hold.test.ts) — the reconciler's half is which Actions runs it
// hands over; a park on a cancelled check is re-armed by a human push, and a
// null workflow-run aggregate is never approved (task-ci-approval-gate.ts).
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import { PR_REVIEW_DEFAULTS } from "../helpers/pr-review-defaults.js";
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

const {
  reconcileTasks,
  resetAutoApproveBackoff,
  DEFAULT_MAX_AUTO_RETURN_ROUNDS,
  resetUnstableRunsUnreadableWarningsForTests,
} = await import("../../src/services/task-reconciler.js");
const { projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const reviewGate = await import("../../src/services/task-review-gate.js");
const repairPrompt = await import("../../src/services/task-repair-prompt.js");
const { resetCiApprovalGateLogsForTests } =
  await import("../../src/services/task-ci-approval-gate.js");
const { resetCiRerunSettleForTests } = await import("../../src/services/task-ci-return-hold.js");
const { setRepoPRsStatus, invalidatePRsCache } = await import("../../src/services/github.js");

const {
  mockPromoteTaskToPR,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockResolveMullionReviewLogins,
  mockGetPullRequestByNumber,
  mockUpdatePullRequestTitle,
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
setupReconcilerTestLifecycle("task-reconciler-ci-hold");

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

describe("reconcileTasks — auto-approve red required CI (#755)", () => {
  // Fresh-review finding on an earlier version of this PR: the required
  // set (`required_status_checks.contexts`) and `fetchRunsForHead` live in
  // two DIFFERENT GitHub API namespaces — Workflow Run names (`"CI/CD"`,
  // `"CodeQL"`) vs. per-job Check Run names (`"test-node /
  // lint-and-test"`) — verified live against this repo's own protected
  // branch. Every test below deliberately uses DISTINCT, non-matching
  // names for the two, exactly like this repo's real CI, so a regression
  // back to comparing the wrong namespace fails loudly instead of passing
  // by coincidence the way the original (buggy) version of these tests did.
  describe("red required CI returns the task to the worker (#755)", () => {
    // The Workflow Run layer — only used for the coarse "is anything red
    // at all" pre-filter (`current.status !== "failure"`), never compared
    // against check names directly. The Check Run layer is what the red-CI
    // return reads.
    /** An app with a returnable candidate whose PR reads `pr`, Actions `runs`, checks `checks`. */
    async function redCiTask(
      overrides: CandidateOverrides = {},
      { pr = {}, runs = [workflowRun("CI/CD", "failure")], checks = redRequired() } = {} as {
        pr?: Record<string, unknown>;
        runs?: unknown[];
        checks?: unknown[];
      },
    ) {
      const app = await openApp();
      const created = await returnableCandidate(app, overrides);
      mockGetPullRequestByNumber.mockResolvedValue(mockPr(pr));
      mockFetchRunsForHead.mockResolvedValue(runs);
      mockFetchCheckRunsForHead.mockResolvedValue(checks);
      return { app, ...created };
    }

    /** The required check, red. */
    function redRequired(name = "test-node / lint-and-test") {
      return [{ name, conclusion: "failure" }];
    }

    const greenRuns = () => [workflowRun("CI/CD", "success")];

    /** A task whose tick must leave it reviewing with no round spent. */
    async function expectNotReturned(row: { status: string; autoReturnRounds: number }) {
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
    }

    it("carries an approving verdict through a red-CI fix: the round is spent, the re-review is not", async () => {
      const { app, taskId } = await redCiTask({ lastReviewVerdict: "approved" });

      const row = await tick(app, taskId);
      expect(row.status).toBe("in_progress");
      expect(row.autoReturnRounds).toBe(1);
      expect(row.lastAutoReturnReason).toBe("ci");
      expect(row.approvalCarriedAt).not.toBeNull();
    });

    it("returns a carried fix to review without a new one, then approves it on green CI", async () => {
      const { app, taskId } = await redCiTask({
        lastReviewVerdict: "approved",
        lastReviewVerdictAt: new Date(),
      });
      const returned = await tick(app, taskId);
      // A file at the retired re-review request path is not read.
      const key = Math.floor(returned.lastReviewVerdictAt!.getTime() / 1000);
      fs.writeFileSync(path.join(app.pty.sessionsDir, `task-${taskId}.rereview.${key}`), "please");
      h.mockFinishedSessionIds(app, returned.sessionId as number);
      mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: "sha-fixed" }));
      mockFetchRunsForHead.mockResolvedValue([
        workflowRun("CI/CD", null, { status: "in_progress" }),
      ]);

      const back = await tick(app, taskId);
      expect(back.status).toBe("reviewing");
      expect(back.approvalCarriedAt).not.toBeNull();
      expect(back.reviewSessionId).toBe(returned.reviewSessionId);
      expect(back.autoReturnRounds).toBe(1);

      mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
      mockFetchCheckRunsForHead.mockResolvedValue([{ name: "CI", conclusion: "success" }]);
      mockPromoteTaskToPR.mockResolvedValueOnce({
        ok: true,
        prUrl: "https://github.com/o/r/pull/9",
        prNumber: 9,
      });
      resetAutoApproveBackoff(taskId);
      expect((await tick(app, taskId)).status).toBe("done");
    });

    it("does not carry a verdict that isn't an approval through a red-CI fix", async () => {
      const { app, taskId } = await redCiTask({ lastReviewVerdict: "changes-requested" });

      const row = await tick(app, taskId);
      expect(row.status).toBe("in_progress");
      expect(row.approvalCarriedAt).toBeNull();
    });

    // #1035 regression guard folded in: no self-heal is attempted (the check
    // name is not in the title-lint set), so the #755 contract fires — a bug
    // that matched title-lint names too liberally (substring instead of exact
    // match) would swallow every required-CI failure here instead.
    it("returns the task when a REQUIRED check fails", async () => {
      const { app, taskId } = await redCiTask();

      const row = await tick(app, taskId);

      expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
      expect(mockUpdatePullRequestTitle).not.toHaveBeenCalled();
      expect(row.status).toBe("in_progress");
      expect(row.autoReturnRounds).toBe(1);
      expect(row.lastAutoReturnReason).toBe("ci");
    });

    for (const [title, pr, runs, checks] of [
      [
        "returns the task for a red check that is NOT in the required set (this repo's own test-e2e) — a red check is work to fix",
        {},
        [workflowRun("CI/CD", "failure")],
        [
          { name: "test-node / lint-and-test", conclusion: "success" },
          { name: "test-e2e", conclusion: "failure" },
        ],
      ],
      [
        // Every Actions run is green, so the coarse status is not "failure":
        // only GitHub's own `unstable` says something else is not passing.
        "returns the task for a red non-Actions check seen only through an `unstable` merge state (codecov/patch)",
        { mergeableState: "unstable" },
        greenRuns(),
        [
          { name: "test-node / lint-and-test", conclusion: "success" },
          {
            name: "codecov/patch",
            conclusion: "failure",
            detail: "66.66% of diff hit (target 75.00%)",
          },
        ],
      ],
    ] as [string, Record<string, unknown>, unknown[], unknown[]][]) {
      it(title, async () => {
        const { app, taskId } = await redCiTask({}, { pr, runs, checks });

        const row = await tick(app, taskId);
        expect(row.status).toBe("in_progress");
        expect(row.autoReturnRounds).toBe(1);
        expect(row.lastAutoReturnReason).toBe("ci");
      });
    }

    const unstable = { mergeableState: "unstable" };
    const codecovRed = [{ name: "codecov/patch", conclusion: "failure" }];

    it("does not return the worker for an `unstable` red check while the Actions runs are still in progress", async () => {
      const { app, taskId } = await redCiTask(
        {},
        {
          pr: unstable,
          runs: [workflowRun("CI/CD", null, { status: "in_progress" as const })],
          checks: codecovRed,
        },
      );

      const row = await tick(app, taskId);

      // A push mid-run would cancel and restart the head's Actions runs.
      expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
      await expectNotReturned(row);
    });

    it("does not return the worker for an `unstable` red check when the Actions lookup itself failed", async () => {
      const { app, taskId } = await redCiTask({}, { pr: unstable, checks: codecovRed });
      // A failed lookup degrades to "no runs" -> status null; without
      // runsAnswered that reads as idle and would push mid-run.
      runsLookup.failed = true;
      resetUnstableRunsUnreadableWarningsForTests();
      const warnSpy = vi.spyOn(app.log, "warn");

      try {
        await reconcileTasks(app);
        // The gate stands down loudly, once: a repo whose /actions/runs
        // never answers must be diagnosable, but not warned about every tick.
        await reconcileTasks(app);
      } finally {
        runsLookup.failed = false;
      }
      const standDownWarnings = warnSpy.mock.calls.filter(
        ([ctx, msg]) =>
          (ctx as { taskId?: number }).taskId === taskId &&
          String(msg).includes("red-CI return stands down"),
      );
      expect(standDownWarnings).toHaveLength(1);

      expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
      await expectNotReturned(await getTask(app, taskId));
    });

    it("still returns the worker for an `unstable` red check when Actions has no runs at all (answered, empty)", async () => {
      const { app, taskId } = await redCiTask({}, { pr: unstable, runs: [], checks: codecovRed });

      const row = await tick(app, taskId);
      expect(row.status).toBe("in_progress");
      expect(row.lastAutoReturnReason).toBe("ci");
    });

    it("leaves the task alone when the merge state is unstable but no check run is actually red (only pending)", async () => {
      const { app, taskId } = await redCiTask(
        {},
        { pr: unstable, runs: greenRuns(), checks: [{ name: "codecov/patch", conclusion: null }] },
      );

      await expectNotReturned(await tick(app, taskId));
    });

    it("reads the check runs exactly once on the green path — the red-CI return stands down, the approval gate reads them", async () => {
      const { app } = await redCiTask(
        {},
        { runs: greenRuns(), checks: [{ name: "CI / test", conclusion: "success" }] },
      );
      // The approval gate now promotes this task; this test is about the
      // lookups, so the promotion fails harmlessly instead.
      mockPromoteTaskToPR.mockResolvedValue({ ok: false, reason: "no-worktree" });

      await reconcileTasks(app);

      // #3591 — the red-CI return stands down on a green status (it adds no
      // lookup of its own), but the auto-approve gate reads the head's check
      // runs: the workflow-run aggregate excludes a cancelled run, so only the
      // check runs say whether GitHub's merge gate will accept the head.
      expect(mockFetchCheckRunsForHead).toHaveBeenCalledTimes(1);
    });

    for (const [title, overrides] of [
      [
        "returns the task even with no review agent configured (gate 2 would otherwise never pass)",
        { reviewFindingsIngestedSessionId: null, lastReviewVerdict: null },
      ],
      [
        "returns the task even when the verdict is inconclusive (gate 3 would otherwise never pass)",
        { lastReviewVerdict: "inconclusive" },
      ],
    ] as [string, CandidateOverrides][]) {
      it(title, async () => {
        const { app, taskId } = await redCiTask(overrides);

        const row = await tick(app, taskId);
        expect(row.status).toBe("in_progress");
        expect(row.lastAutoReturnReason).toBe("ci");
      });
    }

    const capped = { autoReturnRounds: DEFAULT_MAX_AUTO_RETURN_ROUNDS };

    it("posts a cap-reached comment and stays in 'reviewing' once the round budget is spent", async () => {
      const { app, taskId } = await redCiTask(capped);

      const row = await tick(app, taskId);

      expect(mockCreatePullRequestReview).toHaveBeenCalledWith(
        "tok",
        "o",
        "r",
        9,
        expect.objectContaining({
          body: expect.stringContaining(
            `(test-node / lint-and-test), but it has already reached its automatic round cap (${DEFAULT_MAX_AUTO_RETURN_ROUNDS})`,
          ),
        }),
      );
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(DEFAULT_MAX_AUTO_RETURN_ROUNDS);
      // Issue #1038 — this trigger has no other durable write to
      // piggyback the announcement on, so it needs its own; assert it
      // actually landed.
      expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
    });

    it("neutralises #N, owner/repo#N and @user in check names on the cap-reached comment", async () => {
      const { app } = await redCiTask(capped, {
        checks: redRequired("Deploy #42 / org/repo#99 by @release-bot"),
      });

      await reconcileTasks(app);

      expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
      const body = mockCreatePullRequestReview.mock.calls[0][4].body as string;
      expect(body).not.toMatch(/#\d/);
      expect(body).not.toMatch(/@[a-zA-Z0-9_/-]/);
      expect(body).toContain("Deploy #​42 / org/repo#​99 by @​release-bot");
    });

    // Note: `ciCapCommentedRounds`'s dedup ALSO covers a LATER tick, once
    // `autoApproveRetryState`'s own ~30s-to-30min backoff has elapsed and
    // this task becomes eligible for another attempt — that direction
    // isn't meaningfully exercisable here without fake timers, which this
    // block deliberately never uses (time here is faked via backdated DB
    // timestamps, not `vi.useFakeTimers` there's no DB-backed clock
    // for an in-memory `Map`). The test below covers what CAN be tested
    // with this block's existing tooling: the dedup is keyed per-task, not
    // shared/global — a mis-keying bug (e.g. accidentally keying on the
    // round number alone) would under-post across different tasks in the
    // very same tick, which needs no elapsed time to observe.
    it("keys the cap-reached dedup per task, not globally — two different capped tasks in the same tick both get a comment", async () => {
      const { app } = await redCiTask(capped);
      await returnableCandidate(app, capped);

      await reconcileTasks(app);

      expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(2);
    });

    it("does not return the task when the project's autoApprove is off", async () => {
      const { app, taskId } = await redCiTask({ autoApprove: false });

      await expectNotReturned(await tick(app, taskId));
    });

    // #1035 — a red REQUIRED title-lint check (e.g.
    // `wagoid/commitlint-github-action`) used to fall straight into the
    // #755 red-required-CI-return path: the worker is forbidden by
    // buildTaskMasterPreamble from editing the PR itself (task-prompt.ts),
    // so returning them burns one of a small, non-renewing number of
    // auto-return rounds on a fix the worker can't actually make. The
    // self-heal here derives a Conventional Commits title via
    // resolvePrTitle (#761/#1037) and PATCHes the PR's title — same
    // helper #782's re-sync sites use — no round consumed, no worker
    // needed. Picked over `lint-pr-title` (the wagoid action's default
    // job name) deliberately: wagoid is the most-deployed action today,
    // but the choice of job name is configurable, so the matching list
    // is small + curated rather than a single name.
    it("self-heals a red REQUIRED title-lint check by re-deriving the PR title (no round consumed)", async () => {
      const { app, taskId } = await redCiTask(
        {
          // Non-conventional issue title — what the PR title currently
          // still shows, before the self-heal. `resolvePrTitle` falls
          // through this to `task.prTitle` (the conventional title the
          // worker's `taskCommitTitlePath` file ingested at the "-> reviewing"
          // transition), so the self-heal re-derives that one.
          title: "Add a thing",
          prTitle: "feat: add a thing",
        },
        { pr: { title: "Add a thing" }, checks: redRequired("lint-pr-title") },
      );

      const row = await tick(app, taskId);

      // Self-heal short-circuits BEFORE auto-return: task stays in
      // reviewing, no round consumed, no lastAutoReturnReason written,
      // and updatePullRequestTitle was called with a Conventional
      // Commits title that resolves the failing check.
      expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
      expect(mockUpdatePullRequestTitle).toHaveBeenCalledWith(
        "tok",
        "o",
        "r",
        9,
        "feat: add a thing",
      );
      await expectNotReturned(row);
      expect(row.lastAutoReturnReason).toBeNull();
    });
  });
});

describe("reconcileTasks — auto-approve new PR review comments (#757)", () => {
  // The PR reads back with one Actions run of this conclusion on its head.
  function mockPrWithCi(conclusion: "success" | "failure") {
    mockGetPullRequestByNumber.mockResolvedValue(mockPr());
    mockFetchRunsForHead.mockResolvedValue(ciRun(conclusion));
  }

  describe("new PR review comments return the task to the worker (#757)", () => {
    function thread(
      isResolved: boolean,
      author: string | null,
      body: string,
      createdAt: string,
      reviewState: string | null = null,
    ) {
      return {
        isResolved,
        comments: [
          {
            author,
            authorType: "User",
            authorAssociation: "COLLABORATOR",
            createdAt,
            path: "src/foo.ts",
            line: 42,
            body,
            reviewState,
          },
        ],
      };
    }

    const fixThis = () => thread(false, "octocat", "Fix this.", "2026-08-20T10:00:00Z");

    // A green PR whose review threads are `threads`.
    function mockThreads(...threads: ReturnType<typeof thread>[]) {
      mockPrWithCi("success");
      mockFetchPullRequestReviewThreads.mockResolvedValue({
        viewerLogin: "mullion-bot[bot]",
        threads,
        truncated: false,
      });
    }

    function twoMullionLogins() {
      mockResolveMullionReviewLogins.mockResolvedValue(
        new Set(["mullion-bot[bot]", "mullion-reviewer[bot]"]),
      );
    }

    /** A returnable candidate whose green PR carries `threads`, after one tick. */
    async function afterThreads(
      overrides: CandidateOverrides,
      ...threads: ReturnType<typeof thread>[]
    ) {
      const app = await openApp();
      const { taskId } = await returnableCandidate(app, overrides);
      mockThreads(...threads);
      return tick(app, taskId);
    }

    /** The row of a task the comments returned for an ordinary (round-spending) round. */
    function expectPrCommentRound(row: {
      autoReturnRounds: number;
      lastAutoReturnReason: unknown;
    }) {
      expect(row.autoReturnRounds).toBe(1);
      expect(row.lastAutoReturnReason).toBe("pr-comment");
    }

    /** The row of a task the comments did NOT return. */
    function expectNotReturned(row: { status: string; autoReturnRounds: number }) {
      expect(row.status).toBe("reviewing");
      expect(row.autoReturnRounds).toBe(0);
    }

    it("returns the task when a new unresolved review comment arrives", async () => {
      const row = await afterThreads({}, fixThis());

      expect(mockPromoteTaskToPR).not.toHaveBeenCalled();
      expect(row.status).toBe("in_progress");
      expectPrCommentRound(row);
      expect(row.lastPrReviewCommentAt?.toISOString()).toBe("2026-08-20T10:00:00.000Z");
    });

    describe("comments posted inside an approving review", () => {
      const approvedThread = () =>
        thread(false, "reviewer[bot]", "Consider renaming x.", "2026-08-20T10:00:00Z", "APPROVED");
      const approved = { lastReviewVerdict: "approved" };

      it("sends an untagged one back as a pr-comment round: one round spent, no approval carried", async () => {
        const row = await afterThreads(approved, approvedThread());

        expect(row.status).toBe("in_progress");
        expectPrCommentRound(row);
        expect(row.approvalCarriedAt).toBeNull();
        expect(row.lastPrReviewCommentAt?.toISOString()).toBe("2026-08-20T10:00:00.000Z");
      });

      it("is an ordinary round when Task Master's own verdict is not an approval — an external APPROVED review can't resume a changes-requested task past its cap", async () => {
        const row = await afterThreads(
          {
            lastReviewVerdict: "changes-requested",
            autoReturnRounds: DEFAULT_MAX_AUTO_RETURN_ROUNDS,
          },
          approvedThread(),
        );

        expect(row.status).toBe("reviewing");
        expect(row.autoReturnRounds).toBe(DEFAULT_MAX_AUTO_RETURN_ROUNDS);
        expect(row.approvalCarriedAt).toBeNull();
        expect(row.needsHumanReason).toBe("cap");
      });
    });

    it("does NOT return the task when the thread is resolved", async () => {
      expectNotReturned(
        await afterThreads(
          {},
          thread(true, "octocat", "Already resolved.", "2026-08-20T10:00:00Z"),
        ),
      );
    });

    it("does NOT return the task for a comment already covered by the cursor", async () => {
      // Same timestamp as the cursor — not newer than it.
      expectNotReturned(
        await afterThreads(
          { lastPrReviewCommentAt: new Date("2026-08-20T10:00:00Z") },
          thread(false, "octocat", "Already answered.", "2026-08-20T10:00:00Z"),
        ),
      );
    });

    it("filters out Mullion's own review comments (matching viewerLogin) — no round for its own output", async () => {
      expectNotReturned(
        await afterThreads(
          {},
          thread(false, "mullion-bot[bot]", "My own findings.", "2026-08-20T10:00:00Z"),
        ),
      );
    });

    // D0 — a live dry run (2026-08-27) confirmed this exact gap: a
    // gating review round's own findings post from the REVIEWER App
    // (#737/#827), a distinct login from `viewerLogin` above (which is
    // the caller's own, primary-token identity). Before this fix, the
    // filter above missed comments authored by that second identity
    // entirely — Mullion re-ingested its own still-unresolved round-1
    // finding as if a human had posted it, burning an auto-return round
    // on the same tick a clean follow-up verdict landed.
    const ownGatingFinding = () =>
      thread(false, "mullion-reviewer[bot]", "My own gating finding.", "2026-08-20T10:00:00Z");

    it("also filters out comments authored by the reviewer App's own login, not just the primary identity", async () => {
      twoMullionLogins();
      const row = await afterThreads({}, ownGatingFinding());

      expectNotReturned(row);
      expect(row.lastPrReviewCommentAt).toBeNull();
    });

    // Round 2, self-review: the test above only proves the two-identity
    // set doesn't UNDER-filter (misses the reviewer App). This proves the
    // companion direction — a two-member `mullionLogins` set must not
    // OVER-filter a genuine human comment sitting alongside a bot one on
    // the same PR, which a mis-scoped `mullionLogins.has()` check could
    // plausibly do without any test catching it.
    it("still returns the task for a genuine human comment even when the reviewer App's own comment is also present", async () => {
      twoMullionLogins();
      const row = await afterThreads(
        {},
        ownGatingFinding(),
        thread(false, "octocat", "Please also fix this.", "2026-08-20T10:05:00Z"),
      );

      expect(row.status).toBe("in_progress");
      expectPrCommentRound(row);
      expect(row.lastPrReviewCommentAt).toEqual(new Date("2026-08-20T10:05:00Z"));
    });

    for (const [title, overrides] of [
      [
        "returns the task even with no review agent configured (gate 2 would otherwise never pass)",
        { reviewFindingsIngestedSessionId: null, lastReviewVerdict: null },
      ],
      [
        "returns the task even when the verdict is inconclusive (gate 3 would otherwise never pass)",
        { lastReviewVerdict: "inconclusive" },
      ],
    ] as [string, CandidateOverrides][]) {
      it(title, async () => {
        const row = await afterThreads(overrides, fixThis());

        expect(row.status).toBe("in_progress");
        expect(row.lastAutoReturnReason).toBe("pr-comment");
      });
    }

    it("posts a cap-reached comment and stays in 'reviewing' once the round budget is spent", async () => {
      const app = await openApp();
      const { taskId } = await returnableCandidate(app, {
        autoReturnRounds: DEFAULT_MAX_AUTO_RETURN_ROUNDS,
      });
      mockThreads(fixThis());

      await reconcileTasks(app);

      expect(mockCreatePullRequestReview).toHaveBeenCalledWith(
        "tok",
        "o",
        "r",
        9,
        expect.objectContaining({
          body: expect.stringContaining(`round cap (${DEFAULT_MAX_AUTO_RETURN_ROUNDS})`),
        }),
      );
      // Issue #1038 — same reasoning as the red-CI cap test above: its
      // own CAS'd write, no other durable write to piggyback on.
      expect((await getTask(app, taskId)).autoReturnCapAnnouncedAt).not.toBeNull();

      // A second tick with the SAME (unchanged) comments must not post a
      // second cap-reached comment — deduped per round, same as #755's.
      await reconcileTasks(app);
      expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    });

    // Fresh review, PR #784 — attemptReturnPrCommentsToWorker resolves
    // its own repoRef/token independently of attemptAutoApprove's own CI
    // lookup specifically so a REST-side failure (this repo's own
    // getPullRequestByNumber, a different rate-limit bucket than
    // GraphQL) doesn't also block PR-comment ingestion. Only a test that
    // combines BOTH a thrown CI lookup AND a pending new comment can
    // catch a regression back to the early `return` this fix removed.
    it("still returns the task for a new PR comment even when the CI lookup itself throws", async () => {
      const app = await openApp();
      const { taskId } = await returnableCandidate(app);
      mockThreads(fixThis());
      mockGetPullRequestByNumber.mockRejectedValue(new Error("network blip"));

      const row = await tick(app, taskId);
      expect(row.status).toBe("in_progress");
      expect(row.lastAutoReturnReason).toBe("pr-comment");
    });

    // Fresh review, PR #784 — resolveGitHubToken must be called with the
    // SAME scope postReviewFindingsComment itself uses ("write", not
    // "read"): an installation predating the "read" scope's permissions
    // 422s a read-scoped mint specifically and falls back to the shared
    // PAT, while a write-scoped mint for that SAME installation still
    // succeeds against the App — so a read-scoped call here could
    // resolve `viewerLogin` to a genuinely different identity than the
    // one that actually posts Mullion's own review comments, silently
    // breaking the self-comment filter below. Pinned directly rather
    // than only via the filtering tests above, which can't distinguish
    // "the right scope was requested" from "the mock happened to return
    // a consistent viewerLogin regardless of scope."
    it("resolves the GitHub token with 'write' scope, matching postReviewFindingsComment's own", async () => {
      await afterThreads({}, fixThis());

      expect(mockResolveGitHubToken).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        "write",
      );
    });

    it("filters a self-authored comment out of a result that also has a genuine human one, and still returns the task for the human comment", async () => {
      // The self-authored comment is the NEWER of the two, deliberately
      // — if the self-filter were broken (comparing the wrong field, or
      // applied after the newest-timestamp computation instead of
      // before it), the cursor would land on 11:00, not 10:00 this
      // assertion would actually catch it. Making the human comment the
      // newer one (as an earlier version of this test did) can't tell
      // "the filter worked" apart from "Math.max just picked the newer
      // of the two either way."
      const row = await afterThreads(
        {},
        thread(false, "mullion-bot[bot]", "My own findings.", "2026-08-20T11:00:00Z"),
        thread(false, "octocat", "A genuine human comment.", "2026-08-20T10:00:00Z"),
      );

      expect(row.status).toBe("in_progress");
      expect(row.lastAutoReturnReason).toBe("pr-comment");
      // The cursor reflects only the genuine (non-self) comment's
      // timestamp — proves the self comment was excluded before the
      // newest-timestamp computation, not just before the round-trigger
      // decision.
      expect(row.lastPrReviewCommentAt?.toISOString()).toBe("2026-08-20T10:00:00.000Z");
    });

    it("advances the cursor to the NEWEST comment across multiple unresolved threads, not the first", async () => {
      const row = await afterThreads(
        {},
        thread(false, "octocat", "Older comment.", "2026-08-20T08:00:00Z"),
        thread(false, "octocat", "Newest comment.", "2026-08-20T12:00:00Z"),
        thread(false, "octocat", "Middle comment.", "2026-08-20T10:00:00Z"),
      );

      expect(row.status).toBe("in_progress");
      expect(row.lastPrReviewCommentAt?.toISOString()).toBe("2026-08-20T12:00:00.000Z");
    });
  });
});

describe("reconcileTasks — a cancelled required check (#3604)", () => {
  // A task parked on a cancelled required check (task-ci-return-hold.ts, tested
  // in task-ci-return-hold.test.ts) is re-armed by the reconciler's own
  // human-push sweep (task-reconciler-review-ingest.ts) when the head moves.
  beforeEach(() => {
    resetCiRerunSettleForTests();
    resetCiApprovalGateLogsForTests();
    mockRerunFailedJobs.mockReset().mockResolvedValue(true);
  });

  it("re-arms the park when a human pushes a new head", async () => {
    // `blocked`: GitHub's merge gate refuses the head (the cancelled check is required).
    const { app, taskId } = await candidate({}, { mergeableState: "blocked" }, [
      workflowRun("CodeQL", "success"),
    ]);
    // Head H: CodeQL green, CI/CD cancelled by its concurrency group.
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "Analyze (javascript)", conclusion: "success", url: actionsUrl(7000) },
      { name: "CI/CD / test", conclusion: "cancelled", url: actionsUrl(4242) },
    ]);
    // GitHub refuses the rerun, so the first tick parks the task.
    mockRerunFailedJobs.mockReset().mockResolvedValue(false);
    expect((await tick(app, taskId)).needsHumanReason).toBe("ci-cancelled");

    setRepoPRsStatus("o", "r", {
      prs: [
        {
          number: 9,
          title: "test pr",
          htmlUrl: "https://github.com/o/r/pull/9",
          author: "dev",
          ...PR_REVIEW_DEFAULTS,
          headSha: "sha-human-push",
          headBranch: "feature",
          baseBranch: "main",
          ciStatus: null,
          actionsRuns: [],
        },
      ],
      prSummary: { total: 1, pass: 0, fail: 0, pending: 0, unknown: 1 },
    });
    try {
      // The next sweep tick, past the auto-approve backoff and the rerun settle window.
      resetAutoApproveBackoff(taskId);
      resetCiRerunSettleForTests();
      const row = await tick(app, taskId);

      expect(row.status).toBe("reviewing");
      expect(row.needsHumanReason).toBeNull();
      expect(row.ciHoldNote).toBeNull();
      expect(row.autoReturnCapAnnouncedAt).toBeNull();
      expect(row.lastReviewedHeadSha).toBe("sha-human-push");
    } finally {
      invalidatePRsCache("o", "r");
    }
  });
  it("does not approve a null aggregate whose checks are all green (#3609)", async () => {
    // The only workflow run on the head, cancelled: computeCiStatus drops it,
    // so the aggregate is null. Clean and mergeable: the only thing that may
    // hold the approval is the null aggregate. A green check list must not
    // turn that into an approve.
    const { app, taskId } = await candidate({}, { mergeableState: "clean" }, [
      workflowRun("CI/CD", "cancelled", { htmlUrl: "https://x/2" }),
    ]);
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "CI/CD / test", conclusion: "success", url: actionsUrl(4242) },
    ]);
    mockPromoteTaskToPR.mockResolvedValueOnce({
      ok: true,
      prUrl: "https://github.com/o/r/pull/9",
      prNumber: 9,
    });

    const row = await tick(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBeNull();
    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });
});

describe("red CI on a head the worker was already returned for", () => {
  // A red check on a head the worker was ALREADY returned for. What
  // task-ci-return-hold.ts then decides (re-run, park, declared unfixable) is
  // tested in task-ci-return-hold.test.ts; these cases are the reconciler's
  // own half: the return that records the head, the lost-workflow return,
  // and which Actions runs it hands over for a re-run.
  // A real head is a 40-char lowercase hex SHA; the unfixable-declaration read validates that.
  const HEAD_SHA = "a".repeat(40);

  /** The Workflow Run layer: the coarse "is anything red" pre-filter, and the run id a rerun targets. */
  const runs = (conclusion: "success" | "failure", id = 4242) => [
    workflowRun("CI/CD", conclusion, { id, headSha: HEAD_SHA }),
  ];

  beforeEach(() => {
    resetCiRerunSettleForTests();
    // The worktree (/tmp) is not a repo: what the real host-git lookup answers there.
    reconcilerMocks.mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: false, status: null },
    });
    mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: HEAD_SHA, mergedAt: null }));
    mockRerunFailedJobs.mockReset().mockResolvedValue(true);
    mockFetchRunsForHead.mockResolvedValue(runs("failure"));
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test-frontend / test-merge", conclusion: "failure", url: actionsUrl(4242) },
    ]);
  });

  /** A fresh app with a returnable candidate task, `overrides` written on top. */
  async function redCandidate(overrides: Parameters<typeof setTask>[2] = {}) {
    const app = await openApp();
    const { taskId, projectId } = await returnableCandidate(app);
    if (Object.keys(overrides).length > 0) await setTask(app, taskId, overrides);
    return { app, taskId, projectId };
  }

  it("records the head it returned the worker for", async () => {
    const { app, taskId } = await redCandidate();

    const row = await tick(app, taskId);

    expect(row.status).toBe("in_progress");
    expect(row.lastAutoReturnReason).toBe("ci");
    expect(row.ciReturnHeadSha).toBe(HEAD_SHA);
    expect(row.ciRerunCount).toBe(0);
    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
  });

  describe("a failed workflow with no red check run (#3805)", () => {
    const startupFailure = {
      ...mockPr({ headSha: HEAD_SHA, mergedAt: null }),
      prState: "open",
      repoRef: { owner: "o", repo: "r" },
      status: "failure",
      runs: [
        {
          name: "Visual check",
          conclusion: "startup_failure",
          htmlUrl: "https://github.com/o/r/actions/runs/4242",
        },
      ],
      runsAnswered: true,
      checkRuns: { ok: true, runs: [] },
    } as unknown as NonNullable<Awaited<ReturnType<typeof reviewGate.fetchCurrentCiStatus>>>;

    const mockCi = () => vi.spyOn(reviewGate, "fetchCurrentCiStatus");

    beforeEach(() => {
      mockCi().mockResolvedValue(startupFailure);
    });

    it("keeps a workflow awaiting run approval in review without spending a round", async () => {
      const { app, taskId } = await redCandidate();
      mockCi().mockResolvedValueOnce({
        ...startupFailure,
        runs: [{ ...startupFailure.runs[0], conclusion: "action_required" }],
      });

      expect(await tick(app, taskId)).toMatchObject({
        status: "reviewing",
        autoReturnRounds: 0,
        ciReturnHeadSha: null,
        needsHumanReason: null,
      });
      expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
    });

    it("waits for a readable check list, returns the worker, then re-runs on the same head", async () => {
      const { app, taskId } = await redCandidate();
      mockCi().mockResolvedValueOnce({ ...startupFailure, checkRuns: undefined });
      mockFetchCheckRunsForHead.mockRejectedValueOnce(new Error("GitHub timed out"));
      const prompt = vi.spyOn(repairPrompt, "buildRepairPrompt");

      expect(await tick(app, taskId)).toMatchObject({ status: "reviewing", autoReturnRounds: 0 });

      resetAutoApproveBackoff(taskId);
      expect(await tick(app, taskId)).toMatchObject({
        status: "in_progress",
        lastAutoReturnReason: "ci",
        ciReturnHeadSha: HEAD_SHA,
      });
      expect(prompt.mock.results[0]?.value).toContain(
        "Visual check — startup_failure — https://github.com/o/r/actions/runs/4242",
      );

      await setTask(app, taskId, { status: "reviewing" });
      resetAutoApproveBackoff(taskId);
      expect(await tick(app, taskId)).toMatchObject({
        status: "reviewing",
        autoReturnRounds: 1,
        ciRerunCount: 1,
        needsHumanReason: null,
      });
      expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);
    });

    it("marks the task as needing a human when its rounds are spent", async () => {
      const { app, taskId, projectId } = await redCandidate({ autoReturnRounds: 1 });
      app.db
        .update(projects)
        .set({ maxAutoReturnRounds: 1 })
        .where(eq(projects.id, projectId))
        .run();

      expect(await tick(app, taskId)).toMatchObject({
        status: "reviewing",
        needsHumanReason: "cap",
      });
      expect(mockCreatePullRequestReview).toHaveBeenCalledWith(
        "tok",
        "o",
        "r",
        9,
        expect.objectContaining({ body: expect.stringContaining("Visual check") }),
      );
    });
  });

  it("re-runs the run that owns the red check, not a newer green run of the same workflow name", async () => {
    const { app, taskId } = await redCandidate({ ciReturnHeadSha: HEAD_SHA });
    // The workflow-run list keeps only the latest run per name, so it holds just
    // the green run (id 5000) and the red run 4242 is NOT in it. The red check
    // still points at 4242. Deriving ids from the run list would find nothing here.
    mockFetchRunsForHead.mockResolvedValue(runs("success", 5000));
    // GitHub reports the PR `unstable` (a check is red) although the aggregate of
    // the listed runs is green: that is how the gate reaches the check runs.
    mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ headSha: HEAD_SHA, mergedAt: null, mergeableState: "unstable" }),
    );

    const row = await tick(app, taskId);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);
    expect(row.autoReturnCapAnnouncedAt).toBeNull();
  });

  it("parks straight away when the red check is not an Actions run (nothing to rerun)", async () => {
    const { app, taskId } = await redCandidate({ ciReturnHeadSha: HEAD_SHA });
    mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ headSha: HEAD_SHA, mergedAt: null, mergeableState: "unstable" }),
    );
    mockFetchRunsForHead.mockResolvedValue(runs("success"));
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "codecov/patch", conclusion: "failure" }]);

    const row = await tick(app, taskId);

    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
    expect(row.needsHumanReason).toBe("ci-still-red");
  });

  it("re-runs a run once when several red checks belong to it", async () => {
    const { app } = await redCandidate({ ciReturnHeadSha: HEAD_SHA });
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test-node / shard (1)", conclusion: "failure", url: actionsUrl(4242, 1) },
      { name: "test-node / shard (2)", conclusion: "failure", url: actionsUrl(4242, 2) },
    ]);

    await reconcileTasks(app);

    expect(mockRerunFailedJobs).toHaveBeenCalledTimes(1);
    expect(mockRerunFailedJobs).toHaveBeenCalledWith("tok", "o", "r", 4242);
  });

  it("still returns the worker when the head moved since the last return (a real fix that is still red)", async () => {
    const { app, taskId } = await redCandidate({
      ciReturnHeadSha: "sha-older-head",
      autoReturnRounds: 5,
    });

    const row = await tick(app, taskId);

    expect(mockRerunFailedJobs).not.toHaveBeenCalled();
    expect(row.status).toBe("in_progress");
    expect(row.autoReturnRounds).toBe(6);
    expect(row.ciReturnHeadSha).toBe(HEAD_SHA);
    expect(row.ciRerunCount).toBe(0);
  });
});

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

  const commentBody = () => mockCreatePullRequestReview.mock.calls[0]?.[4]?.body as string;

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
      expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
      expect(commentBody()).toContain("/o/r/security/code-scanning?query=pr%3A");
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

  it("keeps the park while another check on the head is not passing", async () => {
    const { app, taskId } = await redHead([codeScanning("failure")]);
    await tick(app, taskId);
    mockFetchCheckRunsForHead.mockResolvedValue([
      codeScanning("success"),
      { ...external, conclusion: null },
    ]);
    resetAutoApproveBackoff(taskId);
    expect((await tick(app, taskId)).needsHumanReason).toBe("code-scanning-alerts");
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
