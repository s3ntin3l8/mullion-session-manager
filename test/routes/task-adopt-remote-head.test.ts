import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { projects, tasks } from "../../src/db/schema.js";
import { applySettingsPatch } from "../../src/services/settings.js";
import { holdForUnpushedHead } from "../../src/services/task-unpushed-hold.js";
import { getPullRequestByNumber } from "../../src/services/github-write.js";
import { resolveGitHubToken } from "../../src/services/github-integration.js";
import { resolveRepoRef } from "../../src/services/host-git.js";
import { eq } from "drizzle-orm";

vi.mock("../../src/services/github-write.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getPullRequestByNumber: vi.fn() };
});
vi.mock("../../src/services/github-integration.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, resolveGitHubToken: vi.fn() };
});
vi.mock("../../src/services/host-git.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, resolveRepoRef: vi.fn() };
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function makeRebasedRepo(opts: { dirty?: boolean; unpushed?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-adopt-route-"));
  const branch = "mullion/task-1-test";
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  git(dir, "add", "base.txt");
  git(dir, "commit", "-m", "base");

  git(dir, "checkout", "-b", branch);
  fs.writeFileSync(path.join(dir, "work.txt"), "work\n");
  git(dir, "add", "work.txt");
  git(dir, "commit", "-m", "feat: work");
  const sharedSha = git(dir, "rev-parse", "HEAD");

  let unpushedSha: string | null = null;
  if (opts.unpushed) {
    fs.writeFileSync(path.join(dir, "extra.txt"), "extra\n");
    git(dir, "add", "extra.txt");
    git(dir, "commit", "-m", "feat: unpushed commit");
    unpushedSha = git(dir, "rev-parse", "HEAD");
  }

  git(dir, "checkout", "main");
  fs.writeFileSync(path.join(dir, "main.txt"), "main\n");
  git(dir, "add", "main.txt");
  git(dir, "commit", "-m", "chore: main");

  git(dir, "checkout", "-b", "remote-pr", "main");
  git(dir, "cherry-pick", sharedSha);
  const prHeadSha = git(dir, "rev-parse", "HEAD");

  git(dir, "checkout", branch);
  if (opts.dirty) {
    fs.writeFileSync(path.join(dir, "dirty.txt"), "dirty\n");
  }
  return { dir, branch, prHeadSha, localTip: unpushedSha ?? sharedSha, unpushedSha };
}

async function seedReviewingTask(app: FastifyInstance, dir: string, branch: string) {
  const [project] = app.db
    .insert(projects)
    .values({ name: "adopt-test", cwd: dir })
    .returning()
    .all();
  const [task] = app.db
    .insert(tasks)
    .values({
      projectId: project.id,
      issueNumber: 42,
      title: "Test task",
      htmlUrl: "https://github.com/acme/repo/issues/42",
      status: "reviewing",
      prNumber: 7,
      worktreePath: dir,
      branchName: branch,
      needsHumanReason: "head-diverged",
    })
    .returning()
    .all();
  return { project, task };
}

describe("POST /api/tasks/:id/adopt-remote-head and auto-adopt", () => {
  let app: FastifyInstance;
  let dirs: string[];

  beforeEach(async () => {
    dirs = [];
    app = await buildApp();
    applySettingsPatch(app, { taskMaster: { enabled: "on", autoAdoptRebasedRemote: false } });
    vi.mocked(resolveRepoRef).mockResolvedValue({ owner: "acme", repo: "repo" });
    vi.mocked(resolveGitHubToken).mockResolvedValue("fake-token");
  });

  afterEach(async () => {
    await app.close();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("adopts a rebased remote head via the API route and clears the hold", async () => {
    const repo = makeRebasedRepo();
    dirs.push(repo.dir);
    const { task } = await seedReviewingTask(app, repo.dir, repo.branch);
    vi.mocked(getPullRequestByNumber).mockResolvedValue({ headSha: repo.prHeadSha } as never);

    const res = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/adopt-remote-head`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.needsHumanReason).toBeNull();
    expect(body.headDivergence).toBeNull();
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(repo.prHeadSha);
  });

  it("refuses adoption on a dirty worktree with 409", async () => {
    const repo = makeRebasedRepo({ dirty: true });
    dirs.push(repo.dir);
    const { task } = await seedReviewingTask(app, repo.dir, repo.branch);
    vi.mocked(getPullRequestByNumber).mockResolvedValue({ headSha: repo.prHeadSha } as never);

    const res = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/adopt-remote-head`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("dirty");
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(repo.localTip);
  });

  it("refuses adoption when unpushed commits exist and lists them", async () => {
    const repo = makeRebasedRepo({ unpushed: true });
    dirs.push(repo.dir);
    const { task } = await seedReviewingTask(app, repo.dir, repo.branch);
    vi.mocked(getPullRequestByNumber).mockResolvedValue({ headSha: repo.prHeadSha } as never);

    const res = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/adopt-remote-head`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("local-only-commits");
    expect(res.json().info.localOnlyCommits).toEqual([
      { sha: repo.unpushedSha, subject: "feat: unpushed commit" },
    ]);
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(repo.localTip);
  });

  it("auto-adopts in holdForUnpushedHead only when autoAdoptRebasedRemote is enabled", async () => {
    const repo = makeRebasedRepo();
    dirs.push(repo.dir);
    const { task } = await seedReviewingTask(app, repo.dir, repo.branch);
    const deps = {
      backoff: { shouldAttempt: () => false, record: () => {} },
      push: async () => null,
    };

    // Setting off (default): holds and records canAdopt: true.
    const heldOff = await holdForUnpushedHead(app, task, repo.prHeadSha, Date.now(), deps);
    expect(heldOff).toBe(true);
    const afterOff = app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    expect(afterOff.needsHumanReason).toBe("head-diverged");
    expect(JSON.parse(afterOff.headDivergence!).canAdopt).toBe(true);
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(repo.localTip);

    // Setting on: adopts automatically, clears hold, and returns false to proceed with review.
    applySettingsPatch(app, { taskMaster: { enabled: "on", autoAdoptRebasedRemote: true } });
    const heldOn = await holdForUnpushedHead(app, afterOff, repo.prHeadSha, Date.now(), deps);
    expect(heldOn).toBe(false);
    const afterOn = app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    expect(afterOn.needsHumanReason).toBeNull();
    expect(afterOn.headDivergence).toBeNull();
    expect(git(repo.dir, "rev-parse", "HEAD")).toBe(repo.prHeadSha);
  });
});
