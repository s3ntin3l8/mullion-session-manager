// #4490 — Undo of the board's actions, and the epic-mark routes.
import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createGitRepo,
  createTaskProject,
  insertTaskRow,
  setupTasksRouteTestLifecycle,
} from "../helpers/tasks-routes-harness.js";
import { eq } from "drizzle-orm";
import { epicMarks, tasks } from "../../src/db/schema.js";
import { readQueuePlaces } from "../../src/services/task-claim-order.js";
import { queueOrder } from "../../src/shared/task-queue-order.js";
import { DELETE, GET, PATCH, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { limitClaims } from "../helpers/stored-settings.js";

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

const TOKEN = "undo-token-abc";

describe("undo and epic mark routes", () => {
  setupTasksRouteTestLifecycle("task-undo-route-test");

  async function setup() {
    const app = await buildTestApp();
    await limitClaims(0);
    const projectId = await createTaskProject(app, createGitRepo(), "undo");
    let n = 0;
    const add = async (values: Partial<typeof tasks.$inferInsert> = {}) => {
      n += 1;
      const row = await insertTaskRow(app, {
        projectId,
        issueNumber: null,
        title: `task ${n}`,
        status: "ready",
        boardOrder: n,
        ...values,
      });
      return row.id;
    };
    const rows = () =>
      app.db
        .select()
        .from(tasks)
        .all()
        .map((t) => [t.id, t.status, t.boardOrder, t.placedByHand, t.doNextAt?.getTime() ?? null]);
    const undo = (token = TOKEN) => POST(app, `/api/task-undo/${token}`);
    return { app, add, rows, undo, projectId };
  }

  it("gives back exactly the order from before a drop, once", async () => {
    const { app, add, rows, undo } = await setup();
    await add();
    const second = await add();
    const third = await add({ status: "backlog" });
    const before = rows();

    const placed = await POST(app, `/api/tasks/${third}/place?undo=${TOKEN}`, {
      beforeTaskId: second,
    });
    expect(placed.statusCode).toBe(200);
    expect(rows()).not.toEqual(before);

    const undone = await undo();
    expect(undone.json()).toMatchObject({ skipped: 0 });
    expect(rows()).toEqual(before);
    expect((await undo()).statusCode).toBe(404);
    await app.close();
  });

  it("leaves a task alone that has started since, and says so", async () => {
    const { app, add, rows, undo } = await setup();
    const first = await add({ status: "backlog" });
    const second = await add({ status: "backlog" });
    for (const id of [first, second]) {
      await POST(app, `/api/tasks/${id}/do-next?undo=${TOKEN}`);
    }
    app.db.update(tasks).set({ status: "in_progress" }).where(eq(tasks.id, first)).run();

    expect((await undo()).json()).toEqual({ restored: 1, skipped: 1, epicsSkipped: 0 });
    const state = new Map(rows().map((r) => [r[0], r.slice(1)]));
    expect(state.get(first)![0]).toBe("in_progress");
    expect(state.get(second)).toEqual(["backlog", 2, false, null]);
    await app.close();
  });

  it("undoes a move of several cards to the bottom and between columns", async () => {
    const { app, add, rows, undo } = await setup();
    const a = await add();
    await add();
    const c = await add({ status: "backlog" });
    const before = rows();

    await POST(app, `/api/tasks/move?undo=${TOKEN}`, { taskIds: [a], to: "bottom" });
    await PATCH(app, `/api/tasks/${c}?undo=${TOKEN}`, { status: "ready", boardOrder: 7 });
    expect((await undo()).json()).toMatchObject({ skipped: 0 });
    expect(rows()).toEqual(before);
    await app.close();
  });

  it("puts a queued card back after a drop took it to Ready", async () => {
    const { app, add, rows, undo } = await setup();
    const queued = await add({ status: "ready", queuedAt: new Date(1_000_000) });
    await add();
    const before = rows();

    await POST(app, `/api/tasks/${queued}/unclaim?undo=${TOKEN}`);
    await POST(app, `/api/tasks/${queued}/place?undo=${TOKEN}`, {});
    expect((await undo()).json()).toMatchObject({ skipped: 0 });
    expect(rows()).toEqual(before);
    await app.close();
  });

  it("marks and unmarks an epic, and undoes the mark", async () => {
    const { app, add, undo } = await setup();
    const epic = { parentIssueRepo: "O/R", parentIssueNumber: 7 };
    const child = await add(epic);
    await add({ ...epic, status: "backlog" });
    await add();

    expect((await POST(app, "/api/epic-marks", { repo: "o/r", number: 8 })).statusCode).toBe(404);
    const marked = await POST(app, `/api/epic-marks?undo=${TOKEN}`, { repo: "o/r", number: 7 });
    expect(marked.statusCode).toBe(200);
    const listed = (await GET(app, "/api/tasks")).json() as { id: number; epicDoNextAt: number }[];
    expect(listed.find((t) => t.id === child)!.epicDoNextAt).toEqual(expect.any(Number));

    // The rows the board gets give the order the server claims in.
    const places = readQueuePlaces(app);
    const board = queueOrder(
      (listed as never[]).map((t: Record<string, unknown>) => ({
        ...(t as never as Parameters<typeof queueOrder>[0][number]),
        blockers: [],
        doNextAt: null,
      })),
    );
    expect([...board.keys()]).toEqual([...places.keys()]);
    expect(places.get(child)!.rank).toBe(0);

    expect((await undo()).json()).toEqual({ restored: 0, skipped: 0, epicsSkipped: 0 });
    expect(app.db.select().from(epicMarks).all()).toEqual([]);

    // A mark that is gone already is reported apart from the tasks.
    await POST(app, `/api/epic-marks?undo=${TOKEN}`, { repo: "o/r", number: 7 });
    app.db.delete(epicMarks).run();
    expect((await undo()).json()).toEqual({ restored: 0, skipped: 0, epicsSkipped: 1 });

    await POST(app, "/api/epic-marks", { repo: "o/r", number: 7 });
    expect((await DELETE(app, "/api/epic-marks?repo=O%2FR&number=7")).statusCode).toBe(200);
    expect(app.db.select().from(epicMarks).all()).toEqual([]);
    await app.close();
  });

  it("refuses to mark a closed epic", async () => {
    const { app, add } = await setup();
    await add({ parentIssueRepo: "o/r", parentIssueNumber: 7, parentIssueState: "closed" });
    expect((await POST(app, "/api/epic-marks", { repo: "o/r", number: 7 })).statusCode).toBe(409);
    await app.close();
  });

  it("sets a project's priority, stores normal as none, and refuses others", async () => {
    const { app, add, projectId } = await setup();
    await add();
    const set = (priority: unknown) => PATCH(app, `/api/projects/${projectId}`, { priority });
    expect((await set("high")).json()).toMatchObject({ priority: "high" });
    expect((await GET(app, "/api/tasks")).json()[0].projectPriority).toBe("high");
    expect((await set("normal")).json()).toMatchObject({ priority: null });
    expect((await set("urgent")).statusCode).toBe(400);
    await app.close();
  });
});
