import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  checkoutBranchWorktree,
  isCheckoutFailure,
  createWorktree,
  deriveTaskBranchName,
  deriveWorktreePath,
  isDockPreviewWorktree,
  removeWorktree,
  syncWorktree,
} from "../../src/services/git-worktree.js";
import { checkoutOk } from "../helpers/preview-worktree.js";
import { git, initRepo, commitAll, revParse } from "../helpers/git-worktree-fixture.js";
import { listWorktrees } from "../../src/services/git-refs.js";
import { gitEnv } from "../../src/services/git-env.js";

describe("createWorktree (issue #271)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Issue #677 — createWorktree now returns a discriminated
  // CreateWorktreeResult (`{created, reason?, detail?}`) instead of a bare
  // `null`, so a caller can surface WHY creation failed.
  it("classifies a non-git-repo directory as not-a-repo", async () => {
    const result = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "s1" });
    expect(result.created).toBe(false);
    expect(result.reason).toBe("not-a-repo");
  });

  it("classifies a relative cwd as invalid-cwd, even one that would otherwise resolve correctly", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    const relative = path.relative(process.cwd(), tmpDir);
    const result = await createWorktree({ cwd: relative, baseRef: "main", seed: "s1" });
    expect(result.created).toBe(false);
    expect(result.reason).toBe("invalid-cwd");
  });

  it("classifies an unresolvable baseRef as no-such-ref", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    const result = await createWorktree({ cwd: tmpDir, baseRef: "no-such-ref", seed: "s1" });
    expect(result.created).toBe(false);
    expect(result.reason).toBe("no-such-ref");
    expect(result.detail).toMatch(/invalid reference/i);
  });

  it("rejects a baseRef starting with '-' as invalid-base-ref — argument injection hardening, Hermes review on PR #277", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    // No real branch ever starts with "-"; `git worktree add`'s argv would
    // otherwise reinterpret a leading-dash baseRef as a flag rather than a
    // ref (e.g. "--force"), regardless of its argument position — this
    // matters because baseRef can originate as a model-authored
    // suggestedBaseRef (the promote_to_worktree MCP tool) that reaches this
    // function unchanged if a human submits the promote dialog without
    // editing the pre-filled picker.
    const r1 = await createWorktree({ cwd: tmpDir, baseRef: "--force", seed: "s1" });
    expect(r1.created).toBe(false);
    expect(r1.reason).toBe("invalid-base-ref");
    const r2 = await createWorktree({ cwd: tmpDir, baseRef: "-x", seed: "s1" });
    expect(r2.created).toBe(false);
    expect(r2.reason).toBe("invalid-base-ref");
  });

  it("classifies a branch-name collision as branch-exists", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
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
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    const worktreePath = deriveWorktreePath(tmpDir, "occupied");
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "leftover.txt"), "leftover");

    const result = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "occupied" });
    expect(result.created).toBe(false);
    expect(result.reason).toBe("path-exists");
    expect(result.detail).toMatch(/already exists/i);
  });

  it("creates a worktree under .mullion-worktrees, branched off baseRef, on a fresh branch", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");

    const result = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "my-feature" });
    expect(result).not.toBeNull();
    expect(result?.path).toBe(path.join(tmpDir, ".mullion-worktrees", "my-feature"));
    expect(result?.branch).toBe("mullion/my-feature");
    expect(fs.existsSync(result?.path ?? "")).toBe(true);

    // -b, never --detach — the branch must survive a future `worktree remove`.
    const branchListOutput = execFileSync(
      "git",
      ["-C", tmpDir, "branch", "--list", "mullion/my-feature"],
      {
        env: gitEnv(),
      },
    ).toString();
    expect(branchListOutput).toContain("mullion/my-feature");
  });

  it("branches off the given baseRef, not just HEAD", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    git(tmpDir, ["checkout", "-b", "other-branch"]);
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "b");
    commitAll(tmpDir, "second");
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
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");

    const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-origin-test-"));
    git(remoteDir, ["init", "--bare", "-b", "main"]);
    git(tmpDir, ["remote", "add", "origin", remoteDir]);
    git(tmpDir, ["push", "origin", "main"]);

    try {
      const result = await createWorktree({
        cwd: tmpDir,
        baseRef: "origin/main",
        seed: "no-track",
      });
      expect(result.created).toBe(true);
      const upstream = execFileSync(
        "git",
        [
          "-C",
          result.path ?? "",
          "for-each-ref",
          "--format=%(upstream:short)",
          "refs/heads/mullion/no-track",
        ],
        { env: gitEnv() },
      )
        .toString()
        .trim();
      expect(upstream).toBe("");
    } finally {
      fs.rmSync(remoteDir, { recursive: true, force: true });
    }
  });

  it("honors an explicit branchName override, sanitizing each path segment", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");

    const result = await createWorktree({
      cwd: tmpDir,
      baseRef: "main",
      seed: "seed-1",
      branchName: "feature/my cool branch!",
    });
    expect(result?.branch).toBe("feature/my-cool-branch");
  });

  it("adds the base directory to .git/info/exclude so the parent repo's status stays clean", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");

    await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "s1" });
    const exclude = fs.readFileSync(path.join(tmpDir, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("/.mullion-worktrees/");

    const status = execFileSync("git", ["-C", tmpDir, "status", "--porcelain"], {
      env: gitEnv(),
    }).toString();
    expect(status.trim()).toBe("");
  });

  it("routes every git call through gitEnv() — a leaked GIT_DIR must not redirect it (issue #205)", async () => {
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");

    const otherRepo = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-other-repo-"));
    initRepo(otherRepo);

    const originalEnv = { ...process.env };
    try {
      process.env.GIT_DIR = path.join(otherRepo, ".git");
      const result = await createWorktree({ cwd: tmpDir, baseRef: "main", seed: "env-leak-guard" });
      expect(result).not.toBeNull();
      expect(result?.path).toBe(path.join(tmpDir, ".mullion-worktrees", "env-leak-guard"));
    } finally {
      process.env = originalEnv;
      fs.rmSync(otherRepo, { recursive: true, force: true });
    }
  });
});

describe("checkoutBranchWorktree", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-checkout-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reports git's reason for a non-git-repo directory", async () => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "non-git-"));
    try {
      const result = await checkoutBranchWorktree(nonGit, "main");
      expect(isCheckoutFailure(result)).toBe(true);
      expect(result).toMatchObject({ detail: expect.stringMatching(/not a git repository/i) });
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
    }
  });

  it("refuses a relative cwd", async () => {
    const relative = path.relative(process.cwd(), tmpDir);
    expect(isCheckoutFailure(await checkoutBranchWorktree(relative, "main"))).toBe(true);
  });

  it("refuses an empty branch name", async () => {
    expect(isCheckoutFailure(await checkoutBranchWorktree(tmpDir, ""))).toBe(true);
  });

  it("rejects a branch name starting with '-'", async () => {
    expect(isCheckoutFailure(await checkoutBranchWorktree(tmpDir, "-x"))).toBe(true);
  });

  it("creates a preview worktree under .mullion-worktrees with hash suffix", async () => {
    const result = await checkoutOk(tmpDir, "main");
    expect(result).not.toBeNull();
    expect(result?.branch).toBe("main");
    expect(result?.path).toMatch(/dock-preview-main-[0-9a-f]{6}$/);
    expect(result?.path).toContain(".mullion-worktrees");
    expect(fs.existsSync(result?.path ?? "")).toBe(true);
  });

  it("succeeds even when the branch is already checked out in the primary worktree", async () => {
    // `main` is checked out in tmpDir (the primary) throughout this whole
    // describe block. Regression guard: this must keep succeeding — it's
    // the entire point of using --detach instead of the old --force, which
    // only worked here because it overrode git's "already checked out
    // elsewhere" safeguard rather than avoiding the conflict altogether.
    const result = await checkoutOk(tmpDir, "main");
    expect(result).not.toBeNull();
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
    expect(() =>
      execFileSync("git", ["symbolic-ref", "-q", "HEAD"], {
        cwd: result!.path,
        stdio: "pipe",
        env: gitEnv(),
      }),
    ).toThrow();

    // Detached, but still at the branch's current tip.
    expect(revParse(result!.path, "HEAD")).toBe(revParse(tmpDir, "refs/heads/main"));
  });

  it("works for feature branches with slashes", async () => {
    git(tmpDir, ["checkout", "-b", "feature/my-feature"]);
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "b");
    commitAll(tmpDir, "feature commit");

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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-remove-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("removes a preview worktree created by checkoutBranchWorktree", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();

    const removed = await removeWorktree(created!.path, tmpDir);
    expect(removed).toBe(true);
    expect(fs.existsSync(created!.path)).toBe(false);
  });

  it("removes a dirty worktree with --force", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();

    // Dirty the worktree with an uncommitted change
    fs.writeFileSync(path.join(created!.path, "dirty.txt"), "dirty");
    expect(fs.existsSync(path.join(created!.path, "dirty.txt"))).toBe(true);

    // Should succeed even though the worktree is dirty (--force)
    const removed = await removeWorktree(created!.path, tmpDir);
    expect(removed).toBe(true);
    expect(fs.existsSync(created!.path)).toBe(false);
  });

  it("returns false for a non-existent worktree path", async () => {
    const removed = await removeWorktree("/nonexistent/path");
    expect(removed).toBe(false);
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

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-sync-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    // Deliberately NO remote configured anywhere in this describe (except
    // where a test adds one itself) — syncWorktree resets to the LOCAL
    // branch ref, not a remote-tracking one, and every test here doubles as
    // proof that this doesn't silently require an origin to exist. The old
    // implementation (`fetch origin <branch>` + `reset --hard
    // origin/<branch>`) failed — silently, forever — for exactly this case.
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("follows local commits on the default branch with no remote configured at all", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();

    fs.writeFileSync(path.join(tmpDir, "b.txt"), "b");
    commitAll(tmpDir, "second");

    const result = await syncWorktree(created!.path, "main");
    expect(result).toBe(true);
    expect(fs.existsSync(path.join(created!.path, "b.txt"))).toBe(true);
    expect(revParse(created!.path, "HEAD")).toBe(revParse(tmpDir, "refs/heads/main"));
  });

  it("follows an unpushed commit on a non-default branch with no upstream", async () => {
    git(tmpDir, ["checkout", "-b", "topic"]);
    const created = await checkoutOk(tmpDir, "topic");
    expect(created).not.toBeNull();

    fs.writeFileSync(path.join(tmpDir, "c.txt"), "c");
    commitAll(tmpDir, "topic advance");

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
      const staleOrigin = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-stale-origin-"));
      try {
        git(tmpDir, ["clone", "--bare", tmpDir, staleOrigin]);
        git(tmpDir, ["remote", "add", "origin", staleOrigin]);
        git(tmpDir, ["fetch", "origin"]);

        const preview = await checkoutOk(tmpDir, "main");
        expect(preview).not.toBeNull();

        // The primary advances main locally (never pushed) and has
        // uncommitted work sitting on top.
        fs.writeFileSync(path.join(tmpDir, "b.txt"), "b");
        commitAll(tmpDir, "second");
        fs.writeFileSync(path.join(tmpDir, "a.txt"), "uncommitted work in the primary");

        const primaryHeadBefore = revParse(tmpDir, "HEAD");
        const statusBefore = execFileSync("git", ["status", "--porcelain"], {
          cwd: tmpDir,
          stdio: "pipe",
          env: gitEnv(),
        }).toString();

        expect(await syncWorktree(preview!.path, "main")).toBe(true);

        // --- discriminating assertions: these read the STALE origin's tip
        // (pre-fix behavior) rather than the primary's actual local advance
        // if the shared-ref bug is reintroduced. ---
        expect(revParse(tmpDir, "HEAD")).toBe(primaryHeadBefore);
        expect(revParse(tmpDir, "refs/heads/main")).toBe(primaryHeadBefore);
        expect(
          execFileSync("git", ["status", "--porcelain"], {
            cwd: tmpDir,
            stdio: "pipe",
            env: gitEnv(),
          }).toString(),
        ).toBe(statusBefore);

        // The preview followed the LOCAL branch tip, not the stale origin.
        expect(fs.existsSync(path.join(preview!.path, "b.txt"))).toBe(true);

        // --- invariant documentation: reset --hard in a detached preview
        // never touches the primary's own working tree or symbolic HEAD. ---
        expect(fs.readFileSync(path.join(tmpDir, "a.txt"), "utf8")).toBe(
          "uncommitted work in the primary",
        );
        expect(
          execFileSync("git", ["symbolic-ref", "HEAD"], {
            cwd: tmpDir,
            stdio: "pipe",
            env: gitEnv(),
          })
            .toString()
            .trim(),
        ).toBe("refs/heads/main");
      } finally {
        fs.rmSync(staleOrigin, { recursive: true, force: true });
      }
    },
  );

  it("returns false for a non-existent worktree", async () => {
    const result = await syncWorktree("/nonexistent", "main");
    expect(result).toBe(false);
  });

  it("returns false for an empty branch name", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(await syncWorktree(created!.path, "")).toBe(false);
  });

  it("rejects a branch name starting with '-'", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(await syncWorktree(created!.path, "-x")).toBe(false);
  });
});

describe("deriveWorktreePath", () => {
  it("collapses a slash-containing seed to the same dash-joined name createWorktree actually produces", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-derive-"));
    try {
      initRepo(tmpDir);
      fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
      commitAll(tmpDir, "initial");

      const predicted = deriveWorktreePath(tmpDir, "mullion/task-7");
      const created = await createWorktree({
        cwd: tmpDir,
        baseRef: "main",
        seed: "mullion/task-7",
      });
      expect(created).not.toBeNull();
      expect(created!.path).toBe(predicted);
      expect(path.basename(predicted)).toBe("mullion-task-7");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("respects an explicit baseDir override", () => {
    expect(deriveWorktreePath("/repo", "seed", "/custom/base")).toBe("/custom/base/seed");
  });

  it("keeps a Windows host's drive path on that host (never prefixed with the primary's cwd)", () => {
    expect(deriveWorktreePath("D:\\Projects\\app", "mullion/task-7")).toBe(
      "D:\\Projects\\app\\.mullion-worktrees\\mullion-task-7",
    );
    expect(deriveWorktreePath("d:/Projects/app/", "seed")).toBe(
      "d:\\Projects\\app\\.mullion-worktrees\\seed",
    );
  });
});

describe("deriveTaskBranchName", () => {
  it("appends a sanitized slug after the id for a clean title", () => {
    expect(deriveTaskBranchName({ id: 42, title: "Add dark mode" })).toBe(
      "mullion/task-42-Add-dark-mode",
    );
  });

  it("falls back to 'untitled' when the title sanitizes to an empty string", () => {
    expect(deriveTaskBranchName({ id: 7, title: "🚀🚀🚀" })).toBe("mullion/task-7-untitled");
  });

  it("falls back to 'untitled' when the title is all punctuation", () => {
    expect(deriveTaskBranchName({ id: 7, title: "!!!???" })).toBe("mullion/task-7-untitled");
  });

  it("transliterates non-ASCII characters via sanitizeRefComponent's safe-set rule", () => {
    // sanitizeRefComponent only allows [A-Za-z0-9_.-] — non-ASCII becomes
    // '-' and is then collapsed/stripped.
    expect(deriveTaskBranchName({ id: 3, title: "Über café" })).toBe("mullion/task-3-ber-caf");
  });

  it("strips leading and trailing punctuation from the slug", () => {
    expect(deriveTaskBranchName({ id: 9, title: "!!! Add dark mode ???" })).toBe(
      "mullion/task-9-Add-dark-mode",
    );
  });

  it("truncates an oversize title to fit the 200-char slug budget", () => {
    const longTitle = "a".repeat(500);
    const result = deriveTaskBranchName({ id: 1, title: longTitle });
    const slug = result.slice("mullion/task-1-".length);
    expect(slug.length).toBeLessThanOrEqual(200);
    expect(result.startsWith("mullion/task-1-")).toBe(true);
  });

  it("keeps the id intact even when the title itself contains a mullion/task-N string", () => {
    expect(deriveTaskBranchName({ id: 7, title: "Document mullion/task-1" })).toBe(
      "mullion/task-7-Document-mullion-task-1",
    );
  });

  it("derives a worktree directory that still starts with the task-worktree prefix", () => {
    const branch = deriveTaskBranchName({ id: 42, title: "Add dark mode" });
    const dir = path.basename(deriveWorktreePath("/repo", branch));
    expect(dir).toBe("mullion-task-42-Add-dark-mode");
  });

  it("round-trips a freshly-claimed task's branch through deriveWorktreePath without collision between two same-titled tasks", () => {
    // Two tasks with the same title but different ids get different
    // directories because the id is in the slug.
    const a = deriveTaskBranchName({ id: 7, title: "Fix NPE" });
    const b = deriveTaskBranchName({ id: 8, title: "Fix NPE" });
    expect(a).not.toBe(b);
    expect(path.basename(deriveWorktreePath("/repo", a))).toBe("mullion-task-7-Fix-NPE");
    expect(path.basename(deriveWorktreePath("/repo", b))).toBe("mullion-task-8-Fix-NPE");
  });
});
