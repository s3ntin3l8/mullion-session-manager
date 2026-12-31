import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createGitRepo,
  createTaskProject,
  insertTaskRow,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import { eq } from "drizzle-orm";
import { projects, tasks } from "../../src/db/schema.js";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

const { dispatchClaimedTask } = await import("../../src/services/task-claim-dispatch.js");
const { unclaimTask } = await import("../../src/services/task-unclaim.js");

// Issue #4217 — the route back out of the queue.
describe("unclaim (issue #4217)", () => {
  setupTasksRouteTestLifecycle("tasks-unclaim-route-test");

  // No worker slot unless a test asks for one, so a queued task stays queued.
  async function setup() {
    const app = await buildTestApp();
    app.config.MULLION_TASK_MAX_CONCURRENT = 0;
    const projectId = await createTaskProject(app, createGitRepo(), "unclaim-p");
    let issue = 100;
    // Auto-claim off, so only the mark queues a task.
    app.db.update(projects).set({ autoClaim: false }).where(eq(projects.id, projectId)).run();
    const add = (values: Record<string, unknown> = {}) =>
      insertTaskRow(app, {
        projectId,
        issueNumber: null,
        title: `task ${(issue += 1)}`,
        status: "ready",
        ...values,
      });
    return { app, add };
  }

  const row = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).all()[0];
  const claim = (app: TestApp, id: number) => POST(app, `/api/tasks/${id}/claim`);
  const unclaim = (app: TestApp, id: number) => POST(app, `/api/tasks/${id}/unclaim`);
  it("moves a queued task to ready and clears the queue-only state", async () => {
    const { app, add } = await setup();
    const task = await add({
      status: "ready",
      queuedAt: new Date(),
      failureReason: "Waiting for #1 to close",
      dispatchHeld: true,
      dispatchFailingSince: new Date(),
    });
    const res = await unclaim(app, task.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ready", queuedAt: null, failureReason: null });
    expect(row(app, task.id)).toMatchObject({ dispatchHeld: false, dispatchFailingSince: null });
  });

  it("keeps a queued retry's branch and resume state through unclaim and a new claim", async () => {
    const { app, add } = await setup();
    const kept = {
      resumeQueued: true,
      branchName: "mullion/task-1-kept",
      worktreePath: "/somewhere/kept",
      resumeSeedPrompt: "carry on",
    };
    const task = await add({ status: "ready", queuedAt: new Date(), ...kept });

    expect((await unclaim(app, task.id)).statusCode).toBe(200);
    expect(row(app, task.id)).toMatchObject({ status: "ready", ...kept });

    expect((await claim(app, task.id)).statusCode).toBe(202);
    expect(row(app, task.id)).toMatchObject({ status: "ready", ...kept });
    expect(row(app, task.id).queuedAt).not.toBeNull();
  });

  it("409s for a started task, whether or not its session exists yet", async () => {
    const { app, add } = await setup();
    const midDispatch = await add({ status: "in_progress" });
    const running = await add({ status: "ready", queuedAt: new Date() });
    app.config.MULLION_TASK_MAX_CONCURRENT = 5;
    expect((await dispatchClaimedTask(app, running.id)).ok).toBe(true);
    for (const id of [midDispatch.id, running.id]) {
      const res = await unclaim(app, id);
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toBe("This task has already started");
    }
    expect(row(app, running.id).status).toBe("in_progress");
  });

  it("409s for any other status and 404s for an unknown task", async () => {
    const { app, add } = await setup();
    for (const status of ["backlog", "ready", "done", "failed"]) {
      const task = await add({ status });
      const res = await unclaim(app, task.id);
      expect(res.statusCode).toBe(409);
      expect(row(app, task.id).status).toBe(status);
    }
    expect((await unclaim(app, 999999)).statusCode).toBe(404);
  });

  it("when dispatch reserves first, unclaim answers 409 and the task keeps its worker", async () => {
    const { app, add } = await setup();
    const task = await add({ status: "ready", queuedAt: new Date() });
    app.config.MULLION_TASK_MAX_CONCURRENT = 5;
    const dispatch = dispatchClaimedTask(app, task.id);
    await vi.waitFor(() => expect(row(app, task.id).status).toBe("in_progress"), { interval: 1 });
    const res = await unclaim(app, task.id);
    expect(res.statusCode).toBe(409);
    expect((await dispatch).ok).toBe(true);
    expect(row(app, task.id).sessionId).not.toBeNull();
  });

  it("when unclaim wins against a dispatch under way, nothing is spawned", async () => {
    const { app, add } = await setup();
    const task = await add({ status: "ready", queuedAt: new Date() });
    app.config.MULLION_TASK_MAX_CONCURRENT = 5;
    // Suspended at its first await, before it reserves the task.
    const dispatch = dispatchClaimedTask(app, task.id);
    expect(unclaimTask(app, task.id)).toEqual({ ok: true });
    expect((await dispatch).ok).toBe(false);
    expect(row(app, task.id)).toMatchObject({ status: "ready", sessionId: null });
  });
});
