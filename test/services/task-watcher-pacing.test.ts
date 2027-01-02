// #4159 — auto-claim paced by host load, provider quota and rate-limit parks,
// driven through the watcher sweep against a real DB and the real enqueueTask.
// Stubbed: dispatch, the plugin's own watcher, the repo and token lookups, and
// the host's own load reading.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type * as GitHubIntegrationModule from "../../src/services/github-integration.js";
import type * as HostCapacityModule from "../../src/services/host-capacity.js";
import type * as HostLoadModule from "../../src/services/host-load.js";
import type * as RunwayQuarantineModule from "../../src/services/runway-quarantine.js";
import { resetSettings } from "../helpers/stored-settings.js";

const load = vi.hoisted(() => ({ perCore: 0, measured: false, container: false }));
// test/setup.ts pins both off for every other suite.
vi.unmock("../../src/services/task-claim-pacing-load.js");
vi.mock("../../src/services/host-container.js", () => ({
  inLinuxContainer: () => load.container,
}));
// No sampler: a real sample taken before a test stubs os.cpus would make the
// reading depend on how long the run took and how busy this machine was.
vi.mock("../../src/services/host-load.js", async (importOriginal) => ({
  ...(await importOriginal<typeof HostLoadModule>()),
  startHostLoadSampling: () => () => {},
}));
// The poll would drop the seeded quota reading: no Runway is configured here.
vi.mock("../../src/services/runway-quarantine.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RunwayQuarantineModule>();
  return { ...actual, pollRunwayQuota: vi.fn(async () => {}) };
});
vi.mock("../../src/services/host-capacity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof HostCapacityModule>();
  return {
    ...actual,
    measureHostCapacity: vi.fn((app) =>
      load.measured
        ? actual.measureHostCapacity(app)
        : {
            platform: "linux",
            logicalCores: 4,
            loadAverage1m: load.perCore * 4,
            memory: { totalBytes: 2, freeBytes: 1 },
            sessions: { tracked: 0, alive: 0 },
          },
    ),
  };
});
// The real sweep, with the start itself stubbed: no worktree, no PTY.
const { start } = vi.hoisted(() => ({
  start: async (app: FastifyInstance, id: number, opts: { onReserved(host: string): void }) => {
    const { tasks } = await import("../../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    app.db.update(tasks).set({ status: "in_progress" }).where(eq(tasks.id, id)).run();
    opts.onReserved("local");
    return { ok: true };
  },
}));
vi.mock("../../src/services/task-claim-dispatch.js", () => ({ dispatchClaimedTask: start }));
vi.mock("../../src/services/task-claim-retry.js", () => ({ dispatchQueuedRetry: start }));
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
const { tasks, projects } = await import("../../src/db/schema.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { applyRunwaySnapshot, resetRunwayQuarantine } =
  await import("../../src/services/runway-quarantine.js");
const { claimPacingReason } = await import("../../src/services/task-claim-pacing-sweep.js");
const { PROJECT_SLOT_WAIT_DETAIL, RATE_LIMIT_PARK_REASON } =
  await import("../../src/shared/constants.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-watcher-pacing-test-${process.pid}.db`);
const HOUR = 3_600_000;

describe("auto-claim pacing (#4159)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cleanup: (() => void) | null = null;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_MAX_CONCURRENT = "3";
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

  afterEach(async () => {
    cleanup?.();
    cleanup = null;
    vi.useRealTimers();
    load.perCore = 0;
    load.measured = false;
    load.container = false;
    vi.restoreAllMocks();
    resetRunwayQuarantine();
    app.db.delete(tasks).run();
    app.db.delete(projects).run();
    await resetSettings(app);
  });

  /** A project with `count` ready tasks. */
  function setup(count = 3) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-watcher-pacing-"));
    const [project] = app.db
      .insert(projects)
      .values({ name: `p-${crypto.randomBytes(4).toString("hex")}`, cwd })
      .returning({ id: projects.id })
      .all();
    const ready = Array.from({ length: count }, (_, i) =>
      insertTask(project.id, { boardOrder: i }),
    );
    return { projectId: project.id, ready };
  }

  function insertTask(projectId: number, overrides: Partial<typeof tasks.$inferInsert> = {}) {
    const [row] = app.db
      .insert(tasks)
      .values({ projectId, title: "t", status: "ready", boardOrder: 1, ...overrides })
      .returning({ id: tasks.id })
      .all();
    return row.id;
  }

  function statuses(ids: number[]) {
    return ids.map((id) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!.status);
  }

  function quota(pctUsed: number) {
    applyRunwaySnapshot(app, {
      fetchedAt: new Date(),
      cards: [
        {
          providerId: "anthropic",
          windowType: "weekly",
          pctUsed,
          usedValue: null,
          limitValue: null,
          isUnlimited: false,
          resetAt: null,
          stale: false,
          errorType: null,
        },
      ],
    });
  }

  async function runOneSweep() {
    vi.useFakeTimers();
    cleanup = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(10_000);
  }

  it("claims as before when every signal is clear", async () => {
    const { ready } = setup(4);
    load.perCore = 0.9;
    quota(79);

    await runOneSweep();

    expect(statuses(ready)).toEqual(["in_progress", "in_progress", "in_progress", "ready"]);
    expect(ready.map((id) => claimPacingReason(app, id))).toEqual([null, null, null, null]);
  });

  it.each([
    [0.5, ["in_progress", "in_progress", "in_progress"]],
    [0.96, ["ready", "ready", "ready"]],
  ])(
    "in a container, ignores the load average with %s of the cores busy (#4563)",
    async (busy, expected) => {
      const { ready } = setup();
      load.measured = true;
      load.container = true;
      const platform = process.platform;
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const times = { user: busy * 100_000, nice: 0, sys: 0, irq: 0, idle: (1 - busy) * 100_000 };
      vi.spyOn(os, "cpus").mockReturnValue(
        Array.from({ length: 4 }, () => ({ times }) as os.CpuInfo),
      );
      vi.spyOn(os, "availableParallelism").mockReturnValue(4);
      vi.spyOn(os, "loadavg").mockReturnValue([1000, 1000, 1000]);

      try {
        await runOneSweep();
      } finally {
        Object.defineProperty(process, "platform", { value: platform, configurable: true });
      }

      expect(statuses(ready)).toEqual(expected);
    },
  );

  it("does not pace a queued round, which is work already started", async () => {
    const { projectId, ready } = setup(1);
    const queued = insertTask(projectId, {
      branchName: "mullion/task-queued-round",
      resumeQueued: true,
      boardOrder: 2,
    });
    load.perCore = 2;

    await runOneSweep();

    expect(statuses([...ready, queued])).toEqual(["ready", "in_progress"]);
  });

  it("claims nothing onto a loaded host, and resumes once the load drops", async () => {
    const { ready } = setup();
    load.perCore = 1.3;

    await runOneSweep();

    expect(statuses(ready)).toEqual(["ready", "ready", "ready"]);
    expect(claimPacingReason(app, ready[0])).toBe("host load 1.3 per core");

    load.perCore = 0.5;
    await vi.advanceTimersByTimeAsync(10_000);

    expect(statuses(ready)).toEqual(["in_progress", "in_progress", "in_progress"]);
    expect(claimPacingReason(app, ready[0])).toBeNull();
  });

  it("claims one task per sweep for an agent near its quota", async () => {
    const { ready } = setup();
    quota(85);
    vi.useFakeTimers();
    cleanup = startTaskWatcher(app);
    // Just past the first sweep (the watcher's initial delay), before the next.
    while (statuses(ready)[0] === "ready") await vi.advanceTimersByTimeAsync(100);

    expect(statuses(ready)).toEqual(["in_progress", "ready", "ready"]);
    expect(claimPacingReason(app, ready[1])).toBe("claude quota at 85%");
  });

  it("claims nothing for an agent with two rate-limit parks, but still resumes one", async () => {
    const { projectId, ready } = setup(2);
    const parkedFor = (ms: number) =>
      insertTask(projectId, {
        failureReason: RATE_LIMIT_PARK_REASON,
        rateLimitUntil: new Date(Date.now() + ms),
        branchName: `mullion/task-parked-${ms}`,
        resumeQueued: true,
      });
    parkedFor(HOUR);
    parkedFor(2 * HOUR);
    // A slot wait from before pacing took over is dropped.
    app.db
      .update(tasks)
      .set({ failureReason: PROJECT_SLOT_WAIT_DETAIL, dispatchHeld: true })
      .where(eq(tasks.id, ready[0]))
      .run();
    const due = parkedFor(-HOUR);
    // Another agent is not held back.
    const other = insertTask(projectId, { agent: "codex", boardOrder: 9 });

    await runOneSweep();

    expect(statuses(ready)).toEqual(["ready", "ready"]);
    expect(statuses([due, other])).toEqual(["in_progress", "in_progress"]);
    expect(claimPacingReason(app, ready[0])).toBe("2 claude tasks waiting on a rate limit");
    expect(app.db.select().from(tasks).where(eq(tasks.id, ready[0])).get()!.dispatchHeld).toBe(
      false,
    );
    cleanup?.();
    cleanup = null;
    vi.useRealTimers();
    const list = await app.inject({ method: "GET", url: "/api/tasks" });
    expect(list.json().find((t: { id: number }) => t.id === ready[0])).toMatchObject({
      failureReason: null,
      claimPacingReason: "2 claude tasks waiting on a rate limit",
    });
  });

  it("does not count a cancelled task's leftover park", async () => {
    const { projectId, ready } = setup(1);
    for (let i = 0; i < 2; i++) {
      insertTask(projectId, { status: "cancelled", rateLimitUntil: new Date(Date.now() + HOUR) });
    }

    await runOneSweep();

    expect(statuses(ready)).toEqual(["in_progress"]);
    expect(claimPacingReason(app, ready[0])).toBeNull();
  });

  it("reports the reason on GET /api/tasks", async () => {
    const { ready } = setup(1);
    load.perCore = 2;
    await runOneSweep();
    cleanup?.();
    cleanup = null;
    vi.useRealTimers();

    const list = await app.inject({ method: "GET", url: "/api/tasks" });
    const one = await app.inject({ method: "GET", url: `/api/tasks/${ready[0]}` });

    expect(list.json()[0].claimPacingReason).toBe("host load 2.0 per core");
    expect(one.json().claimPacingReason).toBe("host load 2.0 per core");
  });
});
