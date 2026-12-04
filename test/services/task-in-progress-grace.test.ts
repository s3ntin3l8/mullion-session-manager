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
const { reviewingGateCompareSha } = await import("../../src/services/task-in-progress-grace.js");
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

  it("falls back to baseSha when a rate-limited fix-up has no recorded head", () => {
    expect(
      reviewingGateCompareSha({
        lastAutoReturnReason: "review",
        lastReviewedHeadSha: null,
        lastRateLimitAt: new Date(),
        claimedAt: new Date(Date.now() - 1000),
        baseSha: "abc",
      }),
    ).toBe("abc");
  });
});
