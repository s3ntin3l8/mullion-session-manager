import { describe, it, expect } from "vitest";
import { needsHumanText, reviewReturnText } from "./needsHuman.js";

// #4523
describe("off-branch texts", () => {
  const note = "The worktree is on a detached HEAD at abc1234. Then use Send back.";

  it("shows the short reason on the card and the full note in the detail", () => {
    expect(needsHumanText("off-branch", note, "short")).toBe(
      "the worktree is not on the task's branch",
    );
    expect(needsHumanText("off-branch", note)).toBe(note);
    expect(needsHumanText("off-branch")).toBe("the worktree is not on the task's branch");
  });

  it("does not also announce a retry of the worker", () => {
    expect(
      reviewReturnText(
        {
          status: "reviewing",
          needsHumanReason: "off-branch",
          pendingReviewReturn: { hostId: "local", hostUnreachable: false },
        },
        (id) => id,
      ),
    ).toBeNull();
  });
});

describe("a worktree that could not be repaired (#4379)", () => {
  const note = "The task's worktree /p/.mullion-worktrees/t cannot be used: in use.";

  it("says so on the card and keeps the full note", () => {
    expect(needsHumanText("off-branch", note, "short")).toBe("the worktree cannot be used");
    expect(needsHumanText("off-branch", note)).toBe(note);
  });
});
