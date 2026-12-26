// #4643 — a `git worktree remove` that fails or is cut off is finished by hand,
// only inside `.mullion-worktrees/`. Git is real apart from the removal.
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type * as GitRun from "../../src/services/git-run.js";
import { gitEnv } from "../../src/services/git-env.js";

const fake = vi.hoisted(() => ({
  /** What `git worktree remove` answers instead of running; null runs it. */
  stderr: "timed out" as string | null,
  timeouts: [] as (number | undefined)[],
}));

vi.mock("../../src/services/git-run.js", async (importOriginal) => {
  const real = await importOriginal<typeof GitRun>();
  return {
    ...real,
    runGitResult: (opts: Parameters<typeof real.runGitResult>[0]) => {
      if (fake.stderr !== null && opts.args.includes("remove")) {
        fake.timeouts.push(opts.timeoutMs);
        return Promise.resolve({ code: null, stdout: "", stderr: fake.stderr });
      }
      return real.runGitResult(opts);
    },
  };
});

const { removeWorktree } = await import("../../src/services/git-worktree.js");
const { WORKTREE_REMOVE_TIMEOUT_MS } = await import("../../src/services/git-worktree-timeouts.js");

const roots: string[] = [];
afterEach(() => {
  fake.stderr = "timed out";
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mullion-remove-")));
  roots.push(dir);
  return dir;
}

/** A repository with a worktree at `rel` that has a file left in it. */
function repoWithWorktree(rel: string) {
  const cwd = tmp();
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env: gitEnv(), stdio: "pipe" }).toString();
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "i", "--allow-empty");
  const worktree = path.resolve(cwd, rel);
  git("worktree", "add", "-q", "--detach", worktree);
  fs.writeFileSync(path.join(worktree, "left"), "x");
  return { cwd, worktree, git };
}

describe("removeWorktree when git does not finish", () => {
  it("deletes what is left and prunes, under the removal's own limit", async () => {
    const t = repoWithWorktree(".mullion-worktrees/mullion-task-1-x");

    expect(await removeWorktree(t.worktree, t.cwd)).toBe(true);

    expect(fake.timeouts.at(-1)).toBe(WORKTREE_REMOVE_TIMEOUT_MS);
    expect(fs.existsSync(t.worktree)).toBe(false);
    expect(t.git("worktree", "list")).not.toContain("mullion-task-1-x");
  });

  it("deletes nothing outside .mullion-worktrees/", async () => {
    const t = repoWithWorktree("elsewhere");

    expect(await removeWorktree(t.worktree, t.cwd)).toBe(false);
    expect(fs.existsSync(path.join(t.worktree, "left"))).toBe(true);
  });

  it("does not follow a link out of .mullion-worktrees/", async () => {
    const t = repoWithWorktree(".mullion-worktrees/mullion-task-1-x");
    const outside = tmp();
    fs.mkdirSync(path.join(outside, "victim"));
    const link = path.join(t.cwd, ".mullion-worktrees", "link");
    fs.symlinkSync(outside, link, "junction");

    expect(await removeWorktree(path.join(link, "victim"), t.cwd)).toBe(false);
    expect(fs.existsSync(path.join(outside, "victim"))).toBe(true);

    // As git does for a removal cut off mid-way. The link itself goes; what it
    // points at stays.
    expect(await removeWorktree(link, t.cwd)).toBe(true);
    expect(fs.existsSync(path.join(outside, "victim"))).toBe(true);
  });

  it.each([
    ["a locked worktree", "fatal: cannot remove a locked working tree;"],
    ["a folder git has no worktree at", "fatal: '/x' is not a working tree"],
  ])("leaves %s alone", async (_name, stderr) => {
    const t = repoWithWorktree(".mullion-worktrees/mullion-task-1-x");
    fake.stderr = stderr;

    expect(await removeWorktree(t.worktree, t.cwd)).toBe(false);
    expect(fs.existsSync(path.join(t.worktree, "left"))).toBe(true);
  });
});
