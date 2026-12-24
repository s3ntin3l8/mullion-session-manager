// #4337 — the reconciler tick records that a task ended as superseded, and the
// re-poll of approved tasks then leaves its closed PR alone.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { gitEnv } from "../../src/services/git-env.js";

const { mockGetPullRequestByNumber } = vi.hoisted(() => ({
  mockGetPullRequestByNumber: vi.fn(),
}));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRepoRef: vi.fn().mockResolvedValue({ owner: "o", repo: "r" }),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: vi.fn().mockResolvedValue("tok"),
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks } = await import("../../src/db/schema.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { repollUnmergedDoneTasks, resetRepollLedgerForTests } =
  await import("../../src/services/task-merge-repoll.js");

const tmpDb = path.join(os.tmpdir(), `task-superseded-tick-${process.pid}.db`);

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
}

describe("superseded tasks on the reconciler tick", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  it("sets endedSupersededAt and never flags the closed PR afterwards", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "task-superseded-wt-"));
    git(worktree, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(worktree, "a.txt"), "a\n");
    git(worktree, ["add", "-A"]);
    git(worktree, ["commit", "-m", "initial", "--no-verify"]);
    git(worktree, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(worktree, ["checkout", "-b", "mullion/task-1-x"]);

    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "superseded-tick", cwd: worktree },
    });
    const projectId = res.json().id as number;
    const { id } = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "emptied branch",
        status: "reviewing",
        prNumber: 5,
        worktreePath: worktree,
        branchName: "mullion/task-1-x",
      })
      .returning()
      .get();
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 5,
      state: "closed",
      merged: false,
      mergedAt: null,
    });
    const reload = () => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

    await reconcileTasks(app);
    expect(reload().status).toBe("done");
    expect(reload().endedSupersededAt).not.toBeNull();

    // Old enough for the re-poll, which would otherwise flag a closed PR.
    app.db
      .update(tasks)
      .set({ completedAt: new Date(Date.now() - 24 * 60 * 60_000) })
      .where(eq(tasks.id, id))
      .run();
    resetRepollLedgerForTests();
    await repollUnmergedDoneTasks(app, () => {});
    expect(reload().needsHumanReason).toBeNull();
    expect(reload().mergeError).toBeNull();
  });
});
