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
  fakeInfo,
  getTask,
  createSessionAndTaskWithBase,
  gitStatus,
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
const { reviewingGateCompareSha, roundStartCompareSha } =
  await import("../../src/services/task-in-progress-grace.js");
const { tasks, sessionEvents } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const { mockResolveHostGitStatus, mockCommitHostWipChanges } = reconcilerMocks;

// Previous round's commit. Past the harness base (`0000000…`) and equal to
// the reviewed head, so a baseSha comparison would call it progress.
const REVIEWED = "reviewed111122223333444455556666777788889";
const REVIEWED_SHORT = "reviewed";
const NEW_COMMIT = "bbbbbbb";

describe("reconcileTasks — a rate-limited round must not advance (#3807)", () => {
  setupReconcilerTestLifecycle("task-in-progress-grace");

  async function fixup(reason: "review" | "ci", opts?: { claimedAt?: Date; rateLimitAt?: Date }) {
    const app = await buildApp();
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { rateLimitGraceMinutes: 5 } },
    });
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    const claimedAt = opts?.claimedAt ?? new Date(Date.now() - 60_000);
    const { taskId, sessionId } = await createSessionAndTaskWithBase(app, "in_progress", claimedAt);
    app.db
      .update(tasks)
      .set({
        lastAutoReturnReason: reason,
        lastReviewedHeadSha: REVIEWED,
        roundStartHeadSha: REVIEWED,
        lastRateLimitAt: opts?.rateLimitAt ?? new Date(),
        autoReturnRounds: 1,
      })
      .where(eq(tasks.id, taskId))
      .run();
    return { app, taskId, sessionId };
  }

  function finished(app: Awaited<ReturnType<typeof buildApp>>) {
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => fakeInfo({ lastTurnEndedAt: Date.now() }),
    } as never);
  }

  it.each(["review", "ci"] as const)(
    "keeps a re-seeded %s round with a rate-limit stop and no new commit out of reviewing",
    async (reason) => {
      const { app, taskId } = await fixup(reason);
      finished(app);
      // HEAD is the reviewed head, not the base: the previous round committed.
      mockResolveHostGitStatus.mockResolvedValue(gitStatus(REVIEWED_SHORT, false, [{ path: "x" }]));

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      // Stays in the spell. Never reaches reviewing, so autoReturnTask and
      // detectReviewStall — which only run once a review is ingested — do not.
      expect(row.status).toBe("in_progress");
      expect(row.autoReturnRounds).toBe(1);
      expect(row.needsHumanReason).not.toBe("no-progress");
      expect(mockCommitHostWipChanges).not.toHaveBeenCalled();
      await app.close();
    },
  );

  it("parks that round when a reset is known", async () => {
    const errorAt = Date.now();
    const { app, taskId, sessionId } = await fixup("review");
    app.db
      .insert(sessionEvents)
      .values({
        sessionId,
        seq: 1,
        kind: "stop_failure",
        ts: errorAt,
        payload: JSON.stringify({ error: "RESOURCE_EXHAUSTED. Resets in 5h." }),
      })
      .run();
    finished(app);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(REVIEWED_SHORT, false));

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("ready");
    expect(row.rateLimitUntil).not.toBeNull();
    expect(row.autoReturnRounds).toBe(1);
    await app.close();
  });

  it("advances a round whose worker committed before the limit", async () => {
    const { app, taskId } = await fixup("review");
    finished(app);
    // HEAD has moved past the reviewed head: the commit landed, then the
    // turn ended in the rate limit.
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(NEW_COMMIT, true));

    await reconcileTasks(app);

    expect((await getTask(app, taskId)).status).toBe("reviewing");
    await app.close();
  });

  it("advances a round that commits after the limit", async () => {
    const { app, taskId } = await fixup("review");
    finished(app);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(REVIEWED_SHORT, false));
    await reconcileTasks(app);
    expect((await getTask(app, taskId)).status).toBe("in_progress");

    // The worker recovered and committed. The stamp is still this round's.
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(NEW_COMMIT, true));
    await reconcileTasks(app);

    expect((await getTask(app, taskId)).status).toBe("reviewing");
    await app.close();
  });

  it("does not let a stale lastRateLimitAt block a genuinely finished turn", async () => {
    const claimedAt = new Date();
    const { app, taskId } = await fixup("review", {
      claimedAt,
      rateLimitAt: new Date(claimedAt.getTime() - 60_000),
    });
    finished(app);
    // Past base, so the ordinary gate advances. The stamp is from the
    // previous spell and must not hold this one.
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(NEW_COMMIT, true));

    await reconcileTasks(app);

    expect((await getTask(app, taskId)).status).toBe("reviewing");
    await app.close();
  });

  it("does not fail a rate-limited round whose worktree cannot be read", async () => {
    const { app, taskId } = await fixup("review");
    finished(app);
    mockResolveHostGitStatus.mockResolvedValue({
      ok: false,
      reason: "unreachable",
      detail: "connection refused",
    });

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).not.toBe("failed");
    expect(row.status).toBe("in_progress");
    await app.close();
  });

  it("fails a fix-up with no new commit once grace has elapsed, instead of advancing it", async () => {
    const claimedAt = new Date(Date.now() - 10 * 60_000);
    const { app, taskId } = await fixup("review", {
      claimedAt,
      rateLimitAt: new Date(Date.now() - 6 * 60_000),
    });
    finished(app);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(REVIEWED_SHORT, false));
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("rate_limit");
    expect(row.failureReason).toContain("no commits");
    expect(row.autoReturnRounds).toBe(1);
    await app.close();
  });

  it("uses a recorded head for a first attempt, and baseSha only when none is recorded", () => {
    // Reject of a first attempt snapshots the worktree without setting
    // lastAutoReturnReason. Ignoring that column would compare to baseSha.
    expect(
      roundStartCompareSha({
        lastAutoReturnReason: null,
        roundStartHeadSha: REVIEWED,
        baseSha: "abc",
      }),
    ).toBe(REVIEWED);
    expect(
      roundStartCompareSha({
        lastAutoReturnReason: null,
        roundStartHeadSha: null,
        baseSha: "abc",
      }),
    ).toBe("abc");
  });

  it("falls back to baseSha when a rate-limited fix-up has no recorded head", () => {
    expect(
      reviewingGateCompareSha({
        lastAutoReturnReason: "review",
        roundStartHeadSha: null,
        lastRateLimitAt: new Date(),
        claimedAt: new Date(Date.now() - 1000),
        baseSha: "abc",
      }),
    ).toBe("abc");
  });

  it.each(["suggestions", "pr-comment", "conflict"] as const)(
    "measures a %s round from the reviewed head, not the original base",
    (reason) => {
      expect(
        roundStartCompareSha({
          lastAutoReturnReason: reason,
          roundStartHeadSha: REVIEWED,
          baseSha: "abc",
        }),
      ).toBe(REVIEWED);
      expect(
        reviewingGateCompareSha({
          lastAutoReturnReason: reason,
          roundStartHeadSha: REVIEWED,
          lastRateLimitAt: new Date(),
          claimedAt: new Date(Date.now() - 1000),
          baseSha: "abc",
        }),
      ).toBe(REVIEWED);
    },
  );

  // Longer than RAPID_EXIT_MS (60s). The live suggestions case took 63s, so a
  // guard on elapsed time would not hold it.
  async function suggestionsRound(opts?: { rateLimited?: boolean }) {
    const claimedAt = new Date(Date.now() - 90_000);
    const { app, taskId, sessionId } = await fixup("review", {
      claimedAt,
      rateLimitAt: new Date(claimedAt.getTime() + 60_000),
    });
    app.db
      .update(tasks)
      .set({
        lastAutoReturnReason: "suggestions",
        approvalCarriedAt: claimedAt,
        reviewSessionId: sessionId,
        lastReviewVerdict: "approved-with-suggestions",
        lastReviewVerdictAt: new Date(claimedAt.getTime() - 60_000),
        suggestionsSeedPrompt: "apply the nits",
        prNumber: 9,
        agentCommand: "claude",
        ...(opts?.rateLimited === false ? { lastRateLimitAt: null } : {}),
      })
      .where(eq(tasks.id, taskId))
      .run();
    return { app, taskId, sessionId };
  }

  it("does not complete a rate-limited suggestions round whose head did not move", async () => {
    const { app, taskId } = await suggestionsRound();
    finished(app);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(REVIEWED_SHORT, true));

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    // Held, not handed to review, so the carried approval cannot auto-approve.
    expect(row.status).toBe("in_progress");
    expect(row.approvalCarriedAt).not.toBeNull();
    expect(row.suggestionsSeedPrompt).toBe("apply the nits");
    await app.close();
  });

  it("parks that suggestions round when a reset is known, instead of completing it", async () => {
    const { app, taskId, sessionId } = await suggestionsRound();
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    app.db
      .insert(sessionEvents)
      .values({
        sessionId,
        seq: 1,
        kind: "stop_failure",
        ts: Date.now(),
        payload: JSON.stringify({ error: "RESOURCE_EXHAUSTED. Resets in 5h." }),
      })
      .run();
    finished(app);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(REVIEWED_SHORT, true));

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("ready");
    expect(row.rateLimitUntil).not.toBeNull();
    expect(row.approvalCarriedAt).not.toBeNull();
    await app.close();
  });

  it("advances a suggestions round that committed before the limit", async () => {
    const { app, taskId } = await suggestionsRound();
    finished(app);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(NEW_COMMIT, true));

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.approvalCarriedAt).not.toBeNull();
    await app.close();
  });

  // A fix-up was seeded at A; the worker committed B; the cap stopped the
  // auto-return, so a human Reject starts the next spell at B. The column
  // must move to B — lastAutoReturnReason stays set — or a rate-limited
  // turn with no new commit compares B to A, looks ahead, and is handed
  // to review (then labelled no-progress once that unchanged head is ingested).
  it("keeps a reject-started spell with a rate-limit stop and no new commit out of reviewing", async () => {
    const app = await buildApp();
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { rateLimitGraceMinutes: 5 } },
    });
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: `p-reject-${Math.random()}`,
        cwd: "/tmp",
      },
    });
    const projectId = project.json().id as number;
    const previousStart = "aaaaaaaa";
    const reviewedHead = "reviewed";
    const worktreeHead = "wt-head";
    const [inserted] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "reject spell",
        status: "reviewing",
        worktreePath: "/tmp/mullion-task-worktree",
        branchName: "mullion/task-999",
        baseSha: "0000000111122223333444455556666777788889",
        lastAutoReturnReason: "review",
        lastReviewedHeadSha: reviewedHead,
        roundStartHeadSha: previousStart,
        autoReturnRounds: 1,
        agentCommand: "claude",
      })
      .returning()
      .all();
    // The worktree is at the commit Reject sends the worker back from, which
    // is not lastReviewedHeadSha and not the previous spell's start. The
    // column must record the worktree; either fallback would look like progress.
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(worktreeHead, true));

    const rejected = await app.inject({
      method: "POST",
      url: `/api/tasks/${inserted.id}/reject`,
      payload: {},
    });
    expect(rejected.statusCode).toBe(200);
    const afterReject = await getTask(app, inserted.id);
    expect(afterReject.status).toBe("in_progress");
    expect(afterReject.roundStartHeadSha).toBe(worktreeHead);
    expect(afterReject.lastAutoReturnReason).toBe("review");

    const session = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    const claimedAt = afterReject.claimedAt ?? new Date();
    app.db
      .update(tasks)
      .set({
        sessionId: session.json().id as number,
        lastRateLimitAt: new Date(claimedAt.getTime() + 1_000),
      })
      .where(eq(tasks.id, inserted.id))
      .run();
    finished(app);

    await reconcileTasks(app);

    const row = await getTask(app, inserted.id);
    expect(row.status).toBe("in_progress");
    expect(row.needsHumanReason).not.toBe("no-progress");
    expect(row.autoReturnRounds).toBe(1);
    await app.close();
  });

  it("reject falls back to lastReviewedHeadSha when the worktree cannot be read", async () => {
    const app = await buildApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: `p-reject-fallback-${Math.random()}`,
        cwd: "/tmp",
      },
    });
    const reviewedHead = "reviewed";
    const [inserted] = app.db
      .insert(tasks)
      .values({
        projectId: project.json().id as number,
        title: "reject fallback",
        status: "reviewing",
        worktreePath: "/tmp/mullion-task-worktree",
        lastReviewedHeadSha: reviewedHead,
        roundStartHeadSha: "aaaaaaaa",
        lastAutoReturnReason: "review",
      })
      .returning()
      .all();
    mockResolveHostGitStatus.mockResolvedValue({
      ok: false,
      reason: "unreachable",
      detail: "connection refused",
    });

    const rejected = await app.inject({
      method: "POST",
      url: `/api/tasks/${inserted.id}/reject`,
      payload: {},
    });

    expect(rejected.statusCode).toBe(200);
    expect((await getTask(app, inserted.id)).roundStartHeadSha).toBe(reviewedHead);
    await app.close();
  });

  // A failed fix-up was retried. enqueueRetry leaves lastAutoReturnReason
  // set; dispatchQueuedRetry snapshots roundStartHeadSha to the resumed
  // worktree, which may be past the previous spell's start and past
  // lastReviewedHeadSha. A rate-limited turn with no new commit must stay
  // out of reviewing and must not be labelled no-progress. Comparing to
  // lastReviewedHeadSha (or baseSha) would call the failed spell's commit
  // progress and hand the unchanged head to review.
  it("keeps a retried fix-up with a rate-limit stop and no new commit out of reviewing", async () => {
    const app = await buildApp();
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { rateLimitGraceMinutes: 5 } },
    });
    const claimedAt = new Date(Date.now() - 60_000);
    const { taskId } = await createSessionAndTaskWithBase(app, "in_progress", claimedAt);
    const spellHead = "bbbbbbb";
    app.db
      .update(tasks)
      .set({
        lastAutoReturnReason: "review",
        roundStartHeadSha: spellHead,
        lastReviewedHeadSha: "reviewed-before-commit",
        lastRateLimitAt: new Date(claimedAt.getTime() + 1_000),
        autoReturnRounds: 1,
        approvalCarriedAt: null,
        prUrl: null,
        prNumber: null,
      })
      .where(eq(tasks.id, taskId))
      .run();
    finished(app);
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(spellHead, true));

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.needsHumanReason).not.toBe("no-progress");
    expect(row.autoReturnRounds).toBe(1);
    await app.close();
  });

  it("completes a suggestions round that agreed with nothing and was not rate-limited", async () => {
    const { app, taskId } = await suggestionsRound({ rateLimited: false });
    finished(app);
    // Past base, at the reviewed head: a legitimately empty return. Only a
    // rate-limited one may not complete.
    mockResolveHostGitStatus.mockResolvedValue(gitStatus(REVIEWED_SHORT, true));

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.approvalCarriedAt).not.toBeNull();
    await app.close();
  });
});
