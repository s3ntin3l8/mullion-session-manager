// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeadDivergenceAction } from "./HeadDivergenceAction.js";
import { useDashboardStore } from "./store/index.js";
import { makeTask } from "./test/fixtures.js";

describe("HeadDivergenceAction", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    useDashboardStore.setState({ taskMasterEnabled: true });
  });

  it("offers Adopt remote head when all local commits match by patch", async () => {
    const adoptRemoteHead = vi.fn().mockResolvedValue(makeTask({ id: 7 }));
    useDashboardStore.setState({ adoptRemoteHead });
    const task = makeTask({
      id: 7,
      status: "reviewing",
      needsHumanReason: "head-diverged",
      reviewPhase: "head-diverged",
      headDivergence: JSON.stringify({
        prHeadSha: "a".repeat(40),
        localTip: "b".repeat(40),
        dirty: false,
        detachedOrBusy: false,
        localOnlyCommits: [],
        matchedCount: 2,
        unknown: false,
        canAdopt: true,
      }),
    });

    render(<HeadDivergenceAction task={task} />);
    const btn = screen.getByRole("button", { name: "Adopt remote head" });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    await waitFor(() => expect(adoptRemoteHead).toHaveBeenCalledWith(7));
  });

  it("explains when the worktree is dirty or has local-only commits without offering Adopt", () => {
    const task = makeTask({
      id: 8,
      status: "reviewing",
      needsHumanReason: "head-diverged",
      reviewPhase: "head-diverged",
      headDivergence: JSON.stringify({
        prHeadSha: "a".repeat(40),
        localTip: "b".repeat(40),
        dirty: true,
        detachedOrBusy: false,
        localOnlyCommits: [{ sha: "abc1234000000000", subject: "feat: unpushed" }],
        matchedCount: 1,
        unknown: false,
        canAdopt: false,
      }),
    });

    render(<HeadDivergenceAction task={task} />);
    expect(screen.queryByRole("button", { name: "Adopt remote head" })).toBeNull();
    expect(screen.getByText("The worktree has uncommitted changes.")).toBeInTheDocument();
    expect(screen.getByText("abc1234 feat: unpushed")).toBeInTheDocument();
  });

  it("falls back to the generic message when no divergence details exist", () => {
    const task = makeTask({
      id: 9,
      status: "reviewing",
      needsHumanReason: "head-diverged",
      reviewPhase: "head-diverged",
      headDivergence: null,
    });

    render(<HeadDivergenceAction task={task} />);
    expect(
      screen.getByText("Reconcile the worktree branch with the pull request to resume review."),
    ).toBeInTheDocument();
  });

  it("describes an ancestor local tip without saying 0 commits matched by patch", () => {
    const task = makeTask({
      id: 10,
      status: "reviewing",
      needsHumanReason: "head-diverged",
      reviewPhase: "head-diverged",
      headDivergence: JSON.stringify({
        prHeadSha: "a".repeat(40),
        localTip: "b".repeat(40),
        dirty: false,
        detachedOrBusy: false,
        localOnlyCommits: [],
        matchedCount: 0,
        unknown: false,
        canAdopt: true,
      }),
    });

    render(<HeadDivergenceAction task={task} />);
    expect(
      screen.getByText(
        "The remote PR head (aaaaaaa) is ahead of the local branch and contains every local commit.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Adopt remote head" })).toBeEnabled();
  });

  it("shows a fallback sentence when canAdopt is false with no specific reason", () => {
    const task = makeTask({
      id: 11,
      status: "reviewing",
      needsHumanReason: "head-diverged",
      reviewPhase: "head-diverged",
      headDivergence: JSON.stringify({
        prHeadSha: "a".repeat(40),
        localTip: "b".repeat(40),
        dirty: false,
        detachedOrBusy: false,
        localOnlyCommits: [],
        matchedCount: 0,
        unknown: false,
        canAdopt: false,
      }),
    });

    render(<HeadDivergenceAction task={task} />);
    expect(
      screen.getByText("Reconcile the worktree branch with the pull request to resume review."),
    ).toBeInTheDocument();
  });

  it("says why when every unmatched commit is from the base branch (#4261)", () => {
    const task = makeTask({
      id: 11,
      status: "reviewing",
      needsHumanReason: "head-diverged",
      reviewPhase: "head-diverged",
      headDivergence: JSON.stringify({
        prHeadSha: "a".repeat(40),
        localTip: "b".repeat(40),
        dirty: false,
        detachedOrBusy: false,
        localOnlyCommits: [],
        baseCommits: { branch: "main", count: 10 },
        matchedCount: 1,
        unknown: false,
        canAdopt: false,
      }),
    });

    render(<HeadDivergenceAction task={task} />);
    expect(screen.queryByRole("button", { name: "Adopt remote head" })).toBeNull();
    expect(
      screen.getByText(
        "The local branch also has 10 commits from main that the remote PR head does not.",
        { normalizer: (text) => text.replace(/\s+/g, " ").trim() },
      ),
    ).toBeInTheDocument();
  });
});
