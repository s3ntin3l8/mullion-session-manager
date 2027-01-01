// The routes behind the board's batch actions.
import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createGitRepo,
  createGitRepoWithRemote,
  createTaskProject,
  insertTaskRow,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import { asc, eq } from "drizzle-orm";
import { tasks } from "../../src/db/schema.js";
import type { TaskPrerequisite } from "../../src/shared/types.js";
import { GET, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { limitClaims } from "../helpers/stored-settings.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

describe("task batch routes", () => {
  setupTasksRouteTestLifecycle("tasks-batch-route-test");

  async function setup(cwd = createGitRepo()) {
    const app = await buildTestApp();
    await limitClaims(0);
    const projectId = await createTaskProject(app, cwd, "batch");
    let n = 0;
    const add = (values: Partial<typeof tasks.$inferInsert> = {}) =>
      insertTaskRow(app, {
        projectId,
        issueNumber: null,
        title: `task ${(n += 1)}`,
        status: "ready",
        ...values,
      });
    return { app, add };
  }

  const order = (app: TestApp, status: "ready" | "backlog") =>
    app.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.status, status))
      .orderBy(asc(tasks.boardOrder), asc(tasks.id))
      .all()
      .map((t) => t.id);

  const move = (app: TestApp, taskIds: number[], to: string) =>
    POST(app, "/api/tasks/move", { taskIds, to });

  it("moves to the bottom, keeping the tasks' own order", async () => {
    const { app, add } = await setup();
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) ids.push((await add({ boardOrder: i })).id);
    const [a, b, c, d] = ids;

    expect((await move(app, [b, a], "bottom")).statusCode).toBe(200);
    expect(order(app, "ready")).toEqual([c, d, a, b]);
  });

  it("moves each status's own tasks and reports the rest", async () => {
    const { app, add } = await setup();
    const r1 = await add({ boardOrder: 0, placedByHand: true });
    const r2 = await add({ boardOrder: 1 });
    const b1 = await add({ status: "backlog", boardOrder: 0 });
    const b2 = await add({ status: "backlog", boardOrder: 1 });
    const done = await add({ status: "done", boardOrder: 7 });

    const res = await move(app, [r1.id, b1.id, done.id, 9999], "bottom");
    expect(res.json().moved).toEqual([r1.id, b1.id]);
    expect(res.json().skipped).toEqual([
      { taskId: done.id, reason: expect.stringContaining("status: done") },
      { taskId: 9999, reason: "Task not found" },
    ]);
    expect(order(app, "ready")).toEqual([r2.id, r1.id]);
    expect(order(app, "backlog")).toEqual([b2.id, b1.id]);
    const placed = app.db.select().from(tasks).where(eq(tasks.id, r1.id)).get()!.placedByHand;
    expect(placed).toBe(false);
  });

  it("refuses an empty, oversized or misspelled move", async () => {
    const { app } = await setup();
    expect((await move(app, [], "bottom")).statusCode).toBe(400);
    expect((await move(app, [1], "middle")).statusCode).toBe(400);
    const many = Array.from({ length: 501 }, (_, i) => i + 1);
    expect((await move(app, many, "bottom")).statusCode).toBe(400);
    expect((await move(app, [1], "top")).statusCode).toBe(400);
  });

  const blocker = (number: number) => ({
    owner: "o",
    repo: "r",
    number,
    title: `issue ${number}`,
    htmlUrl: `https://github.com/o/r/issues/${number}`,
  });

  it("merges prerequisites: a shared one once, requested tasks left out", async () => {
    const { app, add } = await setup(createGitRepoWithRemote("o", "r"));
    const task = (issueNumber: number, blockedBy: number[] = []) =>
      add({
        issueNumber,
        title: `task ${issueNumber}`,
        dependencyCount: blockedBy.length,
        blockedBy: blockedBy.length ? JSON.stringify(blockedBy.map(blocker)) : null,
      });
    // 1 and 2 both wait for 3, which waits for 4; 2 also waits for 1; 4 waits
    // for 5, which is requested too.
    const one = await task(1, [3]);
    const two = await task(2, [3, 1]);
    await task(3, [4]);
    await task(4, [5]);
    const five = await task(5, [6]);
    await task(6);

    const res = await GET(app, `/api/tasks/prerequisites?taskIds=${one.id},${two.id},${five.id}`);
    expect(res.statusCode).toBe(200);
    const list = res.json().prerequisites as TaskPrerequisite[];
    expect(list.map((p) => p.issueNumber)).toEqual([6, 4, 3]);
    // The edge to a requested task stays: it orders the claims.
    expect(list[1].waitsFor).toEqual([{ key: "o/r#5", issueNumber: 5 }]);
  });

  it("validates the id list", async () => {
    const { app } = await setup();
    const status = async (query: string) =>
      (await GET(app, `/api/tasks/prerequisites${query}`)).statusCode;
    expect(await status("")).toBe(400);
    expect(await status("?taskIds=1,x")).toBe(400);
    expect(await status(`?taskIds=${Array.from({ length: 101 }, (_, i) => i).join(",")}`)).toBe(
      400,
    );
    expect(await status("?taskIds=9999")).toBe(200);
  });
});
