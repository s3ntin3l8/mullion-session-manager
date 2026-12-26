import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  commitWipChanges,
  deriveWorktreePath,
  resumeTaskWorktree,
} from "../../src/services/git-worktree.js";
import { git, initRepo, commitAll, revParse } from "../helpers/git-worktree-fixture.js";
import { gitEnv } from "../../src/services/git-env.js";
import { clearGitStatusCacheForTests } from "../../src/services/git-status.js";

// #722's investigation (task 213765) — the salvage commit task-reconciler.ts
// makes before failing a task whose worker ended its turn with no commits at
// all, so Retry can actually resume the work instead of finding a dirty
// worktree permanently blocking resumeTaskWorktree's `git worktree add`.
describe("commitWipChanges (#722)", () => {
  let repoDir: string;
  // A linked worktree: the only kind of folder a salvage commits in (#4578).
  let tmpDir: string;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-wip-commit-"));
    initRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "a.txt"), "a");
    commitAll(repoDir, "initial");
    tmpDir = path.join(repoDir, ".mullion-worktrees", "wip");
    git(repoDir, ["worktree", "add", "-b", "wip", tmpDir]);
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it("commits as the given identity, and as the host's own without one", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "one");
    await commitWipChanges(tmpDir, undefined, { name: "Ada Lovelace", email: "ada@example.com" });
    const author = () =>
      execFileSync("git", ["log", "-1", "--pretty=%an <%ae>|%cn <%ce>"], {
        cwd: tmpDir,
        env: gitEnv(),
      })
        .toString()
        .trim();
    expect(author()).toBe("Ada Lovelace <ada@example.com>|Ada Lovelace <ada@example.com>");

    fs.writeFileSync(path.join(tmpDir, "a.txt"), "two");
    await commitWipChanges(tmpDir);
    expect(author()).not.toContain("Ada Lovelace");
  });

  it("commits tracked modifications and untracked-not-ignored files", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "modified");
    fs.writeFileSync(path.join(tmpDir, "new.txt"), "new file");

    const result = await commitWipChanges(tmpDir);

    expect(result).toEqual({ committed: true });
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(status.trim()).toBe("");
    const log = execFileSync("git", ["log", "-1", "--pretty=%s"], {
      cwd: tmpDir,
      env: gitEnv(),
    })
      .toString()
      .trim();
    expect(log).toBe("wip: agent turn ended with uncommitted changes");
    const committedFiles = execFileSync("git", ["show", "--stat", "--pretty=", "HEAD"], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(committedFiles).toContain("a.txt");
    expect(committedFiles).toContain("new.txt");
  });

  it("does not stage a gitignored file (e.g. a build/test artifact)", async () => {
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "coverage.txt\n");
    commitAll(tmpDir, "add gitignore");
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "modified");
    fs.writeFileSync(path.join(tmpDir, "coverage.txt"), "should not be committed");

    const result = await commitWipChanges(tmpDir);

    expect(result).toEqual({ committed: true });
    const committedFiles = execFileSync("git", ["show", "--stat", "--pretty=", "HEAD"], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(committedFiles).toContain("a.txt");
    expect(committedFiles).not.toContain("coverage.txt");
    // Still on disk, still untracked — just never committed.
    expect(fs.existsSync(path.join(tmpDir, "coverage.txt"))).toBe(true);
  });

  it("stages an untracked file whose name contains a tab (Hermes review, PR #726 — ls-files -z, not the C-quoted default form)", async () => {
    fs.writeFileSync(path.join(tmpDir, "tab\tfile.txt"), "content");

    const result = await commitWipChanges(tmpDir);

    expect(result).toEqual({ committed: true });
    // `git ls-tree -z` (not `git show --stat`, whose summary line is always
    // C-quoted for humans regardless of `-z`) gives the raw, unquoted name.
    const committedFiles = execFileSync("git", ["ls-tree", "-z", "-r", "--name-only", "HEAD"], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(committedFiles.split("\0")).toContain("tab\tfile.txt");
  });

  it("stages an untracked file whose name starts with a pathspec magic character (independent review, PR #726 — :(literal) prefix)", async () => {
    // `:` is pathspec magic syntax — `--` ends OPTION parsing but does not
    // disable it, so `git add -- ':magic.txt'` fails with "did not match
    // any files" unless the entry is wrapped in `:(literal)`.
    fs.writeFileSync(path.join(tmpDir, ":magic.txt"), "content");

    const result = await commitWipChanges(tmpDir);

    expect(result).toEqual({ committed: true });
    const committedFiles = execFileSync("git", ["ls-tree", "-z", "-r", "--name-only", "HEAD"], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(committedFiles.split("\0")).toContain(":magic.txt");
  });

  it("stages an untracked file with a non-ASCII name", async () => {
    fs.writeFileSync(path.join(tmpDir, "café.txt"), "content");

    const result = await commitWipChanges(tmpDir);

    expect(result).toEqual({ committed: true });
    const committedFiles = execFileSync("git", ["ls-tree", "-z", "-r", "--name-only", "HEAD"], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(committedFiles.split("\0")).toContain("café.txt");
  });

  it("skips the target repo's own pre-commit hook (--no-verify)", async () => {
    const hookPath = path.join(repoDir, ".git", "hooks", "pre-commit");
    fs.writeFileSync(hookPath, `#!/bin/sh\necho "pre-commit hook ran" >&2\nexit 1\n`, {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "modified");

    const result = await commitWipChanges(tmpDir);

    expect(result).toEqual({ committed: true });
  });

  it("no-ops cleanly (no empty commit) when there is nothing to stage", async () => {
    const before = revParse(tmpDir, "HEAD");

    const result = await commitWipChanges(tmpDir);

    expect(result).toEqual({ committed: false });
    expect(revParse(tmpDir, "HEAD")).toBe(before);
  });

  it("uses a custom commit message when given one", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "modified");

    await commitWipChanges(tmpDir, "custom salvage message");

    const log = execFileSync("git", ["log", "-1", "--pretty=%s"], {
      cwd: tmpDir,
      env: gitEnv(),
    })
      .toString()
      .trim();
    expect(log).toBe("custom salvage message");
  });

  it("returns an error, not committed, for an unsafe (non-absolute) path", async () => {
    const result = await commitWipChanges("relative/path");
    expect(result).toEqual({ committed: false, error: "unsafe path" });
  });

  it("surfaces a real `git add` failure (index locked) as an error, not a silent no-op", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "modified");
    const lockPath = path.join(repoDir, ".git", "worktrees", "wip", "index.lock");
    fs.writeFileSync(lockPath, "");

    try {
      const result = await commitWipChanges(tmpDir);
      expect(result.committed).toBe(false);
      expect(result.error).toBeTruthy();
      expect(result.error).toMatch(/index\.lock/i);
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
  });

  it("surfaces a real `git commit` failure (bad gpg signing key) as an error, not a silent no-op", async () => {
    git(tmpDir, ["config", "commit.gpgsign", "true"]);
    git(tmpDir, ["config", "user.signingkey", "0000000000000000000000000000000000000f"]);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "modified");

    const result = await commitWipChanges(tmpDir);

    expect(result.committed).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.error).not.toMatch(/nothing to commit/i);
  });
});

describe("resumeTaskWorktree (#483)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-resume-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    clearGitStatusCacheForTests();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("checks out a preserved branch (real committed work, worktree already removed) into a fresh worktree at the same deterministic path", async () => {
    // Mirrors the real →failed lifecycle exactly like
    // clearOrphanedTaskWorktree's own "stale branch...resolve manually"
    // test above: removeWorktreeIfClean already cleanly removed the
    // worktree directory, deliberately leaving the branch (and its commit)
    // intact.
    const throwawayPath = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-throwaway-"));
    fs.rmdirSync(throwawayPath);
    const branch = "mullion/task-7-test";
    git(tmpDir, ["branch", branch, "main"]);
    git(tmpDir, ["worktree", "add", throwawayPath, branch]);
    fs.writeFileSync(path.join(throwawayPath, "work.txt"), "real committed work");
    git(throwawayPath, ["add", "-A"]);
    git(throwawayPath, ["commit", "-m", "agent did real work", "--no-verify"]);
    git(tmpDir, ["worktree", "remove", throwawayPath]);

    const result = await resumeTaskWorktree(tmpDir, branch);

    expect(result).not.toBeNull();
    expect(result!.branch).toBe(branch);
    expect(result!.path).toBe(deriveWorktreePath(tmpDir, branch));
    // The prior commit is there — this is a real branch checkout, not a
    // fresh branch from baseRef.
    expect(fs.readFileSync(path.join(result!.path, "work.txt"), "utf8")).toBe(
      "real committed work",
    );
    // A real (non-detached) checkout — HEAD resolves to the branch itself.
    const headRef = execFileSync("git", ["symbolic-ref", "HEAD"], {
      cwd: result!.path,
      env: gitEnv(),
    }).toString();
    expect(headRef).toContain(branch);
  });

  it("returns null when the branch doesn't exist", async () => {
    const result = await resumeTaskWorktree(tmpDir, "mullion/task-999-test");
    expect(result).toBeNull();
  });

  it("returns null when the branch is checked out at a different path (git worktree add refuses without --force)", async () => {
    const branch = "mullion/task-8-test";
    const elsewhere = path.join(tmpDir, "..", `elsewhere-${path.basename(tmpDir)}`);
    git(tmpDir, ["worktree", "add", "-b", branch, elsewhere, "main"]);

    const result = await resumeTaskWorktree(tmpDir, branch);
    expect(result).toBeNull();
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  it("refuses a branch name outside the mullion/task-<id>-<slug> namespace, even if it exists", async () => {
    git(tmpDir, ["branch", "someone-elses-feature-branch", "main"]);
    const result = await resumeTaskWorktree(tmpDir, "someone-elses-feature-branch");
    expect(result).toBeNull();
  });

  // Hermes review (PR #994): an in-flight task stranded in `failed` at
  // deploy time carries the legacy `mullion/task-<id>` shape on its
  // `branchName` column (no DB migration rewrites it). retryTask and
  // attemptAutoRebase hand that stored value to resumeTaskWorktree —
  // the namespace regex MUST accept both shapes or those retry paths
  // silently no-op (`return null`) and the task is stuck until a human
  // intervenes. Pins the fix in `TASK_BRANCH_NAME_RE`'s own
  // `(-.+)?` optional-slug group.
  it("accepts the legacy unslugged mullion/task-<id> form (an in-flight failed task stranded at deploy time)", async () => {
    // Use a numeric task id since the regex's `-\d+` segment requires
    // digits. The "legacy" form here is a real shape pre-PR #994 deploys
    // wrote to the branchName column for every claimed task.
    const legacyBranch = "mullion/task-99";
    // Simulate the →failed lifecycle: create a worktree off the legacy
    // branch name, do some work, then remove JUST the worktree (NOT the
    // branch — removeWorktreeIfClean never deletes the branch, that's
    // exactly the shape a stranded `failed` task presents to a retry).
    const throwawayPath = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-legacy-"));
    fs.rmdirSync(throwawayPath);
    git(tmpDir, ["branch", legacyBranch, "main"]);
    git(tmpDir, ["worktree", "add", throwawayPath, legacyBranch]);
    fs.writeFileSync(path.join(throwawayPath, "work.txt"), "real committed work");
    git(throwawayPath, ["add", "-A"]);
    git(throwawayPath, ["commit", "-m", "agent did real work", "--no-verify"]);
    git(tmpDir, ["worktree", "remove", throwawayPath]);

    const result = await resumeTaskWorktree(tmpDir, legacyBranch);

    expect(result).not.toBeNull();
    expect(result!.branch).toBe(legacyBranch);
    // The path derives from the branch name via sanitizeRefComponent
    // (mullion/task-N → mullion-task-N), so the legacy form lands at
    // a directory that's still inside TASK_WORKTREE_PREFIX.
    expect(path.basename(result!.path)).toBe("mullion-task-99");
    expect(result!.path).toBe(deriveWorktreePath(tmpDir, legacyBranch));
    // The prior commit is there — this is a real branch checkout, not a
    // fresh branch from baseRef.
    expect(fs.readFileSync(path.join(result!.path, "work.txt"), "utf8")).toBe(
      "real committed work",
    );
  });
});
