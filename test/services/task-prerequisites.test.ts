// #4218 — the prerequisite walk, the claim that queues them together, and the
// hold on a blocker state that could not be read.
import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createGitRepo,
  createGitRepoWithRemote,
  connectPat,
  createTaskProject,
  git,
  insertTaskRow,
  readTaskRow,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import { eq, sql } from "drizzle-orm";
import { projects, tasks } from "../../src/db/schema.js";
import type { TaskPrerequisite } from "../../src/shared/types.js";
import { GET, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

const blockedByMock = vi.hoisted(() => vi.fn());

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listBlockedByIssues: blockedByMock,
}));

const { dispatchQueuedTasks } = await import("../../src/services/task-dispatch.js");
const { applySettingsPatch } = await import("../../src/services/settings.js");
const { isBlockedHoldDetail } = await import("../../src/services/task-claim-dispatch.js");

type TaskValues = Partial<typeof tasks.$inferInsert>;

const { claimOrderFromDb } = await import("../../src/services/task-claim-order.js");

describe("task prerequisites (#4218)", () => {
  setupTasksRouteTestLifecycle("task-prerequisites-test");

  const blocker = (number: number, repo = "r") => ({
    owner: "o",
    repo,
    number,
    title: `issue ${number}`,
    htmlUrl: `https://github.com/o/${repo}/issues/${number}`,
  });

  async function setup() {
    blockedByMock.mockReset().mockResolvedValue([]);
    const app = await buildTestApp();
    applySettingsPatch(app, { taskMaster: { autoClaimPaused: true } });
    // The GitHub remote names the repository; `insteadOf` lets the fetch a
    // dispatch does succeed offline.
    const cwd = createGitRepoWithRemote("o", "r");
    git(cwd, ["config", `url.${createGitRepo()}.insteadOf`, "https://github.com/o/r.git"]);
    const projectId = await createTaskProject(app, cwd, "pre");
    /** A task for issue `number`, blocked by the `blockedBy` issues. */
    const add = (number: number, blockedBy: number[] = [], values: TaskValues = {}) =>
      insertTaskRow(app, {
        projectId,
        issueNumber: number,
        title: `task ${number}`,
        status: "ready",
        dependencyCount: blockedBy.length,
        blockedBy: JSON.stringify(blockedBy.map((n) => blocker(n))),
        blockedByCheckedAt: new Date(),
        ...values,
      });
    return { app, projectId, add };
  }

  const list = async (app: TestApp, id: number) => {
    const res = await GET(app, `/api/tasks/${id}/prerequisites`);
    expect(res.statusCode).toBe(200);
    return res.json() as {
      prerequisites: TaskPrerequisite[];
      truncated: boolean;
      blockersUnknown: boolean;
    };
  };
  const numbers = (entries: TaskPrerequisite[]) => entries.map((e) => e.issueNumber);
  const claim = (app: TestApp, id: number, body: object) =>
    POST(app, `/api/tasks/${id}/claim`, body);

  it("lists a chain prerequisites first, and a shared one once", async () => {
    const { app, add } = await setup();
    await add(1);
    await add(2, [1]);
    await add(3, [2, 1]);
    const top = await add(4, [3, 1]);

    const result = await list(app, top.id);
    expect(numbers(result.prerequisites)).toEqual([1, 2, 3]);
    expect(result.prerequisites[2].waitsFor.map((w) => w.issueNumber)).toEqual([2, 1]);
    expect(result.truncated).toBe(false);
    expect(result.blockersUnknown).toBe(false);
  });

  it("ends on a cycle and never lists the task itself", async () => {
    const { app, add } = await setup();
    await add(1, [2, 3]);
    await add(2, [1]);
    const top = await add(3, [1]);

    expect(numbers((await list(app, top.id)).prerequisites)).toEqual([2, 1]);
  });

  it("stops after 50 tasks and says the list was cut", async () => {
    const { app, add } = await setup();
    const many = Array.from({ length: 52 }, (_, i) => i + 1);
    const top = await add(100, many);

    const result = await list(app, top.id);
    expect(result.prerequisites).toHaveLength(50);
    expect(result.truncated).toBe(true);
  });

  it("finds a blocker tracked by another project, and ignores archived copies", async () => {
    const { app, add } = await setup();
    const other = await createTaskProject(app, createGitRepoWithRemote("o", "other"), "other");
    const archived = await add(7, [], { archivedAt: new Date(), projectId: other });
    const top = await add(1, [], {
      dependencyCount: 1,
      blockedBy: JSON.stringify([blocker(7, "other")]),
    });

    expect((await list(app, top.id)).prerequisites[0]).toMatchObject({
      taskId: null,
      state: "unavailable",
      reason: "No task for this issue",
    });

    app.db.update(tasks).set({ archivedAt: null }).where(eq(tasks.id, archived.id)).run();
    expect((await list(app, top.id)).prerequisites[0]).toMatchObject({
      taskId: archived.id,
      projectId: other,
      projectName: "other",
      state: "queueable",
    });
  });

  it("gives each prerequisite its state", async () => {
    const { app, projectId, add } = await setup();
    await add(1, [], { status: "in_progress" });
    await add(2);
    await add(3, [], { status: "backlog" });
    await add(4, [], { status: "failed" });
    await add(5, [], { status: "backlog", proposalState: "proposed" });
    await add(6, [], { status: "done" });
    await add(7, [], { status: "cancelled" });
    const hidden = {
      ...blocker(0),
      title: "1 blocker(s) not visible to this token",
      htmlUrl: null,
    };
    const top = await add(20, [], {
      dependencyCount: 8,
      blockedBy: JSON.stringify([...[1, 2, 3, 4, 5, 6, 7].map((n) => blocker(n)), hidden]),
    });

    const states = async () =>
      (await list(app, top.id)).prerequisites.map((e) => [e.issueNumber, e.state, e.reason]);
    expect(await states()).toEqual([
      [1, "underway", null],
      [2, "queueable", null],
      [3, "backlog", null],
      [4, "unavailable", "The task failed"],
      [5, "unavailable", "A proposal waiting for approval"],
      [6, "unavailable", "The task is done, but the issue is still open"],
      [7, "unavailable", "The task was cancelled"],
      [0, "unavailable", "1 blocker(s) not visible to this token"],
    ]);

    applySettingsPatch(app, { taskMaster: { autoClaimPaused: false } });
    expect((await states())[1]).toEqual([2, "automatic", null]);
    app.db.update(projects).set({ autoClaim: false }).where(eq(projects.id, projectId)).run();
    expect((await states())[1]).toEqual([2, "queueable", null]);
  });

  it("reads unobserved blockers first, at most 10 per request", async () => {
    const { app, add } = await setup();
    await connectPat(app, "t");
    const many = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const n of many) await add(n, [], { dependencyCount: null, blockedBy: null });
    const top = await add(100, many);

    const result = await list(app, top.id);
    expect(blockedByMock).toHaveBeenCalledTimes(10);
    expect(result.prerequisites.filter((e) => e.blockersUnknown)).toHaveLength(2);
  });

  it("says when the task's own blockers cannot be read", async () => {
    const { app, add } = await setup();
    const top = await add(1, [], { dependencyCount: null, blockedBy: null });
    expect(await list(app, top.id)).toMatchObject({ prerequisites: [], blockersUnknown: true });
  });

  it("answers 404 for an unknown task and 400 for a bad id", async () => {
    const { app } = await setup();
    expect((await GET(app, "/api/tasks/9999/prerequisites")).statusCode).toBe(404);
    expect((await GET(app, "/api/tasks/x/prerequisites")).statusCode).toBe(400);
  });

  it("queues a chain in order and a sweep starts only the first", async () => {
    const { app, add } = await setup();
    const ahead = await add(50, [], { status: "claimed", boardOrder: 0 });
    const a = await add(1, [], { status: "backlog" });
    const b = await add(2, [1]);
    const top = await add(3, [2]);

    // Held, so the sweep cannot start it and empty the queue under the test.
    app.db
      .update(tasks)
      .set({ dependencyCount: 1, blockedBy: JSON.stringify([blocker(99)]) })
      .where(eq(tasks.id, ahead.id))
      .run();

    const res = await claim(app, top.id, {
      prerequisiteTaskIds: [b.id, a.id],
      beforeTaskId: ahead.id,
    });
    expect(res.statusCode).toBe(202);
    const queue = claimOrderFromDb(
      app,
      app.db
        .select()
        .from(tasks)
        .where(sql`${tasks.status} in ('claimed', 'in_progress')`)
        .all(),
    ).map((t) => t.issueNumber);
    expect(queue).toEqual([1, 2, 3, 50]);

    await dispatchQueuedTasks(app);
    await vi.waitFor(async () => expect((await readTaskRow(app, a.id)).sessionId).not.toBeNull());
    for (const waiting of [b, top]) {
      expect((await readTaskRow(app, waiting.id)).sessionId).toBeNull();
    }
    expect((await readTaskRow(app, b.id)).failureReason).toBe("Waiting for #1 to close");
  });

  it("answers 400 for an id that is not a queueable prerequisite, and queues nothing", async () => {
    const { app, add } = await setup();
    const a = await add(1);
    const stranger = await add(9);
    const top = await add(2, [1]);

    const res = await claim(app, top.id, { prerequisiteTaskIds: [a.id, stranger.id] });
    expect(res.statusCode).toBe(400);
    expect((await readTaskRow(app, a.id)).status).toBe("ready");
    expect((await readTaskRow(app, top.id)).status).toBe("ready");
  });

  it("skips a prerequisite that is already under way", async () => {
    const { app, add } = await setup();
    const a = await add(1, [], { status: "reviewing" });
    const top = await add(2, [1]);

    const res = await claim(app, top.id, { prerequisiteTaskIds: [a.id] });
    expect(res.statusCode).toBe(202);
    expect((await readTaskRow(app, a.id)).status).toBe("reviewing");
  });

  it("queues nothing when the task itself cannot be claimed", async () => {
    const { app, add } = await setup();
    const a = await add(1);
    const top = await add(2, [1], { status: "backlog" });

    const res = await claim(app, top.id, { prerequisiteTaskIds: [a.id] });
    expect(res.statusCode).toBe(409);
    expect((await readTaskRow(app, a.id)).status).toBe("ready");
  });

  it("stops at a failure in the middle and leaves the task unclaimed", async () => {
    const { app, add } = await setup();
    const a = await add(1);
    const b = await add(2, [1]);
    const top = await add(3, [2]);
    app.db.run(
      sql.raw(
        `CREATE TRIGGER refuse_claim BEFORE UPDATE OF status ON tasks WHEN NEW.id = ${b.id} BEGIN SELECT RAISE(ABORT, 'refused'); END`,
      ),
    );
    try {
      const res = await claim(app, top.id, { prerequisiteTaskIds: [a.id, b.id] });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain('Could not queue #2 "task 2"');
      expect(res.json().message).toContain("1 prerequisite(s) were queued");
    } finally {
      app.db.run(sql`DROP TRIGGER refuse_claim`);
    }
    expect((await readTaskRow(app, a.id)).status).toBe("claimed");
    expect((await readTaskRow(app, b.id)).status).toBe("ready");
    expect((await readTaskRow(app, top.id)).status).toBe("ready");
  });

  it("holds a task whose blockers cannot be read, retries once a minute, then starts it", async () => {
    const { app, add } = await setup();
    await connectPat(app, "t");
    blockedByMock.mockRejectedValue(new Error("GitHub is down"));
    const task = await add(1, [], {
      status: "claimed",
      dependencyCount: null,
      blockedBy: null,
    });

    await dispatchQueuedTasks(app);
    expect(await readTaskRow(app, task.id)).toMatchObject({
      status: "claimed",
      sessionId: null,
      failureReason: "Waiting to check this task's blockers on GitHub",
      dispatchFailingSince: null,
    });
    await dispatchQueuedTasks(app);
    expect(blockedByMock).toHaveBeenCalledTimes(1);

    blockedByMock.mockResolvedValue([]);
    const later = Date.now() + 61_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await dispatchQueuedTasks(app);
    } finally {
      clock.mockRestore();
    }
    expect(blockedByMock).toHaveBeenCalledTimes(2);
    const started = await readTaskRow(app, task.id);
    expect(started.sessionId).not.toBeNull();
    expect(started.failureReason).toBeNull();
  });

  it("starts a task in a project without a repository", async () => {
    const { app } = await setup();
    const projectId = await createTaskProject(app, createGitRepo(), "unlinked");
    const task = await insertTaskRow(app, {
      projectId,
      issueNumber: 1,
      title: "t",
      status: "claimed",
      dependencyCount: null,
    });

    await dispatchQueuedTasks(app);
    expect((await readTaskRow(app, task.id)).sessionId).not.toBeNull();
  });

  it("only treats its own texts as a blocker hold", () => {
    expect(isBlockedHoldDetail("Waiting to check this task's blockers on GitHub")).toBe(true);
    expect(isBlockedHoldDetail("Waiting for #4 to close")).toBe(true);
    expect(isBlockedHoldDetail("Waiting for a free worker slot on local")).toBe(false);
    expect(isBlockedHoldDetail("Waiting for a free task slot in this project")).toBe(false);
  });
});
