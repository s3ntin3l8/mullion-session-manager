// #4228 — marking while the board is full queues at once, without waiting for a
// poll, and the real dispatch sweep then starts it when a slot frees.
import { describe, it, expect, vi, afterEach } from "vitest";
import { eq } from "drizzle-orm";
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
import { tasks } from "../../src/db/schema.js";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/plugins/task-watcher.js", async () => {
  const { default: fp } = await import("fastify-plugin");
  return { taskWatcherPlugin: fp(async () => {}) };
});

const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { dispatchQueuedTasks, resetDispatchBackoffForTests } =
  await import("../../src/services/task-dispatch.js");

describe("Do next on a full board", () => {
  setupTasksRouteTestLifecycle("task-watcher-do-next-dispatch-test");
  let stop: (() => void) | null = null;

  afterEach(() => {
    stop?.();
    stop = null;
  });

  async function setup() {
    resetDispatchBackoffForTests();
    const app = await buildTestApp();
    app.config.MULLION_TASK_MASTER_ENABLED = true;
    app.config.MULLION_TASK_MAX_CONCURRENT = 1;
    // Before any project exists, so no poll runs during the test.
    stop = startTaskWatcher(app);
    const projectId = await createTaskProject(app, createGitRepo(), "do-next");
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

  const status = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!.status;
  const finish = (app: TestApp, id: number) =>
    app.db.update(tasks).set({ status: "done" }).where(eq(tasks.id, id)).run();
  const running = (app: TestApp) =>
    app.db.select().from(tasks).where(eq(tasks.status, "in_progress")).all().length;

  it("starts the marked task before one queued earlier", async () => {
    const { app, add } = await setup();
    const busy = await add({ status: "in_progress" });
    const earlier = await add({ status: "claimed" });
    const marked = await add();

    await POST(app, `/api/tasks/${marked.id}/do-next`);
    await vi.waitFor(() => expect(status(app, marked.id)).toBe("claimed"));
    finish(app, busy.id);
    await dispatchQueuedTasks(app);

    expect(status(app, marked.id)).toBe("in_progress");
    expect(status(app, earlier.id)).toBe("claimed");
  });

  it("never runs more than the limit, and queues no unmarked task", async () => {
    const { app, add } = await setup();
    const busy = await add({ status: "in_progress" });
    const unmarked = await add();
    const [a, b] = [await add(), await add()];

    await POST(app, `/api/tasks/${a.id}/do-next`);
    await POST(app, `/api/tasks/${b.id}/do-next`);
    await vi.waitFor(() => {
      expect(status(app, a.id)).toBe("claimed");
      expect(status(app, b.id)).toBe("claimed");
    });
    await dispatchQueuedTasks(app);
    expect(running(app)).toBe(1);

    finish(app, busy.id);
    await dispatchQueuedTasks(app);
    await dispatchQueuedTasks(app);

    expect(running(app)).toBe(1);
    expect(status(app, unmarked.id)).toBe("ready");
  });
});
