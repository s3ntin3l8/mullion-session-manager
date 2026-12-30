import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  getDiffStats,
  getDefaultBaseRef,
  getFileDiff,
  clearGitDiffStatsCacheForTests,
  baseRefCacheSizeForTests,
  branchExistsOnOrigin,
} from "../../src/services/git-diff.js";
import { gitEnv } from "../../src/services/git-env.js";
import type * as ChildProcessNs from "node:child_process";

// Passthrough spies, to count the git starts of a default-branch lookup.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessNs>();
  return { ...actual, spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync) };
});

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
}

function initRepo(cwd: string) {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "-b", "main"]);
}

function commitAll(cwd: string, message: string) {
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", message, "--no-verify"]);
}

describe("getDiffStats", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-diff-test-"));
    clearGitDiffStatsCacheForTests();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearGitDiffStatsCacheForTests();
  });

  it("returns null for a non-git-repo directory", async () => {
    expect(await getDiffStats(tmpDir)).toBeNull();
  });

  it("returns null for a relative cwd, even one that would otherwise resolve correctly", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    expect(await getDiffStats(path.relative(process.cwd(), tmpDir))).toBeNull();
  });

  it("returns zero-change stats for a clean repo with nothing to diff against HEAD", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");

    const stats = await getDiffStats(tmpDir);
    expect(stats).toEqual({ filesChanged: 0, insertions: 0, deletions: 0, workflowFiles: [] });
  });

  it("counts insertions/deletions for a modified tracked file (unstaged)", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "one\ntwo\nthree\n");
    commitAll(tmpDir, "initial");

    fs.writeFileSync(path.join(tmpDir, "a.txt"), "one\nTWO\nthree\nfour\n");
    clearGitDiffStatsCacheForTests();

    const stats = await getDiffStats(tmpDir);
    // "two" -> "TWO" is a 1-line delete + 1-line insert; "four" is a pure
    // insert — numstat totals: 2 insertions, 1 deletion, 1 file.
    expect(stats).toEqual({ filesChanged: 1, insertions: 2, deletions: 1, workflowFiles: [] });
  });

  it("counts a staged-but-uncommitted change too (git diff HEAD spans both)", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\n");
    commitAll(tmpDir, "initial");

    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\nb\n");
    git(tmpDir, ["add", "a.txt"]);
    clearGitDiffStatsCacheForTests();

    const stats = await getDiffStats(tmpDir);
    expect(stats).toEqual({ filesChanged: 1, insertions: 1, deletions: 0, workflowFiles: [] });
  });

  it("counts changes across multiple files", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\n");
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "b\n");
    commitAll(tmpDir, "initial");

    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\na2\n");
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "");
    clearGitDiffStatsCacheForTests();

    const stats = await getDiffStats(tmpDir);
    expect(stats).toEqual({ filesChanged: 2, insertions: 1, deletions: 1, workflowFiles: [] });
  });

  it("returns null when there are no commits yet (unborn HEAD)", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");

    expect(await getDiffStats(tmpDir)).toBeNull();
  });

  it("caches results for CACHE_TTL_MS, avoiding a re-spawn on every call", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\n");
    commitAll(tmpDir, "initial");

    const first = await getDiffStats(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\nb\nc\n");
    // No clearGitDiffStatsCacheForTests() here — the cached (zero-change)
    // result should still be served.
    const second = await getDiffStats(tmpDir);
    expect(second).toEqual(first);
    expect(second).toEqual({ filesChanged: 0, insertions: 0, deletions: 0, workflowFiles: [] });
  });

  it("counts branch-wide changes when baseRef is set (issue #262)", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "one\ntwo\nthree\n");
    commitAll(tmpDir, "initial on main");

    git(tmpDir, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "one\ntwo\nthree\nfour\nfive\nsix\n");
    commitAll(tmpDir, "feature commit");
    clearGitDiffStatsCacheForTests();

    // On the feature branch with no uncommitted changes, a no-base call
    // shows zero (nothing to diff against HEAD alone).
    expect(await getDiffStats(tmpDir)).toEqual({
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      workflowFiles: [],
    });

    // With baseRef=main, the diff against the merge-base shows the
    // feature branch's full delta: insertions=3, deletions=0, 1 file.
    expect(await getDiffStats(tmpDir, "main")).toEqual({
      filesChanged: 1,
      insertions: 3,
      deletions: 0,
      workflowFiles: [],
    });
  });

  it("lists changed files under .github/workflows/ so the push gate can see them", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\n");
    commitAll(tmpDir, "initial");
    git(tmpDir, ["checkout", "-b", "feature"]);
    fs.mkdirSync(path.join(tmpDir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".github", "workflows", "ci.yml"), "name: ci\n");
    fs.writeFileSync(path.join(tmpDir, ".github", "dependabot.yml"), "version: 2\n");
    commitAll(tmpDir, "touch ci");

    const stats = await getDiffStats(tmpDir, "main");
    expect(stats?.filesChanged).toBe(2);
    expect(stats?.workflowFiles).toEqual([".github/workflows/ci.yml"]);
  });

  it("sees a workflow file moved into place by a brace-form rename (git mv into .github/workflows)", async () => {
    initRepo(tmpDir);
    fs.mkdirSync(path.join(tmpDir, ".github", "foo"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".github", "foo", "ci.yml"), "name: ci\n");
    commitAll(tmpDir, "initial");
    git(tmpDir, ["checkout", "-b", "feature"]);
    fs.mkdirSync(path.join(tmpDir, ".github", "workflows"), { recursive: true });
    git(tmpDir, ["mv", ".github/foo/ci.yml", ".github/workflows/ci.yml"]);
    commitAll(tmpDir, "move into workflows");

    // numstat would print this as `.github/{foo => workflows}/ci.yml`, which
    // contains no ".github/workflows/" — the path listing must not depend on it.
    const stats = await getDiffStats(tmpDir, "main", { fresh: true });
    expect(stats?.workflowFiles).toContain(".github/workflows/ci.yml");
  });

  it("sees a workflow file renamed out of the directory and one deleted", async () => {
    initRepo(tmpDir);
    fs.mkdirSync(path.join(tmpDir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".github", "workflows", "a.yml"), "name: a\n");
    fs.writeFileSync(path.join(tmpDir, ".github", "workflows", "b.yml"), "name: b\n");
    commitAll(tmpDir, "initial");
    git(tmpDir, ["checkout", "-b", "feature"]);
    fs.mkdirSync(path.join(tmpDir, "docs"), { recursive: true });
    git(tmpDir, ["mv", ".github/workflows/a.yml", "docs/a.yml"]);
    git(tmpDir, ["rm", "-q", ".github/workflows/b.yml"]);
    commitAll(tmpDir, "remove workflows");

    const stats = await getDiffStats(tmpDir, "main", { fresh: true });
    expect(stats?.workflowFiles?.sort()).toEqual([
      ".github/workflows/a.yml",
      ".github/workflows/b.yml",
    ]);
  });

  it("does not treat a look-alike path as a workflow", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\n");
    commitAll(tmpDir, "initial");
    git(tmpDir, ["checkout", "-b", "feature"]);
    fs.mkdirSync(path.join(tmpDir, "x", ".github", "workflows"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".github", "workflows-old"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "x", ".github", "workflows", "n.yml"), "n\n");
    fs.writeFileSync(path.join(tmpDir, ".github", "workflows-old", "o.yml"), "o\n");
    commitAll(tmpDir, "lookalikes");

    expect((await getDiffStats(tmpDir, "main", { fresh: true }))?.workflowFiles).toEqual([]);
  });

  it("fresh bypasses the TTL cache so a just-committed workflow edit is seen", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\n");
    commitAll(tmpDir, "initial");
    git(tmpDir, ["checkout", "-b", "feature"]);
    expect((await getDiffStats(tmpDir, "main"))?.workflowFiles).toEqual([]);

    fs.mkdirSync(path.join(tmpDir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".github", "workflows", "ci.yml"), "name: ci\n");
    commitAll(tmpDir, "touch ci");

    // Within the TTL the default read still serves the stale, workflow-free result.
    expect((await getDiffStats(tmpDir, "main"))?.workflowFiles).toEqual([]);
    expect((await getDiffStats(tmpDir, "main", { fresh: true }))?.workflowFiles).toEqual([
      ".github/workflows/ci.yml",
    ]);
  });

  it("every git shell-out goes through gitEnv() — no GIT_DIR leakage (issue #205)", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\n");
    commitAll(tmpDir, "initial");

    // A leaked GIT_DIR pointed at a different repo would make `git -C
    // tmpDir diff` silently operate on THAT repo instead, regardless of
    // the explicit -C flag — the exact #205 corruption shape. Point it at a
    // throwaway second repo and confirm getDiffStats still reports tmpDir's
    // own (clean) state, proving gitEnv() stripped it.
    const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-diff-decoy-"));
    initRepo(decoyDir);
    fs.writeFileSync(path.join(decoyDir, "decoy.txt"), "decoy\n");
    commitAll(decoyDir, "decoy initial");
    fs.writeFileSync(path.join(decoyDir, "decoy.txt"), "decoy\nchanged\n");

    const savedGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(decoyDir, ".git");
    try {
      clearGitDiffStatsCacheForTests();
      const stats = await getDiffStats(tmpDir);
      expect(stats).toEqual({ filesChanged: 0, insertions: 0, deletions: 0, workflowFiles: [] });
    } finally {
      if (savedGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = savedGitDir;
      fs.rmSync(decoyDir, { recursive: true, force: true });
      clearGitDiffStatsCacheForTests();
    }
  });
});

describe("getDefaultBaseRef", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-default-ref-"));
    clearGitDiffStatsCacheForTests();
  });

  it("caches a resolved ref for 30s and a null only for a few seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      initRepo(tmpDir);
      fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
      commitAll(tmpDir, "initial");
      expect(await getDefaultBaseRef(tmpDir)).toBeNull();
      const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-remote-"));
      execFileSync("git", ["init", "--bare", remoteDir], { stdio: "pipe", env: gitEnv() });
      git(tmpDir, ["remote", "add", "origin", remoteDir]);
      git(tmpDir, ["push", "origin", "main", "--no-verify"]);
      // The null is still cached inside its short window (no re-spawn)...
      expect(await getDefaultBaseRef(tmpDir)).toBeNull();
      // ...and flips once it lapses.
      vi.setSystemTime(Date.now() + 4_000);
      expect(await getDefaultBaseRef(tmpDir)).toBe("origin/main");
      // A resolved ref is served from cache even after the remote ref is gone...
      git(tmpDir, ["update-ref", "-d", "refs/remotes/origin/main"]);
      vi.setSystemTime(Date.now() + 20_000);
      expect(await getDefaultBaseRef(tmpDir)).toBe("origin/main");
      // ...unless the caller asks for a fresh read (the push gates do).
      expect(await getDefaultBaseRef(tmpDir, { fresh: true })).toBeNull();
      // That fresh read replaced the cached answer (now a null).
      git(tmpDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      expect(await getDefaultBaseRef(tmpDir)).toBeNull();
      vi.setSystemTime(Date.now() + 4_000);
      expect(await getDefaultBaseRef(tmpDir)).toBe("origin/main");
      git(tmpDir, ["update-ref", "-d", "refs/remotes/origin/main"]);
      // ...otherwise until its TTL lapses.
      vi.setSystemTime(Date.now() + 31_000);
      expect(await getDefaultBaseRef(tmpDir)).toBeNull();
      fs.rmSync(remoteDir, { recursive: true, force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the cache instead of keeping every cwd forever", async () => {
    // Non-repos resolve to null without spawning git, but each is still cached.
    // Without the cap the map would hold all 300.
    for (let i = 0; i < 300; i++) {
      expect(await getDefaultBaseRef(path.join(tmpDir, `missing-${i}`))).toBeNull();
    }
    expect(baseRefCacheSizeForTests()).toBeLessThanOrEqual(256);
    expect(baseRefCacheSizeForTests()).toBeGreaterThan(200);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns null for a directory that is not a repository, even inside one", async () => {
    expect(await getDefaultBaseRef(tmpDir)).toBeNull();
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    git(tmpDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    fs.mkdirSync(path.join(tmpDir, "sub"));
    expect(await getDefaultBaseRef(path.join(tmpDir, "sub"))).toBeNull();
  });

  it.each([
    ["no remote refs", [], null, null],
    ["origin/HEAD on another branch", ["main", "trunk"], "trunk", "origin/trunk"],
    ["a dangling origin/HEAD", ["main"], "trunk", "origin/main"],
    ["only origin/master", ["master"], null, "origin/master"],
  ])("resolves %s with one git start", async (_, branches, head, expected) => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    for (const b of branches) git(tmpDir, ["update-ref", `refs/remotes/origin/${b}`, "HEAD"]);
    if (head) {
      git(tmpDir, ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${head}`]);
    }
    vi.mocked(spawn).mockClear();
    vi.mocked(spawnSync).mockClear();
    expect(await getDefaultBaseRef(tmpDir)).toBe(expected);
    expect(vi.mocked(spawn).mock.calls.length + vi.mocked(spawnSync).mock.calls.length).toBe(1);
  });
});

describe("getFileDiff", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-file-diff-test-"));
    clearGitDiffStatsCacheForTests();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    clearGitDiffStatsCacheForTests();
  });

  it("returns null for a non-git-repo directory", async () => {
    expect(await getFileDiff(tmpDir, "a.txt")).toBeNull();
  });

  it("returns null for a clean file with no changes", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "line1\nline2\n");
    commitAll(tmpDir, "initial");
    expect(await getFileDiff(tmpDir, "a.txt")).toBeNull();
  });

  it("returns unified diff for a modified tracked file", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "line1\nline2\n");
    commitAll(tmpDir, "initial");
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "line1\nline2-modified\nline3\n");

    const patch = await getFileDiff(tmpDir, "a.txt");
    expect(patch).toBeTruthy();
    expect(patch!).toContain("@@");
    expect(patch!).toContain("-line2");
    expect(patch!).toContain("+line2-modified");
    expect(patch!).toContain("+line3");
  });

  it("returns null for a non-existent file", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a\n");
    commitAll(tmpDir, "initial");
    expect(await getFileDiff(tmpDir, "does-not-exist.txt")).toBeNull();
  });

  it("diffs against baseRef...HEAD when baseRef is set", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "initial\n");
    commitAll(tmpDir, "initial");
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "modified\n");
    commitAll(tmpDir, "second commit");

    // Clean vs HEAD — nothing to diff.
    expect(await getFileDiff(tmpDir, "a.txt")).toBeNull();
    // With baseRef=HEAD~1, diff the second commit's changes.
    const patch = await getFileDiff(tmpDir, "a.txt", "HEAD~1");
    expect(patch).toBeTruthy();
    expect(patch!).toContain("-initial");
    expect(patch!).toContain("+modified");
  });

  it("deduplicates in-flight concurrent calls for the same cwd+path", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "line1\nline2\n");
    commitAll(tmpDir, "initial");
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "line1\nline2-mod\nline3\n");

    const [a, b] = await Promise.all([getFileDiff(tmpDir, "a.txt"), getFileDiff(tmpDir, "a.txt")]);
    expect(a).toBeTruthy();
    expect(a).toBe(b);
  });

  it("returns null for an unborn repository when the file does not exist", async () => {
    initRepo(tmpDir);
    expect(await getFileDiff(tmpDir, "a.txt")).toBeNull();
  });

  it("returns unified diff for an untracked or staged file in an unborn repository", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "new.txt"), "unborn untracked\n");

    const untrackedPatch = await getFileDiff(tmpDir, "new.txt");
    expect(untrackedPatch).toBeTruthy();
    expect(untrackedPatch!).toContain("+unborn untracked");

    fs.writeFileSync(path.join(tmpDir, "staged.txt"), "unborn staged\n");
    git(tmpDir, ["add", "staged.txt"]);
    const stagedPatch = await getFileDiff(tmpDir, "staged.txt");
    expect(stagedPatch).toBeTruthy();
    expect(stagedPatch!).toContain("+unborn staged");
  });

  it("returns unified diff for an untracked new file (including non-ASCII filenames)", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "init.txt"), "hello\n");
    commitAll(tmpDir, "initial");
    fs.writeFileSync(path.join(tmpDir, "untracked.txt"), "new file content\n");
    fs.writeFileSync(path.join(tmpDir, "ä.txt"), "umlaut content\n");

    const patch = await getFileDiff(tmpDir, "untracked.txt");
    expect(patch).toBeTruthy();
    expect(patch!).toContain("--- /dev/null");
    expect(patch!).toContain("+++ b/untracked.txt");
    expect(patch!).toContain("+new file content");

    const umlautPatch = await getFileDiff(tmpDir, "ä.txt");
    expect(umlautPatch).toBeTruthy();
    expect(umlautPatch!).toContain("+umlaut content");
  });
});

describe("branchExistsOnOrigin", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-branch-origin-test-"));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("answers true/false from the remote and null when the remote cannot be asked", async () => {
    const remote = path.join(tmpDir, "remote.git");
    fs.mkdirSync(remote);
    git(remote, ["init", "--bare", "-b", "main"]);
    const cwd = path.join(tmpDir, "clone");
    initRepo(cwd);
    fs.writeFileSync(path.join(cwd, "a.txt"), "a");
    commitAll(cwd, "initial");
    git(cwd, ["remote", "add", "origin", remote]);
    git(cwd, ["push", "origin", "HEAD:refs/heads/mullion/task-1"]);

    expect(await branchExistsOnOrigin(cwd, "mullion/task-1")).toBe(true);
    // A prefix of an existing branch is not that branch.
    expect(await branchExistsOnOrigin(cwd, "mullion/task")).toBe(false);
    expect(await branchExistsOnOrigin(cwd, "mullion/task-2")).toBe(false);
    // Unusable branch name: cannot say.
    expect(await branchExistsOnOrigin(cwd, "--upload-pack=x")).toBeNull();

    // The remote is unreachable: "cannot say", never "not on origin".
    git(cwd, ["config", "remote.origin.url", path.join(tmpDir, "gone.git")]);
    expect(await branchExistsOnOrigin(cwd, "mullion/task-1")).toBeNull();
  });
});
