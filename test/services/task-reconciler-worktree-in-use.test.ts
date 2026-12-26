// #4643 — through the reconciler tick: a conflicting task whose worktree folder
// is still held by a process waits, and parks after 30 minutes. Real git; the
// rename, the delete, GitHub and the session spawn are faked.
import { describe, it, expect, vi, afterEach, onTestFinished } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import type * as FsModule from "node:fs";
import type * as FsPromisesModule from "node:fs/promises";
import type * as HostGit from "../../src/services/host-git.js";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  createTaskProject,
} from "../helpers/tasks-routes-harness.js";
import { createTaskGitRepo } from "../helpers/task-retry-fixture.js";
import { buildTestApp } from "../helpers/app.js";
import { sessions, tasks } from "../../src/db/schema.js";
import { gitEnv } from "../../src/services/git-env.js";
import { execFileSync } from "node:child_process";

const held = vi.hoisted(() => ({ on: true }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof FsModule>();
  const renameSync = (from: FsModule.PathLike, to: FsModule.PathLike) => {
    if (held.on && path.basename(String(from)).startsWith("mullion-task-")) {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    }
    real.renameSync(from, to);
  };
  return { ...real, renameSync, default: { ...real, renameSync } };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof FsPromisesModule>();
  const rm = async (...args: Parameters<typeof real.rm>) => {
    if (held.on && path.basename(String(args[0])).startsWith("mullion-task-")) {
      throw new Error("EBUSY: resource busy or locked");
    }
    await real.rm(...args);
  };
  return { ...real, rm, default: { ...real, rm } };
});
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setTimeout: async () => {},
}));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<typeof HostGit>()),
  resolveRepoRef: async () => ({ owner: "o", repo: "r" }),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: async () => "tok",
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: async () => ({
    number: 9,
    htmlUrl: "https://github.com/o/r/pull/9",
    nodeId: "PR_node9",
    draft: false,
    headSha: "sha-head",
    headRef: "mullion/task-1-held",
    baseRef: "main",
    title: "feat: do the thing",
    state: "open",
    merged: false,
    mergeable: true,
    mergeableState: "dirty",
  }),
}));

process.env.MULLION_TASK_MASTER_ENABLED = "true";

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const { resetMergeBackoff } = await import("../../src/services/task-merge-backoff.js");
const { deriveWorktreePath } = await import("../../src/services/git-worktree.js");

const BRANCH = "mullion/task-1-held";

async function setup(name: string) {
  const cwd = fs.realpathSync(createTaskGitRepo(`${name}-`));
  onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["branch", BRANCH], { cwd, env: gitEnv(), stdio: "pipe" });
  const worktree = deriveWorktreePath(cwd, BRANCH);
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, "left"), "x");
  const app = await buildTestApp();
  const projectId = await createTaskProject(app, cwd, name);
  await app.inject({
    method: "PATCH",
    url: `/api/projects/${projectId}`,
    payload: { autoApprove: true },
  });
  const [task] = app.db
    .insert(tasks)
    .values({
      projectId,
      title: "conflicted",
      status: "done",
      claimedAt: new Date(),
      completedAt: new Date(),
      prNumber: 9,
      prUrl: "https://github.com/o/r/pull/9",
      mergeRequestedAt: new Date(),
      branchName: BRANCH,
      agentCommand: "claude",
    })
    .returning()
    .all();
  const create = vi.spyOn(lifecycle, "createSessionRecord").mockImplementation(async () => {
    const [row] = app.db
      .insert(sessions)
      .values({ projectId, command: "claude", cwd: worktree, status: "active" })
      .returning()
      .all();
    return { ok: true, row, initialPromptApplied: true } as never;
  });
  onTestFinished(() => create.mockRestore());
  const row = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
  /** One tick that does not wait out the merge sweep's backoff. */
  const tick = async () => {
    resetMergeBackoff(task.id);
    await reconcileTasks(app);
  };
  return { row, create, tick };
}

afterEach(() => {
  held.on = true;
  vi.useRealTimers();
});

describe("auto-rebase with a worktree folder in use", () => {
  it("waits without spending an attempt, then rebases once the folder is free", async () => {
    const t = await setup("held-free");

    await t.tick();

    expect(t.row()).toMatchObject({ needsHumanReason: null, rebaseAttempts: 0 });
    expect(t.row().mergeError).toContain("Auto-rebase waiting: ");
    expect(t.create).not.toHaveBeenCalled();

    held.on = false;
    await t.tick();

    expect(t.create).toHaveBeenCalledTimes(1);
    expect(t.row().rebaseAttempts).toBe(1);
  });

  it("parks the task after 30 minutes in use", async () => {
    const t = await setup("held-long");
    await t.tick();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 60_000 });

    await t.tick();

    expect(t.row().needsHumanReason).toBe("off-branch");
    expect(t.row().ciHoldNote).toContain("cannot be used: could not rename it aside");
    expect(t.create).not.toHaveBeenCalled();
  });
});
