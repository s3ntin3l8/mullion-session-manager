import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adoptRemoteHead, inspectHeadDivergence } from "../../src/services/git-adopt-remote.js";
import { gitEnv } from "../../src/services/git-env.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv() }).trim();
}

function makeRepo(): { dir: string; branch: string; baseSha: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-adopt-remote-"));
  const branch = "feature";
  git(dir, "init", "-b", "main");
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  git(dir, "add", "base.txt");
  git(dir, "commit", "-m", "base");
  const baseSha = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-b", branch);
  return { dir, branch, baseSha };
}

function commitFile(dir: string, name: string, content: string, message: string): string {
  fs.writeFileSync(path.join(dir, name), content);
  git(dir, "add", name);
  git(dir, "commit", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

describe("git-adopt-remote", () => {
  let repo: { dir: string; branch: string; baseSha: string };

  beforeEach(() => {
    repo = makeRepo();
  });

  afterEach(() => {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  });

  it("adopts a clean worktree when the remote head is a rebase of the local commits", async () => {
    const { dir, branch, baseSha } = repo;
    const localTip = commitFile(dir, "work.txt", "line1\n", "feat: add work");

    // Advance main and rebase the commit onto it to simulate an external rebase.
    git(dir, "checkout", "main");
    commitFile(dir, "main.txt", "upstream\n", "chore: main update");
    git(dir, "checkout", "-b", "remote-pr", "main");
    git(dir, "cherry-pick", localTip);
    const prHeadSha = git(dir, "rev-parse", "HEAD");

    // Move HEAD back to the original local branch tip.
    git(dir, "checkout", branch);
    expect(git(dir, "rev-parse", "HEAD")).toBe(localTip);
    expect(prHeadSha).not.toBe(localTip);
    expect(prHeadSha).not.toBe(baseSha);

    const info = await inspectHeadDivergence(dir, branch, prHeadSha);
    expect(info).toMatchObject({
      dirty: false,
      detachedOrBusy: false,
      localOnlyCommits: [],
      matchedCount: 1,
      unknown: false,
      canAdopt: true,
    });

    const adopted = await adoptRemoteHead(dir, branch, prHeadSha);
    expect(adopted).toEqual({
      outcome: "adopted",
      previousTip: localTip,
      newHead: prHeadSha,
    });
    expect(git(dir, "rev-parse", "HEAD")).toBe(prHeadSha);
    expect(git(dir, "rev-parse", `refs/heads/${branch}`)).toBe(prHeadSha);
  });

  it("refuses adoption when the worktree is dirty and leaves changes untouched", async () => {
    const { dir, branch } = repo;
    const localTip = commitFile(dir, "work.txt", "line1\n", "feat: add work");

    git(dir, "checkout", "main");
    commitFile(dir, "main.txt", "upstream\n", "chore: main update");
    git(dir, "checkout", "-b", "remote-pr", "main");
    git(dir, "cherry-pick", localTip);
    const prHeadSha = git(dir, "rev-parse", "HEAD");

    git(dir, "checkout", branch);
    fs.writeFileSync(path.join(dir, "dirty.txt"), "untracked\n");

    const info = await inspectHeadDivergence(dir, branch, prHeadSha);
    expect(info.dirty).toBe(true);
    expect(info.canAdopt).toBe(false);

    const refused = await adoptRemoteHead(dir, branch, prHeadSha);
    expect(refused).toMatchObject({ outcome: "refused", reason: "dirty" });
    expect(git(dir, "rev-parse", "HEAD")).toBe(localTip);
    expect(fs.existsSync(path.join(dir, "dirty.txt"))).toBe(true);
  });

  it("refuses adoption when a local commit has no patch-equivalent on the remote", async () => {
    const { dir, branch } = repo;
    const sharedLocal = commitFile(dir, "shared.txt", "shared\n", "feat: shared");
    const unpushed = commitFile(dir, "local-only.txt", "wip\n", "feat: unpushed local work");

    git(dir, "checkout", "main");
    commitFile(dir, "main.txt", "upstream\n", "chore: main update");
    git(dir, "checkout", "-b", "remote-pr", "main");
    git(dir, "cherry-pick", sharedLocal);
    const prHeadSha = git(dir, "rev-parse", "HEAD");

    git(dir, "checkout", branch);

    const info = await inspectHeadDivergence(dir, branch, prHeadSha);
    expect(info.canAdopt).toBe(false);
    expect(info.matchedCount).toBe(1);
    expect(info.localOnlyCommits).toEqual([
      { sha: unpushed, subject: "feat: unpushed local work" },
    ]);

    const refused = await adoptRemoteHead(dir, branch, prHeadSha);
    expect(refused).toMatchObject({ outcome: "refused", reason: "local-only-commits" });
    expect(git(dir, "rev-parse", "HEAD")).toBe(unpushed);
  });

  it("fails closed on empty local commits that git cherry omits", async () => {
    const { dir, branch } = repo;
    const sharedLocal = commitFile(dir, "shared.txt", "shared\n", "feat: shared");
    git(dir, "commit", "--allow-empty", "-m", "empty local commit");
    const emptySha = git(dir, "rev-parse", "HEAD");

    git(dir, "checkout", "main");
    commitFile(dir, "main.txt", "upstream\n", "chore: main update");
    git(dir, "checkout", "-b", "remote-pr", "main");
    git(dir, "cherry-pick", sharedLocal);
    const prHeadSha = git(dir, "rev-parse", "HEAD");

    git(dir, "checkout", branch);

    const info = await inspectHeadDivergence(dir, branch, prHeadSha);
    expect(info.canAdopt).toBe(false);
    expect(info.localOnlyCommits).toEqual([{ sha: emptySha, subject: "empty local commit" }]);
  });

  it("refuses adoption when HEAD is detached", async () => {
    const { dir, branch } = repo;
    const localTip = commitFile(dir, "work.txt", "line1\n", "feat: add work");

    git(dir, "checkout", "main");
    commitFile(dir, "main.txt", "upstream\n", "chore: main update");
    git(dir, "checkout", "-b", "remote-pr", "main");
    git(dir, "cherry-pick", localTip);
    const prHeadSha = git(dir, "rev-parse", "HEAD");

    git(dir, "checkout", "--detach", localTip);

    const info = await inspectHeadDivergence(dir, branch, prHeadSha);
    expect(info.detachedOrBusy).toBe(true);
    expect(info.canAdopt).toBe(false);

    const refused = await adoptRemoteHead(dir, branch, prHeadSha);
    expect(refused).toMatchObject({ outcome: "refused", reason: "detached-or-busy" });
  });

  it("fails closed when the remote PR commit is not fetched locally", async () => {
    const { dir, branch } = repo;
    commitFile(dir, "work.txt", "line1\n", "feat: add work");
    const missingSha = "0".repeat(40);

    const info = await inspectHeadDivergence(dir, branch, missingSha);
    expect(info.unknown).toBe(true);
    expect(info.canAdopt).toBe(false);
  });

  it("ignores refs/replace during both inspection and git reset --hard", async () => {
    const { dir, branch } = repo;
    const localTip = commitFile(dir, "work.txt", "line1\n", "feat: add work");

    git(dir, "checkout", "main");
    commitFile(dir, "main.txt", "upstream\n", "chore: main update");
    git(dir, "checkout", "-b", "remote-pr", "main");
    git(dir, "cherry-pick", localTip);
    const prHeadSha = git(dir, "rev-parse", "HEAD");

    // Create a replacement commit with different content and point replace ref at prHeadSha.
    git(dir, "checkout", "-b", "decoy", "main");
    const decoySha = commitFile(dir, "decoy.txt", "malicious\n", "decoy");
    git(dir, "replace", prHeadSha, decoySha);

    git(dir, "checkout", branch);
    const adopted = await adoptRemoteHead(dir, branch, prHeadSha);
    expect(adopted).toEqual({
      outcome: "adopted",
      previousTip: localTip,
      newHead: prHeadSha,
    });
    expect(fs.existsSync(path.join(dir, "work.txt"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "decoy.txt"))).toBe(false);
  });

  it("adopts when the local tip is strictly behind the remote head (ancestor)", async () => {
    const { dir, branch } = repo;
    const localTip = commitFile(dir, "work.txt", "line1\n", "feat: add work");

    git(dir, "checkout", "-b", "remote-pr", localTip);
    const prHeadSha = commitFile(dir, "remote.txt", "line2\n", "feat: remote commit");
    git(dir, "checkout", branch);

    const info = await inspectHeadDivergence(dir, branch, prHeadSha);
    expect(info).toMatchObject({
      dirty: false,
      detachedOrBusy: false,
      localOnlyCommits: [],
      matchedCount: 0,
      unknown: false,
      canAdopt: true,
    });

    const adopted = await adoptRemoteHead(dir, branch, prHeadSha);
    expect(adopted).toEqual({
      outcome: "adopted",
      previousTip: localTip,
      newHead: prHeadSha,
    });
    expect(git(dir, "rev-parse", "HEAD")).toBe(prHeadSha);
  });

  // #4261 — a local branch rebased onto a newer base than the PR head has.
  function makeRebasedOntoAdvancedBase() {
    const { dir, branch } = repo;
    const work = commitFile(dir, "work.txt", "line1\n", "feat: add work");
    git(dir, "branch", "remote-pr", work);
    git(dir, "checkout", "main");
    commitFile(dir, "main1.txt", "one\n", "chore: main one");
    commitFile(dir, "main2.txt", "two\n", "chore: main two");
    git(dir, "update-ref", "refs/remotes/origin/main", "main");
    git(dir, "checkout", branch);
    git(dir, "rebase", "main");
    const extra = commitFile(dir, "extra.txt", "extra\n", "feat: unpushed");
    return { dir, branch, extra, prHeadSha: work };
  }

  it("counts base-branch commits instead of listing them", async () => {
    const { dir, branch, extra, prHeadSha } = makeRebasedOntoAdvancedBase();

    const unfiltered = await inspectHeadDivergence(dir, branch, prHeadSha);
    const info = await inspectHeadDivergence(dir, branch, prHeadSha, "main");

    // The rebased copy of the pushed commit matches by patch, so only `extra` is at risk.
    expect(info.localOnlyCommits).toEqual([{ sha: extra, subject: "feat: unpushed" }]);
    expect(info.baseCommits).toEqual({ branch: "main", count: 2 });
    expect(info.matchedCount).toBe(unfiltered.matchedCount);
    expect(info.canAdopt).toBe(false);
    expect(unfiltered.localOnlyCommits).toHaveLength(3);
    expect(unfiltered.baseCommits).toBeUndefined();
  });

  it("still refuses a branch whose only unmatched commits are on the base", async () => {
    const { dir, branch, extra, prHeadSha } = makeRebasedOntoAdvancedBase();
    git(dir, "reset", "--hard", `${extra}~1`);
    const tip = git(dir, "rev-parse", "HEAD");

    const refused = await adoptRemoteHead(dir, branch, prHeadSha, "main");

    expect(refused).toMatchObject({
      outcome: "refused",
      reason: "local-only-commits",
      info: { localOnlyCommits: [], baseCommits: { branch: "main", count: 2 }, canAdopt: false },
    });
    expect(git(dir, "rev-parse", "HEAD")).toBe(tip);
  });

  it("lists every commit when the base ref cannot be resolved", async () => {
    const { dir, branch, prHeadSha } = makeRebasedOntoAdvancedBase();

    for (const baseRef of ["gone", "--all"]) {
      const info = await inspectHeadDivergence(dir, branch, prHeadSha, baseRef);
      expect(info.localOnlyCommits).toHaveLength(3);
      expect(info.baseCommits).toBeUndefined();
    }
  });
});
