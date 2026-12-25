// #4490 — the real auto-claim sweep with project priorities and a marked epic.
// Real DB, watcher and claim; GitHub and dispatch stubbed.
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
const { tasks, projects, settings, epicMarks } = await import("../../src/db/schema.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { markEpic } = await import("../../src/services/task-epic-mark.js");
const { applyUndo } = await import("../../src/services/task-undo.js");

const tmpDb = path.join(os.tmpdir(), `task-watcher-epic-mark-test-${process.pid}.db`);

describe("autoClaimReadyTasks — project priority and marked epics (#4490)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cleanup: (() => void) | null = null;
  let issue = 0;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_MAX_CONCURRENT = "2";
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
    app.db.delete(epicMarks).run();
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

  const epic = { parentIssueRepo: "o/r", parentIssueNumber: 7 };

  const claimed = () =>
    app.db
      .select()
      .from(tasks)
      .all()
      .filter((t) => t.status === "claimed")
      .map((t) => t.id)
      .sort((a, b) => a - b);

  /** Runs poll ticks until `expected` tasks are queued, then one more, so that
   * claiming too many shows. */
  async function sweep(expected: number) {
    vi.useFakeTimers();
    cleanup = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(12_500);
    await vi.waitFor(() => expect(claimed().length).toBeGreaterThanOrEqual(expected), {
      timeout: 20_000,
    });
    await vi.advanceTimersByTimeAsync(3_000);
  }

  it("claims a high project first, and a Priority: high task of a low one before it", async () => {
    const normal = addProject();
    const high = addProject({ priority: "high" });
    const low = addProject({ priority: "low" });
    add(normal);
    const ofHigh = add(high);
    const critical = add(low, { body: "Priority: high" });

    await sweep(2);

    expect(claimed()).toEqual([ofHigh, critical].sort((a, b) => a - b));
  });

  it("does not lift a project's limit or auto-claim switch", async () => {
    const off = addProject({ priority: "high", autoClaim: false });
    const limited = addProject({ priority: "high", maxConcurrentTasks: 1 });
    const other = addProject({ priority: "low" });
    add(off);
    const first = add(limited);
    add(limited);
    const rest = add(other);

    await sweep(2);

    expect(claimed()).toEqual([first, rest]);
  });

  it("queues no more of a marked epic of 30 than there are worker slots", async () => {
    const busy = addProject();
    add(busy, { status: "in_progress" });
    add(busy, { status: "in_progress" });
    const project = addProject();
    const children = Array.from({ length: 30 }, () => add(project, epic));
    const unmarked = add(project);
    expect(markEpic(app, "o/r", 7)).toMatchObject({ ok: true });

    await sweep(2);

    expect(claimed()).toEqual(children.slice(0, 2));
    expect(claimed()).not.toContain(unmarked);
  });

  it("takes the tasks it queued out again when the mark is undone", async () => {
    const busy = addProject();
    add(busy, { status: "in_progress" });
    add(busy, { status: "in_progress" });
    const project = addProject();
    add(project, epic);
    add(project, epic);
    markEpic(app, "o/r", 7, "undo-token-1");

    await sweep(2);
    expect(claimed()).toHaveLength(2);
    cleanup?.();
    cleanup = null;

    expect(applyUndo(app, "undo-token-1")).toEqual({ restored: 2, skipped: 0, epicsSkipped: 0 });
    expect(claimed()).toEqual([]);
    expect(app.db.select().from(epicMarks).all()).toEqual([]);
  });
});
