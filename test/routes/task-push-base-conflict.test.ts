// `task-push` refuses an open rebase attempt whose tip conflicts with the
// freshly fetched base (#4352). Real repositories; only the push is mocked.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as TaskPromote from "../../src/services/task-promote.js";
import { fixtureGit } from "../helpers/git-fixture-repo.js";
import { CONFLICT_BRANCH, advanceBase, makeConflictRepo } from "../helpers/base-conflict-repo.js";
import { mockNodePtyFactory } from "../helpers/task-reconciler-harness.js";

const mockPush = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/task-promote.js", async (importOriginal) => {
  const actual = await importOriginal<typeof TaskPromote>();
  return { ...actual, openDraftPRForTask: mockPush };
});
vi.mock("node-pty", () => mockNodePtyFactory());

process.env.MULLION_TASK_MASTER_ENABLED = "true";

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { sessions, tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

describe("POST /api/sessions/:id/task-push with a conflicting base (#4352)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;
  const dirs: string[] = [];

  beforeAll(async () => {
    app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-push-conflict-project-"));
    dirs.push(cwd);
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "conflict-project", cwd },
    });
    projectId = res.json().id as number;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(() => mockPush.mockReset().mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 }));

  /** A task with an open rebase attempt whose branch conflicts with origin/main. */
  function openAttempt(over: Partial<typeof tasks.$inferInsert> = {}) {
    const made = makeConflictRepo();
    dirs.push(made.root);
    advanceBase(made.repo, "task.txt");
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
        branchName: CONFLICT_BRANCH,
        worktreePath: made.repo,
        rebaseSpawnHeadSha: "a".repeat(40),
        ...over,
      })
      .returning()
      .get();
    const push = () => app.inject({ method: "POST", url: `/api/sessions/${sessionId}/task-push` });
    const row = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    return { repo: made.repo, push, row };
  }

  it("answers 409 with the paths twice, then pushes", async () => {
    const { push, row } = openAttempt({ rebaseAttempts: 1 });

    for (const count of [1, 2]) {
      const res = await push();
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        ok: false,
        reason: "base-conflict",
        paths: ["task.txt"],
        message: expect.stringMatching(/`task\.txt`.*rebase onto `origin\/main`.*call this again/),
      });
      expect(row().baseConflictRepeats).toBe(count);
    }
    expect(mockPush).not.toHaveBeenCalled();

    expect((await push()).statusCode).toBe(200);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({ baseConflictRepeats: 2, rebaseAttempts: 1, nudgeCount: 0 });
  });

  it("pushes when the check cannot answer", async () => {
    const { repo, push, row } = openAttempt();
    fixtureGit(repo, ["remote", "set-url", "origin", path.join(repo, "..", "missing.git")]);
    expect((await push()).statusCode).toBe(200);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(row().baseConflictRepeats).toBe(0);
  });

  it.each([
    ["no rebase attempt is open", { rebaseSpawnHeadSha: null }],
    ["the push is a fix round's", { status: "in_progress" as const }],
  ])("does not check when %s", async (_name, over) => {
    const { push, row } = openAttempt(over);
    expect((await push()).statusCode).toBe(200);
    expect(row().baseConflictRepeats).toBe(0);
  });
});
