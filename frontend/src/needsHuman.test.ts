import { describe, it, expect } from "vitest";
import {
  CI_CANCELLED_HINT,
  CI_HOLD_HINT,
  ciHoldHint,
  codeScanningAlertsUrl,
  ciHoldNoteSummary,
  isCiHoldReason,
  isMergeNeedsHumanReason,
  needsHumanText,
  reviewPhaseText,
} from "./needsHuman.js";

describe("needsHumanText", () => {
  it("names each reason the automatic loop stopped", () => {
    expect(needsHumanText("cap")).toBe("round cap reached");
    expect(needsHumanText("no-progress")).toBe("the worker came back without a commit");
    expect(needsHumanText("review-inconclusive")).toBe(
      "the review ended without a verdict twice — retry the review or review by hand",
    );
    expect(needsHumanText("finding-persisted")).toBe("same finding still open after two rounds");
    expect(needsHumanText("review-post-failed")).toBe(
      "approving review could not be posted to GitHub",
    );
    expect(needsHumanText("pr-closed")).toBe(
      "the PR was closed without merging, so nothing landed",
    );
    // #2904 — the card must not read as "merely reviewing" once the coverage
    // re-uploads have been spent and the status is still stuck.
    expect(needsHumanText("ci-status-stalled")).toBe(
      "a CI status stayed pending after green CI — a Codecov-side stall; re-run the coverage upload",
    );
  });

  it("#3234 — names an exhausted provider quota", () => {
    expect(needsHumanText("rate-limited")).toBe("provider quota exhausted");
  });

  it("#3553 — names uncommitted work left in the worktree", () => {
    expect(needsHumanText("dirty-worktree")).toBe(
      "the worker's changes are not committed — commit or discard them",
    );
  });

  it("treats pr-closed as a merge-tied reason, standing on its own", () => {
    expect(isMergeNeedsHumanReason("pr-closed")).toBe(true);
    expect(isMergeNeedsHumanReason("cap")).toBe(false);
    expect(isMergeNeedsHumanReason(null)).toBe(false);
  });

  it("treats ci-status-stalled as a merge-tied reason, standing on its own", () => {
    expect(isMergeNeedsHumanReason("ci-status-stalled")).toBe(true);
  });

  it("names unread review comments as a merge-tied reason", () => {
    expect(needsHumanText("review-comments-incomplete")).toContain("too many review comments");
    expect(isMergeNeedsHumanReason("review-comments-incomplete")).toBe(true);
  });

  it("names a workflow change GitHub will not let Mullion merge as merge-tied", () => {
    expect(needsHumanText("workflow-merge")).toContain("merge it on GitHub");
    expect(isMergeNeedsHumanReason("workflow-merge")).toBe(true);
  });

  it("names a cancelled check holding the merge as merge-tied", () => {
    expect(needsHumanText("merge-check-cancelled")).toBe(
      "a check was cancelled on GitHub and Mullion could not get it to pass",
    );
    expect(isMergeNeedsHumanReason("merge-check-cancelled")).toBe(true);
  });

  it("reads a missing reason as the round cap — the original, still most common, case", () => {
    expect(needsHumanText(null)).toBe("round cap reached");
    expect(needsHumanText(undefined)).toBe("round cap reached");
  });
});

describe("reviewPhaseText", () => {
  it("is null outside a waiting phase", () => {
    expect(reviewPhaseText(null, null, true)).toBeNull();
    expect(reviewPhaseText(undefined, undefined, false)).toBeNull();
  });

  it("says a review is waiting to start", () => {
    expect(reviewPhaseText("awaiting-review", null, false)).toBe("Waiting for the review to start");
  });

  it("says there is no PR and no review will start", () => {
    expect(reviewPhaseText("push-failed", null, false)).toMatch(
      /no pull request yet.*no review will start/,
    );
  });

  it("says nothing will start a review when no review agent is configured", () => {
    expect(reviewPhaseText("no-reviewer", null, false)).toMatch(/^No review agent is configured/);
  });

  it("explains the rebase hold-back, with the re-review time when known", () => {
    expect(reviewPhaseText("rebasing", Date.now() + 12 * 60_000, true)).toBe(
      "Reviewed, then conflicted with main — auto-rebasing; re-review starts in 12m at the latest",
    );
    expect(reviewPhaseText("rebasing", null, false)).toBe(
      "Conflicted with main — auto-rebasing; re-review starts",
    );
  });
});

describe("reviewPhaseText: a rate-limited rebase", () => {
  it("says the rebase waits for the usage limit's reset", () => {
    expect(reviewPhaseText("rebase-rate-limited", Date.now() + 80 * 60_000, false)).toBe(
      "Conflicted with main — the auto-rebase worker hit its usage limit; retrying in 1h",
    );
    expect(reviewPhaseText("rebase-rate-limited", null, true)).toBe(
      "Reviewed, then conflicted with main — the auto-rebase worker hit its usage limit; retrying after the reset",
    );
  });
});

describe("merge blocked-thread detail", () => {
  it("falls back to null on absent, malformed or empty detail", async () => {
    const { parseMergeBlockedThreads } = await import("./needsHuman.js");
    expect(parseMergeBlockedThreads(null)).toBeNull();
    expect(parseMergeBlockedThreads("not json")).toBeNull();
    expect(parseMergeBlockedThreads('{"total":1,"threads":[]}')).toBeNull();
  });

  it("describes an alert thread and rejects non-GitHub links", async () => {
    const { blockedThreadText, safeGithubUrl } = await import("./needsHuman.js");
    expect(
      blockedThreadText({
        author: "github-advanced-security",
        location: "a.ts:1",
        excerpt: "Path injection",
        url: null,
        alert: { number: 5, url: null },
      }),
    ).toBe("github-advanced-security at a.ts:1: Path injection (code-scanning alert #5)");
    expect(safeGithubUrl("javascript:alert(1)")).toBeNull();
    expect(safeGithubUrl("https://github.com/o/r")).toBe("https://github.com/o/r");
  });
});

describe("the red-CI hold reasons", () => {
  it("keeps the whole note beside a log-derived cause in the full form only", () => {
    const cause = "CI timed out in internal/httpapi, likely a flake";
    expect(
      needsHumanText("ci-unfixable", "dependency-audit — no patched release", "full", cause),
    ).toBe(`${cause} — dependency-audit — no patched release`);
    expect(needsHumanText("ci-still-red", null, "full", cause)).toBe(cause);
    expect(needsHumanText("ci-still-red", "codecov/patch", "short", cause)).toBe(
      `${cause} (codecov/patch)`,
    );
  });

  it("says a ci-unfixable park is waiting on its root-cause issue, on the card only", () => {
    const note = "visual / health — axe nested-interactive — resumes when #4083 closes";
    expect(needsHumanText("ci-unfixable", note, "short", null, 4083)).toBe(
      "Waiting for #4083 (visual / health)",
    );
    // The full form keeps the whole note, which already names the issue.
    expect(needsHumanText("ci-unfixable", note, "full", null, 4083)).toBe(
      `a CI check can't be fixed from this PR: ${note}`,
    );
    // No issue, or another reason: unchanged.
    expect(needsHumanText("ci-unfixable", "visual / health", "short", null, null)).toBe(
      "a CI check can't be fixed from this PR (visual / health)",
    );
    expect(needsHumanText("ci-still-red", "visual / health", "short", null, 4083)).toBe(
      "CI still red after the worker, with no rerun (visual / health)",
    );
  });

  it("names the check and, for an unfixable one, the worker's reason", () => {
    expect(needsHumanText("ci-unfixable", "dependency-audit — no patched release")).toBe(
      "a CI check can't be fixed from this PR: dependency-audit — no patched release",
    );
    expect(needsHumanText("ci-still-red", "codecov/patch")).toBe(
      "CI still red after the worker, with no rerun: codecov/patch",
    );
  });

  it.each([
    [0, ", with no rerun"],
    [1, " and one rerun"],
    [2, " and two reruns"],
  ])("names the %i rerun(s) that happened, in both forms", (count, words) => {
    expect(needsHumanText("ci-still-red", "lint", "full", null, null, count)).toBe(
      `CI still red after the worker${words}: lint`,
    );
    expect(needsHumanText("ci-still-red", "lint", "short", null, null, count)).toBe(
      `CI still red after the worker${words} (lint)`,
    );
  });

  it("reads sensibly with no note", () => {
    expect(needsHumanText("ci-unfixable")).toBe("a CI check can't be fixed from this PR");
    expect(needsHumanText("ci-still-red", null)).toBe(
      "CI still red after the worker, with no rerun",
    );
  });

  it("is a review-loop reason, not a merge-tied one", () => {
    expect(isCiHoldReason("ci-unfixable")).toBe(true);
    expect(isCiHoldReason("ci-still-red")).toBe(true);
    expect(isCiHoldReason("no-progress")).toBe(false);
    expect(isCiHoldReason(null)).toBe(false);
    expect(isMergeNeedsHumanReason("ci-unfixable")).toBe(false);
    expect(isMergeNeedsHumanReason("ci-still-red")).toBe(false);
  });
});

describe("the cancelled-check hold (#3604)", () => {
  it("names the cancelled check, and is a CI hold shown even with an approval", () => {
    expect(needsHumanText("ci-cancelled", "CI/CD / test")).toBe(
      "a CI check was cancelled and has not passed since: CI/CD / test",
    );
    expect(needsHumanText("ci-cancelled")).toBe(
      "a CI check was cancelled and has not passed since",
    );
    expect(needsHumanText("ci-cancelled", "a, b", "short")).toBe(
      "a CI check was cancelled and has not passed since (2 checks)",
    );
    expect(isCiHoldReason("ci-cancelled")).toBe(true);
    expect(isMergeNeedsHumanReason("ci-cancelled")).toBe(false);
  });

  it("tells the human to re-run the check, not to merge around a failure", () => {
    expect(ciHoldHint("ci-cancelled")).toBe(CI_CANCELLED_HINT);
    expect(ciHoldHint("ci-still-red")).toBe(CI_HOLD_HINT);
    expect(ciHoldHint("ci-unfixable")).toBe(CI_HOLD_HINT);
  });
});

describe("the card-sized CI-hold note", () => {
  it("names one check, counts several, and drops the worker's reason", () => {
    expect(ciHoldNoteSummary("dependency-audit — no patched release")).toBe("dependency-audit");
    expect(ciHoldNoteSummary("a, b (1), c — why")).toBe("3 checks");
    expect(ciHoldNoteSummary(null)).toBeNull();
    expect(ciHoldNoteSummary("")).toBeNull();
    // No check names, only a reason (a park whose red-check list was empty).
    expect(ciHoldNoteSummary(" — why")).toBeNull();
  });

  it("only shortens the CI-hold reasons", () => {
    expect(needsHumanText("ci-still-red", "x, y", "short")).toBe(
      "CI still red after the worker, with no rerun (2 checks)",
    );
    expect(needsHumanText("ci-unfixable", null, "short")).toBe(
      "a CI check can't be fixed from this PR",
    );
    expect(needsHumanText("cap", "x", "short")).toBe("round cap reached");
  });
});

describe("code-scanning-alerts", () => {
  it("names the alerts, what to do, and where", () => {
    expect(isCiHoldReason("code-scanning-alerts")).toBe(true);
    expect(needsHumanText("code-scanning-alerts", null)).toBe(
      "code scanning reported new alerts on this PR",
    );
    expect(needsHumanText("code-scanning-alerts", "CodeQL — 26 new alerts", "short")).toBe(
      "code scanning reported new alerts on this PR (CodeQL)",
    );
    expect(needsHumanText("code-scanning-alerts", "CodeQL — 26 new alerts")).toBe(
      "code scanning reported new alerts on this PR: CodeQL — 26 new alerts",
    );
    expect(ciHoldHint("code-scanning-alerts")).toBe(
      "Triage them on GitHub (fix, or dismiss as false positive), then re-run the check.",
    );
    expect(codeScanningAlertsUrl("https://github.com/o/r/pull/7")).toBe(
      "https://github.com/o/r/security/code-scanning?query=pr%3A7+is%3Aopen",
    );
    expect(codeScanningAlertsUrl("https://example.com/o/r/pull/7")).toBeNull();
    expect(codeScanningAlertsUrl(null)).toBeNull();
  });
});

describe("needsHumanText with a log-derived cause", () => {
  it("replaces the generic CI text, keeping the check beside the cause on both forms", () => {
    const cause = "CI timed out in internal/httpapi, likely a flake";
    expect(needsHumanText("ci-still-red", "test-backend", "full", cause)).toBe(
      `${cause} — test-backend`,
    );
    expect(needsHumanText("ci-still-red", "test-backend", "short", cause)).toBe(
      `${cause} (test-backend)`,
    );
    expect(needsHumanText("code-scanning-alerts", "CodeQL", "full", cause)).not.toBe(cause);
  });
});
