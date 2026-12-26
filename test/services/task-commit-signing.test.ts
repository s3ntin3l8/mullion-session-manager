// Issue #4378 — a task session, and the commits Mullion makes for a task, must
// not need the host's signing key. Real git, against a repository that signs
// every commit with a program that always fails.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildGitConfigEnv } from "../../src/services/session-env.js";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { gitEnv } from "../../src/services/git-env.js";
import { commitWipChanges, resumeTaskWorktree } from "../../src/services/git-worktree.js";

const taskEnv = buildGitConfigEnv({ taskPushBlock: true, disableSigning: true });
const ordinaryEnv = buildGitConfigEnv({});

let root: string;
let repo: string;

function git(cwd: string, args: string[], env: Record<string, string> = taskEnv): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...gitEnv(), ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function write(cwd: string, name: string): void {
  fs.writeFileSync(path.join(cwd, name), `${name}\n`);
}

function commit(cwd: string, name: string): void {
  write(cwd, name);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-m", name]);
}

function configure(cwd: string): void {
  git(cwd, ["config", "commit.gpgsign", "true"]);
  git(cwd, ["config", "gpg.format", "openpgp"]);
  // node rejects gpg's arguments, so every signing attempt fails.
  git(cwd, ["config", "gpg.program", process.execPath]);
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mullion-signing-")));
  repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, ["init", "-b", "main"]);
  configure(repo);
  commit(repo, "base");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("commit signing on a host whose key is unavailable", () => {
  it("lets a task session commit, where an ordinary session cannot", () => {
    write(repo, "a");
    git(repo, ["add", "a"]);
    expect(() => git(repo, ["commit", "-m", "a"], ordinaryEnv)).toThrow(/failed to (sign|write)/);
    git(repo, ["commit", "-m", "a"]);
    expect(git(repo, ["log", "-1", "--format=%s"])).toBe("a");
  });

  it("lets a task session rebase, where an ordinary session cannot", () => {
    git(repo, ["checkout", "-b", "feature"]);
    commit(repo, "feature");
    git(repo, ["checkout", "main"]);
    commit(repo, "main-moved");
    git(repo, ["checkout", "feature"]);
    expect(() => git(repo, ["rebase", "main"], ordinaryEnv)).toThrow(/failed to (sign|write)/);
    git(repo, ["rebase", "--abort"]);
    git(repo, ["rebase", "main"]);
    expect(git(repo, ["log", "-2", "--format=%s"])).toBe("feature\nmain-moved");
  });

  it("salvages a task's work unsigned, and signs as configured otherwise", async () => {
    const worktree = path.join(root, "salvage");
    git(repo, ["worktree", "add", "-b", "salvage", worktree]);
    write(worktree, "wip");
    const signed = await commitWipChanges(worktree);
    expect(signed.committed).toBe(false);
    expect(signed.error).toMatch(/failed to (sign|write)/);
    expect(await commitWipChanges(worktree, "salvage", undefined, true)).toEqual({
      committed: true,
    });
  });

  it("rebases a diverged task branch from origin unsigned", async () => {
    const branch = "mullion/task-1-signing";
    const origin = path.join(root, "origin.git");
    git(root, ["clone", "--bare", repo, origin]);
    git(repo, ["remote", "add", "origin", origin]);
    git(repo, ["checkout", "-b", branch]);
    commit(repo, "on-origin");
    git(repo, ["push", "origin", branch], ordinaryEnv);
    git(repo, ["reset", "--hard", "main"]);
    commit(repo, "local-only");
    git(repo, ["checkout", "main"]);

    expect(await resumeTaskWorktree(repo, branch, { fromOrigin: true })).toBeNull();
    const resumed = await resumeTaskWorktree(repo, branch, { fromOrigin: true, unsigned: true });

    expect(resumed?.branch).toBe(branch);
    expect(git(resumed!.path, ["log", "-2", "--format=%s"])).toBe("local-only\non-origin");
  });
});

// Here rather than in test/routes/settings.test.ts: that suite is at its
// test-volume ceiling, and this is the same feature.
describe("PATCH /api/settings taskMaster.signCommits", () => {
  it("stores the setting, and treats a non-boolean as off", async () => {
    process.env.DATABASE_URL = `file:${path.join(root, "settings.db")}`;
    const app = await buildApp();
    const patch = async (signCommits: unknown) => {
      const payload = { taskMaster: { signCommits } };
      await app.inject({ method: "PATCH", url: "/api/settings", payload });
      const res = await app.inject({ method: "GET", url: "/api/settings" });
      return res.json().taskMaster.signCommits;
    };
    try {
      expect(await patch("yes")).toBe(false);
      expect(await patch(true)).toBe(true);
    } finally {
      await app.close();
      closeDb();
      delete process.env.DATABASE_URL;
    }
  }, 60_000);
});
