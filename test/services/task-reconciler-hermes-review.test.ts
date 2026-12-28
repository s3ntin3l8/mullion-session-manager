import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import { GitHubRateLimitError } from "../../src/services/github-fetch.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  restorePassThroughMocks,
  createSessionAndTask,
  getTask,
  openApp,
  setTask,
  mockSessionInfo,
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
// Pass through to the real resolvers unless a test pins the branch tip.
const gitRefsMocks = vi.hoisted(() => ({
  resolveCommitSha: vi.fn(),
  resolveTreeSha: vi.fn(),
  isAncestorOf: vi.fn(),
  real: {} as Record<string, (...args: never[]) => unknown>,
}));
vi.mock("../../src/services/git-refs.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  gitRefsMocks.real.resolveCommitSha = actual.resolveCommitSha as never;
  gitRefsMocks.real.resolveTreeSha = actual.resolveTreeSha as never;
  gitRefsMocks.real.isAncestorOf = actual.isAncestorOf as never;
  gitRefsMocks.resolveCommitSha.mockImplementation(actual.resolveCommitSha as never);
  gitRefsMocks.isAncestorOf.mockImplementation(actual.isAncestorOf as never);
  return {
    ...actual,
    resolveCommitSha: gitRefsMocks.resolveCommitSha,
    resolveTreeSha: gitRefsMocks.resolveTreeSha.mockImplementation(actual.resolveTreeSha as never),
    isAncestorOf: gitRefsMocks.isAncestorOf,
  };
});
/** Back to the real resolvers, and no push outcome pinned. */
function restoreGitRefs() {
  for (const name of ["resolveCommitSha", "resolveTreeSha", "isAncestorOf"] as const) {
    gitRefsMocks[name].mockReset().mockImplementation(gitRefsMocks.real[name] as never);
  }
  mockOpenDraftPRForTask.mockReset();
}

const { reconcileTasks, resetDraftPrRetryBackoff } =
  await import("../../src/services/task-reconciler.js");
const { tasks, projects, sessions, collectedNits } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const {
  mockHermesUsable,
  mockDispatchTaskReview,
  mockPollTaskReview,
  mockStopHermesRun,
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockFetchRunsForHead,
  mockCreatePullRequestReview,
  mockOpenDraftPRForTask,
} = reconcilerMocks;

describe("reconcileTasks — Hermes review agent (#2369)", () => {
  setupReconcilerTestLifecycle("task-reconciler-hermes-review");
  // The budget tests lower it; the harness's default is 120.
  afterEach(() => {
    process.env.MULLION_TASK_BUDGET_MINUTES = "120";
  });
  const TWO_HOURS_AGO = () => new Date(Date.now() - 2 * 60 * 60 * 1000);
  async function workerTask(
    status: "claimed" | "in_progress",
    info?: Parameters<typeof mockSessionInfo>[1],
    claimedAt?: Date,
  ) {
    const app = await openApp();
    const ids = await createSessionAndTask(app, status, claimedAt);
    if (info) mockSessionInfo(app, info);
    return { app, ...ids };
  }
  describe("re-entering reviewing with an external reviewer's run (#2369)", () => {
    const priorRun = {
      reviewRunId: "run_prior",
      reviewRunDispatchedAt: new Date(Date.now() - 60 * 60_000),
      reviewRunHeadSha: "sha-prior",
      reviewRunIngestedId: "run_prior",
    } as const;
    // A worker that has just finished, carrying the prior round's run.
    async function returningWorker(values: Partial<typeof tasks.$inferInsert> = {}) {
      const { app, taskId } = await workerTask("in_progress");
      await setTask(app, taskId, { ...priorRun, ...values });
      mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));
      return { app, taskId };
    }

    it("clears the prior round's run, marker included, so the next round dispatches a fresh one", async () => {
      const { app, taskId } = await returningWorker();

      mockStopHermesRun.mockClear();
      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewRunId).toBeNull();
      expect(mockStopHermesRun).toHaveBeenCalledWith(expect.anything(), "run_prior");
      expect(row.reviewRunDispatchedAt).toBeNull();
      expect(row.reviewRunHeadSha).toBeNull();
      expect(row.reviewRunIngestedId).toBeNull();
    });

    it("keeps the run when the task's approval is carried through the worker's return", async () => {
      const { app, taskId } = await returningWorker({
        lastReviewVerdict: "approved-with-suggestions",
        lastReviewVerdictAt: new Date(Date.now() - 30 * 60_000),
        approvalCarriedAt: new Date(Date.now() - 20 * 60_000),
      });

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("reviewing");
      // The approval still stands for the same review, so the handle stays and
      // the auto-approve gate keeps seeing the verdict it already trusted.
      expect(row.reviewRunId).toBe("run_prior");
      expect(row.reviewRunIngestedId).toBe("run_prior");
      expect(row.approvalCarriedAt).not.toBeNull();
    });
  });

  // Issue #1735 — the reconciler's half of the turn-source rule.
  //
  // The gate opens on "the worker's WORK is done", which is
  // `workFinishedAt` being latched — NOT on `lastTurnEndedAt`, which only
  // says a turn ended. A machine-woken turn with a wakeup still pending
  // ends the turn but not the work, so a session that loops internally no
  // longer advances the task to "reviewing" MID-LOOP, with the review
  // agent judging an incomplete diff in the same worktree the worker was
  // still writing.
  it.each([
    [
      "leaves in_progress alone while the session is still actively working",
      { activity: "working" },
    ],
    [
      "does not finish a task whose Stop hook fired but a background task is still outstanding",
      () => ({ lastTurnEndedAt: Date.now(), outstandingBackgroundTasks: ["bg-1"] }),
    ],
    [
      "does not advance a task whose work never finished",
      { lastTurnEndedAt: null, workFinishedAt: null },
    ],
    // The mid-loop case: the turn ended (so lastTurnEndedAt is latched and
    // the session reads as `finished`), but the work did not — the agent
    // armed another wakeup and the session is about to be woken again.
    [
      "does not advance a task whose turn ended but whose work did not",
      () => ({ lastTurnEndedAt: Date.now(), workFinishedAt: null }),
    ],
  ] as const)("%s", async (_title, info) => {
    const { app, taskId } = await workerTask("in_progress", info);

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("in_progress");
  });

  it("skips a task whose session already exited — that's #282's job, not this pass's", async () => {
    const { app, taskId } = await workerTask("claimed", { endedReason: "crashed" });
    // Flip the underlying session row itself to "exited" (independent of
    // liveness info) so dbStatus feeds "exited" into deriveSessionStatus —
    // the exact case reconcileTasks must not race #282 on.
    const [task] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    app.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, task.sessionId!)).run();

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("claimed");
  });

  // A one-minute budget, and a worker claimed two hours ago that is still working.
  async function overBudgetWorker() {
    process.env.MULLION_TASK_BUDGET_MINUTES = "1";
    const worker = await workerTask("claimed", { activity: "working" }, TWO_HOURS_AGO());
    const terminateSpy = vi.spyOn(worker.app.pty, "terminate").mockResolvedValue(undefined);
    return { ...worker, terminateSpy };
  }

  it("fails a task once its budget is exceeded and terminates its session", async () => {
    const { app, taskId, sessionId, terminateSpy } = await overBudgetWorker();

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("budget exceeded");
    expect(row.completedAt).not.toBeNull();
    expect(terminateSpy).toHaveBeenCalledWith(String(sessionId));
    // #772 — killSession, not a bare backend.terminate: the row itself
    // must flip to "killed".
    const [sessionRow] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
    expect(sessionRow.status).toBe("killed");
  });

  // Independent review, PR #480 — proves the settings override actually
  // reaches task-reconciler.ts's deadline computation (task-config.ts's
  // resolver), not just that the pure resolver function returns the right
  // number. The env var stays generous (120) so only the settings override
  // could be responsible for the force-fail here.
  it("fails a task once its budget is exceeded per settings.taskMaster.budgetMinutes, overriding a generous env default", async () => {
    const app = await openApp();
    const setBudget = (budgetMinutes: number) =>
      app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { taskMaster: { budgetMinutes } },
      });
    try {
      await setBudget(1);
      const { taskId, sessionId } = await createSessionAndTask(app, "claimed", TWO_HOURS_AGO());
      const terminateSpy = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
      mockSessionInfo(app, { activity: "working" });

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("failed");
      expect(row.failureReason).toContain("budget exceeded");
      expect(terminateSpy).toHaveBeenCalledWith(String(sessionId));
    } finally {
      await setBudget(-1);
    }
  });

  it("cleans up the worktree once budget-failed (6.8/#283), but only when one was recorded", async () => {
    const { app, taskId } = await overBudgetWorker();
    await setTask(app, taskId, { worktreePath: "/tmp/.mullion-worktrees/mullion-task-1" });

    const sessionBackendModule = await import("../../src/services/session-backend.js");
    const realResolveBackend = sessionBackendModule.resolveBackend;
    const removeWorktreeIfCleanMock = vi.fn().mockResolvedValue({ removed: true });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((appArg, hostId) => {
      const real = realResolveBackend(appArg, hostId);
      return new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === "removeWorktreeIfClean") return removeWorktreeIfCleanMock;
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(removeWorktreeIfCleanMock).toHaveBeenCalledWith(
      "/tmp/.mullion-worktrees/mullion-task-1",
      "/tmp",
    );
  });

  it("never fails a task on budget when MULLION_TASK_BUDGET_MINUTES is 0 (unlimited)", async () => {
    process.env.MULLION_TASK_BUDGET_MINUTES = "0";
    const { app, taskId } = await workerTask("claimed", {}, TWO_HOURS_AGO());

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("claimed");
  });

  it("does not advance an untracked session whose scope is gone (#2929)", async () => {
    // LocalBackend.liveStatus always sets a key for every requested id —
    // `app.pty.get(id)?.toInfo(...) ?? null` — so an untracked session
    // reads as `null`, not an omitted key. #2929 treats a local null as
    // "not adopted yet" and asks the scope: a dead one is not respawned,
    // and `defaultDeriveStatusInfo(null)` then supplies idle defaults,
    // which is what this test actually exercises. (A genuinely *omitted*
    // key is a remote-host-only possibility — reconcileTasks's own
    // `info === undefined` guard exists for that case, mirroring
    // session-reconciler.ts's `alive === undefined` rule, but isn't
    // reachable through a local-only test setup like this one.)
    const { app, taskId } = await workerTask("claimed");
    vi.spyOn(app.pty, "get").mockReturnValue(undefined);
    vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("dead");

    await reconcileTasks(app);

    expect((await getTask(app, taskId)).status).toBe("claimed");
  });

  describe("Hermes as the review agent (#2369)", () => {
    const HOUR = 60 * 60_000;

    beforeEach(() => {
      mockHermesUsable.mockReset().mockReturnValue(true);
      mockDispatchTaskReview.mockReset().mockResolvedValue({
        runId: "run_1",
        status: "queued",
        replayed: false,
        idempotencyKey: "k",
        sessionId: "s",
      });
      mockPollTaskReview.mockReset();
      mockStopHermesRun.mockReset();
      mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
      mockResolveGitHubToken.mockResolvedValue("tok");
      prAt("sha1");
    });

    afterEach(() => {
      mockHermesUsable.mockReset().mockReturnValue(false);
      restorePassThroughMocks();
    });

    // A task already in `reviewing` whose project reviews with Hermes, on a
    // fresh app unless one is given.
    async function hermesTask(overrides: Partial<typeof tasks.$inferInsert> = {}, on?: TestApp) {
      const app = on ?? (await openApp());
      const project = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "p-hermes", cwd: "/tmp" },
      });
      const projectId = project.json().id as number;
      app.db
        .update(projects)
        .set({ defaultReviewAgent: "hermes" })
        .where(eq(projects.id, projectId))
        .run();
      const [row] = app.db
        .insert(tasks)
        .values({
          projectId,
          title: "hermes reviewed",
          body: "some spec",
          status: "reviewing",
          reviewingAt: new Date(),
          prNumber: 9,
          worktreePath: "/tmp",
          agentCommand: "codex",
          ...overrides,
        })
        .returning()
        .all();
      return { app, taskId: row.id };
    }

    // A task whose run is already dispatched.
    const dispatched = (overrides: Partial<typeof tasks.$inferInsert> = {}, on?: TestApp) =>
      hermesTask(
        {
          reviewRunId: "run_1",
          reviewRunDispatchedAt: new Date(),
          reviewRunHeadSha: "sha1",
          ...overrides,
        },
        on,
      );

    const cleanReply = JSON.stringify({ verdict: "clean", summary: "All good." });
    const changesRequestedReply = JSON.stringify({
      verdict: "changes-requested",
      summary: "Needs work.",
      findings: [{ path: "src/foo.ts", line: 1, severity: "blocker", body: "Fix this." }],
    });
    const RUNNING = { status: "running", terminal: false, gone: false };
    // The run has ended with this reply.
    const replies = (reply: Record<string, unknown>) =>
      mockPollTaskReview.mockResolvedValue({ ...reply, terminal: true, gone: false });
    // The pull request now shows `headSha`, with green CI on it.
    function prAt(headSha: string) {
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://x/pull/9",
        nodeId: "n",
        draft: true,
        headSha,
      });
      mockFetchRunsForHead.mockResolvedValue([
        { name: "CI", status: "completed", conclusion: "success", htmlUrl: "https://x/1", headSha },
      ]);
    }
    const pushLands = () =>
      mockOpenDraftPRForTask.mockResolvedValue({
        ok: true,
        prUrl: "https://x/pull/9",
        prNumber: 9,
      });

    describe("dispatch", () => {
      it("starts one run for a reviewing task and records the run, not a session", async () => {
        const { app, taskId } = await hermesTask();

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        expect(row.reviewRunId).toBe("run_1");
        expect(row.reviewRunHeadSha).toBe("sha1");
        expect(row.reviewRunDispatchedAt).not.toBeNull();
        expect(row.reviewSessionId).toBeNull();
        expect(row.reviewSpawnClaimedAt).toBeNull();
        expect(mockDispatchTaskReview).toHaveBeenCalledTimes(1);
        const [, call] = mockDispatchTaskReview.mock.calls[0];
        expect(call.taskId).toBe(taskId);
        expect(call.target).toMatchObject({ owner: "o", repo: "r", prNumber: 9, headSha: "sha1" });
        expect(call.prompt).toContain("sha1");

        // The run now exists: a later tick does not dispatch another.
        mockPollTaskReview.mockResolvedValue(RUNNING);
        await reconcileTasks(app);
        expect(mockDispatchTaskReview).toHaveBeenCalledTimes(1);
      });

      describe("a branch tip the pull request does not carry yet", () => {
        // Each test uses its own tip: the hold's state is process-local and
        // task ids restart at 1 with every fresh test database.
        const BRANCH = "mullion/task-held";
        const heldTask = (overrides: Partial<typeof tasks.$inferInsert> = {}) =>
          hermesTask({ branchName: BRANCH, ...overrides });
        const pushNeedsWorkflowApproval = () =>
          mockOpenDraftPRForTask.mockResolvedValue({
            ok: false,
            reason: "workflow-approval-required",
            detail: "approve the workflow change to push it",
          });
        const pinTip = (
          tip: string | null,
          relation: "ahead" | "behind" | "diverged" | "unknown",
          tipTree: string | null = null,
        ) => {
          gitRefsMocks.resolveCommitSha.mockImplementation(((_cwd: string, ref: string) => {
            if (ref === `refs/heads/${BRANCH}`) return Promise.resolve(tip);
            return Promise.resolve(relation !== "unknown" && ref === "sha1" ? ref : null);
          }) as never);
          gitRefsMocks.resolveTreeSha.mockImplementation(((_cwd: string, sha: string) =>
            Promise.resolve(sha === "sha1" ? "tree-a" : tipTree)) as never);
          gitRefsMocks.isAncestorOf.mockImplementation(((_cwd: string, from: string) =>
            Promise.resolve(
              relation === "ahead" || (relation === "behind" && from === tip),
            )) as never);
        };

        afterEach(restoreGitRefs);

        it("holds the review and retries the push instead of reviewing the old head", async () => {
          const { app, taskId } = await heldTask();
          pinTip("tip-gated", "ahead");
          pushNeedsWorkflowApproval();

          await reconcileTasks(app);

          expect(mockDispatchTaskReview).not.toHaveBeenCalled();
          expect(mockOpenDraftPRForTask).toHaveBeenCalledTimes(1);
          const row = await getTask(app, taskId);
          expect(row.reviewRunId).toBeNull();
          expect(row.reviewSpawnClaimedAt).toBeNull();
        });

        it("keeps holding for a human's workflow approval however many pushes it is refused", async () => {
          const { app, taskId } = await heldTask();
          pinTip("tip-gated-long", "ahead");
          pushNeedsWorkflowApproval();

          for (let i = 0; i < 6; i++) {
            resetDraftPrRetryBackoff(taskId);
            await reconcileTasks(app);
          }

          expect(mockOpenDraftPRForTask.mock.calls.length).toBeGreaterThan(3);
          expect(mockDispatchTaskReview).not.toHaveBeenCalled();
        });

        it("retries a same-tree amend and dispatches once the pull request carries the tip", async () => {
          const { app, taskId } = await heldTask();
          pinTip("sha2", "diverged", "tree-a");
          pushLands();

          await reconcileTasks(app);
          expect(mockDispatchTaskReview).not.toHaveBeenCalled();

          expect(mockOpenDraftPRForTask).toHaveBeenCalledTimes(1);
          expect(mockOpenDraftPRForTask.mock.calls[0][4]).toEqual({
            expectedRemoteSha: "sha1",
            sourceSha: "sha2",
          });
          expect((await getTask(app, taskId)).needsHumanReason).toBeNull();

          // The push landed: the PR now shows the branch tip.
          prAt("sha2");
          await reconcileTasks(app);

          expect(mockDispatchTaskReview).toHaveBeenCalledTimes(1);
          expect(mockDispatchTaskReview.mock.calls[0][1].target.headSha).toBe("sha2");
        });

        it.each(["behind", "unknown"] as const)(
          "reviews the PR head when ancestry is %s",
          async (relation) => {
            const { app } = await heldTask();
            pinTip("tip-behind", relation);

            await reconcileTasks(app);

            expect(mockDispatchTaskReview).toHaveBeenCalledTimes(1);
            expect(mockDispatchTaskReview.mock.calls[0][1].target.headSha).toBe("sha1");
            expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
          },
        );

        it.each([
          { tipTree: "tree-b", needsHumanReason: null },
          { tipTree: null, needsHumanReason: null },
          { tipTree: "tree-b", needsHumanReason: "dirty-worktree" },
        ] as const)(
          "holds without pushing with tree $tipTree and existing reason $needsHumanReason",
          async ({ tipTree, needsHumanReason }) => {
            const { app, taskId } = await heldTask({ needsHumanReason });
            pinTip("tip-diverged", "diverged", tipTree);

            await reconcileTasks(app);

            expect(mockDispatchTaskReview).not.toHaveBeenCalled();
            expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
            const row = await getTask(app, taskId);
            expect(row.needsHumanReason).toBe(needsHumanReason ?? "head-diverged");
            expect(row.githubSyncError).toBeNull();

            // A human matches the local branch to the PR head.
            pinTip("sha1", "unknown");
            await reconcileTasks(app);

            expect(mockDispatchTaskReview).toHaveBeenCalledTimes(1);
            expect((await getTask(app, taskId)).needsHumanReason).toBe(needsHumanReason);
          },
        );

        it("clears the legacy divergence sync error when the heads match", async () => {
          const { app, taskId } = await heldTask({
            githubSyncError:
              "The worktree head tip does not match the pull request head sha1, and the branch is not a fast-forward of the pull request, so the push was not retried. The review is held until they match. Rebase the worktree onto the pull request head, or push that head from this checkout.",
          });
          pinTip("sha1", "unknown");

          await reconcileTasks(app);

          expect((await getTask(app, taskId)).githubSyncError).toBeNull();
          expect(mockDispatchTaskReview).toHaveBeenCalledTimes(1);
        });

        it.each(["ahead", "diverged"] as const)(
          "bounds same-tree retries and reports refused pushes for a %s tip",
          async (relation) => {
            const { app, taskId } = await heldTask();
            pinTip("tip-dirty", relation, "tree-a");
            mockOpenDraftPRForTask.mockResolvedValue({
              ok: false,
              reason: "dirty-tree",
              detail: "uncommitted changes",
            });

            for (let i = 0; i < 3; i++) {
              resetDraftPrRetryBackoff(taskId);
              await reconcileTasks(app);
            }
            resetDraftPrRetryBackoff(taskId);
            await reconcileTasks(app);

            expect(mockOpenDraftPRForTask).toHaveBeenCalledTimes(relation === "ahead" ? 4 : 3);
            const held = await getTask(app, taskId);
            expect(held.githubSyncError).toContain("could not be pushed");
            expect(held.needsHumanReason).toBe(relation === "diverged" ? "head-diverged" : null);
            expect(mockDispatchTaskReview).not.toHaveBeenCalled();

            if (relation === "diverged") {
              await reconcileTasks(app);
              expect((await getTask(app, taskId)).needsHumanReason).toBe("head-diverged");
              expect(mockOpenDraftPRForTask).toHaveBeenCalledTimes(3);
            }

            // A human pushes the tip while the automatic retry is held.
            prAt("tip-dirty");
            await reconcileTasks(app);

            expect(mockDispatchTaskReview).toHaveBeenCalledTimes(1);
            expect(mockDispatchTaskReview.mock.calls[0][1].target.headSha).toBe("tip-dirty");
            const dispatched = await getTask(app, taskId);
            expect(dispatched.githubSyncError).toBeNull();
            expect(dispatched.needsHumanReason).toBeNull();
          },
        );

        it("does not hold when the branch tip cannot be read", async () => {
          const { app } = await heldTask();
          pinTip(null, "unknown");

          await reconcileTasks(app);

          expect(mockDispatchTaskReview).toHaveBeenCalledTimes(1);
          expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
        });
      });

      describe("an approved head the existing pull request does not carry (#3385)", () => {
        const BRANCH = "mullion/task-approved-head";

        function pinAhead(tip: string): void {
          gitRefsMocks.resolveCommitSha.mockImplementation(((_cwd: string, ref: string) =>
            Promise.resolve(ref === `refs/heads/${BRANCH}` ? tip : null)) as never);
          gitRefsMocks.isAncestorOf.mockResolvedValue(true);
        }
        // Reviewed by a review session rather than a Hermes run.
        async function sessionReviewed() {
          const { app, taskId } = await hermesTask({
            branchName: BRANCH,
            reviewAgent: "codex",
            workflowApprovedSha: "a".repeat(40),
          });
          const session = await app.inject({
            method: "POST",
            url: "/api/sessions",
            payload: { projectId: (await getTask(app, taskId)).projectId, command: "bash" },
          });
          await setTask(app, taskId, { reviewSessionId: session.json().id as number });
          return app;
        }

        afterEach(restoreGitRefs);

        it("pushes a session-reviewed task whose branch is strictly ahead of the pull request", async () => {
          const app = await sessionReviewed();
          pinAhead("tip-session");
          pushLands();

          await reconcileTasks(app);

          expect(mockOpenDraftPRForTask).toHaveBeenCalledTimes(1);
          expect(mockDispatchTaskReview).not.toHaveBeenCalled();
        });

        it("does not push a session-reviewed task that is behind the pull request", async () => {
          const app = await sessionReviewed();
          // Unequal, but the tip is an ancestor of the pull request head.
          // A plain inequality would push; the force-with-lease must not.
          gitRefsMocks.resolveCommitSha.mockImplementation(((_cwd: string, ref: string) => {
            if (ref === `refs/heads/${BRANCH}`) return Promise.resolve("tip-behind");
            if (ref === "sha1") return Promise.resolve("sha1");
            return Promise.resolve(null);
          }) as never);
          gitRefsMocks.isAncestorOf.mockImplementation(((
            _cwd: string,
            ancestor: string,
            child: string,
          ) => Promise.resolve(ancestor === "tip-behind" && child === "sha1")) as never);

          await reconcileTasks(app);

          expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
        });

        it("pushes a task whose Hermes run has already ended when the branch is strictly ahead", async () => {
          const { app, taskId } = await dispatched({
            branchName: BRANCH,
            reviewRunIngestedId: "run_1",
            workflowApprovedSha: "b".repeat(40),
          });
          pinAhead("tip-hermes-ended");
          pushLands();

          await reconcileTasks(app);

          expect(mockOpenDraftPRForTask).toHaveBeenCalledTimes(1);
          expect(mockPollTaskReview).not.toHaveBeenCalled();
          expect(mockDispatchTaskReview).not.toHaveBeenCalled();
          // The run reviewed the old pull request head. The push drops that
          // handle so the next dispatch reviews the tip, and auto-approve
          // cannot spend the old verdict on it.
          expect((await getTask(app, taskId)).reviewRunId).toBeNull();
        });
      });

      it("keys a re-entry into reviewing at the same head differently, but a retry within one entry the same", async () => {
        const t0 = new Date(Date.now() - 60_000);
        const { app, taskId } = await hermesTask({ reviewingAt: t0 });
        mockDispatchTaskReview.mockRejectedValueOnce(new Error("connection refused"));

        await reconcileTasks(app); // fails, retried on the next tick
        await reconcileTasks(app);
        expect(mockDispatchTaskReview).toHaveBeenCalledTimes(2);
        const first = mockDispatchTaskReview.mock.calls[0][1];
        const retry = mockDispatchTaskReview.mock.calls[1][1];
        expect(retry.enteredAt).toBe(first.enteredAt);
        expect(first.enteredAt).toBe(Math.floor(t0.getTime() / 1000));

        // A human rejects and sends it straight back: same head, round and
        // rearms, but a fresh entry into `reviewing`.
        await setTask(app, taskId, {
          reviewRunId: null,
          reviewRunDispatchedAt: null,
          reviewRunHeadSha: null,
          reviewingAt: new Date(t0.getTime() + HOUR),
        });
        await reconcileTasks(app);
        expect(mockDispatchTaskReview).toHaveBeenCalledTimes(3);
        const again = mockDispatchTaskReview.mock.calls[2][1];
        expect(again.target.headSha).toBe(first.target.headSha);
        expect(again.round).toBe(first.round);
        expect(again.rearms).toBe(first.rearms);
        expect(again.enteredAt).not.toBe(first.enteredAt);
      });

      const setReviewDuringCi = (app: TestApp, reviewDuringCi: boolean) =>
        app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { taskMaster: { reviewDuringCi } },
        });
      const ciRunning = () =>
        mockFetchRunsForHead.mockResolvedValue([
          { name: "CI", status: "in_progress", conclusion: null, htmlUrl: "", headSha: "sha1" },
        ]);

      it("starts the run while CI is still running, telling the reviewer so (#4161)", async () => {
        const { app, taskId } = await hermesTask();
        ciRunning();

        await reconcileTasks(app);

        expect((await getTask(app, taskId)).reviewRunId).toBe("run_1");
        const [, call] = mockDispatchTaskReview.mock.calls[0];
        expect(call.prompt).toContain("CI was still running when the review started");
      });

      // Nothing is dispatched, and no run is recorded.
      it.each([
        [
          "does nothing when Hermes is not usable",
          () => {
            mockHermesUsable.mockReturnValue(false);
            return {};
          },
        ],
        ["leaves a task with no pull request alone", () => ({ prNumber: null })],
        ["holds back while an auto-rebase is in flight", () => ({ rebaseStartedAt: new Date() })],
      ] as const)("%s", async (_title, arrange) => {
        const { app, taskId } = await hermesTask(arrange());

        await reconcileTasks(app);

        expect(mockDispatchTaskReview).not.toHaveBeenCalled();
        expect((await getTask(app, taskId)).reviewRunId).toBeNull();
      });

      it("waits for CI like the session spawn does with reviewDuringCi off", async () => {
        const { app, taskId } = await hermesTask();
        ciRunning();
        try {
          await setReviewDuringCi(app, false);

          await reconcileTasks(app);

          expect(mockDispatchTaskReview).not.toHaveBeenCalled();
          expect((await getTask(app, taskId)).reviewRunId).toBeNull();
        } finally {
          await setReviewDuringCi(app, true);
        }
      });

      it("never lets the session spawn pass take a Hermes task", async () => {
        const { app, taskId } = await dispatched();
        mockPollTaskReview.mockResolvedValue(RUNNING);
        await reconcileTasks(app);
        expect((await getTask(app, taskId)).reviewSessionId).toBeNull();
      });

      it("releases the claim and retries when Hermes is unreachable", async () => {
        const { app, taskId } = await hermesTask();
        mockDispatchTaskReview.mockRejectedValueOnce(new Error("connection refused"));

        await reconcileTasks(app);

        let row = await getTask(app, taskId);
        expect(row.reviewRunId).toBeNull();
        expect(row.reviewSpawnClaimedAt).toBeNull();
        expect(row.lastReviewVerdict).toBeNull();

        await reconcileTasks(app);
        row = await getTask(app, taskId);
        expect(row.reviewRunId).toBe("run_1");
      });

      // The give-up window runs from the round's first failed attempt, so these
      // move the clock instead of back-dating `reviewingAt`.
      let nowSpy: ReturnType<typeof vi.spyOn> | undefined;
      const failedAt = (ms: number) => {
        nowSpy ??= vi.spyOn(Date, "now");
        nowSpy.mockReturnValue(ms);
      };
      afterEach(() => {
        nowSpy?.mockRestore();
        nowSpy = undefined;
      });

      it("gives up 30 minutes after the first failed attempt with an inconclusive review on a stand-in run id", async () => {
        const { app, taskId } = await hermesTask();
        mockDispatchTaskReview.mockRejectedValue(new Error("connection refused"));
        const t0 = Date.now();
        try {
          failedAt(t0);
          await reconcileTasks(app);
          expect((await getTask(app, taskId)).reviewRunId).toBeNull();

          failedAt(t0 + 29 * 60_000);
          await reconcileTasks(app);
          expect((await getTask(app, taskId)).reviewRunId).toBeNull();

          failedAt(t0 + 31 * 60_000);
          await reconcileTasks(app);
        } finally {
          nowSpy?.mockRestore();
          nowSpy = undefined;
        }

        const row = await getTask(app, taskId);
        expect(row.reviewRunId).toMatch(/^unsent:/);
        expect(row.reviewRunIngestedId).toBe(row.reviewRunId);
        expect(row.lastReviewVerdict).toBe("inconclusive");
        expect(row.reviewFindings).toContain("Hermes could not be reached");

        // The stand-in is never polled or stopped.
        await reconcileTasks(app);
        expect(mockPollTaskReview).not.toHaveBeenCalled();
        expect(mockStopHermesRun).not.toHaveBeenCalled();
      });

      it("does not give up on the first failed attempt of a re-review whose reviewingAt is hours old", async () => {
        const { app, taskId } = await hermesTask({
          reviewingAt: new Date(Date.now() - 3 * HOUR),
        });
        mockDispatchTaskReview.mockRejectedValue(new Error("connection refused"));

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        expect(row.reviewRunId).toBeNull();
        expect(row.lastReviewVerdict).toBeNull();
        expect(row.reviewSpawnClaimedAt).toBeNull();
      });

      it("holds a rate-limited dispatch past the window without an inconclusive round or a spent re-arm", async () => {
        const { app, taskId } = await hermesTask({
          reviewingAt: new Date(Date.now() - 3 * HOUR),
          inconclusiveReviewRearmCount: 0,
        });
        mockGetPullRequestByNumber.mockRejectedValue(
          new GitHubRateLimitError("GitHub rate limit is in effect", 403, 60_000),
        );
        const t0 = Date.now();
        try {
          for (const offset of [0, 31 * 60_000, 62 * 60_000]) {
            failedAt(t0 + offset);
            await reconcileTasks(app);
            const row = await getTask(app, taskId);
            expect(row.reviewRunId).toBeNull();
            expect(row.lastReviewVerdict).toBeNull();
            expect(row.inconclusiveReviewRearmCount).toBe(0);
            expect(row.reviewSpawnClaimedAt).toBeNull();
          }
          expect(mockDispatchTaskReview).not.toHaveBeenCalled();

          // The limit clears: the next tick dispatches normally.
          prAt("sha1");
          failedAt(t0 + 63 * 60_000);
          await reconcileTasks(app);
        } finally {
          nowSpy?.mockRestore();
          nowSpy = undefined;
        }
        expect((await getTask(app, taskId)).reviewRunId).toBe("run_1");
      });

      it("still gives up on an unreachable Hermes once a rate limit has cleared", async () => {
        const { app, taskId } = await hermesTask();
        const t0 = Date.now();
        try {
          mockGetPullRequestByNumber.mockRejectedValue(
            new GitHubRateLimitError("GitHub rate limit is in effect", 403, 60_000),
          );
          failedAt(t0);
          await reconcileTasks(app);

          expect((await getTask(app, taskId)).reviewRunId).toBeNull();
          prAt("sha1");
          mockDispatchTaskReview.mockRejectedValue(new Error("connection refused"));
          failedAt(t0 + 60_000);
          await reconcileTasks(app);
          expect((await getTask(app, taskId)).reviewRunId).toBeNull();

          failedAt(t0 + 60_000 + 31 * 60_000);
          await reconcileTasks(app);
        } finally {
          nowSpy?.mockRestore();
          nowSpy = undefined;
        }
        expect((await getTask(app, taskId)).reviewRunId).toMatch(/^unsent:/);
      });

      it("keeps outage time accrued before a rate-limit hold and excludes only the held interval", async () => {
        const { app, taskId } = await hermesTask();
        const t0 = Date.now();
        const min = 60_000;
        const tickAt = async (ms: number) => {
          failedAt(t0 + ms);
          await reconcileTasks(app);
          return (await getTask(app, taskId)).reviewRunId;
        };
        try {
          mockDispatchTaskReview.mockRejectedValue(new Error("connection refused"));
          expect(await tickAt(0)).toBeNull();

          // A rate-limited tick 20 min in holds the dispatch for 5 min.
          mockGetPullRequestByNumber.mockRejectedValue(
            new GitHubRateLimitError("GitHub rate limit is in effect", 403, 60_000),
          );
          expect(await tickAt(20 * min)).toBeNull();
          prAt("sha1");
          expect(await tickAt(25 * min)).toBeNull();

          // 36 min after the first failure, 31 min of it outside the hold: given up.
          expect(await tickAt(36 * min)).toMatch(/^unsent:/);
        } finally {
          nowSpy?.mockRestore();
          nowSpy = undefined;
        }
      });

      it("does not carry a failure clock into a new round of the same task", async () => {
        const { app, taskId } = await hermesTask();
        mockDispatchTaskReview.mockRejectedValue(new Error("connection refused"));
        const t0 = Date.now();
        const min = 60_000;
        try {
          failedAt(t0);
          await reconcileTasks(app);

          // The task re-enters review (a re-review after a rebase): a new round.
          await setTask(app, taskId, { reviewingAt: new Date(t0 + 5 * min) });
          failedAt(t0 + 31 * min);
          await reconcileTasks(app);
          expect((await getTask(app, taskId)).reviewRunId).toBeNull();

          failedAt(t0 + 31 * min + 31 * min);
          await reconcileTasks(app);
        } finally {
          nowSpy?.mockRestore();
          nowSpy = undefined;
        }
        expect((await getTask(app, taskId)).reviewRunId).toMatch(/^unsent:/);
      });

      it("stops the run it just started when the task left reviewing mid-dispatch", async () => {
        const { app, taskId } = await hermesTask();
        mockDispatchTaskReview.mockImplementationOnce(async () => {
          await setTask(app, taskId, { status: "done" });
          return { runId: "run_orphan", status: "queued", replayed: false };
        });

        await reconcileTasks(app);

        expect((await getTask(app, taskId)).reviewRunId).toBeNull();
        expect(mockStopHermesRun).toHaveBeenCalledWith(expect.anything(), "run_orphan");
      });
    });

    describe("polling and ingest", () => {
      it("keeps waiting while the run is in flight", async () => {
        const { app, taskId } = await dispatched();
        mockPollTaskReview.mockResolvedValue(RUNNING);

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        expect(row.reviewRunIngestedId).toBeNull();
        expect(row.lastReviewVerdict).toBeNull();
      });

      it("ingests a clean reply: verdict, marker, head and a posted review", async () => {
        const { app, taskId } = await dispatched();
        replies({ status: "completed", output: cleanReply });

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        expect(row.lastReviewVerdict).toBe("approved");
        expect(row.lastReviewUnfinished).toBe(false);
        expect(row.reviewRunIngestedId).toBe("run_1");
        expect(row.lastReviewedHeadSha).toBe("sha1");
        expect(row.reviewFindings).toContain("All good.");
        expect(mockCreatePullRequestReview).toHaveBeenCalled();

        // Ingested once: the next tick neither polls nor posts again.
        mockPollTaskReview.mockClear();
        mockCreatePullRequestReview.mockClear();
        await reconcileTasks(app);
        expect(mockPollTaskReview).not.toHaveBeenCalled();
        expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
      });

      // One tick on the ended run: the row's fields, and what its findings
      // text says (and does not say).
      it.each([
        [
          "reads the findings JSON out of a reply that wraps it in prose",
          {
            status: "completed",
            output: `Here is my review:\n\n\`\`\`json\n${cleanReply}\n\`\`\``,
          },
          { lastReviewVerdict: "approved" },
          [],
          [],
        ],
        [
          "returns the findings to the worker on changes-requested",
          { status: "completed", output: changesRequestedReply },
          { lastReviewVerdict: "changes-requested" },
          ["Fix this."],
          [],
        ],
        [
          "treats a reply that is not the findings JSON as inconclusive, never changes-requested",
          {
            status: "completed",
            output: "Looks fine to me, nice work!",
            notFindingsReason: "The Hermes reply was not the findings JSON",
          },
          { lastReviewVerdict: "inconclusive", reviewRunIngestedId: "run_1", status: "reviewing" },
          ["not the findings JSON"],
          [],
        ],
        [
          "treats a failed run as inconclusive and names the error",
          { status: "failed", error: "model overloaded" },
          { lastReviewVerdict: "inconclusive" },
          ["model overloaded"],
          [],
        ],
        [
          "ingests the findings JSON of a failed run (turn cap) as a normal verdict",
          { status: "failed", error: "max_iterations_reached", output: cleanReply },
          { lastReviewVerdict: "approved", lastReviewUnfinished: true },
          ["All good."],
          [],
        ],
        [
          "keeps the plain wording for a failed run with an empty reply",
          { status: "failed", output: "  " },
          { lastReviewVerdict: "inconclusive" },
          ["The Hermes review failed — treat"],
          ["End of the reply"],
        ],
      ] as const)("%s", async (_title, reply, fields, contains, absent) => {
        const { app, taskId } = await dispatched();
        replies(reply);

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        for (const [field, value] of Object.entries(fields)) {
          expect(row[field as keyof typeof row]).toBe(value);
        }
        for (const text of contains) expect(row.reviewFindings).toContain(text);
        for (const text of absent) expect(row.reviewFindings).not.toContain(text);
      });

      it("does not auto-approve a turn-capped approving review (#3348)", async () => {
        process.env.MULLION_TASK_MASTER_ENABLED = "true";
        try {
          const { app, taskId } = await dispatched();
          const autoApprove = async (id: number) =>
            app.db
              .update(projects)
              .set({ autoApprove: true })
              .where(eq(projects.id, (await getTask(app, id)).projectId))
              .run();
          await autoApprove(taskId);
          mockGetPullRequestByNumber.mockResolvedValue(
            h.mockPr({ htmlUrl: "https://x/pull/9", nodeId: "n", headSha: "sha1", title: "feat" }),
          );
          reconcilerMocks.mockPromoteTaskToPR.mockResolvedValue({
            ok: true,
            prUrl: "https://github.com/o/r/pull/9",
            prNumber: 9,
          });
          replies({ status: "failed", error: "max_iterations_reached", output: cleanReply });

          await reconcileTasks(app);

          const row = await getTask(app, taskId);
          expect(row.lastReviewVerdict).toBe("approved");
          expect(row.lastReviewUnfinished).toBe(true);
          expect(row.status).toBe("reviewing");
          expect(reconcilerMocks.mockPromoteTaskToPR).not.toHaveBeenCalled();

          // The same verdict from a finished run does approve, so this is the
          // unfinished flag and not a CI mock that never allows approval.
          const { taskId: finishedId } = await dispatched({ reviewRunId: "run_done" }, app);
          await autoApprove(finishedId);
          replies({ status: "completed", output: cleanReply });
          await reconcileTasks(app);
          expect((await getTask(app, finishedId)).status).toBe("done");
          expect(reconcilerMocks.mockPromoteTaskToPR).toHaveBeenCalled();
        } finally {
          delete process.env.MULLION_TASK_MASTER_ENABLED;
        }
      });

      it("notes an unfinished run on its verdict and does not auto-return it", async () => {
        process.env.MULLION_TASK_MASTER_ENABLED = "true";
        try {
          const { app, taskId } = await dispatched();
          replies({
            status: "failed",
            error: "max_iterations_reached",
            output: changesRequestedReply,
          });

          await reconcileTasks(app);

          const row = await getTask(app, taskId);
          expect(row.lastReviewVerdict).toBe("changes-requested");
          expect(row.reviewFindings).toContain("ran out of turns");
          // The note must also reach the review's own text, which is what lands
          // on the PR when a finding is anchored inline.
          const review = mockCreatePullRequestReview.mock.calls[0];
          expect(review?.[4]?.body).toContain("ran out of turns");
          expect(row.status).toBe("reviewing");
          expect(row.autoReturnRounds).toBe(0);
        } finally {
          delete process.env.MULLION_TASK_MASTER_ENABLED;
        }
      });

      it("collects nothing from an unfinished run's approval", async () => {
        const { app, taskId } = await dispatched();
        const output = JSON.stringify({
          verdict: "approved",
          summary: "Fine.",
          findings: [{ path: "src/foo.ts", line: 1, severity: "suggestion", body: "Rename it." }],
        });
        replies({ status: "failed", error: "max_iterations_reached", output });

        await reconcileTasks(app);

        expect((await getTask(app, taskId)).lastReviewVerdict).toBe("approved-with-suggestions");
        const rows = app.db.select().from(collectedNits).all();
        expect(rows.filter((n) => n.taskId === taskId)).toEqual([]);
      });

      it("keeps a capped tail of an unparseable failed reply in the inconclusive note", async () => {
        const { app, taskId } = await dispatched();
        const output = `HEAD_MARKER ${"x".repeat(5000)} TAIL_MARKER`;
        replies({ status: "failed", error: "max_iterations_reached", output });

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        expect(row.lastReviewVerdict).toBe("inconclusive");
        expect(row.reviewFindings).toContain("The Hermes review failed: max_iterations_reached");
        expect(row.reviewFindings).toContain("TAIL_MARKER");
        expect(row.reviewFindings).not.toContain("HEAD_MARKER");
        expect(row.reviewFindings!.length).toBeLessThan(3000);
      });

      it("waits for three consecutive gone answers before giving up on a run", async () => {
        const { app, taskId } = await dispatched({ reviewRunId: "run_gone" });
        mockPollTaskReview.mockResolvedValue({ status: "not_found", terminal: false, gone: true });

        await reconcileTasks(app);
        await reconcileTasks(app);
        expect((await getTask(app, taskId)).lastReviewVerdict).toBeNull();

        await reconcileTasks(app);
        const row = await getTask(app, taskId);
        expect(row.lastReviewVerdict).toBe("inconclusive");
        expect(row.reviewFindings).toContain("no longer knows");
      });

      it("a live answer resets the gone count", async () => {
        const { app, taskId } = await dispatched({ reviewRunId: "run_blip" });
        const gone = { status: "not_found", terminal: false, gone: true };
        for (const answer of [gone, gone, RUNNING, gone, gone]) {
          mockPollTaskReview.mockResolvedValueOnce(answer);
        }

        for (let i = 0; i < 5; i++) await reconcileTasks(app);

        expect((await getTask(app, taskId)).lastReviewVerdict).toBeNull();
      });

      it("stops a run that is still going after 60 minutes and records it inconclusive", async () => {
        const { app, taskId } = await dispatched({
          reviewRunDispatchedAt: new Date(Date.now() - HOUR - 60_000),
        });
        mockPollTaskReview.mockResolvedValue(RUNNING);

        await reconcileTasks(app);

        const row = await getTask(app, taskId);
        expect(row.lastReviewVerdict).toBe("inconclusive");
        expect(row.reviewFindings).toContain("60 minutes");
        expect(mockStopHermesRun).toHaveBeenCalledWith(expect.anything(), "run_1");
      });

      it("keeps waiting when Hermes cannot be read, until the 60-minute cap", async () => {
        const { app, taskId: fresh } = await dispatched();
        mockPollTaskReview.mockRejectedValue(new Error("connection refused"));

        await reconcileTasks(app);
        expect((await getTask(app, fresh)).lastReviewVerdict).toBeNull();

        const { taskId: stale } = await dispatched(
          { reviewRunId: "run_old", reviewRunDispatchedAt: new Date(Date.now() - HOUR - 60_000) },
          app,
        );
        await reconcileTasks(app);
        expect((await getTask(app, stale)).lastReviewVerdict).toBe("inconclusive");
      });

      it("records one outcome per run when two passes ingest it at once", async () => {
        const { app, taskId } = await dispatched();
        replies({ status: "completed", output: cleanReply });
        mockCreatePullRequestReview.mockClear();

        await Promise.all([reconcileTasks(app), reconcileTasks(app)]);

        const row = await getTask(app, taskId);
        expect(row.lastReviewVerdict).toBe("approved");
        expect(row.reviewFindings?.match(/## Round/g)).toHaveLength(1);
        expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
      });

      it("resumes a run found in the database after a restart", async () => {
        const { app, taskId } = await dispatched({ reviewRunId: "run_survivor" });
        replies({ status: "completed", output: cleanReply });

        await reconcileTasks(app);

        expect(mockPollTaskReview).toHaveBeenCalledWith(expect.anything(), "run_survivor");
        expect((await getTask(app, taskId)).lastReviewVerdict).toBe("approved");
      });

      it("still finishes a run when Hermes has since been switched off", async () => {
        mockHermesUsable.mockReturnValue(false);
        const { app, taskId } = await dispatched();
        replies({ status: "completed", output: cleanReply });

        await reconcileTasks(app);

        expect((await getTask(app, taskId)).lastReviewVerdict).toBe("approved");
      });
    });
  });
});
