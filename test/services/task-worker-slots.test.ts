// Issue #4016 — the per-host cap on Task Master workers, driven through the
// dispatch and auto-claim sweeps, not the reservation helper.
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import { seedHostResponse } from "../helpers/hosts.js";
import { fakeSessionBackend } from "../helpers/task-claim.js";

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args?: readonly string[], options?: object) => {
      if (command === "git") return actual.spawn(command, args, options);
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      setImmediate(() => {
        ee.emit("exit", 0);
        ee.stdout = new EventEmitter();
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

// Made-up worktree paths: the worktree check (#4379) has its own suites.
vi.mock("../../src/services/host-git.js", async (io) =>
  (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
);
const { buildApp } = await import("../../src/app.js");
const { closeDb, getDb } = await import("../../src/db/client.js");
const { dispatchQueuedTasks, resetDispatchBackoffForTests, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { recordTaskTransition } = await import("../../src/services/task-state.js");
const { tasks, projects, hosts, settings } = await import("../../src/db/schema.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const hostGitModule = await import("../../src/services/host-git.js");

const tmpDb = path.join(os.tmpdir(), `task-worker-slots-test-${process.pid}.db`);
type App = Awaited<ReturnType<typeof buildApp>>;

describe("per-host task worker cap (#4016)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "3";
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetDispatchBackoffForTests();
    resetDispatchStateForTests();
    getDb().delete(tasks).run();
    getDb().delete(projects).run();
    getDb().delete(settings).run();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  async function addHost(app: App, name: string, loadAverage1m: number, limit: number | null) {
    const res = await seedHostResponse(app, { name, baseUrl: "http://127.0.0.1:1", token: "t" });
    const hostId = res.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    app.hostCapacityTracker?.record(hostId, {
      platform: "linux",
      logicalCores: 8,
      loadAverage1m,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    app.db.update(hosts).set({ maxConcurrentTasks: limit }).where(eq(hosts.id, hostId)).run();
    return hostId;
  }

  // Project on the primary, also living on A and B. The primary is parked so
  // only A and B compete; A is idle, B is busier, so without a cap A always wins.
  async function setup(opts: { aLimit: number | null; withB?: boolean; hostBody?: string }) {
    const app = await buildApp();
    const a = await addHost(app, "host-a", 0, opts.aLimit);
    const b = opts.withB === false ? null : await addHost(app, "host-b", 3, null);
    app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, "local")).run();
    const hostCwds: Record<string, string> = { [a]: "/srv/a/proj" };
    if (b !== null) hostCwds[b] = "/srv/b/proj";
    const [project] = app.db
      .insert(projects)
      .values({
        name: "slots",
        cwd: "/srv/local-proj",
        hostId: "local",
        placement: "auto",
        hostCwds: JSON.stringify(hostCwds),
      })
      .returning()
      .all();
    const backend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      createWorktree: vi.fn(async (baseCwd: string, _b: string, _r: unknown, name?: string) => ({
        created: true,
        path: `${baseCwd}/.mullion-worktrees/${name ?? "mullion-task-x"}`,
        branch: "x",
      })),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(backend);
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "origin/main", sha: "deadbeefcafe" },
    });
    return { app, a, b, project };
  }

  function queue(app: App, projectId: number, n: number, body: string | null = "do it") {
    const ids: number[] = [];
    for (let i = 0; i < n; i++) {
      const [row] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 100 + i,
          title: `t${i}`,
          body,
          status: "ready",
          queuedAt: new Date(),
          boardOrder: i,
        })
        .returning()
        .all();
      ids.push(row.id);
    }
    return ids;
  }

  const row = (app: App, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).all()[0];

  it("puts at most one worker on the capped host and the rest on the other, recording worker_host_id", async () => {
    const { app, a, b, project } = await setup({ aLimit: 1 });
    const ids = queue(app, project.id, 3);

    await dispatchQueuedTasks(app);

    const rows = ids.map((id) => row(app, id));
    expect(rows.map((r) => r.status)).toEqual(["in_progress", "in_progress", "in_progress"]);
    expect(rows.filter((r) => r.workerHostId === a)).toHaveLength(1);
    expect(rows.filter((r) => r.workerHostId === b)).toHaveLength(2);
    // The idle capped host wins the first slot; the rest spill over.
    expect(rows[0].workerHostId).toBe(a);
    await app.close();
  });

  it("holds a task on its only eligible host as a capacity wait that the 6h give-up never ends", async () => {
    const { app, a, project } = await setup({ aLimit: 1, withB: false });
    const [first, second] = queue(app, project.id, 2);

    await dispatchQueuedTasks(app);
    expect(row(app, first).workerHostId).toBe(a);
    const waiting = row(app, second);
    expect(waiting.status).toBe("ready");
    expect(waiting.failureReason).toBe("Waiting for a free worker slot on host-a");
    expect(waiting.dispatchHeld).toBe(true);
    expect(waiting.dispatchFailingSince).toBeNull();

    // Seven hours later, the wait is still a wait — not a failure.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 7 * 60 * 60 * 1000 });
    await dispatchQueuedTasks(app);
    vi.useRealTimers();
    expect(row(app, second).status).toBe("ready");
    expect(row(app, second).dispatchHeld).toBe(true);

    // The running task leaves in_progress: the slot frees, the next sweep starts the waiter.
    app.db.update(tasks).set({ status: "reviewing" }).where(eq(tasks.id, first)).run();
    recordTaskTransition(app, {
      taskId: first,
      projectId: project.id,
      from: "in_progress",
      to: "reviewing",
      via: "test",
    });
    expect(row(app, first).workerHostId).toBeNull();
    await dispatchQueuedTasks(app);
    const started = row(app, second);
    expect(started.status).toBe("in_progress");
    expect(started.workerHostId).toBe(a);
    expect(started.failureReason).toBeNull();
    expect(started.dispatchHeld).toBe(false);
    await app.close();
  });

  it("waits a task pinned with Host: for its host to have a slot", async () => {
    const { app, a, project } = await setup({ aLimit: 1 });
    // The directive names the host by id.
    const [first, second] = queue(app, project.id, 2, `Host: ${a}\ndo it`);

    await dispatchQueuedTasks(app);

    expect(row(app, first).workerHostId).toBe(a);
    expect(row(app, second).status).toBe("ready");
    expect(row(app, second).failureReason).toBe("Waiting for a free worker slot on host-a");
    await app.close();
  });

  it("does not let a task blocked on a full host hold up a later task that fits another host", async () => {
    const { app, a, b, project } = await setup({ aLimit: 1 });
    // Occupy A's only slot; the first queued task is pinned to A, the second is not.
    app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        issueNumber: 1,
        title: "running",
        status: "in_progress",
        workerHostId: a,
      })
      .run();
    const [pinned, free] = queue(app, project.id, 2);
    app.db
      .update(tasks)
      .set({ body: `Host: ${a}\npinned` })
      .where(eq(tasks.id, pinned))
      .run();

    await dispatchQueuedTasks(app);

    expect(row(app, pinned).status).toBe("ready");
    expect(row(app, free).status).toBe("in_progress");
    expect(row(app, free).workerHostId).toBe(b);
    await app.close();
  });

  it("still answers `cap` and ends the sweep when the global cap is full but host slots are free", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "1";
    const { app, a, project } = await setup({ aLimit: 5 });
    const ids = queue(app, project.id, 3);

    await dispatchQueuedTasks(app);

    expect(ids.map((id) => row(app, id).status)).toEqual(["in_progress", "ready", "ready"]);
    expect(row(app, ids[0]).workerHostId).toBe(a);
    // Nothing was held for a host slot: the queue is simply behind the global cap.
    expect(row(app, ids[1]).dispatchHeld).toBe(false);
    expect(row(app, ids[1]).failureReason).toBeNull();
    await app.close();
  });

  it("holds a queued Retry on a full host and starts it once the slot frees", async () => {
    // The project lives on A, so a retry resumes there.
    const app = await buildApp();
    const a = await addHost(app, "host-a", 0, 1);
    const [project] = app.db
      .insert(projects)
      .values({ name: "retry-slots", cwd: "/srv/a/proj", hostId: a, placement: "pinned" })
      .returning()
      .all();
    const backend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      resumeTaskWorktree: vi.fn().mockResolvedValue({ created: true, path: "/srv/a/proj/wt" }),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(backend);
    const [running] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        issueNumber: 1,
        title: "running",
        status: "in_progress",
        workerHostId: a,
      })
      .returning()
      .all();
    const [retry] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        issueNumber: 2,
        title: "retry",
        status: "ready",
        queuedAt: new Date(),
        resumeQueued: true,
        branchName: "mullion/task-2-retry",
        worktreePath: "/srv/a/proj/.mullion-worktrees/x",
      })
      .returning()
      .all();

    await dispatchQueuedTasks(app);
    expect(row(app, retry.id).status).toBe("ready");
    expect(row(app, retry.id).failureReason).toBe("Waiting for a free worker slot on host-a");
    expect(row(app, retry.id).dispatchFailingSince).toBeNull();

    app.db.update(tasks).set({ status: "done" }).where(eq(tasks.id, running.id)).run();
    await dispatchQueuedTasks(app);
    const started = row(app, retry.id);
    expect(started.status).toBe("in_progress");
    expect(started.workerHostId).toBe(a);
    expect(started.resumeQueued).toBe(false);
    await app.close();
  });

  // #4916 — auto-claim asks the same check as the start.
  it("keeps ready tasks of a full host in ready over several sweeps, and takes one per freed slot", async () => {
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_POLL_INTERVAL = "1";
    const { app, a, b, project } = await setup({ aLimit: 1 });
    const [running] = app.db
      .insert(tasks)
      .values({ projectId: project.id, title: "r", status: "in_progress", workerHostId: a })
      .returning()
      .all();
    const ready = [a, a, a, b!].map(
      (host, i) =>
        app.db
          .insert(tasks)
          .values({
            projectId: project.id,
            title: `t${i}`,
            body: `Host: ${host}`,
            status: "ready",
            boardOrder: i,
          })
          .returning()
          .all()[0].id,
    );
    const statuses = () => ready.map((id) => row(app, id).status);

    vi.useFakeTimers();
    const stop = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(statuses()).toEqual(["ready", "ready", "ready", "in_progress"]);
    expect(row(app, ready[3]).workerHostId).toBe(b);

    app.db.update(tasks).set({ status: "done" }).where(eq(tasks.id, running.id)).run();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(statuses()).toEqual(["in_progress", "ready", "ready", "in_progress"]);

    stop();
    await app.close();
    delete process.env.MULLION_TASK_MASTER_ENABLED;
    delete process.env.MULLION_TASK_POLL_INTERVAL;
  });
});
