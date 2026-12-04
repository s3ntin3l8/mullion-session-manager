import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createTaskProject,
  insertTaskRow,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import { tasks } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { POST, PATCH } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

describe("POST /api/tasks/:id/merge", () => {
  setupTasksRouteTestLifecycle("tasks-merge-route-test");

  async function createDoneTaskWithPR(app: TestApp, prNumber: number | null = 1) {
    return insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp", `merge-endpoint-p-${Math.random()}`),
      title: "done task",
      status: "done",
      completedAt: new Date(),
      prNumber,
      prUrl: prNumber !== null ? `https://github.com/o/r/pull/${prNumber}` : null,
    });
  }

  const merge = (app: TestApp, id: number) => POST(app, `/api/tasks/${id}/merge`);

  it("sets mergeRequestedAt and clears mergeError for a done task with a linked PR", async () => {
    const app = await buildTestApp();
    const task = await createDoneTaskWithPR(app);
    app.db
      .update(tasks)
      .set({ mergeError: "stale error from a prior attempt" })
      .where(eq(tasks.id, task.id))
      .run();

    const res = await merge(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().mergeRequestedAt).not.toBeNull();
    expect(res.json().mergeError).toBeNull();
  });

  it("409s for a task not in status 'done'", async () => {
    const app = await buildTestApp();
    const row = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp", "merge-endpoint-not-done"),
      title: "still reviewing",
      status: "reviewing",
    });

    expect((await merge(app, row.id)).statusCode).toBe(409);
  });

  it("409s for a done task with no linked pull request", async () => {
    const app = await buildTestApp();
    const task = await createDoneTaskWithPR(app, null);

    expect((await merge(app, task.id)).statusCode).toBe(409);
  });

  it("404s for a task that doesn't exist", async () => {
    const app = await buildTestApp();
    expect((await merge(app, 999999)).statusCode).toBe(404);
  });

  it("403s while Task Master is disabled", async () => {
    const app = await buildTestApp();
    try {
      const task = await createDoneTaskWithPR(app);
      await PATCH(app, "/api/settings", { taskMaster: { enabled: "off" } });

      expect((await merge(app, task.id)).statusCode).toBe(403);
    } finally {
      await PATCH(app, "/api/settings", { taskMaster: { enabled: "inherit" } });
    }
  });
});
