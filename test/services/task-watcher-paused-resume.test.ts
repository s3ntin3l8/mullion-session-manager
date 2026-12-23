// #4184 — a paused auto-claim still resumes rate-limit-parked tasks. Driven
// through the watcher sweep against a real DB and the real enqueueTask. Stubbed:
// dispatch (which would spawn a PTY), the plugin's own watcher, and the repo and
// token lookups, whose real I/O fake timers would not wait for.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import type * as GitHubIntegrationModule from "../../src/services/github-integration.js";

vi.mock("../../src/services/task-dispatch.js", () => ({
  dispatchQueuedTasks: vi.fn(async () => {}),
  registerDispatchCleanup: vi.fn(),
}));
vi.mock("../../src/plugins/task-watcher.js", async () => {
  const { default: fp } = await import("fastify-plugin");
  return { taskWatcherPlugin: fp(async () => {}) };
});

vi.mock("../../src/services/host-git.js", () => ({
  resolveRepoRef: vi.fn(async () => null),
  resolveRepoRefResult: vi.fn(async () => ({ ok: true, value: null })),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubIntegrationModule>();
  return { ...actual, resolveGitHubToken: vi.fn(async () => null) };
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, projects, settings } = await import("../../src/db/schema.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { getStoredSettings, deepMerge, sanitizeSettings, SETTINGS_ROW_ID } =
  await import("../../src/services/settings.js");
const { RATE_LIMIT_PARK_REASON } = await import("../../src/shared/constants.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-watcher-paused-resume-test-${process.pid}.db`);

describe("paused auto-claim and rate-limit parks (#4184)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cleanup: (() => void) | null = null;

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
    app.db.delete(tasks).run();
    app.db.delete(projects).run();
    app.db.delete(settings).run();
  });

  // The sweep runs under fake timers, so everything is written straight to
  // the DB rather than through app.inject().
  function setup(): number {
    const next = sanitizeSettings(
      deepMerge(getStoredSettings(app.db), { taskMaster: { autoClaimPaused: true } }),
    );
    app.db
      .insert(settings)
      .values({ id: SETTINGS_ROW_ID, data: JSON.stringify(next) })
      .run();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-watcher-paused-"));
    const [project] = app.db
      .insert(projects)
      .values({ name: `p-${crypto.randomBytes(4).toString("hex")}`, cwd })
      .returning({ id: projects.id })
      .all();
    return project.id;
  }

  function insertTask(projectId: number, overrides: Partial<typeof tasks.$inferInsert> = {}) {
    const [row] = app.db
      .insert(tasks)
      .values({ projectId, title: "t", status: "ready", boardOrder: 1, ...overrides })
      .returning({ id: tasks.id })
      .all();
    return row.id;
  }

  function insertParked(projectId: number, resetInMs: number) {
    return insertTask(projectId, {
      failureReason: RATE_LIMIT_PARK_REASON,
      rateLimitUntil: new Date(Date.now() + resetInMs),
      branchName: "mullion/task-parked",
      resumeQueued: true,
    });
  }

  function getTask(id: number) {
    return app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  }

  async function runOneSweep() {
    vi.useFakeTimers();
    cleanup = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(10_000);
  }

  const HOUR = 3_600_000;

  it("resumes a parked task whose reset has passed on its kept branch", async () => {
    const id = insertParked(setup(), -HOUR);

    await runOneSweep();

    expect(getTask(id)).toMatchObject({
      status: "claimed",
      resumeQueued: true,
      branchName: "mullion/task-parked",
    });
  });

  it("leaves a parked task whose reset is in the future", async () => {
    const projectId = setup();
    const waiting = insertParked(projectId, HOUR);
    const due = insertParked(projectId, -HOUR);

    await runOneSweep();

    expect(getTask(due).status).toBe("claimed");
    expect(getTask(waiting).status).toBe("ready");
  });

  it("claims nothing else, even a task sorting ahead of the parked one", async () => {
    const projectId = setup();
    const past = new Date(Date.now() - HOUR);
    const others = [
      insertTask(projectId, { boardOrder: 0 }),
      // A reset left behind on a row that is waiting for another reason.
      insertTask(projectId, {
        boardOrder: 0,
        rateLimitUntil: past,
        failureReason: "could not resolve the base ref",
      }),
      insertTask(projectId, { boardOrder: 0, rateLimitUntil: past }),
      insertTask(projectId, {
        status: "failed",
        rateLimitUntil: past,
        failureReason: RATE_LIMIT_PARK_REASON,
      }),
    ];
    const parked = insertParked(projectId, -HOUR);

    await runOneSweep();

    expect(others.map((id) => getTask(id).status)).toEqual(["ready", "ready", "ready", "failed"]);
    expect(getTask(parked).status).toBe("claimed");
  });

  it("leaves the parked task when there is no free slot", async () => {
    const projectId = setup();
    insertTask(projectId, { status: "in_progress" });
    const queued = insertTask(projectId, { status: "claimed" });
    const parked = insertParked(projectId, -HOUR);

    await runOneSweep();

    expect(getTask(parked).status).toBe("ready");

    // The same sweep claims it once a slot opens.
    app.db.delete(tasks).where(eq(tasks.id, queued)).run();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(getTask(parked).status).toBe("claimed");
  });
});
