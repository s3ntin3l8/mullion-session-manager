import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { gitEnv } from "../../src/services/git-env.js";
import {
  containsOtherVolume,
  listLeftoverWorktrees,
  removeLeftoverWorktree,
} from "../../src/services/leftover-worktrees.js";
import { createWorktree } from "../../src/services/git-worktree.js";
import { uniqueDir } from "../helpers/tmpdir.js";

const made: string[] = [];
const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString();

function tmp(): string {
  const dir = fs.realpathSync(uniqueDir("leftover-"));
  made.push(dir);
  return dir;
}

function repo(): { cwd: string; root: string } {
  const cwd = tmp();
  git(cwd, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(cwd, "a.txt"), "a");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "initial", "--no-verify"]);
  const root = path.join(cwd, ".mullion-worktrees");
  fs.mkdirSync(root);
  return { cwd, root };
}

async function worktree(cwd: string, seed: string): Promise<string> {
  return (await createWorktree({ cwd, baseRef: "main", seed })).path!;
}

function folder(root: string, name: string, file = "f"): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), "x");
  return dir;
}

afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

describe("listLeftoverWorktrees", () => {
  it("names each direct child folder's kind, branch and dirtiness", async () => {
    const { cwd, root } = repo();
    const clean = await worktree(cwd, "clean");
    const dirty = await worktree(cwd, "dirty");
    fs.writeFileSync(path.join(dirty, "new.txt"), "x");
    folder(root, "broken-1-x");
    folder(root, "bare");
    folder(root, "odd", ".git");
    fs.writeFileSync(path.join(root, "a-file"), "x");

    const found = Object.fromEntries((await listLeftoverWorktrees(cwd)).map((f) => [f.name, f]));
    expect(Object.keys(found).sort()).toEqual(
      ["bare", "broken-1-x", path.basename(clean), path.basename(dirty), "odd"].sort(),
    );
    expect(found[path.basename(clean)]).toMatchObject({
      kind: "worktree",
      dirty: false,
      path: clean,
      branch: expect.stringContaining("clean"),
    });
    expect(found[path.basename(dirty)]).toMatchObject({ kind: "worktree", dirty: true });
    expect(found["broken-1-x"].kind).toBe("broken");
    expect(found.bare.kind).toBe("no-git");
    expect(found.odd.kind).toBe("unreadable");
    expect(found.bare.modifiedAt).toEqual(expect.any(Number));
    expect(await listLeftoverWorktrees(cwd, "bare")).toHaveLength(1);
  });

  it("is empty without a .mullion-worktrees folder or an absolute cwd", async () => {
    expect(await listLeftoverWorktrees(tmp())).toEqual([]);
    expect(await listLeftoverWorktrees("relative")).toEqual([]);
  });
});

describe("removeLeftoverWorktree", () => {
  it("removes a clean worktree and a folder without .git, keeping the branch", async () => {
    const { cwd, root } = repo();
    const clean = await worktree(cwd, "clean");
    const bare = folder(root, "bare");
    for (const dir of [clean, bare]) {
      expect(await removeLeftoverWorktree(cwd, path.basename(dir))).toEqual({ removed: true });
      expect(fs.existsSync(dir)).toBe(false);
    }
    expect(git(cwd, ["branch", "--list", "*clean*"])).toContain("clean");
    expect(await removeLeftoverWorktree(cwd, "bare")).toEqual({ removed: true });
  });

  it("needs force for a dirty, broken or unreadable folder, and keeps the branch", async () => {
    const { cwd, root } = repo();
    const dirty = await worktree(cwd, "work");
    fs.writeFileSync(path.join(dirty, "new.txt"), "x");
    const cases = [
      [dirty, "dirty"],
      [folder(root, "broken-1-x"), "broken"],
      [folder(root, "odd", ".git"), "unreadable"],
    ] as const;
    for (const [dir, reason] of cases) {
      const name = path.basename(dir);
      expect(await removeLeftoverWorktree(cwd, name)).toEqual({ removed: false, reason });
      expect(fs.existsSync(dir)).toBe(true);
      expect(await removeLeftoverWorktree(cwd, name, { force: true })).toEqual({ removed: true });
      expect(fs.existsSync(dir)).toBe(false);
    }
    expect(git(cwd, ["branch", "--list", "*work*"])).toContain("work");
  });

  it("needs force for commits only a detached HEAD holds", async () => {
    const { cwd } = repo();
    const dir = await worktree(cwd, "loose");
    git(dir, ["checkout", "--detach"]);
    const name = path.basename(dir);
    // Detached, but the branch still holds HEAD.
    git(dir, ["commit", "--allow-empty", "-m", "loose", "--no-verify"]);
    expect(await removeLeftoverWorktree(cwd, name)).toEqual({ removed: false, reason: "detached" });
    git(dir, ["checkout", "--detach", "main"]);
    expect(await removeLeftoverWorktree(cwd, name)).toEqual({ removed: true });
  });

  it("removes nothing through a linked .mullion-worktrees", async () => {
    const { cwd, root } = repo();
    const elsewhere = tmp();
    folder(elsewhere, "theirs");
    fs.rmdirSync(root);
    fs.symlinkSync(elsewhere, root, process.platform === "win32" ? "junction" : "dir");
    expect(await removeLeftoverWorktree(cwd, "theirs", { force: true })).toEqual({
      removed: false,
      reason: "linked-root",
    });
    expect(fs.existsSync(path.join(elsewhere, "theirs", "f"))).toBe(true);
  });

  it("removes links themselves and never what they point to", async () => {
    const { cwd, root } = repo();
    const outside = tmp();
    fs.writeFileSync(path.join(outside, "keep"), "x");
    const type = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outside, path.join(root, "link"), type);
    fs.symlinkSync(outside, path.join(folder(root, "holds-link"), "inner"), type);

    for (const name of ["link", "holds-link"]) {
      expect(await removeLeftoverWorktree(cwd, name)).toEqual({ removed: true });
    }
    expect(fs.readdirSync(root)).toEqual([]);
    expect(fs.existsSync(path.join(outside, "keep"))).toBe(true);
  });

  it("refuses anything but a plain folder name", async () => {
    const { cwd, root } = repo();
    folder(root, "bare");
    for (const name of ["", ".", "..", "../x", "bare/../..", "a\\b", cwd, "C:\\x", "C:x"]) {
      expect(await removeLeftoverWorktree(cwd, name, { force: true })).toEqual({
        removed: false,
        reason: "bad-name",
      });
    }
    expect(fs.existsSync(path.join(root, "bare"))).toBe(true);
  });

  it("refuses a folder holding another volume, or one it cannot check, also with force", async () => {
    const { cwd, root } = repo();
    const dir = folder(root, "bare");
    const mounted = folder(dir, "mnt");
    const stat = async (p: string) => {
      const real = await fs.promises.lstat(p);
      if (p === mounted) real.dev += 1;
      return real;
    };
    expect(await containsOtherVolume(dir, stat)).toBe(true);
    expect(await removeLeftoverWorktree(cwd, "bare", { force: true, stat })).toEqual({
      removed: false,
      reason: "other-volume",
    });
    const failing = async () => Promise.reject(new Error("no"));
    expect(await removeLeftoverWorktree(cwd, "bare", { force: true, stat: failing })).toEqual({
      removed: false,
      reason: "volume-check-failed",
    });
    expect(fs.existsSync(mounted)).toBe(true);
  });

  // Root deletes from a read-only folder, and Windows has no such mode.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a folder it may not empty as in use",
    async () => {
      const { cwd, root } = repo();
      const locked = folder(folder(root, "bare"), "locked");
      fs.writeFileSync(path.join(locked, "f"), "x");
      fs.chmodSync(locked, 0o500);
      try {
        expect(await removeLeftoverWorktree(cwd, "bare")).toEqual({
          removed: false,
          reason: "in-use",
        });
        expect((await listLeftoverWorktrees(cwd)).map((f) => f.name)).toEqual(["bare"]);
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    },
  );
});
