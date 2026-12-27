import { describe, it, expect } from "vitest";
import {
  buildMergeConflictPrompt,
  buildRebasePrompt,
  buildReviewFeedbackPrompt,
} from "../../src/services/task-prompt.js";

// These tests live in their own file because task-prompt.test.ts is at its
// max-file-lines ceiling (1365).
describe("buildRebasePrompt generated files", () => {
  const out = buildRebasePrompt({
    task: { id: 42, issueNumber: 314, title: "fix: x", body: "## Scope\n\n- [ ] x" },
    branchName: "mullion/task-42",
    worktreePath: "/srv/repo/.mullion-worktrees/mullion-task-42",
    budgetMinutes: 60,
    hasSetupRecipe: false,
    agentCommand: "claude",
    baseRef: "main",
  });

  it("tells the worker to regenerate generated files rather than hand-merge them", () => {
    expect(out).toContain("Generated files are not merged by hand");
    expect(out).toContain("take main's copy");
    expect(out).toContain("git checkout --ours <file>");
    expect(out).toContain("regenerate it with the command");
    expect(out).toContain("AGENTS.md, CONTRIBUTING.md or the file's own header");
    expect(out).toContain("If no regeneration command is documented, say so");
    expect(out).not.toContain("resolve it by hand");
    expect(out).toContain("git grep -nE '^(<<<<<<<|>>>>>>>)'");
  });

  it("runs the gate only after regeneration", () => {
    // Anchor on "Then, after any regeneration": the preamble's own gate bullet
    // matches "verification gate" earlier in the string.
    const gate = out.indexOf("Then, after any regeneration");
    expect(gate).toBeGreaterThan(-1);
    expect(out.indexOf("Generated files are not merged by hand")).toBeLessThan(gate);
  });

  it("names categories of generated file, not one repo's filenames", () => {
    expect(out).toContain("a lockfile");
    expect(out).toContain("import-boundary baseline");
    expect(out).not.toMatch(
      /\.secrets\.baseline|shard_durations\.\w+\.json|import-boundaries\.baseline\.json/,
    );
  });
});

describe("rebase conflict prompts", () => {
  const base = {
    task: { id: 42, issueNumber: 314, title: "fix: x", body: "## Scope\n\n- [ ] x" },
    branchName: "mullion/task-42",
    worktreePath: "/srv/repo/.mullion-worktrees/mullion-task-42",
    budgetMinutes: 60,
    hasSetupRecipe: false,
    agentCommand: "claude",
    baseRef: "main",
    conflicts: {
      paths: ["internal/db/sqlcgen/q.sql.go", "a.txt"],
      generated: ["internal/db/sqlcgen/q.sql.go"],
    },
  };

  it("names a conflicted generated file and the regenerate instruction", () => {
    const out = buildRebasePrompt(base);
    expect(out).toContain("`internal/db/sqlcgen/q.sql.go`");
    expect(out).toContain("generated");
    expect(out).toContain("resolve the source they are generated from");
    expect(out).toContain("regenerate them with the repo's generator");
  });

  it("hints at duplicate migration prefixes and forbids merging the base in", () => {
    for (const out of [
      buildRebasePrompt(base),
      buildMergeConflictPrompt({ ...base, reason: "it conflicts" }),
    ]) {
      expect(out).toContain("duplicate numeric prefixes in migration directories");
      expect(out).toContain("git ls-tree");
      expect(out).toContain("Never merge the base branch");
    }
  });

  it("tells a rebase round what to do when `--continue` cannot sign (#4378)", () => {
    for (const out of [
      buildRebasePrompt(base),
      buildMergeConflictPrompt({ ...base, reason: "it conflicts" }),
    ]) {
      expect(out).toContain("If signing fails on `git rebase --continue`");
      expect(out).toContain("git rebase --abort");
    }
  });

  it("asks the merge-conflict worker to rebase, not merge", () => {
    const out = buildMergeConflictPrompt({ ...base, reason: "it conflicts" });
    expect(out).toContain("rebase mullion/task-42 onto `origin/main`");
    expect(out).not.toMatch(/merge `origin\/main` into/);
  });

  it("says picking up the remote branch is not barred by the branch rule (#4409)", () => {
    expect(buildReviewFeedbackPrompt({ ...base, findings: "x" })).toContain(
      "rule is about branch identity, not this update of your own branch",
    );
  });

  it("replays onto the remote task branch first and names the real base in the ls-tree hint", () => {
    for (const out of [
      buildRebasePrompt(base),
      buildMergeConflictPrompt({ ...base, reason: "it conflicts" }),
    ]) {
      expect(out).toContain("git fetch origin");
      expect(out).toContain("origin/mullion/task-42");
      expect(out).toContain("git ls-tree --name-only origin/main <migrations dir>/");
    }
    expect(buildMergeConflictPrompt({ ...base, reason: "x" })).toContain(
      "that rule is about branch identity",
    );
  });
});
