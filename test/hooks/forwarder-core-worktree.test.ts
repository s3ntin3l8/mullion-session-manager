import { describe, it, expect } from "vitest";
import {
  detectGitCheckout,
  detectWorktreeAdd,
  formatPostToolUseOutput,
  isUnderDotWt,
  worktreeNudge,
  mapClaudeCodeCwdChanged,
} from "../../src/hooks/forwarder-core.mjs";
import { mapClaudeCodeEvent } from "./helpers/forwarder-mappers.js";

// Worktree and branch detection in the forwarder: the CwdChanged mapper, the
// .wt nudge, and the `git worktree add` / `git checkout` command parsers the
// PostToolUse mappers feed.
//
// Split out of forwarder-core.test.ts (#3704), which keeps the stdin parser,
// the message builder, the reply formatters and the adapters' emits-parity
// check; the mappers' inferred-type casts are in helpers/forwarder-mappers.ts.

describe("mapClaudeCodeCwdChanged (issue: sidebar worktree detection)", () => {
  it("maps new_cwd to a cwd_changed hook message", () => {
    expect(
      mapClaudeCodeCwdChanged({
        old_cwd: "/workspace/src",
        new_cwd: "/workspace/src/components",
      }),
    ).toEqual({ kind: "cwd_changed", cwd: "/workspace/src/components" });
  });

  it("returns null when new_cwd is missing", () => {
    expect(mapClaudeCodeCwdChanged({ old_cwd: "/workspace/src" })).toBeNull();
  });

  it("returns null when new_cwd is not a string", () => {
    expect(mapClaudeCodeCwdChanged({ new_cwd: null })).toBeNull();
  });

  it("returns null for an empty payload", () => {
    expect(mapClaudeCodeCwdChanged({})).toBeNull();
  });
});

describe("worktreeNudge (issue #1979)", () => {
  const bash = (command: string, cwd = "/repo") => ({
    tool_name: "Bash",
    cwd,
    tool_input: { command },
  });

  it("nudges a sibling-directory worktree in a .wt session", () => {
    const nudge = worktreeNudge(
      "claude-code",
      "PostToolUse",
      bash("git worktree add ../repo-wt-x -b feat/x"),
      true,
    );
    expect(nudge).toContain("`/repo-wt-x`");
    expect(nudge).toContain(".wt/<name>");
    expect(nudge).toContain("promote_to_worktree");
  });

  it("nudges Codex and mcode the same way", () => {
    for (const agent of ["codex", "mcode"]) {
      expect(
        worktreeNudge(agent, "PostToolUse", bash("git worktree add .worktrees/x"), true),
      ).toContain("`/repo/.worktrees/x`");
    }
  });

  it("stays quiet for a worktree under .wt/, relative or absolute", () => {
    expect(
      worktreeNudge("claude-code", "PostToolUse", bash("git worktree add .wt/x -b x"), true),
    ).toBeNull();
    expect(
      worktreeNudge(
        "claude-code",
        "PostToolUse",
        bash("cd /elsewhere && git worktree add ../repo/.wt/feat/y"),
        true,
      ),
    ).toBeNull();
  });

  it("stays quiet without the .wt convention, for other agents, kinds and commands", () => {
    const off = bash("git worktree add ../x");
    expect(worktreeNudge("claude-code", "PostToolUse", off, false)).toBeNull();
    expect(worktreeNudge("agy", "PostToolUse", off, true)).toBeNull();
    expect(worktreeNudge("claude-code", "PreToolUse", off, true)).toBeNull();
    expect(worktreeNudge("claude-code", "PostToolUse", bash("git status"), true)).toBeNull();
  });

  it("isUnderDotWt needs a .wt segment with something after it", () => {
    expect(isUnderDotWt("/repo/.wt/x")).toBe(true);
    expect(isUnderDotWt(".wt/feat/x/")).toBe(true);
    expect(isUnderDotWt("/repo/.wt")).toBe(false);
    expect(isUnderDotWt("/repo/foo.wt/x")).toBe(false);
  });

  it("formatPostToolUseOutput has a reply shape only for Claude Code, Codex and mcode", () => {
    expect(formatPostToolUseOutput("codex", "hi")).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "hi" },
    });
    expect(formatPostToolUseOutput("agy", "hi")).toBeNull();
  });
});

describe("detectWorktreeAdd (issue: sidebar worktree detection)", () => {
  it("detects git worktree add with -b flag and returns git_branch", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: "git worktree add -b feat/foo /workspace/.worktrees/foo main" },
      }),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/foo",
      worktree: "/workspace/.worktrees/foo",
    });
  });

  it("detects git worktree add without -b flag, deriving branch from path", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: "git worktree add /workspace/.worktrees/fix-bug" },
      }),
    ).toEqual({
      kind: "git_branch",
      branch: "fix-bug",
      worktree: "/workspace/.worktrees/fix-bug",
    });
  });

  it("detects git worktree add <path> <existing-branch> (no -b flag, trailing commit-ish)", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: "git worktree add /workspace/.worktrees/feat existing-branch" },
      }),
    ).toEqual({
      kind: "git_branch",
      branch: "existing-branch",
      worktree: "/workspace/.worktrees/feat",
    });
  });

  it("detects git worktree add with long flags (--force, --guess-remote)", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: {
          command:
            "git worktree add --force --guess-remote -b feat/bar /workspace/.worktrees/bar origin/main",
        },
      }),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/bar",
      worktree: "/workspace/.worktrees/bar",
    });
  });

  it("returns null for a non-worktree git command", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: "git status" },
      }),
    ).toBeNull();
  });

  // Independent review, PR #466 — a bare `/` worktree path makes
  // path.basename derive an EMPTY branch (path.basename strips trailing
  // separators first, so "/workspace/foo/" still yields "foo" — only an
  // all-slash path collapses to ""; previously returned
  // `{kind: "git_branch", branch: ""}`), which fails hook-protocol.ts's
  // validateGitBranch. Once #462's sibling-forwarding fix started sending
  // this alongside a blocking review_gate, the resulting {error} reply from
  // hooks.ts got misread by runGate as the gate's own decision, silently
  // auto-denying it. Must return null (no branch detected) instead.
  it("returns null rather than an empty branch for a bare / worktree path", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: "git worktree add /" },
      }),
    ).toBeNull();
  });

  // Hermes review, PR #466 — an explicitly empty `-b` branch reaches the
  // same `resolvedBranch.length === 0` guard as the bare-`/` case above,
  // via a different route (branch given directly rather than derived from
  // the worktree path).
  it('returns null rather than an empty branch for git worktree add -b ""', () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: 'git worktree add -b "" /workspace/foo' },
      }),
    ).toBeNull();
  });

  it("returns null for a non-git command", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: "npm test" },
      }),
    ).toBeNull();
  });

  it("returns null for a non-Bash tool", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Write",
        tool_input: { file_path: "/workspace/a.ts" },
      }),
    ).toBeNull();
  });

  it("returns null for an empty command", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: "" },
      }),
    ).toBeNull();
  });

  it("returns null when tool_input is missing entirely", () => {
    expect(detectWorktreeAdd({ tool_name: "Bash" })).toBeNull();
  });

  it("detects git worktree add chained after another command with && (real-world regression case)", () => {
    // Verbatim from a real session transcript that missed detection before
    // segment-splitting: the leading `git fetch` hid the worktree creation.
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: {
          command:
            "git fetch origin main --quiet && git worktree add .worktrees/fix-preview-proxy-forwarded-headers -b fix/preview-proxy-forwarded-headers origin/main",
        },
      }),
    ).toEqual({
      kind: "git_branch",
      branch: "fix/preview-proxy-forwarded-headers",
      worktree: ".worktrees/fix-preview-proxy-forwarded-headers",
    });
  });

  it("resolves a relative worktree path to absolute when resolveCwd is provided", () => {
    expect(
      detectWorktreeAdd(
        {
          tool_name: "Bash",
          tool_input: {
            command: "git worktree add -b feat/x .worktrees/feat/x main",
          },
        },
        "/workspace/repo",
      ),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/x",
      worktree: "/workspace/repo/.worktrees/feat/x",
    });
  });

  it("passes an already-absolute worktree path through unchanged when resolveCwd is provided", () => {
    expect(
      detectWorktreeAdd(
        {
          tool_name: "Bash",
          tool_input: {
            command: "git worktree add -b feat/x /workspace/worktrees/feat/x main",
          },
        },
        "/workspace/repo",
      ),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/x",
      worktree: "/workspace/worktrees/feat/x",
    });
  });

  it("returns the raw worktree path when resolveCwd is not provided (backward compat)", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: {
          command: "git worktree add -b feat/x .worktrees/feat/x main",
        },
      }),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/x",
      worktree: ".worktrees/feat/x",
    });
  });

  it("detects git worktree add chained before another command with && (real-world regression case)", () => {
    // Verbatim from a second real session transcript — the worktree
    // creation is the FIRST segment this time, with unrelated setup after.
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: {
          command:
            "mkdir -p .worktrees && git worktree add -b fix/dock-terminal-webgl-atlas-corruption .worktrees/fix-dock-terminal-webgl-atlas-corruption main",
        },
      }),
    ).toEqual({
      kind: "git_branch",
      branch: "fix/dock-terminal-webgl-atlas-corruption",
      worktree: ".worktrees/fix-dock-terminal-webgl-atlas-corruption",
    });
  });

  it("detects git worktree add after a `;`-separated command", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: "echo starting; git worktree add -b feat/x /tmp/wt/x main" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/x", worktree: "/tmp/wt/x" });
  });

  it("last worktree-add segment wins when a command chains two of them", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: {
          command:
            "git worktree add -b feat/first /tmp/wt/first main && git worktree add -b feat/second /tmp/wt/second main",
        },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/second", worktree: "/tmp/wt/second" });
  });

  it("detects git -C <path> worktree add", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: { command: "git -C /repo worktree add -b feat/y /repo/.worktrees/y main" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/y", worktree: "/repo/.worktrees/y" });
  });

  it("detects git -c <key>=<value> worktree add (config override, common in CI/agent scripts)", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: {
          command: "git -c core.hooksPath=/dev/null worktree add -b feat/z /repo/.worktrees/z main",
        },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/z", worktree: "/repo/.worktrees/z" });
  });

  it("detects git worktree add with multiple leading -c/-C global flags in any order", () => {
    expect(
      detectWorktreeAdd({
        tool_name: "Bash",
        tool_input: {
          command: "git -c a.b=c -C /repo -c d.e=f worktree add -b feat/w /repo/.worktrees/w main",
        },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/w", worktree: "/repo/.worktrees/w" });
  });

  it("returns raw relative path when resolveCwd is provided but a cd precedes the worktree add", () => {
    // When `cd` changes directory before the `git worktree add`,
    // resolveCwd (the starting cwd) is no longer correct for resolution.
    // Returning the raw relative path preserves the pre-resolveCwd behavior:
    // downstream rejects it via the absolute-path guard.
    expect(
      detectWorktreeAdd(
        {
          tool_name: "Bash",
          tool_input: {
            command: "cd /other/dir && git worktree add -b feat/x .worktrees/feat/x main",
          },
        },
        "/workspace/repo",
      ),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/x",
      worktree: ".worktrees/feat/x",
    });
  });

  it("treats cd in a later segment (after the worktree add) as not affecting resolution", () => {
    // `cd` after a matched segment should not block resolution.
    expect(
      detectWorktreeAdd(
        {
          tool_name: "Bash",
          tool_input: {
            command: "git worktree add -b feat/x .worktrees/feat/x main && cd /other/dir",
          },
        },
        "/workspace/repo",
      ),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/x",
      worktree: "/workspace/repo/.worktrees/feat/x",
    });
  });

  it("resolves relative worktree path against git -C target when provided with resolveCwd", () => {
    expect(
      detectWorktreeAdd(
        {
          tool_name: "Bash",
          tool_input: {
            command: "git -C /other/dir worktree add -b feat/x .worktrees/feat/x main",
          },
        },
        "/workspace/repo",
      ),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/x",
      worktree: "/other/dir/.worktrees/feat/x",
    });
  });

  it("resolves relative worktree path against last -C when multiple are given", () => {
    expect(
      detectWorktreeAdd(
        {
          tool_name: "Bash",
          tool_input: {
            command: "git -C /first -C /second worktree add -b feat/x .worktrees/feat/x main",
          },
        },
        "/workspace/repo",
      ),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/x",
      worktree: "/second/.worktrees/feat/x",
    });
  });

  it("passes absolute worktree path through unchanged even with git -C and resolveCwd", () => {
    expect(
      detectWorktreeAdd(
        {
          tool_name: "Bash",
          tool_input: {
            command: "git -C /other/dir worktree add -b feat/x /abs/path main",
          },
        },
        "/workspace/repo",
      ),
    ).toEqual({
      kind: "git_branch",
      branch: "feat/x",
      worktree: "/abs/path",
    });
  });
});

describe("detectGitCheckout (issue: sidebar worktree detection)", () => {
  it("detects git switch <branch> and returns git_branch with no worktree", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git switch feat/foo" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/foo" });
  });

  it("detects git switch -c <branch> (new branch)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git switch -c feat/new" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/new" });
  });

  it("detects git checkout -b <branch> (new branch)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git checkout -b feat/new" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/new" });
  });

  it("detects git checkout <branch> (bare ref switch)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git checkout main" },
      }),
    ).toEqual({ kind: "git_branch", branch: "main" });
  });

  it("returns null for git checkout -- <file> (pathspec restore, not a branch switch)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git checkout -- src/index.ts" },
      }),
    ).toBeNull();
  });

  // Independent review, PR #466 — an explicitly-quoted empty argument
  // survives quote-stripping as an empty string, same hazard class as
  // detectWorktreeAdd's matching test above.
  it('returns null rather than an empty branch for git checkout ""', () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: 'git checkout ""' },
      }),
    ).toBeNull();
  });

  it('returns null rather than an empty branch for git switch ""', () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: 'git switch ""' },
      }),
    ).toBeNull();
  });

  it("returns null for git checkout <ref> <path> (file restore from a ref)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git checkout main src/index.ts" },
      }),
    ).toBeNull();
  });

  it("returns null for git checkout . (discard working-tree changes, not a branch switch)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git checkout ." },
      }),
    ).toBeNull();
  });

  it("returns null for git checkout <file> (restoring a single tracked file)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git checkout package.json" },
      }),
    ).toBeNull();
  });

  it("returns null for git checkout <glob> (pathspec, not a branch name)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git checkout src/*.ts" },
      }),
    ).toBeNull();
  });

  it("still returns a branch for a path-like git switch argument — switch has no file-restore form to be ambiguous with", () => {
    // `git switch` has no file-restore form, so a single positional is
    // always treated as a branch name, even one that looks path-like.
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git switch some.branch" },
      }),
    ).toEqual({ kind: "git_branch", branch: "some.branch" });
  });

  it("detects git checkout - (switch to the previously-checked-out branch)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git checkout -" },
      }),
    ).toEqual({ kind: "git_branch", branch: "-" });
  });

  it("detects git switch - (switch to the previously-checked-out branch)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git switch -" },
      }),
    ).toEqual({ kind: "git_branch", branch: "-" });
  });

  it("returns null for a non-checkout git command", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git status" },
      }),
    ).toBeNull();
  });

  it("returns null for a non-git command", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "npm test" },
      }),
    ).toBeNull();
  });

  it("returns null for a non-Bash tool", () => {
    expect(
      detectGitCheckout({
        tool_name: "Write",
        tool_input: { file_path: "/workspace/a.ts" },
      }),
    ).toBeNull();
  });

  it("returns null for an empty command", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "" },
      }),
    ).toBeNull();
  });

  it("returns null when tool_input is missing entirely", () => {
    expect(detectGitCheckout({ tool_name: "Bash" })).toBeNull();
  });

  it("detects a checkout chained after another command with && (cd X && git checkout Y)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "cd /workspace/project && git checkout feat/chained" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/chained" });
  });

  it("last checkout segment wins when a command chains two of them", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git checkout feat/first && git checkout feat/second" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/second" });
  });

  it("still rejects a file-restore-shaped segment even inside a chained command", () => {
    // A chained command whose git segment is still an ambiguous file-restore
    // form (extension-bearing filename) must not start matching just
    // because segment-splitting was added — same false-positive guard as
    // the un-chained case, applied per segment.
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "npm ci && git checkout package.json" },
      }),
    ).toBeNull();
  });

  it("detects git -C <path> checkout <branch>", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git -C /workspace/project checkout feat/dash-c" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/dash-c" });
  });

  it("detects git -C <path> switch <branch>", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git -C /workspace/project switch feat/dash-c-switch" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/dash-c-switch" });
  });

  it("detects git -c <key>=<value> checkout <branch> (config override, common in CI/agent scripts)", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git -c core.hooksPath=/dev/null checkout feat/config-override" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/config-override" });
  });

  it("detects git checkout with multiple leading -c/-C global flags in any order", () => {
    expect(
      detectGitCheckout({
        tool_name: "Bash",
        tool_input: { command: "git -c a.b=c -C /repo -c d.e=f checkout feat/multi-flag" },
      }),
    ).toEqual({ kind: "git_branch", branch: "feat/multi-flag" });
  });
});

describe("mapClaudeCodeEvent CwdChanged dispatch (issue: sidebar worktree detection)", () => {
  it("dispatches CwdChanged to mapClaudeCodeCwdChanged", () => {
    expect(
      mapClaudeCodeEvent("CwdChanged", {
        old_cwd: "/workspace/src",
        new_cwd: "/workspace/src/lib",
      }),
    ).toEqual({ kind: "cwd_changed", cwd: "/workspace/src/lib" });
  });

  it("still returns null for unrecognized event kinds", () => {
    expect(mapClaudeCodeEvent("SomeFutureKind", {})).toBeNull();
  });
});

describe("mapClaudeCodeEvent cwd piggyback (issue: worktree/branch detection)", () => {
  it("leaves a single-object result untouched when payload has no cwd", () => {
    expect(mapClaudeCodeEvent("Notification", { message: "hi" })).toEqual({
      kind: "notification",
      title: "Claude Code",
      body: "hi",
    });
  });

  it("appends a cwd_changed message when payload.cwd is present, even for an event whose own mapper returns nothing (a PostToolUse with no tool_name)", () => {
    expect(mapClaudeCodeEvent("PostToolUse", { cwd: "/workspace/project" })).toEqual([
      { kind: "cwd_changed", cwd: "/workspace/project" },
    ]);
  });

  it("carries Claude's transcript_path on the piggybacked cwd_changed (issue #2268)", () => {
    expect(
      mapClaudeCodeEvent("PostToolUse", {
        cwd: "/workspace/project",
        transcript_path: "/home/u/.claude/projects/-workspace-project/abc.jsonl",
      }),
    ).toEqual([
      {
        kind: "cwd_changed",
        cwd: "/workspace/project",
        transcriptPath: "/home/u/.claude/projects/-workspace-project/abc.jsonl",
      },
    ]);
    // An empty or non-string value is dropped rather than forwarded.
    expect(
      mapClaudeCodeEvent("PostToolUse", { cwd: "/workspace/project", transcript_path: "" }),
    ).toEqual([{ kind: "cwd_changed", cwd: "/workspace/project" }]);
  });

  it("carries Claude's session_id on the piggybacked cwd_changed, for a restore after a reboot", () => {
    expect(
      mapClaudeCodeEvent("PostToolUse", { cwd: "/workspace/project", session_id: "conv-1" }),
    ).toEqual([{ kind: "cwd_changed", cwd: "/workspace/project", sessionId: "conv-1" }]);
    // An empty or non-string value is dropped rather than forwarded.
    expect(
      mapClaudeCodeEvent("PostToolUse", { cwd: "/workspace/project", session_id: "" }),
    ).toEqual([{ kind: "cwd_changed", cwd: "/workspace/project" }]);
    expect(mapClaudeCodeEvent("PostToolUse", { cwd: "/workspace/project", session_id: 7 })).toEqual(
      [{ kind: "cwd_changed", cwd: "/workspace/project" }],
    );
  });

  it("appends cwd_changed BEFORE a single-object mapped result (Notification)", () => {
    expect(
      mapClaudeCodeEvent("Notification", { message: "hi", cwd: "/workspace/project" }),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/workspace/project" },
      { kind: "notification", title: "Claude Code", body: "hi" },
    ]);
  });

  it("appends cwd_changed BEFORE a git_branch result from PostToolUse, so a fresh worktree's cwd wins over the stale pre-command one", () => {
    const result = mapClaudeCodeEvent("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command: "git worktree add -b feat/x /tmp/wt/x main" },
      cwd: "/workspace/project",
    });
    expect(result).toEqual([
      { kind: "cwd_changed", cwd: "/workspace/project" },
      { kind: "git_branch", branch: "feat/x", worktree: "/tmp/wt/x" },
      { kind: "tool_done", tool: "Bash" },
    ]);
  });

  it("does NOT piggyback for the CwdChanged event itself (its base cwd is the pre-change directory, not new_cwd)", () => {
    expect(
      mapClaudeCodeEvent("CwdChanged", {
        old_cwd: "/workspace/src",
        new_cwd: "/workspace/src/lib",
        cwd: "/workspace/src",
      }),
    ).toEqual({ kind: "cwd_changed", cwd: "/workspace/src/lib" });
  });

  it("ignores an empty-string cwd the same as a missing one", () => {
    expect(mapClaudeCodeEvent("Notification", { message: "hi", cwd: "" })).toEqual({
      kind: "notification",
      title: "Claude Code",
      body: "hi",
    });
  });

  // Issue #462 — SessionStart's own mapper result is a single-object
  // session_start message, the same shape as Notification's above, but
  // SessionStart is special-cased in forward() (forwarder.mjs) to block for
  // a reply rather than fire-and-forget. That branch used to find() only the
  // session_start message and drop everything else in the array — this test
  // covers the mapper-level input to that bug (the array shape it produces),
  // while test/hooks/forwarder.test.ts covers the forwarder.mjs fix itself
  // end-to-end.
  it("appends cwd_changed BEFORE a SessionStart result", () => {
    expect(
      mapClaudeCodeEvent("SessionStart", { source: "startup", cwd: "/workspace/project" }),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/workspace/project" },
      { kind: "session_start", source: "startup" },
    ]);
  });
});
