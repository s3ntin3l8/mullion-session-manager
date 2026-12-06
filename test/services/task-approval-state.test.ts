import { describe, it, expect } from "vitest";
import {
  canSpawnReviewer,
  deriveApprovalState,
  deriveReviewPhase,
} from "../../src/services/task-approval-state.js";

const base = {
  status: "reviewing",
  prNumber: 7 as number | null,
  reviewSessionId: 5 as number | null,
  reviewFindingsIngestedSessionId: 5 as number | null,
  reviewRunId: null as string | null,
  reviewRunIngestedId: null as string | null,
  lastReviewVerdict: "approved" as string | null,
  projectAutoApprove: false as boolean | null,
};

describe("deriveApprovalState (#2252)", () => {
  it("is awaiting-human for an approving verdict on a manual project", () => {
    expect(deriveApprovalState(base, true)).toBe("awaiting-human");
  });

  it.each(["approved", "clean", "approved-with-suggestions"])(
    "treats %s as approving",
    (lastReviewVerdict) => {
      expect(deriveApprovalState({ ...base, lastReviewVerdict }, true)).toBe("awaiting-human");
    },
  );

  it.each(["changes-requested", "inconclusive", null])(
    "is null for a non-approving verdict (%s)",
    (lastReviewVerdict) => {
      expect(deriveApprovalState({ ...base, lastReviewVerdict }, true)).toBeNull();
    },
  );

  it("is awaiting-human on an auto-approving project when the approving review post failed", () => {
    const auto = { ...base, projectAutoApprove: true };
    expect(deriveApprovalState(auto, true)).toBe("auto-pending");
    expect(deriveApprovalState({ ...auto, needsHumanReason: "review-post-failed" }, true)).toBe(
      "awaiting-human",
    );
  });

  it("is null unless the task is reviewing", () => {
    expect(deriveApprovalState({ ...base, status: "in_progress" }, true)).toBeNull();
    expect(deriveApprovalState({ ...base, status: "done" }, true)).toBeNull();
  });

  it("is null unless the verdict was ingested for the current review session", () => {
    expect(deriveApprovalState({ ...base, reviewFindingsIngestedSessionId: 4 }, true)).toBeNull();
    expect(
      deriveApprovalState({ ...base, reviewFindingsIngestedSessionId: null }, true),
    ).toBeNull();
    expect(
      deriveApprovalState(
        { ...base, reviewSessionId: null, reviewFindingsIngestedSessionId: null },
        true,
      ),
    ).toBeNull();
  });

  describe("an external review run (#2369)", () => {
    // No review session: the review is a run on the external reviewer.
    const run = {
      ...base,
      reviewSessionId: null,
      reviewFindingsIngestedSessionId: null,
      reviewRunId: "run_1" as string | null,
      reviewRunIngestedId: "run_1" as string | null,
    };

    it("is awaiting-human once the run's approving verdict is ingested", () => {
      expect(deriveApprovalState(run, true)).toBe("awaiting-human");
    });

    it("is auto-pending on an auto-approving project", () => {
      expect(deriveApprovalState({ ...run, projectAutoApprove: true }, true)).toBe("auto-pending");
    });

    it("is awaiting-human when that approving review did not finish (#3348)", () => {
      expect(
        deriveApprovalState({ ...run, projectAutoApprove: true, lastReviewUnfinished: true }, true),
      ).toBe("awaiting-human");
      expect(
        deriveApprovalState(
          { ...run, projectAutoApprove: true, lastReviewUnfinished: false },
          true,
        ),
      ).toBe("auto-pending");
    });

    it("is null while the run's verdict has not been ingested, or an earlier run's was", () => {
      expect(deriveApprovalState({ ...run, reviewRunIngestedId: null }, true)).toBeNull();
      expect(deriveApprovalState({ ...run, reviewRunIngestedId: "run_0" }, true)).toBeNull();
    });

    it("is null for a non-approving run verdict", () => {
      expect(
        deriveApprovalState({ ...run, lastReviewVerdict: "changes-requested" }, true),
      ).toBeNull();
    });
  });

  describe("autoApprove x prNumber x Task Master", () => {
    it.each([
      [true, 7, true, "auto-pending"],
      [true, null, true, "awaiting-human"],
      [true, 7, false, "awaiting-human"],
      [true, null, false, "awaiting-human"],
      [false, 7, true, "awaiting-human"],
      [false, null, false, "awaiting-human"],
      [null, 7, true, "awaiting-human"],
    ])("autoApprove=%s prNumber=%s taskMaster=%s -> %s", (auto, prNumber, tm, expected) => {
      expect(deriveApprovalState({ ...base, projectAutoApprove: auto, prNumber }, tm)).toBe(
        expected,
      );
    });
  });
});

describe("deriveReviewPhase", () => {
  const STALE = 30 * 60_000;
  const now = 10_000_000;
  const ctx = { taskMasterEnabled: true, reviewerConfigured: true };
  const row = {
    status: "reviewing",
    reviewSessionId: null as number | null,
    rebaseStartedAt: null as Date | null,
    worktreePath: "/wt/x" as string | null,
  };

  it("is rebasing, with the re-review time, inside the rebase window", () => {
    const started = new Date(now - 5 * 60_000);
    expect(deriveReviewPhase({ ...row, rebaseStartedAt: started }, STALE, ctx, now)).toEqual({
      reviewPhase: "rebasing",
      reReviewAt: started.getTime() + STALE,
    });
  });

  it("is awaiting-review once the rebase window has aged out", () => {
    const started = new Date(now - STALE);
    expect(deriveReviewPhase({ ...row, rebaseStartedAt: started }, STALE, ctx, now)).toEqual({
      reviewPhase: "awaiting-review",
      reReviewAt: null,
    });
  });

  it("is push-failed with no PR and a sync error", () => {
    expect(
      deriveReviewPhase(
        { ...row, prNumber: null, githubSyncError: "! [remote rejected] refusing to allow" },
        STALE,
        ctx,
        now,
      ),
    ).toEqual({ reviewPhase: "push-failed", reReviewAt: null });
  });

  it("stays awaiting-review with no PR and no sync error", () => {
    expect(
      deriveReviewPhase({ ...row, prNumber: null, githubSyncError: null }, STALE, ctx, now)
        .reviewPhase,
    ).toBe("awaiting-review");
  });

  it("stays awaiting-review when a PR exists, whatever stale sync error remains", () => {
    expect(
      deriveReviewPhase({ ...row, prNumber: 7, githubSyncError: "old failure" }, STALE, ctx, now)
        .reviewPhase,
    ).toBe("awaiting-review");
  });

  it("keeps rebasing and a live review ahead of push-failed", () => {
    const failed = { ...row, prNumber: null, githubSyncError: "refused" };
    const started = new Date(now - 5 * 60_000);
    expect(
      deriveReviewPhase({ ...failed, rebaseStartedAt: started }, STALE, ctx, now).reviewPhase,
    ).toBe("rebasing");
    expect(deriveReviewPhase({ ...failed, reviewSessionId: 3 }, STALE, ctx, now).reviewPhase).toBe(
      null,
    );
    expect(
      deriveReviewPhase({ ...failed, reviewRunId: "run-1" }, STALE, ctx, now).reviewPhase,
    ).toBe(null);
  });

  it("is rebase-rate-limited, with the retry time, while a rate-limited rebase is held", () => {
    const retry = new Date(now + 80 * 60_000);
    const held = { ...row, rapidExitRetryAfter: retry, rateLimitMessage: "usage limit" };
    expect(deriveReviewPhase(held, STALE, ctx, now)).toEqual({
      reviewPhase: "rebase-rate-limited",
      reReviewAt: retry.getTime(),
    });
    // A rapid-exit backoff (no rate limit) or a passed reset is not a quota hold.
    expect(
      deriveReviewPhase({ ...held, rateLimitMessage: null }, STALE, ctx, now).reviewPhase,
    ).toBe("awaiting-review");
    expect(
      deriveReviewPhase({ ...held, rapidExitRetryAfter: new Date(now - 1) }, STALE, ctx, now)
        .reviewPhase,
    ).toBe("awaiting-review");
  });

  it("is awaiting-review with no rebase and no review session", () => {
    expect(deriveReviewPhase(row, STALE, ctx, now)).toEqual({
      reviewPhase: "awaiting-review",
      reReviewAt: null,
    });
  });

  it("shows a diverged head only while review dispatch is pending", () => {
    const held = { ...row, needsHumanReason: "head-diverged" };
    expect(deriveReviewPhase(held, STALE, ctx, now).reviewPhase).toBe("head-diverged");
    expect(
      deriveReviewPhase({ ...held, status: "in_progress" }, STALE, ctx, now).reviewPhase,
    ).toBeNull();
    expect(
      deriveReviewPhase({ ...held, rebaseStartedAt: new Date(now) }, STALE, ctx, now).reviewPhase,
    ).toBe("rebasing");
  });

  it("is null while an external reviewer's run is in flight", () => {
    expect(
      deriveReviewPhase({ ...row, reviewRunId: "run_1" }, STALE, ctx, now).reviewPhase,
    ).toBeNull();
  });

  it("is null while a review session is live", () => {
    expect(
      deriveReviewPhase({ ...row, reviewSessionId: 9 }, STALE, ctx, now).reviewPhase,
    ).toBeNull();
  });

  it("is null outside reviewing", () => {
    expect(deriveReviewPhase({ ...row, status: "done" }, STALE, ctx, now).reviewPhase).toBeNull();
  });

  // Like deriveApprovalState: no promise the spawn pass will not keep.
  it.each([
    ["Task Master is off", { ...ctx, taskMasterEnabled: false }, row],
    ["the task has no worktree", ctx, { ...row, worktreePath: null }],
  ])("is null when %s — nothing will ever spawn, and there is nothing to explain", (_why, c, r) => {
    const started = new Date(now - 5 * 60_000);
    expect(deriveReviewPhase({ ...r, rebaseStartedAt: started }, STALE, c, now)).toEqual({
      reviewPhase: null,
      reReviewAt: null,
    });
  });

  it("is no-reviewer when Task Master is on and there is a worktree but no review agent resolves", () => {
    const started = new Date(now - 5 * 60_000);
    expect(
      deriveReviewPhase(
        { ...row, rebaseStartedAt: started },
        STALE,
        { ...ctx, reviewerConfigured: false },
        now,
      ),
    ).toEqual({ reviewPhase: "no-reviewer", reReviewAt: null });
  });

  it("never reports no-reviewer for a task that is not waiting on a review", () => {
    const noReviewer = { ...ctx, reviewerConfigured: false };
    expect(
      deriveReviewPhase({ ...row, status: "done" }, STALE, noReviewer, now).reviewPhase,
    ).toBeNull();
    expect(
      deriveReviewPhase({ ...row, reviewSessionId: 4 }, STALE, noReviewer, now).reviewPhase,
    ).toBeNull();
  });
});

describe("canSpawnReviewer", () => {
  const ok = { taskMasterEnabled: true, reviewerConfigured: true };
  it("needs Task Master, a worktree and a resolvable review agent", () => {
    expect(canSpawnReviewer({ worktreePath: "/wt" }, ok)).toBe(true);
    expect(canSpawnReviewer({ worktreePath: null }, ok)).toBe(false);
    expect(canSpawnReviewer({ worktreePath: "/wt" }, { ...ok, taskMasterEnabled: false })).toBe(
      false,
    );
    expect(canSpawnReviewer({ worktreePath: "/wt" }, { ...ok, reviewerConfigured: false })).toBe(
      false,
    );
  });
});
