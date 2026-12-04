import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createGitRepo,
  setupTasksRouteTestLifecycle,
  createTaskProject,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import path from "node:path";
import fs from "node:fs";
import { insertFailedTaskWithPreservedBranch } from "../helpers/task-retry-fixture.js";
import { tasks } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { GET, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

const { waitForTaskRunning } = await import("../helpers/retry-task.js");

describe("POST /api/tasks/:id/retry (#483)", () => {
  setupTasksRouteTestLifecycle("tasks-retry-core-route-test");

  // An app plus a project on a fresh git repo.
  async function setupRepoProject() {
    const app = (await buildTestApp()) as TestApp;
    const cwd = createGitRepo();
    const projectId = await createTaskProject(app, cwd, "retry-p");
    return { app, cwd, projectId };
  }

  const insertTask = (app: TestApp, values: typeof tasks.$inferInsert) =>
    app.db.insert(tasks).values(values).returning().all()[0];

  it("resumes a failed task on its preserved branch, clearing failureReason/completedAt", async () => {
    const { app, cwd, projectId } = await setupRepoProject();
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 80);

    const res = await POST(app, `/api/tasks/${task.id}/retry`);

    // 202 + the task row (queued, like claim); the sweep then resumes the branch.
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ id: task.id, branchName: task.branchName });

    await waitForTaskRunning(app, task.id);
    const check = await GET(app, `/api/tasks/${task.id}`);
    expect(check.json()).toMatchObject({ failureReason: null, completedAt: null });
    expect(fs.readFileSync(path.join(task.worktreePath ?? "", "work.txt"), "utf8")).toBe(
      "real committed work",
    );

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("clears a stale needsHumanReason and ciHoldNote on retry and claim dispatch", async () => {
    const { app, cwd, projectId } = await setupRepoProject();
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 81);
    app.db
      .update(tasks)
      .set({
        autoReturnCapAnnouncedAt: new Date(),
        needsHumanReason: "ci-unfixable",
        ciHoldNote: "test-merge — dependency-audit fails on base",
      })
      .where(eq(tasks.id, task.id))
      .run();

    const res = await POST(app, `/api/tasks/${task.id}/retry`);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({
      autoReturnCapAnnouncedAt: null,
      needsHumanReason: null,
      ciHoldNote: null,
    });

    await waitForTaskRunning(app, task.id);
    const check = await GET(app, `/api/tasks/${task.id}`);
    expect(check.json()).toMatchObject({
      status: "in_progress",
      autoReturnCapAnnouncedAt: null,
      needsHumanReason: null,
      ciHoldNote: null,
    });

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("409s a task that isn't failed", async () => {
    const { app, cwd, projectId } = await setupRepoProject();
    const task = insertTask(app, { projectId, title: "t", status: "ready" });

    const res = await POST(app, `/api/tasks/${task.id}/retry`);
    expect(res.statusCode).toBe(409);

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("resets a branchless failed task to ready (202) instead of refusing", async () => {
    const { app, cwd, projectId } = await setupRepoProject();
    const task = insertTask(app, { projectId, title: "t", status: "failed", branchName: null });

    const res = await POST(app, `/api/tasks/${task.id}/retry`);
    expect([res.statusCode, res.json().status]).toEqual([202, "ready"]);

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("403s when Task Master is disabled — unlike reject/give-up, retry spawns a session", async () => {
    process.env.MULLION_TASK_MASTER_ENABLED = "false";
    try {
      const { app, cwd, projectId } = await setupRepoProject();
      const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 81);

      const res = await POST(app, `/api/tasks/${task.id}/retry`);
      expect(res.statusCode).toBe(403);

      const check = await GET(app, `/api/tasks/${task.id}`);
      expect(check.json().status).toBe("failed");

      fs.rmSync(cwd, { recursive: true, force: true });
    } finally {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    }
  });

  it("applies agent override from request body", async () => {
    const { app, cwd, projectId } = await setupRepoProject();
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 82);

    const res = await POST(app, `/api/tasks/${task.id}/retry`, {
      agent: "codex",
      reviewAgent: "none",
    });
    expect(res.statusCode).toBe(202);
    await waitForTaskRunning(app, task.id);

    const check = await GET(app, `/api/tasks/${task.id}`);
    expect(check.json()).toMatchObject({
      agent: "codex",
      reviewAgent: "none",
      agentCommand: "codex",
    });

    fs.rmSync(cwd, { recursive: true, force: true });
  });
});
