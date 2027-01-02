// Issue #4332 — a worktree create that is still pending on one host must not
// hold up dispatch to the others. Driven through `dispatchQueuedTasks`.
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq, ne } from "drizzle-orm";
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

const { buildApp } = await import("../../src/app.js");
const { closeDb, getDb } = await import("../../src/db/client.js");
const { dispatchQueuedTasks, resetDispatchBackoffForTests, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { tasks, projects, hosts, settings } = await import("../../src/db/schema.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const hostGitModule = await import("../../src/services/host-git.js");

const tmpDb = path.join(os.tmpdir(), `task-dispatch-hosts-test-${process.pid}.db`);
type App = Awaited<ReturnType<typeof buildApp>>;

describe("dispatch with a slow host (#4332)", () => {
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
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetDispatchBackoffForTests();
    resetDispatchStateForTests();
    getDb().delete(tasks).run();
    getDb().delete(projects).run();
    getDb().delete(settings).run();
    getDb().delete(hosts).where(ne(hosts.id, "local")).run();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  async function addHost(app: App, name: string) {
    const res = await seedHostResponse(app, { name, baseUrl: "http://127.0.0.1:1", token: "t" });
    const hostId = res.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    app.hostCapacityTracker?.record(hostId, {
      platform: "linux",
      logicalCores: 8,
      loadAverage1m: 0,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    return hostId;
  }

  // Worktree creates on host A stay pending until `release()`.
  async function setup() {
    const app = await buildApp();
    const a = await addHost(app, "host-a");
    const b = await addHost(app, "host-b");
    const [project] = app.db
      .insert(projects)
      .values({
        name: "slow",
        cwd: "/srv/local-proj",
        hostId: "local",
        placement: "auto",
        hostCwds: JSON.stringify({ [a]: "/srv/a/proj", [b]: "/srv/b/proj" }),
      })
      .returning()
      .all();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const createWorktree = vi.fn(
      async (baseCwd: string, _b: string, _r: unknown, name?: string) => {
        if (baseCwd.startsWith("/srv/a/")) await gate;
        return {
          created: true as const,
          path: `${baseCwd}/.mullion-worktrees/${name ?? "mullion-task-x"}`,
          branch: "x",
        };
      },
    );
    const backend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      createWorktree,
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(backend);
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "origin/main", sha: "deadbeefcafe" },
    });
    let issue = 100;
    const queue = (host: "host-a" | "host-b") => {
      const hostId = host === "host-a" ? a : b;
      const [row] = app.db
        .insert(tasks)
        .values({
          projectId: project.id,
          issueNumber: ++issue,
          title: "t",
          body: `Host: ${hostId}`,
          status: "ready",
          queuedAt: new Date(),
          boardOrder: issue,
        })
        .returning()
        .all();
      return row.id;
    };
    return { app, queue, release, createWorktree };
  }

  const row = (app: App, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).all()[0];

  const started = (app: App, id: number) =>
    vi.waitFor(() => expect(row(app, id).sessionId).not.toBeNull(), { timeout: 5000 });

  it("starts a task for another host, and keeps the slow host to one create", async () => {
    const { app, queue, release, createWorktree } = await setup();
    const first = queue("host-a");
    const sameHost = queue("host-a");
    const otherHost = queue("host-b");

    const sweep = dispatchQueuedTasks(app);
    await started(app, otherHost);
    expect(row(app, otherHost).status).toBe("in_progress");
    expect(row(app, first).sessionId).toBeNull();
    expect(row(app, sameHost).status).toBe("ready");

    // A later trigger sweeps at once, without dispatching anything twice.
    const later = queue("host-b");
    await dispatchQueuedTasks(app);
    expect(row(app, later).sessionId).not.toBeNull();
    expect(createWorktree).toHaveBeenCalledTimes(3);

    release();
    await sweep;
    expect(row(app, first).sessionId).not.toBeNull();
    expect(row(app, sameHost).sessionId).not.toBeNull();
    expect(createWorktree).toHaveBeenCalledTimes(4);
    await app.close();
  });

  it("counts a pending create against the limit", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "2";
    const { app, queue, release } = await setup();
    const first = queue("host-a");
    const second = queue("host-b");
    const third = queue("host-b");

    const sweep = dispatchQueuedTasks(app);
    await started(app, second);
    await dispatchQueuedTasks(app);
    expect(row(app, first).status).toBe("in_progress");
    expect(row(app, third).status).toBe("ready");

    release();
    await sweep;
    expect(row(app, third).status).toBe("ready");
    await app.close();
  });

  it("does not skip the watcher's next tick while a create is pending", async () => {
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    const { app, queue, release } = await setup();
    const first = queue("host-a");
    const interval = app.config.MULLION_TASK_POLL_INTERVAL * 1000;

    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    const stop = startTaskWatcher(app);
    try {
      await vi.advanceTimersByTimeAsync(interval * 2 + 10_000);
      // Inserted with no transition, so only a later tick can dispatch it.
      const second = queue("host-b");
      await vi.advanceTimersByTimeAsync(interval * 2);
      vi.useRealTimers();
      await started(app, second);
      expect(row(app, first).sessionId).toBeNull();
    } finally {
      vi.useRealTimers();
      stop();
    }
    release();
    await started(app, first);
    await app.close();
  });
});
