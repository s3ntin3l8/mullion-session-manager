// The merge check against real repositories (#4352).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fetchedHeadMergesIntoBase,
  headMergesIntoFetchedBase,
} from "../../src/services/git-merge-check.js";
import { gitEnv } from "../../src/services/git-env.js";
import { fixtureGit } from "../helpers/git-fixture-repo.js";
import { advanceBase, branchTip, makeConflictRepo } from "../helpers/base-conflict-repo.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function repo(): string {
  const made = makeConflictRepo();
  roots.push(made.root);
  return made.repo;
}

describe("fetchedHeadMergesIntoBase", () => {
  it("is clean when the base moved in other files, and leaves the worktree alone", async () => {
    const dir = repo();
    advanceBase(dir, "other.txt");
    await expect(fetchedHeadMergesIntoBase(dir, branchTip(dir))).resolves.toEqual({
      state: "clean",
    });
    expect(
      execFileSync("git", ["status", "--porcelain"], {
        cwd: dir,
        env: gitEnv(),
        encoding: "utf8",
      }),
    ).toBe("");
  });

  it("names the paths when both branches added the same file", async () => {
    const dir = repo();
    advanceBase(dir, "task.txt");
    await expect(fetchedHeadMergesIntoBase(dir, branchTip(dir))).resolves.toEqual({
      state: "conflicts",
      baseRef: "origin/main",
      paths: ["task.txt"],
    });
  });

  it("is unknown when the fetch fails", async () => {
    const dir = repo();
    fixtureGit(dir, ["remote", "set-url", "origin", path.join(dir, "..", "missing.git")]);
    await expect(fetchedHeadMergesIntoBase(dir, branchTip(dir))).resolves.toEqual({
      state: "unknown",
    });
  });

  it("is unknown for a missing commit, a non-repo and a base that is not a remote tip", async () => {
    const dir = repo();
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "merge-check-norepo-"));
    roots.push(notARepo);
    const missing = "b".repeat(40);
    const unknown = { state: "unknown" };
    await expect(fetchedHeadMergesIntoBase(dir, missing)).resolves.toEqual(unknown);
    await expect(fetchedHeadMergesIntoBase(notARepo, missing)).resolves.toEqual(unknown);
    await expect(fetchedHeadMergesIntoBase("relative", missing)).resolves.toEqual(unknown);
    await expect(
      headMergesIntoFetchedBase(dir, branchTip(dir), { ref: "HEAD", fetched: true }),
    ).resolves.toEqual(unknown);
  });
});
