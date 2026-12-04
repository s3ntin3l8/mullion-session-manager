import { describe, it, expect } from "vitest";
import { MullionHookEmitter, mapToolExecuteAfter } from "./helpers/opencode-emitter.js";

// Worktree and branch detection from opencode's `shell` tool: the command
// parsers and mapToolExecuteAfter.
//
// Split out of opencode-plugin.test.ts (#3704); see its header for how the
// plugin is exercised in-process. The typed view of the plugin's helpers is
// helpers/opencode-emitter.ts.

describe("parseGitWorktreeAdd (issue: sidebar worktree detection)", () => {
  it("extracts branch and worktree path from git worktree add -b", () => {
    expect(
      MullionHookEmitter.parseGitWorktreeAdd("git worktree add -b feat/x /path/wt main"),
    ).toEqual({ branch: "feat/x", worktree: "/path/wt" });
  });

  it("handles -B flag", () => {
    expect(
      MullionHookEmitter.parseGitWorktreeAdd("git worktree add -B feat/x /path/wt main"),
    ).toEqual({ branch: "feat/x", worktree: "/path/wt" });
  });

  it("infers branch from worktree basename when no -b/-B flag", () => {
    expect(MullionHookEmitter.parseGitWorktreeAdd("git worktree add /path/wt")).toEqual({
      branch: "wt",
      worktree: "/path/wt",
    });
  });

  it("infers branch from second positional when no -b/-B flag", () => {
    expect(MullionHookEmitter.parseGitWorktreeAdd("git worktree add /path/wt main")).toEqual({
      branch: "main",
      worktree: "/path/wt",
    });
  });

  it("returns null for non-worktree-add commands", () => {
    expect(MullionHookEmitter.parseGitWorktreeAdd("git status")).toBeNull();
    expect(MullionHookEmitter.parseGitWorktreeAdd("ls -la")).toBeNull();
    expect(MullionHookEmitter.parseGitWorktreeAdd("npm test")).toBeNull();
  });

  it("handles git -C prefix before worktree add", () => {
    expect(
      MullionHookEmitter.parseGitWorktreeAdd("git -C /repo worktree add -b feat/x .worktrees/feat"),
    ).toEqual({ branch: "feat/x", worktree: ".worktrees/feat" });
  });
});

describe("parseGitCheckout (issue: sidebar worktree detection)", () => {
  it("extracts branch from git checkout <name>", () => {
    expect(MullionHookEmitter.parseGitCheckout("git checkout feat/x")).toEqual({
      branch: "feat/x",
    });
  });

  it("extracts branch from git checkout -b <name>", () => {
    expect(MullionHookEmitter.parseGitCheckout("git checkout -b feat/x")).toEqual({
      branch: "feat/x",
    });
  });

  it("extracts branch from git switch <name>", () => {
    expect(MullionHookEmitter.parseGitCheckout("git switch feat/x")).toEqual({
      branch: "feat/x",
    });
  });

  it("extracts branch from git switch -c <name>", () => {
    expect(MullionHookEmitter.parseGitCheckout("git switch -c feat/x")).toEqual({
      branch: "feat/x",
    });
  });

  it("extracts branch from git checkout main", () => {
    expect(MullionHookEmitter.parseGitCheckout("git checkout main")).toEqual({
      branch: "main",
    });
  });

  it("returns null for git checkout . (file restore)", () => {
    expect(MullionHookEmitter.parseGitCheckout("git checkout .")).toBeNull();
  });

  it("returns null for git checkout - (previous branch)", () => {
    expect(MullionHookEmitter.parseGitCheckout("git checkout -")).toBeNull();
  });

  it("returns null for git switch - (previous branch)", () => {
    expect(MullionHookEmitter.parseGitCheckout("git switch -")).toBeNull();
  });

  it("returns null for non-git commands", () => {
    expect(MullionHookEmitter.parseGitCheckout("ls")).toBeNull();
  });
});

describe("splitShellSegments (issue: sidebar worktree detection)", () => {
  it("splits on &&", () => {
    expect(
      MullionHookEmitter.splitShellSegments("mkdir -p wt && git worktree add -b feat/x wt main"),
    ).toEqual(["mkdir -p wt", "git worktree add -b feat/x wt main"]);
  });

  it("splits on ;", () => {
    expect(
      MullionHookEmitter.splitShellSegments("git worktree add -b feat/x wt main; npm test"),
    ).toEqual(["git worktree add -b feat/x wt main", "npm test"]);
  });
});

describe("mapToolExecuteAfter (issue: sidebar worktree detection; v2 `shell` tool)", () => {
  const shell = (command: string, extra: Record<string, unknown> = {}) => ({
    tool: "shell",
    status: "completed",
    input: { command, ...extra },
  });

  it("returns cwd_changed + git_branch for git worktree add", () => {
    expect(
      mapToolExecuteAfter(shell("git worktree add -b feat/x /path/wt main"), "/home/user/project"),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/path/wt" },
      { kind: "git_branch", branch: "feat/x", worktree: "/path/wt" },
    ]);
  });

  it("resolves a relative worktree path against the fallback directory", () => {
    expect(
      mapToolExecuteAfter(
        shell("git worktree add -b feat/x .worktrees/feat main"),
        "/home/user/project",
      ),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/home/user/project/.worktrees/feat" },
      { kind: "git_branch", branch: "feat/x", worktree: "/home/user/project/.worktrees/feat" },
    ]);
  });

  // The tool call's own `workdir` outranks the plugin's directory: the agent
  // may run a command from a different directory than the session's.
  it("resolves a relative worktree path against the call's own workdir when given", () => {
    expect(
      mapToolExecuteAfter(
        shell("git worktree add -b feat/x wt main", { workdir: "/elsewhere" }),
        "/home/user/project",
      ),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/elsewhere/wt" },
      { kind: "git_branch", branch: "feat/x", worktree: "/elsewhere/wt" },
    ]);
  });

  it("returns git_branch for git checkout and git switch", () => {
    expect(mapToolExecuteAfter(shell("git checkout feat/x"), "/p")).toEqual([
      { kind: "git_branch", branch: "feat/x" },
    ]);
    expect(mapToolExecuteAfter(shell("git switch feat/x"), "/p")).toEqual([
      { kind: "git_branch", branch: "feat/x" },
    ]);
  });

  it("returns null for non-shell tools, including 1.x's `bash` name", () => {
    expect(
      mapToolExecuteAfter({ tool: "read", input: { filePath: "/repo/a.ts" } }, "/p"),
    ).toBeNull();
    expect(
      mapToolExecuteAfter({ tool: "bash", input: { command: "git checkout x" } }, "/p"),
    ).toBeNull();
  });

  it("returns null when the shell call itself errored (the branch didn't change)", () => {
    expect(
      mapToolExecuteAfter(
        { tool: "shell", status: "error", input: { command: "git checkout x" } },
        "/p",
      ),
    ).toBeNull();
  });

  it("resolves a RELATIVE workdir against the session directory, not the plugin process's cwd", () => {
    expect(
      mapToolExecuteAfter(
        shell("git worktree add -b feat/x wt main", { workdir: "sub" }),
        "/home/user/project",
      ),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/home/user/project/sub/wt" },
      { kind: "git_branch", branch: "feat/x", worktree: "/home/user/project/sub/wt" },
    ]);
  });

  it("returns null for a missing/malformed event or command", () => {
    expect(mapToolExecuteAfter(null, "/p")).toBeNull();
    expect(mapToolExecuteAfter(undefined, "/p")).toBeNull();
    expect(mapToolExecuteAfter({ tool: "shell", input: {} }, "/p")).toBeNull();
    expect(mapToolExecuteAfter({ tool: "shell", input: { command: "" } }, "/p")).toBeNull();
    expect(mapToolExecuteAfter(shell("echo hi"), "/p")).toBeNull();
  });

  it("picks the last worktree add in a chained command", () => {
    expect(
      mapToolExecuteAfter(
        shell(
          "git worktree add -b old-feat /path/old-wt main && git worktree add -b feat/x /path/wt main",
        ),
        "/home/user/project",
      ),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/path/wt" },
      { kind: "git_branch", branch: "feat/x", worktree: "/path/wt" },
    ]);
  });

  it("ignores -C flags from non-git segments in chained command", () => {
    expect(
      mapToolExecuteAfter(
        shell("my-tool -C some_arg && git worktree add -b feat/x .worktrees/feat"),
        "/home/user/project",
      ),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/home/user/project/.worktrees/feat" },
      { kind: "git_branch", branch: "feat/x", worktree: "/home/user/project/.worktrees/feat" },
    ]);
  });

  it("uses git -C from matching worktree add segment even in chained command", () => {
    expect(
      mapToolExecuteAfter(
        shell("echo hello && git -C /repo worktree add -b feat/x .worktrees/feat"),
        "/home/user/project",
      ),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/repo/.worktrees/feat" },
      { kind: "git_branch", branch: "feat/x", worktree: "/repo/.worktrees/feat" },
    ]);
  });
});
