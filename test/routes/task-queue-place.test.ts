// #4228 — a card's place in the queue and the "Do next" mark: the routes, and
// what the dispatch sweep then starts.
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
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
import { tasks } from "../../src/db/schema.js";
import { claimOrderFromDb } from "../../src/services/task-claim-order.js";
import { DELETE, GET, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));
// No watcher: it would queue a marked task at once (see
// task-watcher-do-next-dispatch.test.ts).
vi.mock("../../src/plugins/task-watcher.js", async () => {
  const { default: fp } = await import("fastify-plugin");
  return { taskWatcherPlugin: fp(async () => {}) };
});

const { dispatchQueuedTasks, resetDispatchBackoffForTests } =
  await import("../../src/services/task-dispatch.js");

describe("queue position and Do next routes", () => {
  setupTasksRouteTestLifecycle("task-queue-place-route-test");

  async function setup() {
    resetDispatchBackoffForTests();
    const app = await buildTestApp();
    app.config.MULLION_TASK_MAX_CONCURRENT = 0;
    const projectId = await createTaskProject(app, createGitRepo(), "queue");
    let n = 0;
    const add = (values: Partial<typeof tasks.$inferInsert> = {}) => {
      n += 1;
      return insertTaskRow(app, {
        projectId,
        issueNumber: null,
        title: `task ${n}`,
        status: "ready",
        boardOrder: n,
        ...values,
      });
    };
    return { app, add };
  }

  const row = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const order = (app: TestApp, status: "ready" | "claimed") =>
    claimOrderFromDb(
      app,
      app.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.status, status)).all(),
    ).map((t) => t.id);
  const place = (app: TestApp, id: number, body: object) =>
    POST(app, `/api/tasks/${id}/place`, body);
  const mark = (app: TestApp, id: number) => POST(app, `/api/tasks/${id}/do-next`);

  it("keeps a dropped card where it was put, ahead of tasks that arrive later", async () => {
    const { app, add } = await setup();
    const [a, b, c] = [await add(), await add(), await add()];

    const res = await place(app, c.id, { beforeTaskId: b.id });
    expect(res.json()).toEqual({ notice: null });
    const later = await add({ boardOrder: 99 });

    expect(order(app, "ready")).toEqual([a.id, c.id, b.id, later.id]);
    expect(row(app, b.id).placedByHand).toBe(false);
  });

  it("moves a Backlog card into Ready at the drop, and drops the flag on a status change", async () => {
    const { app, add } = await setup();
    const a = await add();
    const fresh = await add({ status: "backlog" });

    expect((await place(app, fresh.id, { beforeTaskId: a.id })).statusCode).toBe(200);
    expect(order(app, "ready")).toEqual([fresh.id, a.id]);
    app.db.update(tasks).set({ status: "claimed" }).where(eq(tasks.id, fresh.id)).run();
    expect(row(app, fresh.id).placedByHand).toBe(false);
  });

  it("puts a claim dropped before a queued task directly before it", async () => {
    const { app, add } = await setup();
    const q1 = await add({ status: "claimed" });
    const q2 = await add({ status: "claimed" });
    const ready = await add({ placedByHand: true });

    await POST(app, `/api/tasks/${ready.id}/claim`, { beforeTaskId: q2.id });

    expect(order(app, "claimed")).toEqual([q1.id, ready.id, q2.id]);
  });

  it("says why a claim did not land where it was dropped", async () => {
    const { app, add } = await setup();
    const urgent = await add({ status: "claimed", body: "Priority: high" });
    const ready = await add();

    const res = await POST(app, `/api/tasks/${ready.id}/claim`, { beforeTaskId: urgent.id });

    expect(res.json().queueNotice).toBe("Priority: normal stays below high tasks");
    expect(order(app, "claimed")).toEqual([urgent.id, ready.id]);
  });

  it("writes nothing when the neighbour has left the column", async () => {
    const { app, add } = await setup();
    const gone = await add({ status: "claimed" });
    const fresh = await add({ status: "backlog" });

    const res = await place(app, fresh.id, { beforeTaskId: gone.id });

    expect(res.statusCode).toBe(409);
    expect(row(app, fresh.id).status).toBe("backlog");
  });

  it("refuses a position outside Ready and the queue", async () => {
    const { app, add } = await setup();
    const running = await add({ status: "in_progress" });
    const proposal = await add({ status: "backlog", proposalState: "proposed" });
    const archived = await add({ status: "done", archivedAt: new Date() });

    for (const task of [running, proposal, archived]) {
      expect((await place(app, task.id, {})).statusCode).toBe(409);
      expect((await mark(app, task.id)).statusCode).toBe(409);
    }
    expect((await mark(app, 9999)).statusCode).toBe(404);
    expect((await place(app, 9999, {})).statusCode).toBe(404);
  });

  it("marks and unmarks, keeping the first time and moving a Backlog task to Ready", async () => {
    const { app, add } = await setup();
    const task = await add({ status: "backlog" });

    expect((await mark(app, task.id)).statusCode).toBe(200);
    const first = row(app, task.id).doNextAt!;
    await mark(app, task.id);
    expect(row(app, task.id)).toMatchObject({ status: "ready", doNextAt: first });
    const listed = (await GET(app, "/api/tasks")).json() as { doNextAt: string | null }[];
    expect(listed[0].doNextAt).toBe(first.toISOString());

    expect((await DELETE(app, `/api/tasks/${task.id}/do-next`)).statusCode).toBe(200);
    expect(row(app, task.id).doNextAt).toBeNull();
    expect((await DELETE(app, "/api/tasks/9999/do-next")).statusCode).toBe(404);
  });

  it.each(["reviewing", "done", "failed", "cancelled", "backlog"])(
    "clears the mark when the task goes to %s",
    async (status) => {
      const { app, add } = await setup();
      const task = await add({ status: "in_progress", doNextAt: new Date() });

      app.db.update(tasks).set({ status }).where(eq(tasks.id, task.id)).run();

      expect(row(app, task.id).doNextAt).toBeNull();
    },
  );

  it("keeps the mark when a dispatch fails", async () => {
    const { app, add } = await setup();
    // No git repository: the worktree cannot be cut.
    const projectId = await createTaskProject(
      app,
      fs.mkdtempSync(`${os.tmpdir()}/no-git-`),
      "bare",
    );
    const task = await add({ projectId, status: "claimed", doNextAt: new Date() });

    app.config.MULLION_TASK_MAX_CONCURRENT = 1;
    await dispatchQueuedTasks(app);

    expect(row(app, task.id)).toMatchObject({ status: "claimed" });
    expect(row(app, task.id).failureReason).not.toBeNull();
    expect(row(app, task.id).doNextAt).not.toBeNull();
  });

  it("starts a marked task's blocker, then it, before older queued tasks", async () => {
    const { app, add } = await setup();
    const issue = (n: number) => ({
      issueNumber: n,
      htmlUrl: `https://github.com/o/r/issues/${n}`,
    });
    const older = await add({ status: "claimed" });
    const blocker = await add({ status: "claimed", ...issue(1) });
    const marked = await add({
      status: "claimed",
      ...issue(2),
      doNextAt: new Date(),
      dependencyCount: 1,
      blockedBy: JSON.stringify([{ owner: "o", repo: "r", number: 1, title: "t", htmlUrl: null }]),
    });

    app.config.MULLION_TASK_MAX_CONCURRENT = 1;
    await dispatchQueuedTasks(app);
    expect(row(app, blocker.id).status).toBe("in_progress");
    expect(row(app, marked.id).status).toBe("claimed");

    app.db.update(tasks).set({ status: "done" }).where(eq(tasks.id, blocker.id)).run();
    // As a blocker refresh does once GitHub reports it closed.
    app.db.update(tasks).set({ blockedBy: "[]" }).where(eq(tasks.id, marked.id)).run();
    await dispatchQueuedTasks(app);
    expect(row(app, marked.id).status).toBe("in_progress");
    expect(row(app, older.id).status).toBe("claimed");
    // Kept while it runs.
    expect(row(app, marked.id).doNextAt).not.toBeNull();
  });
});
