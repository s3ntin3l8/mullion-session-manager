// Whether a head is on a given or a newer base (#4353). Fail open: a fetch or
// check that cannot run is null, never true.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { gitEnv } from "../../src/services/git-env.js";
import { fixtureGit } from "../helpers/git-fixture-repo.js";

const { baseAdvancedOnHost, fetchedBaseAdvanced, headContainsFetchedBase } =
  await import("../../src/services/task-rebase-ancestry.js");

const BRANCH = "mullion/task-x";

function gitOut(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" }).trim();
}

/** A clone whose `mullion/task-x` sits on the origin tip, plus a way to move main. */
function makeRepo(): { root: string; repo: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-ancestry-"));
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const repo = path.join(root, "repo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: gitEnv() });
  fs.mkdirSync(seed);
  fixtureGit(seed, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(seed, "a.txt"), "a\n");
  fixtureGit(seed, ["add", "-A"]);
  fixtureGit(seed, ["commit", "-q", "-m", "one", "--no-verify"]);
  fixtureGit(seed, ["remote", "add", "origin", origin]);
  fixtureGit(seed, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  execFileSync("git", ["clone", "-q", origin, repo], { env: gitEnv() });
  fixtureGit(repo, ["checkout", "-q", "-b", BRANCH]);
  return { root, repo };
}

/** A new commit on origin/main that `BRANCH` does not contain. */
function advanceMain(repo: string): void {
  fixtureGit(repo, ["checkout", "-q", "main"]);
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
  fixtureGit(repo, ["add", "-A"]);
  fixtureGit(repo, ["commit", "-q", "-m", "two", "--no-verify"]);
  fixtureGit(repo, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  fixtureGit(repo, ["checkout", "-q", BRANCH]);
}

function branchTip(repo: string): string {
  return gitOut(repo, ["rev-parse", `refs/heads/${BRANCH}`]);
}

describe("headContainsFetchedBase", () => {
  it("answers only for a fetched, real remote tip", async () => {
    const { root, repo } = makeRepo();
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    const tip = branchTip(repo);
    const base = { ref: "origin/main", fetched: true };
    await expect(headContainsFetchedBase(repo, tip, base)).resolves.toBe(true);
    await expect(headContainsFetchedBase(repo, "b".repeat(40), base)).resolves.toBeNull();
    await expect(headContainsFetchedBase(repo, tip.slice(0, 12), base)).resolves.toBeNull();
    // A failed fetch, or a base that is not a real remote tip, is not a yes.
    await expect(
      headContainsFetchedBase(repo, tip, { ...base, fetched: false }),
    ).resolves.toBeNull();
    await expect(headContainsFetchedBase(repo, tip, { ...base, ref: "HEAD" })).resolves.toBeNull();
  });
});

describe("baseAdvancedOnHost on this host", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });
  // No app is read for the local host.
  const advanced = (repo: string, start: string, head: string) =>
    baseAdvancedOnHost({} as never, "local", repo, start, head);

  function commit(repo: string, file: string): string {
    fs.writeFileSync(path.join(repo, file), `${file}\n`);
    fixtureGit(repo, ["add", "-A"]);
    fixtureGit(repo, ["commit", "-q", "-m", file, "--no-verify"]);
    return branchTip(repo);
  }

  it("is true only once the head sits on a newer base than the start head", async () => {
    const { root, repo } = makeRepo();
    dirs.push(root);
    const start = commit(repo, "work.txt");
    advanceMain(repo);
    // More commits on the old base are not progress, and neither is no commit.
    const more = commit(repo, "more.txt");
    await expect(advanced(repo, start, start)).resolves.toBe(false);
    await expect(advanced(repo, start, more)).resolves.toBe(false);

    fixtureGit(repo, ["rebase", "-q", "origin/main"]);
    const rebased = branchTip(repo);
    // The start head may be the porcelain status's short hash.
    await expect(advanced(repo, start.slice(0, 9), rebased)).resolves.toBe(true);
    // Going back to an older base is not progress either.
    await expect(advanced(repo, rebased, more)).resolves.toBe(false);
  });

  it("is null when the commits, the fetch or the path cannot be read", async () => {
    const { root, repo } = makeRepo();
    dirs.push(root);
    const tip = branchTip(repo);
    await expect(advanced(repo, "b".repeat(40), tip)).resolves.toBeNull();
    await expect(advanced(repo, "HEAD", tip)).resolves.toBeNull();
    await expect(advanced("relative/path", tip, tip)).resolves.toBeNull();
    await expect(
      fetchedBaseAdvanced(repo, tip, tip, { ref: "origin/main", fetched: false }),
    ).resolves.toBeNull();
    fixtureGit(repo, ["remote", "set-url", "origin", path.join(root, "missing.git")]);
    await expect(advanced(repo, tip, tip)).resolves.toBeNull();
  });
});
