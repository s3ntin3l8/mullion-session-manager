// #4354 — a claimed task waits in the queue while a started task holds a file
// its issue names.
import { describe, it, expect, vi, afterEach } from "vitest";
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
import type * as GitBranchChanges from "../../src/services/git-branch-changes.js";
import { tasks, settings } from "../../src/db/schema.js";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());
const readBranchChanges = vi.hoisted(() => vi.fn());
vi.mock("../../src/services/git-branch-changes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitBranchChanges>();
  readBranchChanges.mockImplementation(actual.readBranchChanges);
  return { ...actual, readBranchChanges };
});

const { dispatchClaimedTask, dispatchQueuedRetry } =
  await import("../../src/services/task-claim.js");
const { dispatchQueuedTasks, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { taskWaitKind } = await import("../../src/services/task-wait-kind.js");
const { FILE_OVERLAP_HOLD_PREFIX } = await import("../../src/shared/constants.js");

const BODY = "Change `src/a.ts`.";

describe("file-overlap hold at dispatch (#4354)", () => {
  setupTasksRouteTestLifecycle("task-dispatch-file-overlap-test");
  afterEach(() => resetDispatchStateForTests());

  async function setup({ maxConcurrent = 5 } = {}) {
    const app = await buildTestApp();
    app.db.delete(tasks).run();
    app.db.delete(settings).run();
    app.config.MULLION_TASK_MAX_CONCURRENT = maxConcurrent;
    const projectId = await createTaskProject(app, createGitRepo(), "overlap-p");
    const add = (values: Record<string, unknown> = {}) =>
      insertTaskRow(app, {
        projectId,
        issueNumber: null,
        title: "t",
        status: "claimed",
        body: BODY,
        ...values,
      });
    return { app, add };
  }

  const row = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).all()[0]!;
  const set = (app: TestApp, id: number, values: Partial<typeof tasks.$inferInsert>) =>
    app.db.update(tasks).set(values).where(eq(tasks.id, id)).run();
  const reasonFor = (holder: number) =>
    `${FILE_OVERLAP_HOLD_PREFIX}task #${holder} is changing src/a.ts`;
  /** A sweep, waiting out any the opportunistic hook already has running. */
  const sweepUntil = (app: TestApp, check: () => void) =>
    vi.waitFor(async () => {
      await dispatchQueuedTasks(app);
      check();
    });

  it("queues a manual claim, and starts it once the holder is done while paused", async () => {
    const { app, add } = await setup();
    const paused = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { autoClaimPaused: true } },
    });
    expect(paused.statusCode).toBe(200);
    const holder = await add({ status: "in_progress" });
    const held = await add({ status: "ready" });

    expect((await POST(app, `/api/tasks/${held.id}/claim`)).statusCode).toBe(202);
    await sweepUntil(app, () => expect(row(app, held.id).failureReason).toBe(reasonFor(holder.id)));
    expect(row(app, held.id)).toMatchObject({ status: "claimed", sessionId: null });
    expect(taskWaitKind({ ...row(app, held.id), blockedState: "clear" })).toBe("other");

    set(app, holder.id, { status: "done" });
    await sweepUntil(app, () => expect(row(app, held.id).sessionId).not.toBeNull());
    expect(row(app, held.id)).toMatchObject({ status: "in_progress", failureReason: null });
  });

  it("starts the first of two queued tasks, holds the second, and delays no other", async () => {
    const { app, add } = await setup();
    const first = await add({ boardOrder: 0 });
    const second = await add({ boardOrder: 1 });
    const unrelated = await add({ boardOrder: 2, body: "Only `src/b.ts`." });

    await dispatchQueuedTasks(app);

    expect(row(app, first.id).status).toBe("in_progress");
    expect(row(app, second.id)).toMatchObject({
      status: "claimed",
      failureReason: reasonFor(first.id),
    });
    expect(row(app, unrelated.id).status).toBe("in_progress");
  });

  it("starts only one of a pair whose dispatches overlap", async () => {
    const { app, add } = await setup();
    const a = await add();
    const b = await add();

    const outcomes = await Promise.all([
      dispatchClaimedTask(app, a.id),
      dispatchClaimedTask(app, b.id),
    ]);

    expect(outcomes.map((o) => (o.ok ? "ok" : o.reason)).sort()).toEqual([
      "file-overlap-held",
      "ok",
    ]);
  });

  it("is not held by a queued task, such as one waiting for a GitHub blocker", async () => {
    const { app, add } = await setup();
    const blocked = await add({
      boardOrder: 0,
      issueNumber: 1,
      dependencyCount: 1,
      blockedBy: JSON.stringify([
        {
          owner: "o",
          repo: "r",
          number: 2,
          title: "x",
          htmlUrl: "https://github.com/o/r/issues/2",
        },
      ]),
      blockedByCheckedAt: new Date(),
    });
    const free = await add({ boardOrder: 1 });

    await dispatchQueuedTasks(app);

    expect(row(app, free.id).status).toBe("in_progress");
    // The blocker is reported before the file overlap.
    await sweepUntil(app, () =>
      expect(row(app, blocked.id).failureReason).toBe("Waiting for #2 to close"),
    );
  });

  it("starts no give-up clock, and follows a change of holder", async () => {
    const { app, add } = await setup();
    const one = await add({ status: "reviewing" });
    const two = await add({ status: "in_progress" });
    const held = await add({
      dispatchFailingSince: new Date(Date.now() - 7 * 3_600_000),
      failureReason: "could not cut a worktree",
    });

    await dispatchQueuedTasks(app);
    expect(row(app, held.id)).toMatchObject({
      status: "claimed",
      failureReason: reasonFor(one.id),
      dispatchFailingSince: null,
      dispatchHeld: false,
    });

    set(app, one.id, { status: "cancelled" });
    await dispatchQueuedTasks(app);
    expect(row(app, held.id).failureReason).toBe(reasonFor(two.id));
  });

  it("keeps the reason current while every slot is taken", async () => {
    const { app, add } = await setup({ maxConcurrent: 1 });
    const holder = await add({ status: "in_progress" });
    const held = await add();

    await dispatchQueuedTasks(app);
    expect(row(app, held.id).failureReason).toBe(reasonFor(holder.id));

    set(app, holder.id, { status: "reviewing" });
    await add({ status: "in_progress", body: null });
    set(app, holder.id, { status: "failed" });
    await dispatchQueuedTasks(app);
    expect(row(app, held.id)).toMatchObject({ status: "claimed", failureReason: null });
  });

  it("reads a holder's changes once a sweep, and not at all without a named file", async () => {
    const { app, add } = await setup();
    readBranchChanges.mockClear().mockResolvedValue({ key: "k", files: [] });
    await add({
      status: "in_progress",
      body: "Only `src/other.ts`.",
      branchName: "holder",
      baseSha: "base",
    });
    const unnamed = await add({ body: null });

    await dispatchQueuedTasks(app);
    expect(row(app, unnamed.id).status).toBe("in_progress");
    expect(readBranchChanges).not.toHaveBeenCalled();

    // The first starts in this sweep; the other two are then checked.
    await add({ boardOrder: 0 });
    await add({ boardOrder: 1 });
    await add({ boardOrder: 2 });
    await dispatchQueuedTasks(app);

    const branches = readBranchChanges.mock.calls.map(([query]) => query.branch);
    expect(branches.filter((branch) => branch === "holder")).toHaveLength(1);
    // Nor is any task this sweep started read twice.
    expect(new Set(branches).size).toBe(branches.length);
  });

  it("starts it with the setting off, clearing the reason", async () => {
    const { app, add } = await setup();
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { avoidFileOverlap: false } },
    });
    await add({ status: "in_progress" });
    const task = await add({ failureReason: `${FILE_OVERLAP_HOLD_PREFIX}old` });

    await dispatchQueuedTasks(app);

    expect(row(app, task.id)).toMatchObject({ status: "in_progress", failureReason: null });
  });

  const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000);
  const resume = { resumeQueued: true, branchName: "mullion/task-gone" };

  // #4567 — auto-claim does not count a blocked task, so it can queue a resume
  // on the same file, and the blocked task can still start first.
  it("holds a queued resume for a task that started after it was queued", async () => {
    const { app, add } = await setup();
    const unblocked = await add({ boardOrder: 0 });
    const parked = await add({ ...resume, boardOrder: 1, queuedAt: at(60) });

    await dispatchQueuedTasks(app);

    expect(row(app, unblocked.id).status).toBe("in_progress");
    expect(row(app, parked.id)).toMatchObject({
      status: "claimed",
      failureReason: reasonFor(unblocked.id),
    });

    set(app, unblocked.id, { status: "reviewing" });
    await dispatchQueuedTasks(app);
    expect(row(app, parked.id).status).toBe("claimed");

    set(app, unblocked.id, { status: "done" });
    await sweepUntil(app, () => expect(row(app, parked.id).status).not.toBe("claimed"));
    expect(row(app, parked.id).failureReason ?? "").not.toContain(FILE_OVERLAP_HOLD_PREFIX);
  });

  it("starts only one of a resume and a claim whose dispatches overlap", async () => {
    const { app, add } = await setup();
    const fresh = await add();
    const parked = await add({ ...resume, queuedAt: at(60) });

    const [first, second] = await Promise.all([
      dispatchClaimedTask(app, fresh.id),
      dispatchQueuedRetry(app, parked.id),
    ]);

    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, reason: "file-overlap-held" });
    expect(row(app, parked.id).status).toBe("claimed");
  });

  it("keeps a resume's reason current while every slot is taken", async () => {
    const { app, add } = await setup({ maxConcurrent: 1 });
    const holder = await add({ status: "in_progress", startedAt: at(0) });
    const parked = await add({
      ...resume,
      queuedAt: at(60),
      retryHostId: "gone",
      retryStrandedOnHost: true,
    });

    await dispatchQueuedTasks(app);

    // The confirmed wait for the host outlives the file hold (#3232).
    expect(row(app, parked.id)).toMatchObject({
      failureReason: reasonFor(holder.id),
      retryHostId: "gone",
      retryStrandedOnHost: true,
    });
    // The board offers no "Start fresh" meanwhile.
    const res = await app.inject({ method: "GET", url: `/api/tasks/${parked.id}` });
    expect(res.json()).toMatchObject({ retryHostId: null });
  });

  it("does not hold a retry queued while the holder was already running", async () => {
    const { app, add } = await setup();
    await add({ status: "in_progress", startedAt: at(60) });
    const retry = await add({ ...resume, queuedAt: at(0) });

    await dispatchQueuedTasks(app);

    expect(row(app, retry.id).failureReason ?? "").not.toContain(FILE_OVERLAP_HOLD_PREFIX);
    expect(row(app, retry.id).status).not.toBe("claimed");
  });
});
