import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  clearOrphanedTaskWorktree,
  createWorktree,
  deletePreviewWorktree,
  deriveWorktreePath,
  findPreviewWorktreeSessionId,
  getPreviewWorktree,
  listTaskWorktreeDirs,
  pruneWorktreeMetadata,
  pruneWorktrees,
  removeListedWorktree,
  removeWorktreeIfClean,
} from "../../src/services/git-worktree.js";
import { checkoutOk, trackLocalPreviewWorktree } from "../helpers/preview-worktree.js";
import { git, initRepo, commitAll, breakGitStatus } from "../helpers/git-worktree-fixture.js";
import { listWorktrees } from "../../src/services/git-refs.js";
import { gitEnv } from "../../src/services/git-env.js";
import { clearGitStatusCacheForTests } from "../../src/services/git-status.js";

describe("removeWorktreeIfClean (issue #283)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-clean-remove-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    clearGitStatusCacheForTests();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("removes a clean worktree", async () => {
    const created = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "mullion/task-1" });
    expect(created).not.toBeNull();
    // `path` is only set when the creation actually succeeded — it did.
    const worktreePath = created!.path!;

    const result = await removeWorktreeIfClean(worktreePath, tmpDir);
    expect(result).toEqual({ removed: true });
    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it("refuses a worktree with uncommitted changes, leaving it in place", async () => {
    const created = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "mullion/task-2" });
    expect(created).not.toBeNull();
    const worktreePath = created!.path!;
    fs.writeFileSync(path.join(worktreePath, "dirty.txt"), "uncommitted");

    const result = await removeWorktreeIfClean(worktreePath, tmpDir);
    expect(result).toEqual({ removed: false, reason: "dirty" });
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it("refuses a worktree with unresolved merge conflicts, leaving it in place", async () => {
    const created = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "mullion/task-3" });
    expect(created).not.toBeNull();
    const worktreePath = created!.path!;

    // Diverge the worktree's branch and main on the same file, then merge
    // main into the worktree to produce a real, unresolved conflict.
    fs.writeFileSync(path.join(worktreePath, "a.txt"), "worktree-version");
    git(worktreePath, ["add", "-A"]);
    git(worktreePath, ["commit", "-m", "worktree change", "--no-verify"]);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "main-version");
    commitAll(tmpDir, "main change");
    try {
      git(worktreePath, ["merge", "main"]);
    } catch {
      // Expected — the merge conflicts and exits non-zero.
    }

    const result = await removeWorktreeIfClean(worktreePath, tmpDir);
    expect(result).toEqual({ removed: false, reason: "conflicts" });
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it("returns not-a-repo for a nonexistent path", async () => {
    const result = await removeWorktreeIfClean(path.join(tmpDir, "does-not-exist"), tmpDir);
    expect(result).toEqual({ removed: false, reason: "not-a-repo" });
  });
});

describe("removeListedWorktree (issue #442)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-remove-listed-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    clearGitStatusCacheForTests();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns not-listed for a path git worktree list doesn't report", async () => {
    const result = await removeListedWorktree(tmpDir, path.join(tmpDir, "not-a-worktree"));
    expect(result).toEqual({ removed: false, reason: "not-listed" });
  });

  it("refuses to remove the main worktree, even under force", async () => {
    expect(await removeListedWorktree(tmpDir, tmpDir)).toEqual({
      removed: false,
      reason: "is-main",
    });
    expect(await removeListedWorktree(tmpDir, tmpDir, { force: true })).toEqual({
      removed: false,
      reason: "is-main",
    });
    expect(fs.existsSync(tmpDir)).toBe(true);
  });

  it("removes a clean, hand-made `git worktree add` worktree — not just a mullion-task-prefixed one", async () => {
    const linkedPath = `${tmpDir}-hand-made`;
    git(tmpDir, ["worktree", "add", "-b", "hand-made-branch", linkedPath]);

    const result = await removeListedWorktree(tmpDir, linkedPath);
    expect(result).toEqual({ removed: true });
    expect(fs.existsSync(linkedPath)).toBe(false);
  });

  // Hermes review on PR #505 — the exact "Prune stale" scenario: git still
  // lists this worktree, but its directory is already gone (an out-of-band
  // `rm -rf`). Must report the distinct `directory-gone` reason, not the
  // misleading `not-a-repo` the safe path's getGitStatus would otherwise
  // produce for a missing directory — and under force, too, even though
  // `git worktree remove --force` would silently succeed on its own here
  // (verified empirically): that's exactly what pruneWorktreeMetadata
  // already exists to do, so this points the caller there instead.
  it.each([
    ["safe", undefined],
    ["force", { force: true }],
  ])(
    "reports directory-gone (%s path) when the listed worktree's directory no longer exists",
    async (_label, opts) => {
      const linkedPath = `${tmpDir}-gone`;
      git(tmpDir, ["worktree", "add", "-b", "gone-branch", linkedPath]);
      fs.rmSync(linkedPath, { recursive: true, force: true });

      const result = await removeListedWorktree(tmpDir, linkedPath, opts);
      expect(result).toEqual({ removed: false, reason: "directory-gone" });
    },
  );

  it("refuses a dirty worktree without force", async () => {
    const linkedPath = `${tmpDir}-dirty`;
    git(tmpDir, ["worktree", "add", "-b", "dirty-branch", linkedPath]);
    fs.writeFileSync(path.join(linkedPath, "dirty.txt"), "uncommitted");

    const result = await removeListedWorktree(tmpDir, linkedPath);
    expect(result).toEqual({ removed: false, reason: "dirty" });
    expect(fs.existsSync(linkedPath)).toBe(true);

    fs.rmSync(linkedPath, { recursive: true, force: true });
    await pruneWorktreeMetadata(tmpDir);
  });

  it("removes a dirty worktree under force", async () => {
    const linkedPath = `${tmpDir}-dirty-force`;
    git(tmpDir, ["worktree", "add", "-b", "dirty-force-branch", linkedPath]);
    fs.writeFileSync(path.join(linkedPath, "dirty.txt"), "uncommitted");

    const result = await removeListedWorktree(tmpDir, linkedPath, { force: true });
    expect(result).toEqual({ removed: true });
    expect(fs.existsSync(linkedPath)).toBe(false);
  });

  it("under force, stops tracking a matched dock-preview session BEFORE removing it (preview-registry fix)", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();
    // A distinct, high sessionId avoids colliding with anything else
    // touching the shared module-level previewWorktrees map in this file.
    const sessionId = Math.floor(Math.random() * 1_000_000) + 800_000;
    trackLocalPreviewWorktree(sessionId, {
      worktreePath: created!.path,
      branch: "main",
      worktreeRefresh: true,
      parentCwd: tmpDir,
      projectId: 1,
    });
    expect(findPreviewWorktreeSessionId(created!.path)).toBe(sessionId);

    const result = await removeListedWorktree(tmpDir, created!.path, { force: true });
    expect(result).toEqual({ removed: true });
    expect(fs.existsSync(created!.path)).toBe(false);
    // The whole point of the fix: the map entry is gone, so the 5s sync
    // tick stops referencing a path that no longer exists.
    expect(getPreviewWorktree(sessionId)).toBeUndefined();
  });

  it("re-tracks a matched dock-preview session when the force removal itself fails (Hermes review, PR #505)", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();
    const sessionId = Math.floor(Math.random() * 1_000_000) + 800_000;
    const previewInfo = {
      worktreePath: created!.path,
      branch: "main",
      worktreeRefresh: true,
      parentCwd: tmpDir,
      projectId: 1,
    };
    const tracked = trackLocalPreviewWorktree(sessionId, previewInfo);

    // Force `git worktree remove` itself to fail (a real, reproducible
    // failure, not a mock — this repo's own test convention) by denying
    // write access to the main repo's shared worktree admin directory,
    // which `git worktree remove` must update regardless of --force.
    const adminDir = path.join(tmpDir, ".git", "worktrees");
    fs.chmodSync(adminDir, 0o500);
    try {
      const result = await removeListedWorktree(tmpDir, created!.path, { force: true });
      expect(result).toEqual({ removed: false, reason: "remove-failed" });
      // The whole point of the fix: a failed removal must not permanently
      // and silently stop the sync tick for a worktree that's still on
      // disk — the entry is re-tracked exactly as it was.
      expect(getPreviewWorktree(sessionId)).toEqual(tracked);
    } finally {
      fs.chmodSync(adminDir, 0o700);
      deletePreviewWorktree(sessionId);
    }
  });

  it("does not touch the preview registry on the safe (non-force) path", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();
    const sessionId = Math.floor(Math.random() * 1_000_000) + 800_000;
    trackLocalPreviewWorktree(sessionId, {
      worktreePath: created!.path,
      branch: "main",
      worktreeRefresh: true,
      parentCwd: tmpDir,
      projectId: 1,
    });

    const result = await removeListedWorktree(tmpDir, created!.path);
    expect(result).toEqual({ removed: true });
    // Still tracked — the safe path never consults findPreviewWorktreeSessionId
    // (its cleanup is the live-session guard's job, on the primary route).
    expect(getPreviewWorktree(sessionId)).toEqual(
      expect.objectContaining({ worktreePath: created!.path }),
    );
    deletePreviewWorktree(sessionId);
  });

  it("returns not-a-repo for a non-git-repo directory", async () => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-remove-listed-non-repo-"));
    try {
      expect(await removeListedWorktree(nonGit, path.join(nonGit, "x"))).toEqual({
        removed: false,
        reason: "not-a-repo",
      });
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
    }
  });
});

describe("pruneWorktreeMetadata (issue #442)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-prune-metadata-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("clears administrative metadata for a worktree whose directory was removed out of band", async () => {
    const linkedPath = `${tmpDir}-oob-removed`;
    git(tmpDir, ["worktree", "add", "-b", "oob-branch", linkedPath]);
    // Simulate `rm -rf` done outside git's own bookkeeping — git worktree
    // remove is deliberately NOT used here, since that would already prune.
    fs.rmSync(linkedPath, { recursive: true, force: true });

    const before = await listWorktrees(tmpDir);
    expect(before?.some((w) => w.path === linkedPath)).toBe(true);

    expect(await pruneWorktreeMetadata(tmpDir)).toEqual({ pruned: true });

    const after = await listWorktrees(tmpDir);
    expect(after?.some((w) => w.path === linkedPath)).toBe(false);
  });

  it("is idempotent — a second call with nothing to prune still reports pruned: true", async () => {
    expect(await pruneWorktreeMetadata(tmpDir)).toEqual({ pruned: true });
    expect(await pruneWorktreeMetadata(tmpDir)).toEqual({ pruned: true });
  });

  it("never removes a worktree that still exists on disk", async () => {
    const linkedPath = `${tmpDir}-still-here`;
    git(tmpDir, ["worktree", "add", "-b", "still-here-branch", linkedPath]);

    await pruneWorktreeMetadata(tmpDir);

    const after = await listWorktrees(tmpDir);
    expect(after?.some((w) => w.path === linkedPath)).toBe(true);
    expect(fs.existsSync(linkedPath)).toBe(true);

    fs.rmSync(linkedPath, { recursive: true, force: true });
    await pruneWorktreeMetadata(tmpDir);
  });

  it("returns pruned: false for a relative or unsafe cwd", async () => {
    expect(await pruneWorktreeMetadata(path.relative(process.cwd(), tmpDir))).toEqual({
      pruned: false,
    });
  });
});

describe("listTaskWorktreeDirs", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-list-task-dirs-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("lists only task-worktree-prefixed directories, ignoring dock-preview and other entries", async () => {
    const task = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "mullion/task-9" });
    expect(task).not.toBeNull();
    const preview = await checkoutOk(tmpDir, "main");
    expect(preview).not.toBeNull();
    fs.mkdirSync(path.join(tmpDir, ".mullion-worktrees", "not-a-worktree-dir"));

    const dirs = listTaskWorktreeDirs(tmpDir);
    expect(dirs).toEqual([task!.path]);
  });

  it("returns [] when .mullion-worktrees doesn't exist", () => {
    expect(listTaskWorktreeDirs(tmpDir)).toEqual([]);
  });

  it("returns [] for a relative or unsafe cwd", () => {
    expect(listTaskWorktreeDirs(path.relative(process.cwd(), tmpDir))).toEqual([]);
    expect(listTaskWorktreeDirs(path.join(tmpDir, "..", path.basename(tmpDir)))).toEqual([]);
  });
});

describe("pruneWorktrees (issue #283)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-prune-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    clearGitStatusCacheForTests();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("removes a clean, explicitly-named orphan", async () => {
    const orphan = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "mullion/task-1" });
    expect(orphan).not.toBeNull();
    // `path` is only set when the creation actually succeeded — it did.
    const orphanPath = orphan!.path!;

    const result = await pruneWorktrees(tmpDir, [orphanPath]);
    expect(result.removed).toEqual([orphanPath]);
    expect(result.skipped).toEqual([]);
    expect(fs.existsSync(orphanPath)).toBe(false);
  });

  it("skips (never destroys) a dirty orphan", async () => {
    const orphan = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "mullion/task-2" });
    expect(orphan).not.toBeNull();
    const orphanPath = orphan!.path!;
    fs.writeFileSync(path.join(orphanPath, "dirty.txt"), "uncommitted");

    const result = await pruneWorktrees(tmpDir, [orphanPath]);
    expect(result.removed).toEqual([]);
    expect(result.skipped).toEqual([{ path: orphanPath, reason: "dirty" }]);
    expect(fs.existsSync(orphanPath)).toBe(true);
  });

  it("skips a path outside .mullion-worktrees even if the caller passes one — defense in depth", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-prune-outside-"));
    try {
      const result = await pruneWorktrees(tmpDir, [outside]);
      expect(result.removed).toEqual([]);
      expect(result.skipped).toEqual([{ path: outside, reason: "outside-worktree-dir" }]);
      expect(fs.existsSync(outside)).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("skips a worktree under .mullion-worktrees that isn't a task worktree (e.g. a dock preview)", async () => {
    const preview = await checkoutOk(tmpDir, "main");
    expect(preview).not.toBeNull();

    const result = await pruneWorktrees(tmpDir, [preview!.path]);
    expect(result.removed).toEqual([]);
    expect(result.skipped).toEqual([{ path: preview!.path, reason: "not-a-task-worktree" }]);
    expect(fs.existsSync(preview!.path)).toBe(true);
  });

  it("an empty orphanPaths list is a no-op — never treated as 'remove everything'", async () => {
    const stillHere = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: "mullion/task-3",
    });
    expect(stillHere).not.toBeNull();
    const stillHerePath = stillHere!.path!;

    const result = await pruneWorktrees(tmpDir, []);
    expect(result).toEqual({ removed: [], skipped: [] });
    expect(fs.existsSync(stillHerePath)).toBe(true);
  });
});

describe("clearOrphanedTaskWorktree (issue #283)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-clear-orphan-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    clearGitStatusCacheForTests();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("clears both the worktree AND the branch ref for a normal clean leftover, so a fresh worktree add -b succeeds", async () => {
    // branchName explicitly matches seed, same as task-claim.ts's real
    // usage (createWorktree's own branch default would otherwise derive
    // "mullion/mullion-task-1", not "mullion/task-1").
    const created = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: "mullion/task-1",
      branchName: "mullion/task-1",
    });
    expect(created).not.toBeNull();
    const createdPath = created!.path!;

    const result = await clearOrphanedTaskWorktree(tmpDir, createdPath, "mullion/task-1");

    expect(result).toEqual({ cleared: true });
    expect(fs.existsSync(createdPath)).toBe(false);
    // Branch is gone too — re-adding at the same path/branch no longer
    // collides on the branch ref (this is what removeWorktreeIfClean alone
    // does NOT provide — see this function's own doc comment).
    const retry = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: "mullion/task-1",
      branchName: "mullion/task-1",
    });
    expect(retry).not.toBeNull();
  });

  it("clears a non-empty, non-git leftover directory too (Hermes review, PR #476) — a git worktree add killed mid-flight leaves the branch ref AND a half-written, not-yet-a-repo directory behind, and both must go for a retry to succeed", async () => {
    const worktreePath = deriveWorktreePath(tmpDir, "mullion/task-2");
    // Simulate the branch-created-before-directory-is-valid ordering a real
    // killed `git worktree add -b` leaves behind: the branch exists...
    git(tmpDir, ["branch", "mullion/task-2", "main"]);
    // ...and a non-empty directory sits at the worktree path, but isn't
    // itself a valid git worktree (no .git file/dir) — `removeWorktreeIfClean`
    // alone reports this as "not-a-repo" and leaves the directory in place,
    // which still blocks `git worktree add` (refuses a non-empty target).
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "partial.txt"), "half-written");

    const result = await clearOrphanedTaskWorktree(tmpDir, worktreePath, "mullion/task-2");

    expect(result).toEqual({ cleared: true });
    expect(fs.existsSync(worktreePath)).toBe(false);
    const retry = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "mullion/task-2" });
    expect(retry).not.toBeNull();
    expect(retry!.path).toBe(worktreePath);
  });

  it("never deletes a non-repo directory outside .mullion-worktrees, even if a caller passes one — defense in depth", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-clear-orphan-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "not-yours.txt"), "do not touch");

      const result = await clearOrphanedTaskWorktree(tmpDir, outside, "mullion/task-3");

      expect(result).toEqual({ cleared: false, reason: "path outside .mullion-worktrees" });
      expect(fs.existsSync(outside)).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses (clearing neither worktree nor branch) when the leftover worktree is dirty", async () => {
    const created = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: "mullion/task-4",
      branchName: "mullion/task-4",
    });
    expect(created).not.toBeNull();
    const createdPath = created!.path!;
    fs.writeFileSync(path.join(createdPath, "dirty.txt"), "uncommitted");

    const result = await clearOrphanedTaskWorktree(tmpDir, createdPath, "mullion/task-4");

    expect(result).toEqual({ cleared: false, reason: "dirty" });
    expect(fs.existsSync(createdPath)).toBe(true);
    const branches = execFileSync("git", ["branch", "--list", "mullion/task-4"], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(branches).toContain("mullion/task-4");
  });

  it("keeps a dirty worktree, its files and its branch when git status cannot be read", async () => {
    const branch = "mullion/task-7";
    const created = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: branch,
      branchName: branch,
    });
    const worktreePath = created!.path!;
    const file = path.join(worktreePath, "dirty.txt");
    fs.writeFileSync(file, "uncommitted");
    breakGitStatus(worktreePath);

    await expect(removeWorktreeIfClean(worktreePath, tmpDir)).resolves.toEqual({
      removed: false,
      reason: "status-failed",
    });
    const result = await clearOrphanedTaskWorktree(tmpDir, worktreePath, branch);

    expect(result.cleared).toBe(false);
    expect(result.reason).toMatch(/git status failed.*kept/);
    expect(fs.readFileSync(file, "utf8")).toBe("uncommitted");
    expect(await listWorktrees(tmpDir)).toContainEqual(expect.objectContaining({ branch }));
  });

  it("keeps a leftover directory whose .git entry is a dangling link", async () => {
    const worktreePath = deriveWorktreePath(tmpDir, "mullion/task-8");
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "work.txt"), "kept");
    fs.symlinkSync(path.join(tmpDir, "gone"), path.join(worktreePath, ".git"));

    const result = await clearOrphanedTaskWorktree(tmpDir, worktreePath, "mullion/task-8");

    expect(result.cleared).toBe(false);
    expect(result.reason).toMatch(/\.git.*kept/);
    expect(fs.readFileSync(path.join(worktreePath, "work.txt"), "utf8")).toBe("kept");
  });

  it("is a true no-op when nothing exists at the worktree path and no branch exists either", async () => {
    const worktreePath = deriveWorktreePath(tmpDir, "mullion/task-5");

    const result = await clearOrphanedTaskWorktree(tmpDir, worktreePath, "mullion/task-5");

    expect(result).toEqual({ cleared: true });
  });

  it("refuses (never deletes) a stray branch when no directory content justified deleting it (independent review, PR #476) — this is exactly the shape a properly-failed task's preserved-on-purpose work leaves behind", async () => {
    // Mirrors the real →failed lifecycle: removeWorktreeIfClean (not
    // clearOrphanedTaskWorktree) already cleanly removed the worktree
    // directory, deliberately leaving the branch — and its commit — intact.
    const throwawayPath = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-throwaway-"));
    fs.rmdirSync(throwawayPath); // git worktree add refuses a pre-existing dir
    const branch = "mullion/task-5-test";
    git(tmpDir, ["branch", branch, "main"]);
    git(tmpDir, ["worktree", "add", throwawayPath, branch]);
    fs.writeFileSync(path.join(throwawayPath, "work.txt"), "real committed work");
    git(throwawayPath, ["add", "-A"]);
    git(throwawayPath, ["commit", "-m", "agent did real work", "--no-verify"]);
    git(tmpDir, ["worktree", "remove", throwawayPath]);

    const worktreePath = deriveWorktreePath(tmpDir, branch);
    const result = await clearOrphanedTaskWorktree(tmpDir, worktreePath, branch);

    expect(result).toEqual({
      cleared: false,
      reason: "stale branch from a prior attempt exists — resolve manually",
    });
    const branches = execFileSync("git", ["branch", "--list", branch], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(branches).toContain(branch);
    // The commit itself is still reachable — nothing was lost.
    const log = execFileSync("git", ["log", branch, "--oneline"], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(log).toContain("agent did real work");
  });

  it("still deletes the branch when this call itself found and removed real directory content — provably zero commits beyond baseRef", async () => {
    const branch = "mullion/task-6-test";
    const created = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: branch,
      branchName: branch,
    });
    expect(created).not.toBeNull();
    const createdPath = created!.path!;

    const result = await clearOrphanedTaskWorktree(tmpDir, createdPath, branch);

    expect(result).toEqual({ cleared: true });
    const branches = execFileSync("git", ["branch", "--list", branch], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(branches).not.toContain(branch);
  });

  it("never deletes a branch outside the mullion/task-<id> namespace, even when directory content was cleared (independent review, PR #476 — defense in depth)", async () => {
    // Not something task-claim.ts ever produces (it only ever derives
    // `mullion/task-<task.id>`) — this simulates a caller that reused this
    // function/route incorrectly.
    git(tmpDir, ["branch", "someone-elses-feature-branch", "main"]);
    const worktreePath = deriveWorktreePath(tmpDir, "mullion/task-not-actually-used-as-branch");

    const result = await clearOrphanedTaskWorktree(
      tmpDir,
      worktreePath,
      "someone-elses-feature-branch",
    );

    expect(result).toEqual({ cleared: true });
    const branches = execFileSync("git", ["branch", "--list", "someone-elses-feature-branch"], {
      cwd: tmpDir,
      env: gitEnv(),
    }).toString();
    expect(branches).toContain("someone-elses-feature-branch");
  });
});
