import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createTaskProject,
  createSessionId,
  insertTaskRow,
  readSessionRow,
  stubResolveBackend,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

describe("POST /api/tasks/:id/give-up (#483)", () => {
  setupTasksRouteTestLifecycle("tasks-give-up-route-test");

  async function createProjectAndReviewingTask(app: TestApp) {
    const projectId = await createTaskProject(app, "/tmp/give-up", "give-up-p");
    return insertTaskRow(app, { projectId, title: "under review", status: "reviewing" });
  }

  const giveUp = (app: TestApp, id: number, payload: object = {}) =>
    POST(app, `/api/tasks/${id}/give-up`, payload);

  it("transitions reviewing -> failed and records a default reason", async () => {
    const app = await buildTestApp();
    const task = await createProjectAndReviewingTask(app);

    const res = await giveUp(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "failed",
      failureReason: "given up during review",
    });
    expect(res.json().completedAt).not.toBeNull();
  });

  it("records a custom reason when given", async () => {
    const app = await buildTestApp();
    const task = await createProjectAndReviewingTask(app);

    const res = await giveUp(app, task.id, { reason: "not the right approach" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "failed",
      failureReason: "not the right approach",
    });
  });

  it("409s a task not in reviewing", async () => {
    const app = await buildTestApp();
    const row = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp/give-up-2", "give-up-not-reviewing-p"),
      title: "still backlog",
      status: "backlog",
    });

    expect((await giveUp(app, row.id)).statusCode).toBe(409);
  });

  it("still works when Task Master is disabled — the same escape hatch reject already is", async () => {
    process.env.MULLION_TASK_MASTER_ENABLED = "false";
    try {
      const app = await buildTestApp();
      const task = await createProjectAndReviewingTask(app);

      const res = await giveUp(app, task.id);
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("failed");
    } finally {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    }
  });

  it("calls cleanupTaskWorktree — leaving reviewing for a terminal state, same as approve", async () => {
    const removeWorktreeIfCleanMock = vi.fn().mockResolvedValue({ removed: true });
    await stubResolveBackend({ removeWorktreeIfClean: removeWorktreeIfCleanMock });

    const app = await buildTestApp();
    const task = await insertTaskRow(app, {
      projectId: await createTaskProject(app, "/tmp/give-up-cleanup", "give-up-cleanup-p"),
      title: "under review",
      status: "reviewing",
      worktreePath: "/tmp/give-up-cleanup/.mullion-worktrees/mullion-task-1",
      branchName: "mullion/task-1",
    });

    expect((await giveUp(app, task.id)).statusCode).toBe(200);
    expect(removeWorktreeIfCleanMock).toHaveBeenCalledWith(
      "/tmp/give-up-cleanup/.mullion-worktrees/mullion-task-1",
      "/tmp/give-up-cleanup",
    );
  });

  // #772 — nothing terminated a task's sessions on give-up either; both
  // lingered indefinitely once the task reached "failed".
  it("kills both the worker and review sessions on give-up", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/give-up-sessions", "give-up-sessions-p");
    const worker = await createSessionId(app, { projectId, command: "bash" });
    const reviewer = await createSessionId(app, { projectId, command: "bash" });
    const task = await insertTaskRow(app, {
      projectId,
      title: "under review",
      status: "reviewing",
      sessionId: worker,
      reviewSessionId: reviewer,
    });

    expect((await giveUp(app, task.id)).statusCode).toBe(200);

    expect((await readSessionRow(app, worker)).status).toBe("killed");
    expect((await readSessionRow(app, reviewer)).status).toBe("killed");
  });
});

// Issue #1345 — the operator-facing counterpart to #1346's automatic
// reannounceInconclusiveReviewsAfterGrace sweep (task-reconciler.ts): a
// manual escape hatch for a task stuck on lastReviewVerdict ===
// "inconclusive" that doesn't wait for that sweep's own hour-long grace
// or respect its one-shot inconclusiveReviewRearmCount bound.
