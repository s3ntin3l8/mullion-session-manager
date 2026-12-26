// #4643 — the repair's rename of a folder that a process still holds. Git is
// real; the rename and the waits between attempts are faked.
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type * as FsModule from "node:fs";
import { gitEnv } from "../../src/services/git-env.js";
import { createTaskGitRepo } from "../helpers/task-retry-fixture.js";

const fake = vi.hoisted(() => ({
  /** Error codes the next renames of a worktree folder answer with. */
  codes: [] as string[],
  waits: [] as number[],
  onWait: null as null | (() => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof FsModule>();
  const renameSync = (from: FsModule.PathLike, to: FsModule.PathLike) => {
    const code = path.basename(String(from)).startsWith("mullion-task-")
      ? fake.codes.shift()
      : undefined;
    if (code) throw Object.assign(new Error(`${code}: rename`), { code });
    real.renameSync(from, to);
  };
  return { ...real, renameSync, default: { ...real, renameSync } };
});
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    fake.waits.push(ms);
    fake.onWait?.();
  },
}));

const { repairTaskWorktree } = await import("../../src/services/git-task-worktree.js");
const { deriveWorktreePath } = await import("../../src/services/git-worktree.js");

const BRANCH = "mullion/task-1-x";
const roots: string[] = [];
afterEach(() => {
  Object.assign(fake, { codes: [], waits: [], onWait: null });
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A branch and, where its worktree belongs, a folder that is not one. */
function brokenWorktree() {
  const cwd = fs.realpathSync(createTaskGitRepo("in-use-"));
  roots.push(cwd);
  execFileSync("git", ["branch", BRANCH], { cwd, env: gitEnv(), stdio: "pipe" });
  const worktree = deriveWorktreePath(cwd, BRANCH);
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, "left"), "x");
  return { cwd, worktree };
}

describe("repairTaskWorktree on a folder in use", () => {
  it("retries the rename with growing waits and keeps the files", async () => {
    const t = brokenWorktree();
    fake.codes = ["EPERM", "EPERM"];

    const result = await repairTaskWorktree(t.cwd, t.worktree, BRANCH);

    expect(result).toMatchObject({ outcome: "ready" });
    const movedTo = (result as { movedTo: string }).movedTo;
    expect(path.basename(movedTo)).toMatch(/^broken-/);
    expect(fs.existsSync(path.join(movedTo, "left"))).toBe(true);
    expect(fake.waits).toEqual([250, 500]);
  });

  it("carries on without a rename when the folder disappears meanwhile", async () => {
    const t = brokenWorktree();
    fake.codes = ["EBUSY"];
    fake.onWait = () => fs.rmSync(t.worktree, { recursive: true });

    const result = await repairTaskWorktree(t.cwd, t.worktree, BRANCH);

    expect(result).toMatchObject({ outcome: "ready" });
    expect((result as { movedTo?: string }).movedTo).toBeUndefined();
  });

  it("cannot say yet when the folder stays in use for about 10 s", async () => {
    const t = brokenWorktree();
    fake.codes = Array<string>(20).fill("EACCES");

    expect(await repairTaskWorktree(t.cwd, t.worktree, BRANCH)).toMatchObject({
      outcome: "unknown",
      inUse: true,
    });
    expect(fake.waits.reduce((a, b) => a + b, 0)).toBe(10_000);
    expect(fs.existsSync(path.join(t.worktree, "left"))).toBe(true);
  });

  it("fails at once on any other error", async () => {
    const t = brokenWorktree();
    fake.codes = ["EXDEV"];

    expect(await repairTaskWorktree(t.cwd, t.worktree, BRANCH)).toMatchObject({
      outcome: "failed",
    });
    expect(fake.waits).toEqual([]);
  });
});
