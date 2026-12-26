// A worker round that finishes while the pull request branch holds a person's
// commit (#4409): the push is refused and the task shows `head-diverged`. Real
// git and the real promotion path; only GitHub is mocked.
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import os from "node:os";
import path from "node:path";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  restorePassThroughMocks,
  createSessionAndTask,
  mockSessionInfo,
  setTask,
  getTask,
  openApp,
} from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
// The harness fakes every spawn; `git` has to stay real here.
vi.mock("node:child_process", async (io) => {
  const actual = await io<typeof ChildProcess>();
  const faked = await h.mockChildProcessFactory(io);
  const fake = faked.spawn as unknown as typeof actual.spawn;
  return {
    ...faked,
    spawn: vi.fn((command: string, args: string[], options: object) =>
      (command === "git" ? actual.spawn : fake)(command, args, options),
    ),
  };
});
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { execFileSync } = await import("node:child_process");
const { gitEnv } = await import("../../src/services/git-env.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");

const BRANCH = "mullion/task-foreign";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: gitEnv(),
    stdio: "pipe",
  }).trim();
}

function commit(dir: string, file: string, message: string): string {
  fs.writeFileSync(path.join(dir, file), `${file}\n`);
  git(dir, "add", file);
  git(dir, "commit", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

describe("reconcileTasks — a person's commit on the pull request branch (#4409)", () => {
  setupReconcilerTestLifecycle("task-reconciler-foreign-push");
  let root: string | null = null;

  afterEach(() => {
    restorePassThroughMocks();
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    root = null;
  });

  it("keeps the commit and holds the task as head-diverged", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-foreign-push-"));
    const remote = path.join(root, "origin.git");
    const work = path.join(root, "worktree");
    const other = path.join(root, "other");
    git(root, "init", "--bare", "-b", "main", remote);
    git(root, "clone", remote, work);
    git(work, "checkout", "-b", "main");
    commit(work, "base.txt", "base");
    git(work, "push", "-u", "origin", "main");
    git(work, "checkout", "-b", BRANCH);
    commit(work, "one.txt", "feat: one");
    git(work, "push", "-u", "origin", BRANCH);
    git(root, "clone", remote, other);
    git(other, "checkout", BRANCH);
    const human = commit(other, "human.txt", "human: suggestion");
    git(other, "push", "origin", BRANCH);
    const mine = commit(work, "two.txt", "feat: two");

    reconcilerMocks.mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { isClean: true, hasConflicts: false } },
    });
    reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("tok");
    reconcilerMocks.mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://x/pull/9",
      nodeId: "n",
      draft: true,
      headSha: human,
      baseRef: "main",
      state: "open",
      merged: false,
    });
    const app = await openApp();
    const { taskId } = await createSessionAndTask(app, "in_progress");
    await setTask(app, taskId, {
      worktreePath: work,
      branchName: BRANCH,
      prNumber: 9,
      prUrl: "https://x/pull/9",
    });
    mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));

    await reconcileTasks(app);

    expect(git(remote, "rev-parse", BRANCH)).toBe(human);
    const task = await getTask(app, taskId);
    expect(task.status).toBe("reviewing");
    expect(task.needsHumanReason).toBe("head-diverged");
    expect(task.githubSyncError).toContain("human: suggestion");
    expect(task.reviewSessionId).toBeNull();
    expect(JSON.parse(task.headDivergence!)).toMatchObject({
      prHeadSha: human,
      localOnlyCommits: [{ sha: mine, subject: "feat: two" }],
    });

    // The worker picks the commit up: the next push goes through and the hold ends.
    git(work, "fetch", "origin");
    git(work, "rebase", `origin/${BRANCH}`);
    const { openDraftPRForTask } = await import("../../src/services/task-promote.js");
    const { projects } = await import("../../src/db/schema.js");
    const project = app.db
      .select()
      .from(projects)
      .all()
      .find((p) => p.id === task.projectId)!;
    const outcome = await openDraftPRForTask(app, await getTask(app, taskId), project);
    expect(outcome.ok).toBe(true);
    expect(git(remote, "rev-parse", BRANCH)).toBe(git(work, "rev-parse", BRANCH));
    const after = await getTask(app, taskId);
    expect(after.needsHumanReason).toBeNull();
    expect(after.headDivergence).toBeNull();
  });
});
