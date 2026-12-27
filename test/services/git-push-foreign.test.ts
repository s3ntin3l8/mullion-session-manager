// A task branch push must not delete commits the worktree never had (#4409).
// Real git against a bare remote; `other` is a second clone, the person.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { pushBranch } from "../../src/services/git-push.js";
import { gitEnv } from "../../src/services/git-env.js";
import { isUnpushedHoldSyncError } from "../../src/services/task-unpushed-hold.js";

const BRANCH = "mullion/task-1";
const TOKEN = "ghp_test_secret_token_do_not_leak_1234567890"; // pragma: allowlist secret

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
}

function commit(dir: string, file: string, message: string): string {
  fs.writeFileSync(path.join(dir, file), `${file} ${message}\n`);
  git(dir, "add", file);
  git(dir, "commit", "-m", message, "--no-verify");
  return git(dir, "rev-parse", "HEAD");
}

describe("pushBranch — commits someone else pushed to a task branch", () => {
  let root: string;
  let remote: string;
  let work: string;
  let other: string;
  let c1: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "git-push-foreign-"));
    remote = path.join(root, "remote.git");
    work = path.join(root, "work");
    other = path.join(root, "other");
    git(root, "init", "--bare", "-b", "main", remote);
    git(root, "clone", remote, work);
    git(work, "checkout", "-b", "main");
    commit(work, "base.txt", "base");
    git(work, "push", "-u", "origin", "main");
    git(work, "checkout", "-b", BRANCH);
    c1 = commit(work, "one.txt", "feat: one");
    git(work, "push", "-u", "origin", BRANCH);
    git(root, "clone", remote, other);
    git(other, "checkout", BRANCH);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const remoteTip = () => git(remote, "rev-parse", BRANCH);
  const pushOther = () => git(other, "push", "--force", "origin", BRANCH);

  function pushHuman(message = "human: fix"): string {
    const sha = commit(other, "human.txt", message);
    pushOther();
    return sha;
  }

  async function expectDelivered(): Promise<void> {
    await expect(pushBranch(work, BRANCH, TOKEN)).resolves.toMatchObject({ ok: true });
    expect(remoteTip()).toBe(git(work, "rev-parse", BRANCH));
  }

  async function expectRefused(sha: string): Promise<void> {
    const tip = remoteTip();
    const result = await pushBranch(work, BRANCH, TOKEN);
    expect(result).toMatchObject({ ok: false, remoteHeadSha: tip });
    expect(result.foreignRemoteCommits).toContain(sha);
    expect(remoteTip()).toBe(tip);
  }

  it("leaves the remote alone and names the commit", async () => {
    const human = pushHuman();
    commit(work, "two.txt", "feat: two");

    await expectRefused(human);
    const { detail } = await pushBranch(work, BRANCH, TOKEN);
    // The card clears this error once the divergence resolves.
    expect(isUnpushedHoldSyncError(detail)).toBe(true);
    expect(detail).toContain("human: fix");
    expect(detail).toContain(`rebase onto origin/${BRANCH}`);
  });

  it("delivers once the worker has rebased onto the remote branch", async () => {
    pushHuman();
    commit(work, "two.txt", "feat: two");
    git(work, "fetch", "origin");
    git(work, "rebase", `origin/${BRANCH}`);

    await expectDelivered();
  });

  it("still delivers an amended commit", async () => {
    git(work, "commit", "--amend", "-m", "feat: one, amended", "--no-verify");
    await expectDelivered();
  });

  it("still delivers a rebased branch", async () => {
    git(work, "checkout", "main");
    commit(work, "main.txt", "chore: main");
    git(work, "checkout", BRANCH);
    git(work, "rebase", "main");
    await expectDelivered();
  });

  it("still delivers a branch reset to an earlier commit and continued", async () => {
    git(work, "reset", "--hard", "main");
    commit(work, "again.txt", "feat: again");
    await expectDelivered();
  });

  it("accepts a remote commit that is patch-equivalent to a local one", async () => {
    const human = pushHuman();
    git(work, "fetch", "origin");
    commit(work, "two.txt", "feat: two");
    git(work, "cherry-pick", human);

    await expectDelivered();
  });

  function advanceMain(): void {
    git(other, "checkout", "main");
    commit(other, "main.txt", "chore: main");
    git(other, "push", "origin", "main");
    git(other, "checkout", BRANCH);
  }

  it("is not blocked by a default-branch merge on the remote", async () => {
    advanceMain();
    git(other, "merge", "--no-ff", "--no-edit", "main");
    pushOther();
    commit(work, "two.txt", "feat: two");

    await expectDelivered();
  });

  it("is blocked by a default-branch merge that changes something of its own", async () => {
    advanceMain();
    git(other, "merge", "--no-ff", "--no-commit", "main");
    const merge = commit(other, "extra.txt", "merge main, and more");
    pushOther();
    commit(work, "two.txt", "feat: two");

    await expectRefused(merge);
  });

  it("is blocked by a merge of a branch that is not the default one", async () => {
    git(other, "checkout", "-b", "side", "main");
    commit(other, "side.txt", "side work");
    git(other, "checkout", BRANCH);
    git(other, "merge", "--no-ff", "--no-edit", "side");
    const merge = git(other, "rev-parse", "HEAD");
    pushOther();
    commit(work, "two.txt", "feat: two");

    await expectRefused(merge);
  });

  it("counts a rewritten commit as foreign when there is no reflog to vouch for it", async () => {
    // New content, so no patch-equivalent local commit is left either.
    fs.writeFileSync(path.join(work, "one.txt"), "rewritten\n");
    git(work, "commit", "-a", "--amend", "-m", "feat: one, amended", "--no-verify");
    git(work, "reflog", "expire", "--expire=now", "--all");

    await expectRefused(c1);
  });
});
