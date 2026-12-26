import { describe, it, expect } from "vitest";
import { buildWorkerPrompt, type TaskPromptTask } from "../../src/services/task-prompt.js";

const TASK: TaskPromptTask = {
  id: 42,
  issueNumber: 314,
  title: "fix: the widget explodes on Tuesdays",
  body: "## Scope\n\n- [ ] Stop it exploding",
};

const BASE = {
  task: TASK,
  branchName: "mullion/task-42",
  worktreePath: "/srv/repo/.mullion-worktrees/mullion-task-42",
  budgetMinutes: 120,
  hasSetupRecipe: false,
  mode: "claim" as const,
};

const PARENT = {
  number: 3102,
  repo: "o/r",
  title: "feat(tasks): Task Master (2)",
  body: null,
  comments: [],
};

describe("the follow-up-issue bullet of the worker preamble", () => {
  it("tells the worker to read mullion-taskmaster-issues and states the rules inline", () => {
    const out = buildWorkerPrompt(BASE).replace(/\s+/g, " ");
    expect(out).toContain("`mullion-taskmaster-issues` skill");
    expect(out).toContain("Conventional Commits `type(scope): summary` title");
    expect(out).toContain("stands on its own");
    expect(out).toContain("instead of pointing at `#N`");
    expect(out).toContain("Scope, acceptance criteria");
    expect(out).toContain("Out of scope line");
    expect(out).toContain("`visual/scenes.json`");
    expect(out).toContain("visual-expect marker");
  });

  it("names the configured label, or none when issueLabel is absent", () => {
    const withLabel = buildWorkerPrompt({ ...BASE, issueLabel: "mullion-task" });
    expect(withLabel).toContain("`--label mullion-task`");
    const without = buildWorkerPrompt(BASE);
    expect(without).not.toContain("--label");
    expect(without).toContain("the repo's Task Master label");
    expect(without).not.toContain("label (the repo's");
    expect(withLabel).toContain("the Task Master label (`--label mullion-task`)");
  });

  it("names the parent epic to attach to, and leaves the sentence out without one", () => {
    const withParent = buildWorkerPrompt({ ...BASE, task: { ...TASK, parent: PARENT } });
    expect(withParent).toContain("Attach the new issue as a sub-issue of epic #3102 in o/r.");
    for (const parent of [null, undefined]) {
      const out = buildWorkerPrompt({ ...BASE, task: { ...TASK, parent } });
      expect(out).not.toContain("Attach the new issue as a sub-issue of epic");
    }
  });

  it("still forbids attaching the follow-up to this task's own issue", () => {
    for (const parent of [PARENT, null]) {
      const out = buildWorkerPrompt({ ...BASE, task: { ...TASK, parent } });
      expect(out).toContain("Do not attach it as a sub-issue of this task's own issue");
    }
  });
});
