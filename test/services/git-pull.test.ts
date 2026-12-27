import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { isLockError, runGitPull } from "../../src/services/git-pull.js";
import { gitEnv } from "../../src/services/git-env.js";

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

describe("runGitPull (issue #745)", () => {
  let tmpDir: string;
  let remoteDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-pull-local-"));
    remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-pull-remote-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
  });

  it("returns not-a-repo for a non-git-repo directory", async () => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "git-pull-non-repo-"));
    try {
      expect(await runGitPull(nonGit)).toEqual({ pulled: false, reason: "not-a-repo" });
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
    }
  });

  it("returns not-a-repo for a relative cwd", async () => {
    initRepo(tmpDir);
    expect(await runGitPull(path.relative(process.cwd(), tmpDir))).toEqual({
      pulled: false,
      reason: "not-a-repo",
    });
  });

  it("returns unborn-head for a repository with no commits", async () => {
    initRepo(tmpDir);
    const result = await runGitPull(tmpDir);
    expect(result).toEqual({
      pulled: false,
      reason: "unborn-head",
      detail: "Current branch has no commits",
      branch: "main",
    });
  });

  it("returns detached-head when HEAD is detached", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "file.txt"), "hello");
    commitAll(tmpDir, "commit 1");
    git(tmpDir, ["checkout", "--detach"]);

    const result = await runGitPull(tmpDir);
    expect(result).toEqual({
      pulled: false,
      reason: "detached-head",
      detail: "Cannot pull with detached HEAD",
    });
  });

  it("returns dirty-tree when working tree has uncommitted modifications", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "file.txt"), "hello");
    commitAll(tmpDir, "commit 1");
    fs.writeFileSync(path.join(tmpDir, "file.txt"), "modified");

    const result = await runGitPull(tmpDir);
    expect(result).toEqual({
      branch: "main",
      pulled: false,
      reason: "dirty-tree",
      detail: "Uncommitted changes: file.txt",
    });
  });

  describe("untracked files", () => {
    function cloneBehindUpstream(incoming: string[]) {
      initRepo(remoteDir);
      fs.writeFileSync(path.join(remoteDir, "file.txt"), "v1");
      commitAll(remoteDir, "base commit");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      git(os.tmpdir(), ["clone", remoteDir, path.basename(tmpDir)]);
      for (const file of incoming) fs.writeFileSync(path.join(remoteDir, file), "theirs");
      commitAll(remoteDir, "second commit");
    }
    const write = (file: string, content: string) =>
      fs.writeFileSync(path.join(tmpDir, file), content);
    const read = (file: string) => fs.readFileSync(path.join(tmpDir, file), "utf8");
    const head = () =>
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpDir, env: gitEnv() }).toString();

    it("pulls past an unrelated untracked file and leaves it as it was", async () => {
      cloneBehindUpstream(["new.txt"]);
      write(".DS_Store", "finder");
      expect(await runGitPull(tmpDir)).toEqual({ pulled: true, branch: "main" });
      expect(read("new.txt")).toBe("theirs");
      expect(read(".DS_Store")).toBe("finder");
    });

    it("names the files the pull would overwrite, and never calls it cut off", async () => {
      cloneBehindUpstream(["a.txt", "b.txt", "c.txt", "d.txt", "a-é.txt"]);
      for (const file of ["a.txt", "b.txt", "c.txt", "d.txt", "a-é.txt"]) write(file, "mine");
      const before = head();
      const refused = {
        branch: "main",
        pulled: false,
        reason: "dirty-tree",
        detail: "Untracked files in the way: a-é.txt, a.txt, b.txt and 2 more",
      };
      expect(await runGitPull(tmpDir)).toEqual(refused);
      expect(await runGitPull(tmpDir)).toEqual(refused);
      expect(head()).toBe(before);
      expect(read("a.txt")).toBe("mine");
    });

    it("is not cut off either when a lock stops the merge", async () => {
      cloneBehindUpstream(["new.txt"]);
      write("new.txt", "mine");
      const lock = path.join(tmpDir, ".git", "index.lock");
      fs.writeFileSync(lock, "");
      expect(await runGitPull(tmpDir)).toMatchObject({ reason: "busy" });
      fs.rmSync(lock);
      expect(await runGitPull(tmpDir)).toMatchObject({ reason: "dirty-tree" });
      expect(read("new.txt")).toBe("mine");
    }, 20_000);

    it("names only the modified file when an untracked one sits next to it", async () => {
      cloneBehindUpstream(["new.txt"]);
      write("file.txt", "modified");
      write(".DS_Store", "finder");
      expect(await runGitPull(tmpDir)).toMatchObject({
        reason: "dirty-tree",
        detail: "Uncommitted changes: file.txt",
      });
    });
  });

  it("returns no-upstream when current branch has no tracking branch configured", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "file.txt"), "hello");
    commitAll(tmpDir, "commit 1");

    const result = await runGitPull(tmpDir);
    expect(result).toEqual({
      branch: "main",
      pulled: false,
      reason: "no-upstream",
      detail: "No upstream tracking branch configured",
    });
  });

  it("returns already-up-to-date when local and upstream are at the same commit", async () => {
    // Set up a bare remote
    initRepo(remoteDir);
    fs.writeFileSync(path.join(remoteDir, "file.txt"), "remote v1");
    commitAll(remoteDir, "commit 1");

    // Clone into tmpDir
    fs.rmSync(tmpDir, { recursive: true, force: true });
    git(os.tmpdir(), ["clone", remoteDir, path.basename(tmpDir)]);

    const result = await runGitPull(tmpDir);
    expect(result).toEqual({
      branch: "main",
      pulled: true,
      reason: "already-up-to-date",
    });
  });

  it("fast-forwards successfully when upstream has new commits", async () => {
    // Set up remote repo
    initRepo(remoteDir);
    fs.writeFileSync(path.join(remoteDir, "file.txt"), "remote v1");
    commitAll(remoteDir, "commit 1");

    // Clone into tmpDir
    fs.rmSync(tmpDir, { recursive: true, force: true });
    git(os.tmpdir(), ["clone", remoteDir, path.basename(tmpDir)]);

    // Push new commit to remote
    fs.writeFileSync(path.join(remoteDir, "file.txt"), "remote v2");
    commitAll(remoteDir, "commit 2");

    const result = await runGitPull(tmpDir);
    expect(result).toEqual({ pulled: true, branch: "main" });

    // Verify local file content updated
    expect(fs.readFileSync(path.join(tmpDir, "file.txt"), "utf8")).toBe("remote v2");
  });

  it("refuses with not-fast-forward when local and upstream have diverged", async () => {
    // Set up remote repo
    initRepo(remoteDir);
    fs.writeFileSync(path.join(remoteDir, "file.txt"), "base");
    commitAll(remoteDir, "base commit");

    // Clone into tmpDir
    fs.rmSync(tmpDir, { recursive: true, force: true });
    git(os.tmpdir(), ["clone", remoteDir, path.basename(tmpDir)]);

    // Create local commit
    fs.writeFileSync(path.join(tmpDir, "local.txt"), "local commit");
    commitAll(tmpDir, "local commit");

    // Create different upstream commit
    fs.writeFileSync(path.join(remoteDir, "remote.txt"), "remote commit");
    commitAll(remoteDir, "remote commit");

    const result = await runGitPull(tmpDir);
    expect(result).toEqual({
      branch: "main",
      pulled: false,
      reason: "not-fast-forward",
      detail: "Branch has diverged from upstream",
    });
  });

  describe("index.lock contention", () => {
    function cloneBehindUpstream() {
      initRepo(remoteDir);
      fs.writeFileSync(path.join(remoteDir, "file.txt"), "v1");
      commitAll(remoteDir, "base commit");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      git(os.tmpdir(), ["clone", remoteDir, path.basename(tmpDir)]);
      fs.writeFileSync(path.join(remoteDir, "file.txt"), "v2");
      commitAll(remoteDir, "second commit");
      return path.join(tmpDir, ".git", "index.lock");
    }

    it("retries a merge blocked by a transient index.lock and succeeds", async () => {
      const lock = cloneBehindUpstream();
      fs.writeFileSync(lock, "");
      // Released after the first retry delay (300 ms) but before the second
      // attempt lands, so the merge has to go through the retry path.
      setTimeout(() => fs.rmSync(lock, { force: true }), 1000);

      const started = Date.now();
      expect(await runGitPull(tmpDir)).toEqual({ pulled: true, branch: "main" });
      // A retry delay elapsed: the merge did not simply succeed first time.
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      expect(fs.readFileSync(path.join(tmpDir, "file.txt"), "utf8")).toBe("v2");
    }, 20_000);

    it("reports busy, and leaves the lock alone, when the lock never clears", async () => {
      const lock = cloneBehindUpstream();
      fs.writeFileSync(lock, "");

      const result = await runGitPull(tmpDir);
      expect(result).toMatchObject({ pulled: false, reason: "busy" });
      expect(fs.existsSync(lock)).toBe(true);
    }, 20_000);

    it("reports stale-lock, naming the file, when the lock is old", async () => {
      const lock = cloneBehindUpstream();
      fs.writeFileSync(lock, "");
      const old = new Date(Date.now() - 3 * 3600_000);
      fs.utimesSync(lock, old, old);

      const result = await runGitPull(tmpDir);
      expect(result).toMatchObject({ pulled: false, reason: "stale-lock" });
      expect(result.detail).toContain(lock);
      expect(result.detail).toContain("3 h old");
      expect(fs.existsSync(lock)).toBe(true);
    }, 20_000);
  });

  it("isLockError recognises index.lock and ref-lock failures, and nothing else", () => {
    expect(isLockError("fatal: Unable to create '/r/.git/index.lock': File exists.")).toBe(true);
    expect(
      isLockError("error: cannot lock ref 'refs/remotes/origin/x': Unable to create 'x.lock'"),
    ).toBe(true);
    expect(isLockError("fatal: Another git process seems to be running")).toBe(true);
    expect(isLockError("fatal: Not possible to fast-forward, aborting.")).toBe(false);
  });
});
