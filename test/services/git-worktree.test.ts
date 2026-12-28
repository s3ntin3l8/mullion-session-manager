import { describe, it, expect, beforeEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import {
  checkoutBranchWorktree,
  clearOrphanedTaskWorktree,
  commitWipChanges,
  isCheckoutFailure,
  createWorktree,
  deriveTaskBranchName,
  deriveWorktreePath,
  isDockPreviewWorktree,
  listTaskWorktreeDirs,
  pruneWorktreeMetadata,
  pruneWorktrees,
  removeWorktree,
  syncWorktree,
} from "../../src/services/git-worktree.js";
import { checkoutOk } from "../helpers/preview-worktree.js";
import {
  git,
  commitFile,
  createRepo,
  createRepoWithOrigin,
  initRepo,
  revParse,
  tempDir,
} from "../helpers/git-worktree-fixture.js";
import { listWorktrees } from "../../src/services/git-refs.js";

describe("refusals of an unusable cwd, ref, branch name or path", () => {
  const relative = (p: string) => path.relative(process.cwd(), p);
  const refused = (reason: string) => expect.objectContaining({ created: false, reason });
  const create = (cwd: string, baseRef = "main") => createWorktree({ cwd, baseRef, seed: "s1" });
  const checkoutFails = async (cwd: string, branch: string) =>
    isCheckoutFailure(await checkoutBranchWorktree(cwd, branch));
  const syncPreview = async (repo: string, branch: string) =>
    syncWorktree((await checkoutOk(repo, "main")).path, branch);

  /** Each row returns what the call gave and what it must give. `outside` is a
   * folder with a file in it, which no call may touch. */
  type Row = (repo: string, outside: string) => Promise<[unknown, unknown]>;
  it.each<[string, Row]>([
    [
      "createWorktree: a relative cwd",
      async (r) => [await create(relative(r)), refused("invalid-cwd")],
    ],
    // No real branch starts with "-": git would read it as a flag, and baseRef
    // can be a model-authored suggestedBaseRef (PR #277).
    [
      "createWorktree: the base ref --force",
      async (r) => [await create(r, "--force"), refused("invalid-base-ref")],
    ],
    [
      "createWorktree: the base ref -x",
      async (r) => [await create(r, "-x"), refused("invalid-base-ref")],
    ],
    [
      "checkoutBranchWorktree: a relative cwd",
      async (r) => [await checkoutFails(relative(r), "main"), true],
    ],
    [
      "checkoutBranchWorktree: an empty branch name",
      async (r) => [await checkoutFails(r, ""), true],
    ],
    [
      "checkoutBranchWorktree: a branch name starting with '-'",
      async (r) => [await checkoutFails(r, "-x"), true],
    ],
    [
      "syncWorktree: a non-existent worktree",
      async () => [await syncWorktree("/nonexistent", "main"), false],
    ],
    ["syncWorktree: an empty branch name", async (r) => [await syncPreview(r, ""), false]],
    [
      "syncWorktree: a branch name starting with '-'",
      async (r) => [await syncPreview(r, "-x"), false],
    ],
    [
      "pruneWorktreeMetadata: a relative cwd",
      async (r) => [await pruneWorktreeMetadata(relative(r)), { pruned: false }],
    ],
    ["listTaskWorktreeDirs: a relative cwd", async (r) => [listTaskWorktreeDirs(relative(r)), []]],
    [
      "listTaskWorktreeDirs: an unsafe cwd",
      async (r) => [listTaskWorktreeDirs(path.join(r, "..", path.basename(r))), []],
    ],
    [
      "pruneWorktrees: a path outside .mullion-worktrees",
      async (r, outside) => [
        await pruneWorktrees(r, [outside]),
        { removed: [], skipped: [{ path: outside, reason: "outside-worktree-dir" }] },
      ],
    ],
    [
      "clearOrphanedTaskWorktree: a folder outside the repo",
      async (r, outside) => [
        await clearOrphanedTaskWorktree(r, outside, "mullion/task-3"),
        { cleared: false, reason: "path outside .mullion-worktrees" },
      ],
    ],
    [
      "clearOrphanedTaskWorktree: a folder in the repo but outside .mullion-worktrees",
      async (r) => {
        const dir = path.join(r, "elsewhere");
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "half.txt"), "half");
        const result = await clearOrphanedTaskWorktree(r, dir, "mullion/task-1-x");
        expect(fs.existsSync(dir)).toBe(true);
        return [result, { cleared: false, reason: "path outside .mullion-worktrees" }];
      },
    ],
    [
      "removeWorktree: a non-existent worktree path",
      async () => [await removeWorktree("/nonexistent/path"), false],
    ],
    [
      "commitWipChanges: a relative path",
      async () => [
        await commitWipChanges("relative/path"),
        { committed: false, error: "unsafe path" },
      ],
    ],
  ])("%s", async (_name, row) => {
    const outside = tempDir();
    fs.writeFileSync(path.join(outside, "not-yours.txt"), "do not touch");

    const [actual, expected] = await row(createRepo(), outside);

    expect(actual).toEqual(expected);
    expect(fs.existsSync(path.join(outside, "not-yours.txt"))).toBe(true);
  });
});

describe("createWorktree (issue #271)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createRepo();
  });

  // Issue #677 — createWorktree now returns a discriminated
  // CreateWorktreeResult (`{created, reason?, detail?}`) instead of a bare
  // `null`, so a caller can surface WHY creation failed.
  it("classifies a non-git-repo directory as not-a-repo", async () => {
    const result = await createWorktree({ cwd: tempDir(), baseRef: "main", seed: "s1" });
    expect(result.created).toBe(false);
    expect(result.reason).toBe("not-a-repo");
  });

  it("classifies an unresolvable baseRef as no-such-ref", async () => {
    const result = await createWorktree({ cwd: tmpDir, baseRef: "no-such-ref", seed: "s1" });
    expect(result.created).toBe(false);
    expect(result.reason).toBe("no-such-ref");
    expect(result.detail).toMatch(/invalid reference/i);
  });

  it("classifies a branch-name collision as branch-exists", async () => {
    const first = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: "collide",
      branchName: "mullion/collide",
    });
    expect(first.created).toBe(true);
    const second = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: "collide-2",
      branchName: "mullion/collide",
    });
    expect(second.created).toBe(false);
    expect(second.reason).toBe("branch-exists");
  });

  // Verified empirically (not guessed): `git worktree add` happily reuses
  // an EMPTY existing directory — only a non-empty one at the derived path
  // fails with "already exists". A retry after a partial prior attempt is
  // exactly how a real caller hits this (the same class of collision PR
  // #680's own worktree-leak fix addressed).
  it("classifies a non-empty pre-existing target directory as path-exists", async () => {
    const worktreePath = deriveWorktreePath(tmpDir, "occupied");
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "leftover.txt"), "leftover");

    const result = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "occupied" });
    expect(result.created).toBe(false);
    expect(result.reason).toBe("path-exists");
    expect(result.detail).toMatch(/already exists/i);
  });

  it("creates a worktree under .mullion-worktrees, branched off baseRef, on a fresh branch", async () => {
    const result = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "my-feature" });
    expect(result).not.toBeNull();
    expect(result?.path).toBe(path.join(tmpDir, ".mullion-worktrees", "my-feature"));
    expect(result?.branch).toBe("mullion/my-feature");
    expect(fs.existsSync(result?.path ?? "")).toBe(true);

    // -b, never --detach — the branch must survive a future `worktree remove`.
    expect(git(tmpDir, ["branch", "--list", "mullion/my-feature"])).toContain("mullion/my-feature");
  });

  it("branches off the given baseRef, not just HEAD", async () => {
    git(tmpDir, ["checkout", "-b", "other-branch"]);
    commitFile(tmpDir, "b.txt", "b");
    git(tmpDir, ["checkout", "main"]);

    const result = await createWorktree({
      cwd: tmpDir,
      baseRef: "other-branch",
      seed: "off-other",
    });
    expect(result).not.toBeNull();
    expect(fs.existsSync(path.join(result?.path ?? "", "b.txt"))).toBe(true);
  });

  // Issue #271 follow-up — verified empirically that `git worktree add -b
  // <branch> <path> origin/main` otherwise sets the new branch's upstream to
  // origin/main (branch.autoSetupMerge's default tracks a remote-tracking
  // start point, but not a local one), and a bare `git push` from that
  // worktree then hard-fails with "The upstream branch of your current
  // branch does not match the name of your current branch" instead of the
  // ordinary --set-upstream prompt. Now that the base-ref pickers default to
  // origin/<default> rather than the current local branch, this matters for
  // every promoted/isolated worktree, not just a manually-picked remote ref.
  it("does not set an upstream when branching off a remote-tracking baseRef", async () => {
    const { repo } = createRepoWithOrigin();

    const result = await createWorktree({ cwd: repo, baseRef: "origin/main", seed: "no-track" });
    expect(result.created).toBe(true);
    const ref = "refs/heads/mullion/no-track";
    expect(git(result.path!, ["for-each-ref", "--format=%(upstream:short)", ref])).toBe("");
  });

  it("honors an explicit branchName override, sanitizing each path segment", async () => {
    const result = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: "seed-1",
      branchName: "feature/my cool branch!",
    });
    expect(result?.branch).toBe("feature/my-cool-branch");
  });

  it("adds the base directory to .git/info/exclude so the parent repo's status stays clean", async () => {
    await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "s1" });
    const exclude = fs.readFileSync(path.join(tmpDir, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("/.mullion-worktrees/");

    expect(git(tmpDir, ["status", "--porcelain"])).toBe("");
  });

  it("routes every git call through gitEnv() — a leaked GIT_DIR must not redirect it (issue #205)", async () => {
    // No commits: a leaked GIT_DIR then can't resolve `main`.
    const otherRepo = path.join(tempDir(), "other");
    initRepo(otherRepo);

    const originalEnv = { ...process.env };
    try {
      process.env.GIT_DIR = path.join(otherRepo, ".git");
      const result = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "env-leak-guard" });
      expect(result).not.toBeNull();
      expect(result?.path).toBe(path.join(tmpDir, ".mullion-worktrees", "env-leak-guard"));
    } finally {
      process.env = originalEnv;
    }
  });
});

describe("checkoutBranchWorktree", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createRepo();
  });

  it("reports git's reason for a non-git-repo directory", async () => {
    const result = await checkoutBranchWorktree(tempDir(), "main");
    expect(isCheckoutFailure(result)).toBe(true);
    expect(result).toMatchObject({ detail: expect.stringMatching(/not a git repository/i) });
  });

  it("creates a preview worktree under .mullion-worktrees with hash suffix", async () => {
    const result = await checkoutOk(tmpDir, "main");
    expect(result).not.toBeNull();
    expect(result?.branch).toBe("main");
    expect(result?.path).toMatch(/dock-preview-main-[0-9a-f]{6}$/);
    expect(result?.path).toContain(".mullion-worktrees");
    expect(fs.existsSync(result?.path ?? "")).toBe(true);
  });

  it("checks out the preview with a DETACHED HEAD, not a real branch checkout", async () => {
    const result = await checkoutOk(tmpDir, "main");
    expect(result).not.toBeNull();
    // The returned `branch` is the preview's *intent* — which branch this is
    // previewing — even though HEAD itself is detached.
    expect(result?.branch).toBe("main");

    // git's own porcelain agrees — this is exactly what Dock.tsx's option
    // list reads, and why a preview worktree must be filtered out of the
    // worktree options there (a null branch would otherwise show up labeled
    // by its raw path).
    const wts = await listWorktrees(tmpDir);
    const entry = wts?.find((w) => isDockPreviewWorktree(w.path));
    expect(entry).toBeDefined();
    expect(entry?.branch).toBeNull();

    // `git symbolic-ref` only resolves for a real branch checkout; it fails
    // for a detached HEAD.
    expect(() => git(result!.path, ["symbolic-ref", "-q", "HEAD"])).toThrow();

    // Detached, but still at the branch's current tip.
    expect(revParse(result!.path, "HEAD")).toBe(revParse(tmpDir, "refs/heads/main"));
  });

  it("works for feature branches with slashes", async () => {
    git(tmpDir, ["checkout", "-b", "feature/my-feature"]);
    commitFile(tmpDir, "b.txt", "b");

    const result = await checkoutOk(tmpDir, "feature/my-feature");
    expect(result).not.toBeNull();
    expect(fs.existsSync(result?.path ?? "")).toBe(true);

    // Verify it checked out the right branch content
    expect(fs.existsSync(path.join(result?.path ?? "", "b.txt"))).toBe(true);
  });

  it("produces distinct directories for collision-prone names", async () => {
    git(tmpDir, ["checkout", "-b", "feature/foo"]);
    git(tmpDir, ["checkout", "-b", "feature--foo"]);
    git(tmpDir, ["checkout", "main"]);

    const r1 = await checkoutOk(tmpDir, "feature/foo");
    const r2 = await checkoutOk(tmpDir, "feature--foo");
    // Both should succeed with different paths (hash suffix disambiguates)
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(r1?.path).not.toBe(r2?.path);
  });

  it("adds .mullion-worktrees to .git/info/exclude", async () => {
    await checkoutOk(tmpDir, "main");
    const exclude = fs.readFileSync(path.join(tmpDir, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("/.mullion-worktrees/");
  });

  it("recovers from a stale worktree registration left behind by a manual rm -rf (crash recovery)", async () => {
    const first = await checkoutOk(tmpDir, "main");
    expect(first).not.toBeNull();
    // Simulate a crash: the directory is gone, but `.git/worktrees/<name>`
    // still remembers it — without the pre-add `worktree prune`, git refuses
    // to reuse this deterministic path forever, 502ing every future preview
    // of this branch.
    fs.rmSync(first!.path, { recursive: true, force: true });

    const second = await checkoutOk(tmpDir, "main");
    expect(second).not.toBeNull();
    expect(second?.path).toBe(first?.path);
    expect(fs.existsSync(second!.path)).toBe(true);
  });
});

describe("removeWorktree", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = createRepo();
  });

  it.each([
    ["a preview worktree created by checkoutBranchWorktree", false],
    ["a dirty worktree with --force", true],
  ])("removes %s", async (_name, dirty) => {
    const created = await checkoutOk(tmpDir, "main");
    if (dirty) fs.writeFileSync(path.join(created.path, "dirty.txt"), "dirty");

    expect(await removeWorktree(created.path, tmpDir)).toBe(true);
    expect(fs.existsSync(created.path)).toBe(false);
  });

  it("serializes a concurrent sync and removal on the same path instead of racing", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();

    // Whichever order the two land in, neither call may reject (a rejection
    // would mean `git worktree remove --force` and `git reset --hard` ran
    // concurrently and corrupted the worktree's administrative files), and
    // the removal must ultimately win — a sync that loses the race sees
    // `removingPaths` and bails with `false` rather than re-materializing
    // files git is about to delete.
    const [synced, removed] = await Promise.all([
      syncWorktree(created!.path, "main"),
      removeWorktree(created!.path, tmpDir),
    ]);
    expect(typeof synced).toBe("boolean");
    expect(removed).toBe(true);
    expect(fs.existsSync(created!.path)).toBe(false);
  });
});

describe("syncWorktree", () => {
  let tmpDir: string;

  // Deliberately NO remote unless a test adds one: syncWorktree resets to the
  // LOCAL branch ref, so it must not need an origin. The old implementation
  // (fetch + reset to origin/<branch>) failed silently, forever, without one.
  beforeEach(() => {
    tmpDir = createRepo();
  });

  it("follows local commits on the default branch with no remote configured at all", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();

    commitFile(tmpDir, "b.txt", "b");

    const result = await syncWorktree(created!.path, "main");
    expect(result).toBe(true);
    expect(fs.existsSync(path.join(created!.path, "b.txt"))).toBe(true);
    expect(revParse(created!.path, "HEAD")).toBe(revParse(tmpDir, "refs/heads/main"));
  });

  it("follows an unpushed commit on a non-default branch with no upstream", async () => {
    git(tmpDir, ["checkout", "-b", "topic"]);
    const created = await checkoutOk(tmpDir, "topic");
    expect(created).not.toBeNull();

    commitFile(tmpDir, "c.txt", "c");

    expect(await syncWorktree(created!.path, "topic")).toBe(true);
    expect(fs.existsSync(path.join(created!.path, "c.txt"))).toBe(true);
    expect(revParse(created!.path, "HEAD")).toBe(revParse(tmpDir, "refs/heads/topic"));
  });

  it(
    "never moves the primary checkout's branch ref when syncing a preview of that branch " +
      "(regression: the pre-detach implementation shared refs/heads/<branch> between the " +
      "preview and the primary, so this reset used to rewind the primary's HEAD)",
    async () => {
      // A stale bare "origin" is load-bearing here, not incidental: it is
      // exactly what made the pre-fix code (fetch origin + reset --hard
      // origin/<branch>, against a worktree checked out via --force rather
      // than --detach) rewind the SHARED refs/heads/main out from under the
      // primary checkout. Post-fix, syncWorktree never touches origin at
      // all, so its staleness is irrelevant — do not delete this setup as
      // dead weight.
      const { repo } = createRepoWithOrigin();
      const preview = await checkoutOk(repo, "main");

      // The primary advances main locally (never pushed) and has
      // uncommitted work sitting on top.
      commitFile(repo, "b.txt", "b");
      fs.writeFileSync(path.join(repo, "a.txt"), "uncommitted work in the primary");

      const primaryHeadBefore = revParse(repo, "HEAD");
      const statusBefore = git(repo, ["status", "--porcelain"]);

      expect(await syncWorktree(preview.path, "main")).toBe(true);

      // --- discriminating assertions: these read the STALE origin's tip
      // (pre-fix behavior) rather than the primary's actual local advance
      // if the shared-ref bug is reintroduced. ---
      expect(revParse(repo, "HEAD")).toBe(primaryHeadBefore);
      expect(revParse(repo, "refs/heads/main")).toBe(primaryHeadBefore);
      expect(git(repo, ["status", "--porcelain"])).toBe(statusBefore);

      // The preview followed the LOCAL branch tip, not the stale origin.
      expect(fs.existsSync(path.join(preview.path, "b.txt"))).toBe(true);

      // --- invariant documentation: reset --hard in a detached preview
      // never touches the primary's own working tree or symbolic HEAD. ---
      expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe(
        "uncommitted work in the primary",
      );
      expect(git(repo, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
    },
  );
});

describe("deriveWorktreePath", () => {
  it("collapses a slash-containing seed to the same dash-joined name createWorktree actually produces", async () => {
    const repo = createRepo();
    const predicted = deriveWorktreePath(repo, "mullion/task-7");
    const created = await createWorktree({ cwd: repo, baseRef: "main", seed: "mullion/task-7" });
    expect(created).not.toBeNull();
    expect(created!.path).toBe(predicted);
    expect(path.basename(predicted)).toBe("mullion-task-7");
  });

  it.each([
    ["respects an explicit baseDir override", "/repo", "seed", "/custom/base", "/custom/base/seed"],
    // A Windows host's drive path stays on that host, never under the primary's cwd.
    [
      "keeps a Windows drive path",
      "D:\\Projects\\app",
      "mullion/task-7",
      undefined,
      "D:\\Projects\\app\\.mullion-worktrees\\mullion-task-7",
    ],
    [
      "normalizes a slashed drive path",
      "d:/Projects/app/",
      "seed",
      undefined,
      "d:\\Projects\\app\\.mullion-worktrees\\seed",
    ],
  ])("%s", (_name, repo, seed, baseDir, expected) => {
    expect(deriveWorktreePath(repo, seed, baseDir)).toBe(expected);
  });
});

describe("deriveTaskBranchName", () => {
  // The id is part of the slug, so two same-titled tasks never share a
  // directory, and every directory starts with the task-worktree prefix.
  it.each([
    ["a clean title", 42, "Add dark mode", "task-42-Add-dark-mode"],
    ["a title that sanitizes to nothing", 7, "🚀🚀🚀", "task-7-untitled"],
    ["an all-punctuation title", 7, "!!!???", "task-7-untitled"],
    // sanitizeRefComponent keeps only [A-Za-z0-9_.-].
    ["non-ASCII characters", 3, "Über café", "task-3-ber-caf"],
    ["leading and trailing punctuation", 9, "!!! Add dark mode ???", "task-9-Add-dark-mode"],
    ["an oversize title (200-char slug budget)", 1, "a".repeat(500), `task-1-${"a".repeat(200)}`],
    [
      "a title containing mullion/task-N",
      7,
      "Document mullion/task-1",
      "task-7-Document-mullion-task-1",
    ],
    ["the first of two same-titled tasks", 7, "Fix NPE", "task-7-Fix-NPE"],
    ["the second of two same-titled tasks", 8, "Fix NPE", "task-8-Fix-NPE"],
  ])("handles %s", (_name, id, title, slug) => {
    const branch = deriveTaskBranchName({ id, title });
    expect(branch).toBe(`mullion/${slug}`);
    expect(path.basename(deriveWorktreePath("/repo", branch))).toBe(
      `mullion-${slug}`.slice(0, 200),
    );
  });
});

describe("isDockPreviewWorktree", () => {
  it.each([
    ["/tmp/.mullion-worktrees/dock-preview-feature-foo-a1b2c3", true],
    ["/tmp/.mullion-worktrees/dock-preview-main-123abc", true],
    ["/tmp/.mullion-worktrees/my-feature", false],
    ["/tmp/.mullion-worktrees/mullion/task-42", false],
    ["/tmp/other-path", false],
  ])("%s -> %s", (worktreePath, expected) => {
    expect(isDockPreviewWorktree(worktreePath)).toBe(expected);
  });
});
