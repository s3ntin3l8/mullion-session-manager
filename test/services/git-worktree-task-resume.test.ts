import { describe, it, expect, beforeEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import {
  commitWipChanges,
  deriveWorktreePath,
  resumeTaskWorktree,
} from "../../src/services/git-worktree.js";
import { git, commitFile, createRepo, revParse, tempDir } from "../helpers/git-worktree-fixture.js";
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
    repoDir = createRepo();
    tmpDir = path.join(repoDir, ".mullion-worktrees", "wip");
    git(repoDir, ["worktree", "add", "-b", "wip", tmpDir]);
  });

  const committedFiles = () =>
    git(tmpDir, ["ls-tree", "-z", "-r", "--name-only", "HEAD"]).split("\0");
  const changedFiles = () => git(tmpDir, ["show", "--stat", "--pretty=", "HEAD"]);
  const subject = () => git(tmpDir, ["log", "-1", "--pretty=%s"]);

  it("commits as the given identity, and as the host's own without one", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "one");
    await commitWipChanges(tmpDir, undefined, { name: "Ada Lovelace", email: "ada@example.com" });
    const author = () => git(tmpDir, ["log", "-1", "--pretty=%an <%ae>|%cn <%ce>"]);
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
    expect(git(tmpDir, ["status", "--porcelain"])).toBe("");
    expect(subject()).toBe("wip: agent turn ended with uncommitted changes");
    expect(changedFiles()).toContain("a.txt");
    expect(changedFiles()).toContain("new.txt");
  });

  it("does not stage a gitignored file (e.g. a build/test artifact)", async () => {
    commitFile(tmpDir, ".gitignore", "coverage.txt\n");
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "modified");
    fs.writeFileSync(path.join(tmpDir, "coverage.txt"), "should not be committed");

    const result = await commitWipChanges(tmpDir);

    expect(result).toEqual({ committed: true });
    expect(changedFiles()).toContain("a.txt");
    expect(changedFiles()).not.toContain("coverage.txt");
    // Still on disk, still untracked — just never committed.
    expect(fs.existsSync(path.join(tmpDir, "coverage.txt"))).toBe(true);
  });

  // `git ls-tree -z` gives raw names (`git show --stat` C-quotes them).
  it.each([
    ["whose name contains a tab (ls-files -z, PR #726)", "tab\tfile.txt"],
    // `--` ends option parsing but not pathspec magic; needs `:(literal)`.
    ["whose name starts with a pathspec magic character (PR #726)", ":magic.txt"],
    ["with a non-ASCII name", "café.txt"],
  ])("stages an untracked file %s", async (_name, file) => {
    fs.writeFileSync(path.join(tmpDir, file), "content");

    expect(await commitWipChanges(tmpDir)).toEqual({ committed: true });
    expect(committedFiles()).toContain(file);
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

    expect(subject()).toBe("custom salvage message");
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
    tmpDir = createRepo();
    clearGitStatusCacheForTests();
  });

  // The →failed lifecycle: removeWorktreeIfClean removed the worktree directory
  // and deliberately left the branch, and its commit, for a retry. The unslugged
  // `mullion/task-<id>` row is the shape tasks claimed before PR #994 still carry
  // in `branchName`, which TASK_BRANCH_NAME_RE must keep accepting.
  it.each([
    ["a preserved branch", "mullion/task-7-test", "mullion-task-7-test"],
    ["the legacy unslugged mullion/task-<id> form", "mullion/task-99", "mullion-task-99"],
  ])(
    "checks out %s into a fresh worktree at the same deterministic path",
    async (_n, branch, dir) => {
      const throwawayPath = path.join(tempDir(), "throwaway");
      git(tmpDir, ["branch", branch, "main"]);
      git(tmpDir, ["worktree", "add", throwawayPath, branch]);
      commitFile(throwawayPath, "work.txt", "real committed work", "agent did real work");
      git(tmpDir, ["worktree", "remove", throwawayPath]);

      const result = await resumeTaskWorktree(tmpDir, branch);

      expect(result).not.toBeNull();
      expect(result!.branch).toBe(branch);
      expect(path.basename(result!.path)).toBe(dir);
      expect(result!.path).toBe(deriveWorktreePath(tmpDir, branch));
      // The prior commit is there — a real branch checkout, not a fresh branch.
      expect(fs.readFileSync(path.join(result!.path, "work.txt"), "utf8")).toBe(
        "real committed work",
      );
      // Not detached: HEAD resolves to the branch itself.
      expect(git(result!.path, ["symbolic-ref", "HEAD"])).toContain(branch);
    },
  );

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
  });

  it("refuses a branch name outside the mullion/task-<id>-<slug> namespace, even if it exists", async () => {
    git(tmpDir, ["branch", "someone-elses-feature-branch", "main"]);
    const result = await resumeTaskWorktree(tmpDir, "someone-elses-feature-branch");
    expect(result).toBeNull();
  });
});
