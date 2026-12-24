import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitEnv } from "../../src/services/git-env.js";
import {
  checkoutBranch,
  createBranch,
  rebaseBranch,
  rebaseRemoteBranch,
} from "../../src/services/git-branch-ops.js";
import {
  runWorktreeAdd,
  WORKTREE_ADD_TIMEOUT_MESSAGE,
} from "../../src/services/git-worktree-failed-add.js";
import type * as FailedAdd from "../../src/services/git-worktree-failed-add.js";
import { runGitResult } from "../../src/services/git-run.js";
import type * as GitRun from "../../src/services/git-run.js";
import { GENERATED_SCAN_BUDGET_MS } from "../../src/services/git-worktree-timeouts.js";

// The real git, except where a test makes a command take long.
vi.mock("../../src/services/git-run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitRun>();
  return { ...actual, runGitResult: vi.fn(actual.runGitResult) };
});

// The real add, except where a test makes one time out.
vi.mock("../../src/services/git-worktree-failed-add.js", async (importOriginal) => {
  const actual = await importOriginal<typeof FailedAdd>();
  return { ...actual, runWorktreeAdd: vi.fn(actual.runWorktreeAdd) };
});

// Real repos, not a mocked spawn: what these guard is git's own behavior (a
// dirty tree, a conflicting rebase, a branch held by another worktree).

let root: string;
let origin: string;
let repo: string;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
}

function commit(cwd: string, file: string, content: string, message: string): void {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, ["add", "-A"]);
  // The identity comes from test/setup.ts's GIT_AUTHOR_*/GIT_COMMITTER_* env.
  git(cwd, ["commit", "-q", "-m", message, "--no-verify"]);
}

const head = (cwd: string) => git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "git-branch-ops-"));
  origin = path.join(root, "origin.git");
  repo = path.join(root, "repo");
  git(root, ["init", "-q", "--bare", "-b", "main", origin]);
  git(root, ["clone", "-q", origin, repo]);
  git(repo, ["checkout", "-q", "-b", "main"]);
  commit(repo, "a.txt", "one\n", "initial");
  git(repo, ["push", "-q", "-u", "origin", "main"]);
  git(repo, ["remote", "set-head", "origin", "main"]);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("checkoutBranch", () => {
  it("refuses a non-repo, a bad name and the current branch", async () => {
    expect(await checkoutBranch(root, "main")).toEqual({ ok: false, reason: "not-a-repo" });
    expect(await checkoutBranch(repo, "-x")).toEqual({ ok: false, reason: "invalid-name" });
    expect(await checkoutBranch(repo, "main")).toEqual({ ok: false, reason: "already-current" });
  });

  it("refuses revision syntax that is not a branch name", async () => {
    for (const ref of ["HEAD", "@", "main@{1}"]) {
      expect(await checkoutBranch(repo, ref)).toEqual({ ok: false, reason: "invalid-name" });
    }
    expect(await createBranch(repo, "x", "main@{0}")).toMatchObject({ reason: "invalid-name" });
    expect(await rebaseBranch(repo, "@")).toMatchObject({ reason: "invalid-name" });
  });

  it("switches to a local branch", async () => {
    git(repo, ["branch", "feature"]);
    expect(await checkoutBranch(repo, "feature")).toEqual({ ok: true });
    expect(head(repo)).toBe("feature");
  });

  it("creates a branch that only exists on origin, tracking it", async () => {
    git(repo, ["push", "-q", "origin", "main:remote-only"]);
    git(repo, ["fetch", "-q"]);
    expect(await checkoutBranch(repo, "remote-only")).toEqual({ ok: true });
    expect(head(repo)).toBe("remote-only");
    expect(git(repo, ["rev-parse", "--abbrev-ref", "@{u}"])).toBe("origin/remote-only");
  });

  it("refuses an unknown branch", async () => {
    expect(await checkoutBranch(repo, "nope")).toEqual({ ok: false, reason: "no-such-branch" });
  });

  it("refuses on a dirty tree, untracked files included, and leaves it alone", async () => {
    git(repo, ["branch", "feature"]);
    fs.writeFileSync(path.join(repo, "new.txt"), "x");
    expect(await checkoutBranch(repo, "feature")).toMatchObject({
      ok: false,
      reason: "dirty-tree",
    });
    expect(head(repo)).toBe("main");
    expect(fs.existsSync(path.join(repo, "new.txt"))).toBe(true);
  });

  it("refuses a branch another worktree holds", async () => {
    const wt = path.join(root, "wt");
    git(repo, ["worktree", "add", "-q", "-b", "held", wt]);
    expect(await checkoutBranch(repo, "held")).toEqual({
      ok: false,
      reason: "checked-out",
      detail: fs.realpathSync(wt),
    });
  });
});

describe("createBranch", () => {
  it("creates a branch from a remote-tracking ref without an upstream, leaving HEAD", async () => {
    expect(await createBranch(repo, "topic", "origin/main")).toEqual({ ok: true });
    expect(head(repo)).toBe("main");
    expect(git(repo, ["rev-parse", "topic"])).toBe(git(repo, ["rev-parse", "origin/main"]));
    expect(() => git(repo, ["rev-parse", "--abbrev-ref", "topic@{u}"])).toThrow();
  });

  it("creates on a dirty tree when it does not switch", async () => {
    fs.writeFileSync(path.join(repo, "a.txt"), "changed\n");
    expect(await createBranch(repo, "topic", "main")).toEqual({ ok: true });
  });

  it("switches to the new branch with checkout, and refuses that on a dirty tree", async () => {
    expect(await createBranch(repo, "topic", "main", { checkout: true })).toEqual({ ok: true });
    expect(head(repo)).toBe("topic");

    fs.writeFileSync(path.join(repo, "a.txt"), "changed\n");
    expect(await createBranch(repo, "topic2", "main", { checkout: true })).toMatchObject({
      ok: false,
      reason: "dirty-tree",
    });
    expect(head(repo)).toBe("topic");
    expect(() => git(repo, ["rev-parse", "--verify", "refs/heads/topic2"])).toThrow();
  });

  it("refuses an existing name, a bad name or start point, and an unknown start point", async () => {
    expect(await createBranch(root, "x", "main")).toEqual({ ok: false, reason: "not-a-repo" });
    expect(await createBranch(repo, "main", "main")).toEqual({
      ok: false,
      reason: "already-exists",
    });
    expect(await createBranch(repo, "a b", "main")).toEqual({ ok: false, reason: "invalid-name" });
    // Passes the cheap validator, fails git's own ref-format rules.
    expect(await createBranch(repo, "x.lock", "main")).toEqual({
      ok: false,
      reason: "invalid-name",
    });
    expect(await createBranch(repo, "x", "HEAD~1")).toMatchObject({ reason: "invalid-name" });
    expect(await createBranch(repo, "x", "nope")).toEqual({
      ok: false,
      reason: "no-such-ref",
      detail: "nope",
    });
  });
});

describe("rebaseBranch", () => {
  // `feature` forks from main; main then moves on in origin.
  function divergeOnOrigin(file: string, mainContent: string) {
    git(repo, ["checkout", "-q", "-b", "feature"]);
    commit(repo, "feature.txt", "f\n", "feature work");
    git(repo, ["checkout", "-q", "main"]);
    commit(repo, file, mainContent, "main moves");
    git(repo, ["push", "-q", "origin", "main"]);
    git(repo, ["reset", "-q", "--hard", "HEAD~1"]);
    git(repo, ["checkout", "-q", "feature"]);
  }

  it("refuses a non-repo, a detached HEAD, a dirty tree and a bad onto", async () => {
    expect(await rebaseBranch(root)).toEqual({ ok: false, reason: "not-a-repo" });
    expect(await rebaseBranch(repo, "a..b")).toMatchObject({ reason: "invalid-name" });
    fs.writeFileSync(path.join(repo, "a.txt"), "dirty\n");
    expect(await rebaseBranch(repo)).toMatchObject({ ok: false, reason: "dirty-tree" });
    git(repo, ["checkout", "-q", "--", "a.txt"]);
    git(repo, ["checkout", "-q", "--detach"]);
    expect(await rebaseBranch(repo)).toEqual({ ok: false, reason: "detached-head" });
  });

  it("rebases onto origin/<default> when the branch has no upstream", async () => {
    divergeOnOrigin("b.txt", "main\n");
    const result = await rebaseBranch(repo);
    expect(result).toEqual({ ok: true, detail: "origin/main" });
    expect(head(repo)).toBe("feature");
    expect(git(repo, ["merge-base", "--is-ancestor", "origin/main", "HEAD"])).toBe("");
  });

  it("prefers the upstream, and reports a branch already on top of it", async () => {
    expect(await rebaseBranch(repo)).toEqual({
      ok: true,
      reason: "already-up-to-date",
      detail: "origin/main",
    });
  });

  it("rebases onto a diverged remote head first, then onto the base, with no merge commit", async () => {
    git(repo, ["checkout", "-q", "-b", "feature"]);
    commit(repo, "feature.txt", "f\n", "feature work");
    git(repo, ["push", "-q", "origin", "feature"]);
    // Another host pushes a commit this checkout lacks, while a local one is unpushed.
    commit(repo, "remote.txt", "r\n", "remote-only commit");
    git(repo, ["push", "-q", "origin", "feature"]);
    git(repo, ["reset", "-q", "--hard", "HEAD~1"]);
    commit(repo, "local.txt", "l\n", "local-only commit");
    git(repo, ["checkout", "-q", "main"]);
    commit(repo, "b.txt", "main\n", "main moves");
    git(repo, ["push", "-q", "origin", "main"]);
    git(repo, ["checkout", "-q", "feature"]);

    expect(await rebaseBranch(repo, "origin/main")).toEqual({ ok: true, detail: "origin/main" });

    const subjects = git(repo, ["log", "--format=%s", "origin/main..HEAD"]).split("\n");
    expect(subjects).toEqual(["local-only commit", "remote-only commit", "feature work"]);
    expect(git(repo, ["merge-base", "--is-ancestor", "origin/main", "HEAD"])).toBe("");
    // Updating the branch never creates a commit with two parents.
    expect(git(repo, ["rev-list", "--merges", "origin/main..HEAD"])).toBe("");
  });

  it("names a conflicted generated file so the worker regenerates instead of hand-merging", async () => {
    git(repo, ["checkout", "-q", "-b", "feature"]);
    fs.writeFileSync(
      path.join(repo, "gen.sql.go"),
      "// Code generated by sqlc. DO NOT EDIT.\nfeature\n",
    );
    commit(repo, "a.txt", "feature side\n", "feature edits both");
    git(repo, ["checkout", "-q", "main"]);
    fs.writeFileSync(
      path.join(repo, "gen.sql.go"),
      "// Code generated by sqlc. DO NOT EDIT.\nmain\n",
    );
    commit(repo, "a.txt", "main side\n", "main edits both");
    git(repo, ["checkout", "-q", "feature"]);

    const result = await rebaseBranch(repo, "main");
    expect(result).toMatchObject({ ok: false, reason: "conflicts" });
    expect(result.conflicts).toEqual(expect.arrayContaining(["a.txt"]));
    expect(result.generated).toEqual(result.conflicts?.filter((f) => f === "gen.sql.go"));
    expect(result.generated).not.toContain("a.txt");
  });

  it("aborts a conflicting rebase and returns the conflicting files", async () => {
    git(repo, ["checkout", "-q", "-b", "feature"]);
    commit(repo, "a.txt", "feature side\n", "feature edits a");
    const before = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "main"]);
    commit(repo, "a.txt", "main side\n", "main edits a");
    git(repo, ["checkout", "-q", "feature"]);

    expect(await rebaseBranch(repo, "main")).toEqual({
      ok: false,
      reason: "conflicts",
      detail: "main",
      conflicts: ["a.txt"],
    });
    // Back exactly where it was: same commit, same branch, nothing mid-rebase.
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(before);
    expect(head(repo)).toBe("feature");
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(fs.existsSync(path.join(repo, ".git", "rebase-merge"))).toBe(false);
  });

  it("falls back to origin/<default> when the upstream branch is gone", async () => {
    git(repo, ["checkout", "-q", "-b", "merged"]);
    commit(repo, "m.txt", "m\n", "merged work");
    git(repo, ["push", "-q", "-u", "origin", "merged"]);
    git(repo, ["push", "-q", "origin", "--delete", "merged"]);
    expect(await rebaseBranch(repo)).toEqual({
      ok: true,
      reason: "already-up-to-date",
      detail: "origin/main",
    });
  });

  it("refuses while a rebase is paused at a break step", async () => {
    git(repo, ["checkout", "-q", "-b", "paused"]);
    commit(repo, "p.txt", "p\n", "paused work");
    execFileSync("git", ["rebase", "-i", "main"], {
      cwd: repo,
      stdio: "pipe",
      env: { ...gitEnv(), GIT_SEQUENCE_EDITOR: "sed -i '1i break'" },
    });
    expect(await rebaseBranch(repo)).toEqual({ ok: false, reason: "operation-in-progress" });
    git(repo, ["rebase", "--abort"]);
  });

  it("refuses while a conflicted rebase of either backend, or a killed one, is stopped", async () => {
    git(repo, ["checkout", "-q", "-b", "feature"]);
    commit(repo, "a.txt", "feature side\n", "feature edits a");
    git(repo, ["checkout", "-q", "main"]);
    commit(repo, "a.txt", "main side\n", "main edits a");
    git(repo, ["checkout", "-q", "feature"]);
    for (const backend of ["--apply", "--merge"]) {
      expect(() => git(repo, ["rebase", backend, "main"])).toThrow();
      expect(await rebaseBranch(repo)).toEqual({ ok: false, reason: "operation-in-progress" });
      git(repo, ["rebase", "--abort"]);
    }
    // Killed mid-way: the state directory survives, REBASE_HEAD does not.
    expect(() => git(repo, ["rebase", "--merge", "main"])).toThrow();
    fs.rmSync(path.join(repo, ".git", "REBASE_HEAD"));
    expect(await checkoutBranch(repo, "main")).toEqual({
      ok: false,
      reason: "operation-in-progress",
    });
    git(repo, ["rebase", "--abort"]);
    expect(await checkoutBranch(repo, "main")).toEqual({ ok: true });
  });

  it("refuses when nothing to rebase onto exists", async () => {
    git(repo, ["checkout", "-q", "-b", "lonely"]);
    git(repo, ["remote", "remove", "origin"]);
    expect(await rebaseBranch(repo)).toEqual({ ok: false, reason: "no-base" });
    expect(await rebaseBranch(repo, "nope")).toEqual({
      ok: false,
      reason: "no-such-ref",
      detail: "nope",
    });
  });

  it("refuses while a merge is stopped mid-way", async () => {
    git(repo, ["checkout", "-q", "-b", "feature"]);
    commit(repo, "a.txt", "feature side\n", "feature edits a");
    git(repo, ["checkout", "-q", "main"]);
    commit(repo, "a.txt", "main side\n", "main edits a");
    try {
      git(repo, ["merge", "feature"]);
    } catch {
      // the conflict is the point
    }
    git(repo, ["add", "-A"]);
    expect(await rebaseBranch(repo)).toEqual({ ok: false, reason: "operation-in-progress" });
    expect(await checkoutBranch(repo, "feature")).toEqual({
      ok: false,
      reason: "operation-in-progress",
    });
  });
});

describe("rebaseRemoteBranch", () => {
  it("rebases origin/<branch> onto origin/<onto> with linear history even when a dirty worktree holds <branch>", async () => {
    const branch = "mullion/task-1-dirty";
    git(repo, ["checkout", "-q", "-b", branch]);
    commit(repo, "feature.txt", "feature\n", "feature commit");
    git(repo, ["push", "-q", "-u", "origin", branch]);
    const oldRemoteHead = git(repo, ["rev-parse", "HEAD"]);

    // Advance origin/main behind the feature branch.
    const other = path.join(root, "other");
    git(root, ["clone", "-q", origin, other]);
    commit(other, "main.txt", "main change\n", "main commit");
    git(other, ["push", "-q", "origin", "main"]);
    const mainTip = git(other, ["rev-parse", "HEAD"]);

    // Leave a dirty/untracked worktree holding `branch`.
    const dirtyWt = path.join(root, "dirty-wt");
    git(repo, ["checkout", "-q", "main"]);
    git(repo, ["worktree", "add", "-q", dirtyWt, branch]);
    fs.writeFileSync(path.join(dirtyWt, "scratch.txt"), "keep me\n");

    const res = await rebaseRemoteBranch(repo, branch, "main");
    expect(res.ok).toBe(true);
    expect(res.remoteHeadSha).toBe(oldRemoteHead);
    expect(res.headSha).toBeTruthy();

    // Linear history: single parent pointing to origin/main.
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", res.headSha!]).split(" ");
    expect(parents).toHaveLength(2);
    expect(parents[1]).toBe(mainTip);

    // The leftover dirty worktree and its untracked file are untouched.
    expect(fs.readFileSync(path.join(dirtyWt, "scratch.txt"), "utf8")).toBe("keep me\n");
    expect(git(dirtyWt, ["rev-parse", "HEAD"])).toBe(oldRemoteHead);
    // No temporary worktree left behind.
    expect(git(repo, ["worktree", "list"])).not.toContain("mullion-rebase-");
  });

  it("reports a timed-out worktree add and leaves no temporary worktree", async () => {
    const branch = "mullion/task-4-slow";
    git(repo, ["checkout", "-q", "-b", branch]);
    commit(repo, "feature.txt", "feature\n", "feature commit");
    git(repo, ["push", "-q", "-u", "origin", branch]);
    git(repo, ["checkout", "-q", "main"]);
    commit(repo, "main.txt", "main change\n", "main commit");
    git(repo, ["push", "-q", "origin", "main"]);

    // What a killed add leaves: the directory and a locked registration.
    let tmpDir = "";
    vi.mocked(runWorktreeAdd).mockImplementationOnce(async (cwd, args) => {
      tmpDir = args.at(-2)!;
      git(cwd, args);
      git(cwd, ["worktree", "lock", tmpDir]);
      return { code: null, stdout: "", stderr: "Preparing worktree", timedOut: true };
    });

    expect(await rebaseRemoteBranch(repo, branch, "main")).toEqual({
      ok: false,
      reason: "failed",
      detail: WORKTREE_ADD_TIMEOUT_MESSAGE,
    });
    expect(tmpDir).toContain("mullion-rebase-");
    expect(fs.existsSync(tmpDir)).toBe(false);
    expect(git(repo, ["worktree", "list"])).not.toContain("mullion-rebase-");
  });

  it("stops looking for generated files once the scan budget is spent", async () => {
    const branch = "mullion/task-5-generated";
    const files = ["a.go", "b.go", "c.go"];
    const writeAll = (body: string) => {
      for (const file of files) {
        fs.writeFileSync(path.join(repo, file), `// Code generated. DO NOT EDIT.\n${body}\n`);
      }
      git(repo, ["add", ...files]);
      git(repo, ["commit", "-q", "-m", body]);
    };
    git(repo, ["checkout", "-q", "-b", branch]);
    writeAll("branch");
    git(repo, ["push", "-q", "-u", "origin", branch]);
    git(repo, ["checkout", "-q", "main"]);
    writeAll("main");
    git(repo, ["push", "-q", "origin", "main"]);

    // Each blob read "takes" 60% of the budget: two start, the third does not.
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const real = vi.mocked(runGitResult).getMockImplementation()!;
    vi.mocked(runGitResult).mockImplementation(async (opts) => {
      if (opts.args[0] === "show") now += 0.6 * GENERATED_SCAN_BUDGET_MS;
      return real(opts);
    });
    try {
      const res = await rebaseRemoteBranch(repo, branch, "main");
      expect(res.conflicts).toEqual(files);
      expect(res.generated).toEqual(["a.go", "b.go"]);
    } finally {
      clock.mockRestore();
      vi.mocked(runGitResult).mockImplementation(real);
    }
  });

  it("reports already-up-to-date when origin/<onto> is already an ancestor of origin/<branch>", async () => {
    const branch = "mullion/task-2-current";
    git(repo, ["checkout", "-q", "-b", branch]);
    commit(repo, "feature.txt", "feature\n", "feature commit");
    git(repo, ["push", "-q", "-u", "origin", branch]);

    const res = await rebaseRemoteBranch(repo, branch, "main");
    expect(res).toEqual({ ok: true, reason: "already-up-to-date", detail: "main" });
  });

  it("returns conflicts and cleans up the temp worktree when rebasing fails", async () => {
    const branch = "mullion/task-3-conflict";
    git(repo, ["checkout", "-q", "-b", branch]);
    commit(repo, "a.txt", "branch side\n", "branch edits a");
    git(repo, ["push", "-q", "-u", "origin", branch]);

    const other = path.join(root, "other");
    git(root, ["clone", "-q", origin, other]);
    commit(other, "a.txt", "main side\n", "main edits a");
    git(other, ["push", "-q", "origin", "main"]);

    const res = await rebaseRemoteBranch(repo, branch, "main");
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("conflicts");
    expect(res.conflicts).toEqual(["a.txt"]);
    expect(git(repo, ["worktree", "list"])).not.toContain("mullion-rebase-");
  });
});
