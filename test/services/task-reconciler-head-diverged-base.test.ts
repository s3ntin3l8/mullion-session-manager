// Both review dispatch paths hand the pull request's base branch to the
// unpushed-head hold, so the stored divergence counts base commits apart
// (#4261). Real git underneath; only GitHub and the reviewers are mocked.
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
  getTask,
  openApp,
} from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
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
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => h.mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { execFileSync } = await import("node:child_process");
const { gitEnv } = await import("../../src/services/git-env.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const BRANCH = "mullion/task-rebased";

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

/** A task branch rebased onto an advanced `main`, with one commit of its own
 *  on top. The remote branch still carries the pre-rebase head. */
function makeRebasedOntoBaseRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-diverged-base-"));
  const originDir = path.join(root, "origin.git");
  const dir = path.join(root, "worktree");
  git(root, "init", "--bare", originDir);
  git(root, "clone", originDir, dir);
  git(dir, "checkout", "-b", "main");
  commit(dir, "base.txt", "base");
  git(dir, "push", "-u", "origin", "main");
  git(dir, "checkout", "-b", BRANCH);
  const prHeadSha = commit(dir, "work.txt", "feat: work");
  git(dir, "push", "-u", "origin", BRANCH);
  git(dir, "checkout", "main");
  commit(dir, "main.txt", "chore: main");
  git(dir, "push", "origin", "main");
  git(dir, "checkout", BRANCH);
  git(dir, "rebase", "main");
  const extra = commit(dir, "extra.txt", "feat: unpushed commit");
  return { root, dir, prHeadSha, extra };
}

describe("reconcileTasks — a diverged head's base-branch commits (#4261)", () => {
  setupReconcilerTestLifecycle("task-reconciler-head-diverged-base");
  let root: string | null = null;

  afterEach(() => {
    reconcilerMocks.mockHermesUsable.mockReset().mockReturnValue(false);
    restorePassThroughMocks();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = null;
  });

  it.each(["codex", "hermes"])("counts them apart before a %s review", async (reviewer) => {
    const repo = makeRebasedOntoBaseRepo();
    root = repo.root;
    reconcilerMocks.mockHermesUsable.mockReturnValue(true);
    reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("tok");
    reconcilerMocks.mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://x/pull/9",
      nodeId: "n",
      draft: true,
      headSha: repo.prHeadSha,
      baseRef: "main",
    });
    reconcilerMocks.mockFetchRunsForHead.mockResolvedValue([
      {
        name: "CI",
        status: "completed",
        conclusion: "success",
        htmlUrl: "https://x/1",
        headSha: repo.prHeadSha,
      },
    ]);
    const app = await openApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p-diverged", cwd: repo.dir },
    });
    const projectId = project.json().id as number;
    app.db
      .update(projects)
      .set({ defaultReviewAgent: reviewer })
      .where(eq(projects.id, projectId))
      .run();
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "diverged",
        body: "some spec",
        status: "reviewing",
        reviewingAt: new Date(),
        prNumber: 9,
        worktreePath: repo.dir,
        branchName: BRANCH,
        agentCommand: "codex",
      })
      .returning()
      .all();

    await reconcileTasks(app);

    const held = await getTask(app, row.id);
    expect(held.needsHumanReason).toBe("head-diverged");
    expect(JSON.parse(held.headDivergence!)).toMatchObject({
      localOnlyCommits: [{ sha: repo.extra, subject: "feat: unpushed commit" }],
      baseCommits: { branch: "main", count: 1 },
    });
  });
});
