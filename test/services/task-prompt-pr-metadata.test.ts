import { describe, it, expect } from "vitest";
import {
  buildReviewPrompt,
  buildWorkerPrompt,
  type TaskPromptTask,
} from "../../src/services/task-prompt.js";

const TASK: TaskPromptTask = {
  id: 42,
  issueNumber: 314,
  title: "feat: a thing",
  body: "## Scope\n\n- [ ] Do it",
};

// The prompts are soft-wrapped, so assert against a whitespace-normalized copy:
// a phrase that straddles a line break is still present, and a raw assertion
// would fail on a reflow rather than on a behaviour change.
const flatten = (text: string): string => text.replace(/\s+/g, " ");

// A Task Master worker's token gets a 403 on the PR body, and Mullion keeps the
// PR in draft until approval. A requirement on either has no way to be met, so
// it must not cost review rounds.
describe("PR metadata is Mullion's, not the worker's", () => {
  it("tells the worker it cannot edit the PR description and to use a Decision: line", () => {
    const out = flatten(
      buildWorkerPrompt({
        task: TASK,
        branchName: "mullion/task-42",
        worktreePath: "/srv/repo/.mullion-worktrees/mullion-task-42",
        budgetMinutes: 120,
        hasSetupRecipe: false,
        mode: "claim",
      }),
    );
    expect(out).toContain("You cannot edit the pull request's description or its draft state");
    expect(out).toContain("put it on a `Decision:` line");
  });

  it("tells the reviewer a missing PR-description section is never a blocking finding", () => {
    const out = flatten(
      buildReviewPrompt({
        task: TASK,
        worktreePath: "/srv/repo/.mullion-worktrees/mullion-task-42",
        findingsPath: "/tmp/findings.json",
      }),
    );
    expect(out).toContain("Judge the diff and the commits, not the pull request's own metadata");
    expect(out).toContain("is at most a suggestion");
  });
});
