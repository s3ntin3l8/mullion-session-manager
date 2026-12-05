import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  cleanupPreviewWorktree,
  ensurePreviewSyncTick,
  getPreviewWorktree,
  isDockPreviewWorktree,
  stopPreviewSyncTick,
  syncTimerHasRefForTests,
  trackPreviewWorktree,
} from "../../src/services/git-worktree.js";
import { checkoutOk, trackLocalPreviewWorktree } from "../helpers/preview-worktree.js";
import { initRepo, commitAll } from "../helpers/git-worktree-fixture.js";

describe("cleanupPreviewWorktree (pendingRemoval retry)", () => {
  let tmpDir: string;
  // A distinct, high sessionId per test avoids colliding with anything else
  // touching the shared module-level previewWorktrees map within this file.
  let sessionId: number;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-cleanup-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    sessionId = Math.floor(Math.random() * 1_000_000) + 900_000;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("marks the entry pendingRemoval on a failed removal, then clears it once removal succeeds", async () => {
    trackLocalPreviewWorktree(sessionId, {
      worktreePath: "/nonexistent/path",
      branch: "main",
      worktreeRefresh: false,
      parentCwd: "/nonexistent",
      projectId: 1,
    });

    const warn = vi.fn();
    // git-worktree.remove --force against a path that was never a real
    // worktree fails, exactly like removeWorktree's own
    // "returns false for a non-existent worktree path" test above.
    const firstAttempt = await cleanupPreviewWorktree(sessionId, { warn });
    expect(firstAttempt).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, worktreePath: "/nonexistent/path" }),
      expect.stringContaining("marked for retry"),
    );
    // This is what makes the retry real: the entry survives the failed
    // attempt (rather than being silently dropped) so a later cleanup call
    // — from killSession or the reconciler's next pass, or the sync tick's
    // own pendingRemoval branch — gets another chance at it.
    expect(getPreviewWorktree(sessionId)?.pendingRemoval).toBe(true);

    // Re-point the tracked entry at a real, removable worktree and confirm
    // a second cleanup attempt succeeds and clears it from the map.
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();
    trackLocalPreviewWorktree(sessionId, {
      worktreePath: created!.path,
      branch: "main",
      worktreeRefresh: false,
      parentCwd: tmpDir,
      projectId: 1,
    });

    const secondAttempt = await cleanupPreviewWorktree(sessionId, { warn });
    expect(secondAttempt).toBe(true);
    expect(getPreviewWorktree(sessionId)).toBeUndefined();
    expect(fs.existsSync(created!.path)).toBe(false);
  });

  it("returns true with no side effects when nothing is tracked for the session", async () => {
    expect(await cleanupPreviewWorktree(sessionId)).toBe(true);
    expect(getPreviewWorktree(sessionId)).toBeUndefined();
  });
});

describe("preview worktree host-routed remove/sync closures (issue #345)", () => {
  let tmpDir: string;
  let sessionId: number;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-worktree-closures-"));
    initRepo(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
    commitAll(tmpDir, "initial");
    sessionId = Math.floor(Math.random() * 1_000_000) + 900_000;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("cleanupPreviewWorktree calls the tracked entry's remove closure instead of local git when present", async () => {
    const remove = vi.fn().mockResolvedValue(true);
    trackPreviewWorktree(sessionId, {
      worktreePath: "/some/remote/path",
      branch: "main",
      worktreeRefresh: false,
      parentCwd: "/some/remote",
      projectId: 1,
      hostId: "remote-1",
      remove,
    });

    expect(await cleanupPreviewWorktree(sessionId)).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(getPreviewWorktree(sessionId)).toBeUndefined();
    // Never touched the local filesystem — the path doesn't even exist.
  });

  it("cleanupPreviewWorktree marks pendingRemoval when the remove closure resolves false, without local git", async () => {
    const remove = vi.fn().mockResolvedValue(false);
    trackPreviewWorktree(sessionId, {
      worktreePath: "/some/remote/path",
      branch: "main",
      worktreeRefresh: false,
      parentCwd: "/some/remote",
      projectId: 1,
      hostId: "remote-1",
      remove,
    });

    const warn = vi.fn();
    expect(await cleanupPreviewWorktree(sessionId, { warn })).toBe(false);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(getPreviewWorktree(sessionId)?.pendingRemoval).toBe(true);
    // hostId is diagnostic-only (never consulted for routing — see
    // PreviewWorktreeInfo's own doc comment) but must actually reach the
    // log, or the field earns nothing for carrying it around.
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "remote-1" }),
      expect.any(String),
    );
  });

  it("a remove closure that rejects (violating its own never-reject contract) is treated as a failed attempt, not an escaping error", async () => {
    const remove = vi.fn().mockRejectedValue(new Error("boom"));
    trackPreviewWorktree(sessionId, {
      worktreePath: "/some/remote/path",
      branch: "main",
      worktreeRefresh: false,
      parentCwd: "/some/remote",
      projectId: 1,
      hostId: "remote-1",
      remove,
    });

    await expect(cleanupPreviewWorktree(sessionId)).resolves.toBe(false);
    expect(getPreviewWorktree(sessionId)?.pendingRemoval).toBe(true);
  });

  it("a local tracked preview is removed through its remove closure (git, for a local checkout)", async () => {
    const created = await checkoutOk(tmpDir, "main");
    expect(created).not.toBeNull();
    trackLocalPreviewWorktree(sessionId, {
      worktreePath: created!.path,
      branch: "main",
      worktreeRefresh: false,
      parentCwd: tmpDir,
      projectId: 1,
    });

    expect(await cleanupPreviewWorktree(sessionId)).toBe(true);
    expect(fs.existsSync(created!.path)).toBe(false);
  });
});

describe("isDockPreviewWorktree", () => {
  it("returns true for paths under the dock-preview prefix", () => {
    expect(isDockPreviewWorktree("/tmp/.mullion-worktrees/dock-preview-feature-foo-a1b2c3")).toBe(
      true,
    );
    expect(isDockPreviewWorktree("/tmp/.mullion-worktrees/dock-preview-main-123abc")).toBe(true);
  });

  it("returns false for non-preview worktree paths", () => {
    expect(isDockPreviewWorktree("/tmp/.mullion-worktrees/my-feature")).toBe(false);
    expect(isDockPreviewWorktree("/tmp/.mullion-worktrees/mullion/task-42")).toBe(false);
  });

  it("returns false for paths outside .mullion-worktrees", () => {
    expect(isDockPreviewWorktree("/tmp/other-path")).toBe(false);
  });
});

describe("preview-worktree sync timer (B9 — .unref())", () => {
  afterEach(() => {
    // Best-effort: drain any refs a failed assertion left behind so this
    // doesn't bleed into a later test — the timer/refcount are module-level
    // singletons (see git-worktree.ts's own doc comment on previewWorktrees).
    // stopPreviewSyncTick() is a no-op once syncTickRefs hits 0, so this is
    // bounded rather than an unconditional `while`, which would spin forever
    // (turning a bug into a CI hang, not a failure) if that state were ever
    // reached with a non-null timer — unreachable today, but a bounded loop
    // costs nothing and fails loudly instead.
    for (let i = 0; i < 10 && syncTimerHasRefForTests() !== null; i++) {
      stopPreviewSyncTick();
    }
  });

  it("is unref'd so it never keeps the process alive on its own", () => {
    expect(syncTimerHasRefForTests()).toBeNull(); // nothing running yet
    ensurePreviewSyncTick();
    try {
      expect(syncTimerHasRefForTests()).toBe(false);
    } finally {
      stopPreviewSyncTick();
    }
    expect(syncTimerHasRefForTests()).toBeNull();
  });
});
