// Push-time ancestry (#4030): whether a rebase worker's head contained the
// default branch tip when it was pushed. Fail open — a fetch or check that
// cannot run is null, never true. Recording is the task-push route.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as TaskPromote from "../../src/services/task-promote.js";
import { gitEnv } from "../../src/services/git-env.js";
import { fixtureGit } from "../helpers/git-fixture-repo.js";
import { mockNodePtyFactory } from "../helpers/task-reconciler-harness.js";

const mockOpenDraftPRForTask = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/task-promote.js", async (importOriginal) => {
  const actual = await importOriginal<typeof TaskPromote>();
  return { ...actual, openDraftPRForTask: mockOpenDraftPRForTask };
});
vi.mock("node-pty", () => mockNodePtyFactory());

process.env.MULLION_TASK_MASTER_ENABLED = "true";

const {
  baseAdvancedOnHost,
  fetchedBaseAdvanced,
  fetchedHeadContainsBaseTip,
  headContainsFetchedBase,
} = await import("../../src/services/task-rebase-ancestry.js");
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { sessions, tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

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

describe("fetchedHeadContainsBaseTip", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is true when the head contains the fetched default-branch tip", async () => {
    const { root, repo } = makeRepo();
    dirs.push(root);
    // Ahead of the tip still contains it.
    fs.writeFileSync(path.join(repo, "c.txt"), "c\n");
    fixtureGit(repo, ["add", "-A"]);
    fixtureGit(repo, ["commit", "-q", "-m", "ahead", "--no-verify"]);
    await expect(fetchedHeadContainsBaseTip(repo, branchTip(repo))).resolves.toBe(true);
  });

  it("is false when the base moved and the head does not contain the new tip", async () => {
    const { root, repo } = makeRepo();
    dirs.push(root);
    const head = branchTip(repo);
    advanceMain(repo);
    await expect(fetchedHeadContainsBaseTip(repo, head)).resolves.toBe(false);
  });

  it("is null when the fetch fails, even if a stale origin/main is an ancestor", async () => {
    const { root, repo } = makeRepo();
    dirs.push(root);
    const head = branchTip(repo);
    fixtureGit(repo, ["remote", "set-url", "origin", path.join(root, "missing.git")]);
    await expect(fetchedHeadContainsBaseTip(repo, head)).resolves.toBeNull();
  });

  it("is null when the path is not a repo, or the ancestry check cannot run", async () => {
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-ancestry-norepo-"));
    dirs.push(notARepo);
    const missing = "b".repeat(40);
    await expect(fetchedHeadContainsBaseTip(notARepo, missing)).resolves.toBeNull();
    await expect(fetchedHeadContainsBaseTip("relative/path", missing)).resolves.toBeNull();

    const { root, repo } = makeRepo();
    dirs.push(root);
    const tip = branchTip(repo);
    await expect(fetchedHeadContainsBaseTip(repo, missing)).resolves.toBeNull();
    await expect(fetchedHeadContainsBaseTip(repo, tip.slice(0, 12))).resolves.toBeNull();
    // A failed fetch, or a base that is not a real remote tip, is not a yes.
    await expect(
      headContainsFetchedBase(repo, tip, { ref: "origin/main", fetched: false }),
    ).resolves.toBeNull();
    await expect(
      headContainsFetchedBase(repo, tip, { ref: "HEAD", fetched: true }),
    ).resolves.toBeNull();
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

describe("POST /api/sessions/:id/task-push records the ancestry fact", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;
  const dirs: string[] = [];

  beforeAll(async () => {
    app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-ancestry-project-"));
    dirs.push(cwd);
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "ancestry-project", cwd },
    });
    projectId = res.json().id as number;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(() => mockOpenDraftPRForTask.mockReset());

  function repoForTask(): string {
    const made = makeRepo();
    dirs.push(made.root);
    return made.repo;
  }

  async function pushTask(over: Partial<typeof tasks.$inferInsert>) {
    const sessionId = app.db
      .insert(sessions)
      .values({ projectId, command: "bash", cwd: "/tmp", name: "s" } as never)
      .returning()
      .get().id;
    const task = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "t",
        status: "done",
        prNumber: 9,
        sessionId,
        branchName: BRANCH,
        ...over,
      })
      .returning()
      .get();
    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/task-push`,
    });
    const row = app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    return { res, row };
  }

  it("records true when the pushed head contains the base tip", async () => {
    mockOpenDraftPRForTask.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
    const { res, row } = await pushTask({
      worktreePath: repoForTask(),
      rebaseSpawnHeadSha: "a".repeat(40),
    });
    expect(res.statusCode).toBe(200);
    expect(row.rebasePushContainedBaseTip).toBe(true);
  });

  it("records false when the base moved before the push", async () => {
    mockOpenDraftPRForTask.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
    const repo = repoForTask();
    advanceMain(repo);
    const { res, row } = await pushTask({
      worktreePath: repo,
      rebaseSpawnHeadSha: "a".repeat(40),
    });
    expect(res.statusCode).toBe(200);
    expect(row.rebasePushContainedBaseTip).toBe(false);
  });

  it("records null when the base cannot be fetched", async () => {
    mockOpenDraftPRForTask.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
    const repo = repoForTask();
    fixtureGit(repo, ["remote", "set-url", "origin", path.join(repo, "..", "missing.git")]);
    const { row } = await pushTask({
      worktreePath: repo,
      rebaseSpawnHeadSha: "a".repeat(40),
      rebasePushContainedBaseTip: true,
    });
    expect(row.rebasePushContainedBaseTip).toBeNull();
  });

  it("does not write the fact when no rebase attempt is open", async () => {
    mockOpenDraftPRForTask.mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
    const { res, row } = await pushTask({
      worktreePath: repoForTask(),
      rebaseSpawnHeadSha: null,
      rebasePushContainedBaseTip: false,
    });
    expect(res.statusCode).toBe(200);
    expect(row.rebasePushContainedBaseTip).toBe(false);
  });

  it("does not change the fact when the push fails", async () => {
    mockOpenDraftPRForTask.mockResolvedValue({ ok: false, reason: "push-failed", detail: "stale" });
    const { res, row } = await pushTask({
      worktreePath: repoForTask(),
      rebaseSpawnHeadSha: "a".repeat(40),
      rebasePushContainedBaseTip: false,
    });
    expect(res.statusCode).toBe(409);
    expect(row.rebasePushContainedBaseTip).toBe(false);
  });
});
