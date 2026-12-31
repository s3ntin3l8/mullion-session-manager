// #4919 — the board's Queue against the start sweep, on the same data.
import { describe, it, expect, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const considered: number[] = [];
const record = async (_app: unknown, taskId: number) => {
  considered.push(taskId);
  return { ok: false as const, reason: "not-queued" as const };
};
vi.mock("../../src/services/task-claim-dispatch.js", () => ({ dispatchClaimedTask: record }));
vi.mock("../../src/services/task-claim-retry.js", async (io) => ({
  ...(await io<object>()),
  dispatchQueuedRetry: record,
}));

const tmpDb = path.join(os.tmpdir(), `task-dispatch-board-order-${process.pid}.db`);
process.env.DATABASE_URL = `file:${tmpDb}`;
process.env.MULLION_TASK_MASTER_ENABLED = "true";
process.env.MULLION_TASK_MAX_CONCURRENT = "20";

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { dispatchQueuedTasks } = await import("../../src/services/task-dispatch.js");
const { applySettingsPatch } = await import("../../src/services/settings.js");
const { projects, tasks } = await import("../../src/db/schema.js");
// Not a literal: the root typecheck has no DOM, which the board's modules need.
const boardModule = "../../frontend/src/tasksBoard.js";
const { queuePositions } = (await import(boardModule)) as {
  queuePositions: (rows: unknown[]) => Map<number, number>;
};

describe("the board's Queue and the start sweep", () => {
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  it("hold the same tasks in the same order, with auto-claim on, off and paused", async () => {
    const app = await buildApp();
    const [on, off] = app.db
      .insert(projects)
      .values([
        { name: "on", cwd: "/nowhere/on" },
        { name: "off", cwd: "/nowhere/off", autoClaim: false },
      ])
      .returning()
      .all();
    const add = (projectId: number, boardOrder: number, over: object = {}) =>
      app.db
        .insert(tasks)
        .values({ projectId, title: "t", status: "ready", boardOrder, ...over })
        .returning()
        .get().id;
    const automatic = add(on.id, 0, { body: "Priority: high" });
    const claimed = add(on.id, 1, { queuedAt: new Date() });
    const manual = add(off.id, 2);
    const manualClaimed = add(off.id, 3, { queuedAt: new Date(), doNextAt: new Date() });
    const continued = add(off.id, 4, { resumeQueued: true, branchName: "b" });

    const both = async () => {
      considered.length = 0;
      await dispatchQueuedTasks(app);
      const rows = (await app.inject({ url: "/api/tasks" })).json() as unknown[];
      expect([...queuePositions(rows).keys()]).toEqual(considered);
      return [...considered];
    };

    expect(await both()).toEqual([manualClaimed, continued, automatic, claimed]);
    expect(considered).not.toContain(manual);
    applySettingsPatch(app, { taskMaster: { autoClaimPaused: true } });
    expect(await both()).toEqual([manualClaimed, continued, claimed]);

    await app.close();
  });
});
