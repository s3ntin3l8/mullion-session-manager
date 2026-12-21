// reannounceInconclusiveReviewsAfterGrace (task-late-findings.ts): the grace
// re-arm of a silently-stalled inconclusive review and the human flag once its
// re-arm is spent. Driven through the reconcile tick, which only calls the sweep
// (task-reconciler.ts); the re-arm/flag decisions and writes are the sweep's own.
// Moved out of task-reconciler-review-rearm.test.ts (#3734), which keeps the
// cases the capped-push sweep, a fresh (Hermes) ingest or the Retry route decide.
import { describe, it, expect, vi } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";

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
const {
  INCONCLUSIVE_REVIEW_REARM_GRACE_MS,
  MAX_AUTOMATIC_INCONCLUSIVE_REARMS,
  inconclusiveRetryDueAt,
} = await import("../../src/services/task-late-findings.js");
const { DEFAULT_MAX_AUTO_RETURN_ROUNDS } =
  await import("../../src/services/task-auto-return-rounds.js");
const { tasks } = await import("../../src/db/schema.js");
const sessionsModule = await import("../../src/services/session-lifecycle.js");

type TaskInsert = Partial<typeof tasks.$inferInsert>;

/** A reviewing task whose ingested review stalled inconclusive over an hour ago. */
async function stalledTask(overrides: TaskInsert = {}) {
  const app = await h.openApp();
  const project = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: {
      allowDuplicate: true,
      createDir: true,
      name: `p-rearm-${Math.random()}`,
      cwd: "/tmp",
    },
  });
  const projectId = project.json().id as number;
  const newSession = async () =>
    (
      await app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId, command: "bash" },
      })
    ).json().id as number;
  const sessionId = await newSession();
  const reviewSessionId = await newSession();
  const task = app.db
    .insert(tasks)
    .values({
      projectId,
      title: "silently-stalled review, awaiting an automatic re-arm",
      status: "reviewing",
      sessionId,
      reviewSessionId,
      reviewFindingsIngestedSessionId: reviewSessionId,
      lastReviewVerdict: "inconclusive",
      lastReviewVerdictAt: new Date(Date.now() - 61 * 60_000),
      inconclusiveReviewRearmCount: 0,
      autoReturnRounds: 0,
      autoReturnCapAnnouncedAt: null,
      worktreePath: "/tmp",
      agentCommand: "claude",
      claimedAt: new Date(),
      ...overrides,
    })
    .returning()
    .get();
  const tick = async () => {
    await reconcileTasks(app);
    return h.getTask(app, task.id);
  };
  return { app, task, reviewSessionId, tick };
}

/** A stalled inconclusive task, one tick later. */
async function stalledAfterTick(overrides: TaskInsert = {}) {
  const { tick } = await stalledTask(overrides);
  return tick();
}

describe("reconcileTasks — review round cap and re-arm", () => {
  h.setupReconcilerTestLifecycle("task-late-findings-rearm");

  describe("inconclusive-review re-arm after a grace period (reannounceInconclusiveReviewsAfterGrace)", () => {
    it("re-arms a silently-stalled inconclusive review once the grace period has elapsed", async () => {
      const { app, reviewSessionId, tick } = await stalledTask();
      const killSpy = vi.spyOn(sessionsModule, "killSession").mockResolvedValue(null);

      const row = await tick();

      expect(row.reviewSessionId).toBeNull();
      expect(row.reviewFindingsIngestedSessionId).toBeNull();
      expect(row.reviewSeedDelivered).toBeNull();
      expect(row.reviewSpawnClaimedAt).toBeNull();
      expect(row.inconclusiveReviewRearmCount).toBe(1);
      expect(row.status).toBe("reviewing");
      // Not spent — this is a fresh review attempt, not a worker round.
      expect(row.autoReturnRounds).toBe(0);
      // Left as-is: the board still shows what the stalled round found (or
      // didn't) until the fresh review round ingests its own verdict.
      expect(row.lastReviewVerdict).toBe("inconclusive");
      expect(killSpy).toHaveBeenCalledWith(app, reviewSessionId);
    });

    describe("an external reviewer's run (#2369)", () => {
      // A review by an external reviewer: a run, with no review session.
      const stalledRun = {
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        reviewRunId: "run_stalled",
        reviewRunDispatchedAt: new Date(Date.now() - 2 * 60 * 60_000),
        reviewRunHeadSha: "sha-1",
        reviewRunIngestedId: "run_stalled",
      } as const;

      it("re-arms a stalled inconclusive run once the grace period has elapsed, clearing every run column", async () => {
        const { tick } = await stalledTask(stalledRun);
        const killSpy = vi.spyOn(sessionsModule, "killSession").mockResolvedValue(null);

        const row = await tick();

        expect(row.reviewRunId).toBeNull();
        expect(row.reviewRunDispatchedAt).toBeNull();
        expect(row.reviewRunHeadSha).toBeNull();
        expect(row.reviewRunIngestedId).toBeNull();
        expect(h.reconcilerMocks.mockStopHermesRun).toHaveBeenCalledWith(
          expect.anything(),
          "run_stalled",
        );
        expect(row.inconclusiveReviewRearmCount).toBe(1);
        expect(row.status).toBe("reviewing");
        expect(row.autoReturnRounds).toBe(0);
        expect(row.lastReviewVerdict).toBe("inconclusive");
        // There is no review session to kill.
        expect(killSpy).not.toHaveBeenCalled();
      });

      it("does not re-arm a run within the grace period", async () => {
        const row = await stalledAfterTick({
          ...stalledRun,
          lastReviewVerdictAt: new Date(Date.now() - 60_000),
        });
        expect(row.reviewRunId).toBe("run_stalled");
        expect(row.inconclusiveReviewRearmCount).toBe(0);
      });
    });

    // Same reasoning as the in_progress -> reviewing transition's own kill
    // failure test — a failed kill must not roll back or block the re-arm
    // write itself (already durable), just warn.
    it("still re-arms even when killing the stalled review session fails", async () => {
      const { app, task, reviewSessionId, tick } = await stalledTask();
      vi.spyOn(sessionsModule, "killSession").mockRejectedValueOnce(new Error("boom"));
      const warnSpy = vi.spyOn(app.log, "warn");

      const row = await tick();

      expect(row.reviewSessionId).toBeNull();
      expect(row.inconclusiveReviewRearmCount).toBe(1);
      // Fire-and-forget — flush microtasks before asserting the warn fired.
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: task.id, reviewSessionId }),
        "task reconcile: failed to kill the stalled review session",
      );
    });

    // Each row leaves the stalled review in place with the re-arm budget
    // unspent (`count`). A capped, announced task is
    // reannounceCappedTasksAfterHumanPush's own territory (requires an actual
    // human push, not a timer) — the two sweeps must never both touch it.
    const notRearmed: Array<[string, TaskInsert, number]> = [
      [
        "does not re-arm while still within the grace period",
        { lastReviewVerdictAt: new Date(Date.now() - 60_000) },
        0,
      ],
      [
        "does not re-arm once the automatic re-arm budget is already spent",
        { inconclusiveReviewRearmCount: 1 },
        1,
      ],
      [
        "does not re-arm a task that has already spent its auto-return round budget",
        { autoReturnRounds: DEFAULT_MAX_AUTO_RETURN_ROUNDS },
        0,
      ],
      [
        "does not re-arm a capped, announced task",
        {
          autoReturnRounds: DEFAULT_MAX_AUTO_RETURN_ROUNDS,
          autoReturnCapAnnouncedAt: new Date(Date.now() - 60_000),
        },
        0,
      ],
      [
        "does not re-arm a task whose most recent verdict isn't inconclusive",
        { lastReviewVerdict: "clean" },
        0,
      ],
    ];
    for (const [title, overrides, count] of notRearmed) {
      it(title, async () => {
        const row = await stalledAfterTick(overrides);
        expect(row.reviewSessionId).not.toBeNull();
        expect(row.inconclusiveReviewRearmCount).toBe(count);
        if (overrides.autoReturnCapAnnouncedAt) expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
      });
    }

    it("does nothing while Task Master is disabled", async () => {
      const { app, tick } = await stalledTask();
      const setEnabled = (enabled: string) =>
        app.inject({ method: "PATCH", url: "/api/settings", payload: { taskMaster: { enabled } } });
      try {
        await setEnabled("off");

        const row = await tick();

        expect(row.reviewSessionId).not.toBeNull();
        expect(row.inconclusiveReviewRearmCount).toBe(0);
      } finally {
        // "off" is a durable settings-row write the whole file shares
        // (test/setup.ts): leaving it would disable Task Master for every later test.
        await setEnabled("inherit");
      }
    });

    describe("flagging a review that is still inconclusive after its re-arm", () => {
      it("flags a spent-budget inconclusive review for a human, once", async () => {
        const { tick } = await stalledTask({ inconclusiveReviewRearmCount: 1 });
        const first = await tick();
        expect(first.needsHumanReason).toBe("review-inconclusive");
        expect(first.autoReturnCapAnnouncedAt).not.toBeNull();
        // The re-arm sweep did not act on the same row.
        expect(first.reviewSessionId).not.toBeNull();
        expect(first.inconclusiveReviewRearmCount).toBe(1);

        const second = await tick();
        expect(second.autoReturnCapAnnouncedAt?.getTime()).toBe(
          first.autoReturnCapAnnouncedAt?.getTime(),
        );
      });

      it("flags a spent-budget inconclusive run too, and needs no grace period", async () => {
        const row = await stalledAfterTick({
          inconclusiveReviewRearmCount: 1,
          lastReviewVerdictAt: new Date(),
          reviewSessionId: null,
          reviewFindingsIngestedSessionId: null,
          reviewRunId: "run_spent",
          reviewRunIngestedId: "run_spent",
        });

        expect(row.needsHumanReason).toBe("review-inconclusive");
      });

      it("does not flag while an automatic re-arm is still left", async () => {
        const row = await stalledAfterTick();
        expect(row.inconclusiveReviewRearmCount).toBe(1);
        expect(row.needsHumanReason).toBeNull();
        expect(row.autoReturnCapAnnouncedAt).toBeNull();
      });

      it.each([
        [
          "does not flag a review whose latest round is not ingested yet",
          { reviewFindingsIngestedSessionId: null },
        ],
        ["does not flag a conclusive verdict", { lastReviewVerdict: "clean" }],
      ])("%s", async (_title, overrides) => {
        const row = await stalledAfterTick({ inconclusiveReviewRearmCount: 1, ...overrides });

        expect(row.needsHumanReason).toBeNull();
      });
    });

    it("re-arms exactly when inconclusiveRetryDueAt is at or before now", async () => {
      const verdictAt = new Date(Date.now() - INCONCLUSIVE_REVIEW_REARM_GRACE_MS);
      const row = await stalledAfterTick({
        lastReviewVerdictAt: verdictAt,
        reviewSessionId: null,
        reviewFindingsIngestedSessionId: null,
        reviewRunId: "run_exact",
        reviewRunIngestedId: "run_exact",
      });
      expect(row.reviewRunId).toBeNull();
      expect(row.inconclusiveReviewRearmCount).toBe(1);
    });
  });

  describe("inconclusiveRetryDueAt", () => {
    const verdictAt = new Date("2026-12-21T01:00:00.000Z");
    const baseTask = {
      status: "reviewing",
      lastReviewVerdict: "inconclusive",
      lastReviewVerdictAt: verdictAt,
      reviewSessionId: null,
      reviewFindingsIngestedSessionId: null,
      reviewRunId: "run_1",
      reviewRunIngestedId: "run_1",
      autoReturnCapAnnouncedAt: null,
      inconclusiveReviewRearmCount: 0,
      autoReturnRounds: 0,
    };
    const project = { maxAutoReturnRounds: null };
    const enabled = { enabled: true, maxAutoReturnRounds: DEFAULT_MAX_AUTO_RETURN_ROUNDS };

    it("returns lastReviewVerdictAt + 60 min for a first inconclusive Hermes-run review", () => {
      const due = inconclusiveRetryDueAt(baseTask, project, enabled);
      expect(due?.getTime()).toBe(verdictAt.getTime() + INCONCLUSIVE_REVIEW_REARM_GRACE_MS);
    });

    it.each([
      [
        "inconclusiveReviewRearmCount is at the max",
        { inconclusiveReviewRearmCount: MAX_AUTOMATIC_INCONCLUSIVE_REARMS },
        enabled,
      ],
      ["the cap is announced", { autoReturnCapAnnouncedAt: verdictAt }, enabled],
      ["the verdict is not inconclusive", { lastReviewVerdict: "clean" }, enabled],
      ["the run is not ingested yet", { reviewRunIngestedId: null }, enabled],
      ["Task Master is disabled", {}, { ...enabled, enabled: false }],
    ])("returns null when %s", (_label, overrides, config) => {
      expect(inconclusiveRetryDueAt({ ...baseTask, ...overrides }, project, config)).toBeNull();
    });
  });
});
