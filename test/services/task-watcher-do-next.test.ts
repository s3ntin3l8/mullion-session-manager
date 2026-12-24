// #4228 — the auto-claim sweep queues a "Do next" task even while the slots are
// full, and nothing else. Real DB, watcher and claim; GitHub and dispatch stubbed.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as GitHubIntegrationModule from "../../src/services/github-integration.js";

vi.mock("../../src/services/task-dispatch.js", () => ({
  dispatchQueuedTasks: vi.fn(async () => {}),
  dispatchReviewCapHeld: vi.fn(async () => {}),
  registerDispatchCleanup: vi.fn(),
  clearDispatchBackoff: vi.fn(),
}));
vi.mock("../../src/plugins/task-watcher.js", async () => {
  const { default: fp } = await import("fastify-plugin");
  return { taskWatcherPlugin: fp(async () => {}) };
});
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubIntegrationModule>();
  return { ...actual, resolveGitHubToken: vi.fn(async () => null) };
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, projects, settings } = await import("../../src/db/schema.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { applySettingsPatch } = await import("../../src/services/settings.js");

const tmpDb = path.join(os.tmpdir(), `task-watcher-do-next-test-${process.pid}.db`);

describe("autoClaimReadyTasks — Do next (#4228)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cleanup: (() => void) | null = null;
  let issue = 0;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_MAX_CONCURRENT = "1";
    process.env.MULLION_TASK_POLL_INTERVAL = "1";
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
    delete process.env.MULLION_TASK_POLL_INTERVAL;
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    vi.useRealTimers();
    app.db.delete(tasks).run();
    app.db.delete(projects).run();
    app.db.delete(settings).run();
  });

  function addProject(values: Partial<typeof projects.$inferInsert> = {}) {
    const name = `p${(issue += 1)}`;
    return app.db
      .insert(projects)
      .values({ name, cwd: `/srv/${name}`, ...values })
      .returning()
      .get().id;
  }

  function add(projectId: number, values: Partial<typeof tasks.$inferInsert> = {}) {
    issue += 1;
    return app.db
      .insert(tasks)
      .values({ projectId, title: "t", status: "ready", boardOrder: issue, ...values })
      .returning()
      .get().id;
  }

  /** A full board: one running task holds the only slot. */
  function fullBoard(project: Partial<typeof projects.$inferInsert> = {}) {
    const busy = addProject();
    add(busy, { status: "in_progress" });
    return addProject(project);
  }

  const statuses = (...ids: number[]) =>
    ids.map(
      (id) =>
        app.db
          .select()
          .from(tasks)
          .all()
          .find((t) => t.id === id)!.status,
    );

  async function runOneSweep() {
    vi.useFakeTimers();
    cleanup = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(12_500);
  }

  const marked = { doNextAt: new Date(1_000) };

  it("queues the marked task and what it waits for while full, and no other", async () => {
    const project = fullBoard();
    const link = (n: number) => ({
      issueNumber: n,
      htmlUrl: `https://github.com/o/r/issues/${n}`,
      dependencyCount: 0,
    });
    const blocker = add(project, link(901));
    const waiter = add(project, {
      ...link(902),
      ...marked,
      dependencyCount: 1,
      blockedByCheckedAt: new Date(),
      blockedBy: JSON.stringify([
        { owner: "o", repo: "r", number: 901, title: "t", htmlUrl: null },
      ]),
    });
    const other = add(project, { body: "Priority: high" });

    await runOneSweep();

    // The marked one stays: its blocker is still open.
    expect(statuses(blocker, waiter, other)).toEqual(["claimed", "ready", "ready"]);
  });

  it("still holds a marked task that names a file a running task names", async () => {
    const project = addProject();
    add(project, { status: "in_progress", body: "`src/a.ts`" });
    app.config.MULLION_TASK_MAX_CONCURRENT = 5;
    const id = add(project, { ...marked, body: "`src/a.ts`" });

    await runOneSweep();
    app.config.MULLION_TASK_MAX_CONCURRENT = 1;

    expect(statuses(id)).toEqual(["ready"]);
  });

  it("takes the marked task, not an earlier one, when one slot is free", async () => {
    const project = addProject();
    const earlier = add(project);
    const next = add(project, marked);

    await runOneSweep();

    expect(statuses(earlier, next)).toEqual(["ready", "claimed"]);
  });

  it.each([
    [
      "auto-claim is paused",
      () => applySettingsPatch(app, { taskMaster: { autoClaimPaused: true } }),
      {},
      {},
    ],
    ["the project has auto-claim off", () => {}, { autoClaim: false }, {}],
    ["the project is at its limit", () => {}, { maxConcurrentTasks: 0 }, {}],
    [
      "the review limit is reached",
      () => applySettingsPatch(app, { taskMaster: { maxInReview: 1 } }),
      {},
      {},
    ],
    [
      "a usage limit has not reset",
      () => {},
      {},
      { rateLimitUntil: new Date(Date.now() + 3_600_000) },
    ],
  ])("still holds a marked task when %s", async (_name, arrange, project, values) => {
    arrange();
    const id = add(fullBoard(project), { ...marked, ...values });

    await runOneSweep();

    expect(statuses(id)).toEqual(["ready"]);
  });
});
