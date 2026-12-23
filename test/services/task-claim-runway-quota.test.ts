import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";

// No real systemd/pty, real git.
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
const { closeDb } = await import("../../src/db/client.js");
const { tasks } = await import("../../src/db/schema.js");
const { applySettingsPatch } = await import("../../src/services/settings.js");
const { enqueueTask } = await import("../../src/services/task-claim.js");
const { enqueueRetry } = await import("../../src/services/task-retry.js");
const { dispatchQueuedTasks, resetDispatchBackoffForTests, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { countOccupiedSlots } = await import("../../src/services/task-watcher.js");
const { isQuotaHoldDetail, resolveQuarantinedTaskTarget } =
  await import("../../src/services/task-runway-hold.js");
const { applyRunwaySnapshot, resetRunwayQuarantine } =
  await import("../../src/services/runway-quarantine.js");
const { resetRunwayCache } = await import("../../src/services/runway-client.js");
const { createTaskGitRepo, createTaskProject, insertFailedTaskWithPreservedBranch } =
  await import("../helpers/task-retry-fixture.js");

const tmpDb = path.join(os.tmpdir(), `task-claim-runway-quota-${process.pid}.db`);

function snapshot(
  cards: Array<{
    providerId: string;
    pctUsed?: number | null;
    resetAt?: string | null;
  }>,
  fetchedAt = new Date(),
) {
  return {
    fetchedAt,
    cards: cards.map((card) => ({
      providerId: card.providerId,
      windowType: "weekly",
      pctUsed: card.pctUsed ?? null,
      usedValue: null,
      limitValue: null,
      isUnlimited: false,
      resetAt: card.resetAt ? new Date(card.resetAt) : null,
      stale: false,
      errorType: null,
    })),
  };
}

describe("Runway quota gate at task dispatch (issue #4020)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MAX_CONCURRENT = "1000";
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });
  beforeEach(() => {
    resetRunwayQuarantine();
    resetRunwayCache();
    resetDispatchBackoffForTests();
    resetDispatchStateForTests();
  });
  afterEach(() => {
    resetRunwayQuarantine();
    resetRunwayCache();
    resetDispatchBackoffForTests();
    resetDispatchStateForTests();
    vi.restoreAllMocks();
  });

  async function setup(
    defaultAgent = "claude",
    providerMap: Record<string, string | string[]> = { anthropic: "claude", openai: "codex" },
  ) {
    const app = await buildApp();
    applySettingsPatch(app, {
      runway: {
        providerMap,
        pollSeconds: 60,
        headroomPercent: 0,
      },
    });
    const cwd = createTaskGitRepo("task-claim-runway-quota-repo-");
    const projectId = await createTaskProject(app, cwd, `runway-quota-${Date.now()}`);
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { defaultAgent },
    });
    return { app, cwd, projectId };
  }

  function advancePast(ms: number) {
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(realNow + ms);
    return realNow + ms;
  }

  it("gates a parked round on its roundModels provider, not the claim's (#4165)", async () => {
    const { app } = await setup("opencode", { xai: "opencode/xai" });
    try {
      applySettingsPatch(app, {
        taskMaster: { roundModels: { suggestions: { opencode: "xai/grok" } } },
      });
      applyRunwaySnapshot(app, snapshot([{ providerId: "xai", pctUsed: 100 }]));
      const task = {
        modelOverride: null,
        body: null,
        resumeSeedPrompt: "ROUND",
        resumeRoundReason: "suggestions" as const,
      };
      // An unconfigured claim model is checked against every mapped provider,
      // so pin it to an unexhausted one.
      applySettingsPatch(app, { opencode: { implementerModel: "openrouter/m" } });

      expect(resolveQuarantinedTaskTarget(app, "opencode", task)?.target).toBe("opencode/xai");
      expect(
        resolveQuarantinedTaskTarget(app, "opencode", { ...task, resumeSeedPrompt: null }),
      ).toBeNull();
    } finally {
      applySettingsPatch(app, {
        taskMaster: { roundModels: {} },
        opencode: { implementerModel: null },
      });
      await app.close();
    }
  });

  it("holds a newly exhausted auto-claimed task, dispatches another agent in the same sweep, then dispatches and clears when lifted", async () => {
    const { app, cwd, projectId } = await setup("claude");
    try {
      const [claudeTask] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 201,
          title: "claude task",
          body: "details",
          status: "ready",
        })
        .returning()
        .all();
      const [codexTask] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 202,
          title: "codex task",
          body: "Agent: codex\n\ndetails",
          status: "ready",
        })
        .returning()
        .all();

      expect((await enqueueTask(app, claudeTask.id, { auto: true })).ok).toBe(true);
      expect((await enqueueTask(app, codexTask.id, { auto: true })).ok).toBe(true);

      // Ensure the quarantine timestamp is strictly later than queuedAt.
      const queuedAt = app.db
        .select({ queuedAt: tasks.queuedAt })
        .from(tasks)
        .where(eq(tasks.id, claudeTask.id))
        .get()!.queuedAt!;
      vi.spyOn(Date, "now").mockReturnValue(queuedAt.getTime() + 1_000);
      vi.setSystemTime(new Date(queuedAt.getTime() + 1_000));

      const resetAt = new Date(queuedAt.getTime() + 48 * 60 * 60 * 1000).toISOString();
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100, resetAt }]));
      vi.useRealTimers();

      await dispatchQueuedTasks(app);

      const [claudeRow] = app.db.select().from(tasks).where(eq(tasks.id, claudeTask.id)).all();
      const [codexRow] = app.db.select().from(tasks).where(eq(tasks.id, codexTask.id)).all();

      expect(claudeRow.status).toBe("claimed");
      expect(claudeRow.sessionId).toBeNull();
      expect(claudeRow.dispatchHeld).toBe(true);
      expect(claudeRow.dispatchFailingSince).toBeNull();
      expect(claudeRow.failureReason).toBe(
        `Waiting for claude quota: anthropic quota exhausted, resets ${resetAt}`,
      );
      expect(codexRow.status).toBe("in_progress");
      // Only the running codex task occupies a slot.
      expect(countOccupiedSlots(app)).toBe(1);

      // Snapshot recovers: next sweep dispatches claudeTask and clears the detail.
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 20, resetAt }]));
      await dispatchQueuedTasks(app);

      const [startedClaude] = app.db.select().from(tasks).where(eq(tasks.id, claudeTask.id)).all();
      expect(startedClaude.status).toBe("in_progress");
      expect(startedClaude.sessionId).not.toBeNull();
      expect(startedClaude.failureReason).toBeNull();
      expect(startedClaude.dispatchHeld).toBe(false);
    } finally {
      vi.useRealTimers();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    }
  });

  it("formats resetAt=null as 'when Runway reports room' and never fails after 6h give-up window", async () => {
    const { app, cwd, projectId } = await setup("claude");
    try {
      const [task] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 203,
          title: "long quota wait",
          body: "details",
          status: "ready",
        })
        .returning()
        .all();

      expect((await enqueueTask(app, task.id, { auto: true })).ok).toBe(true);

      const queuedAt = app.db
        .select({ queuedAt: tasks.queuedAt })
        .from(tasks)
        .where(eq(tasks.id, task.id))
        .get()!.queuedAt!;
      const later = new Date(queuedAt.getTime() + 1_000);
      vi.setSystemTime(later);
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100 }], later));
      vi.useRealTimers();

      await dispatchQueuedTasks(app);

      const [heldRow] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(heldRow.status).toBe("claimed");
      expect(heldRow.dispatchHeld).toBe(true);
      expect(heldRow.dispatchFailingSince).toBeNull();
      expect(heldRow.failureReason).toBe(
        "Waiting for claude quota: anthropic quota exhausted, resets when Runway reports room",
      );

      // Even if a stale dispatchFailingSince existed 7h ago, a quota hold is
      // never failed by the 6h give-up clock.
      const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60 * 1000);
      app.db
        .update(tasks)
        .set({ dispatchFailingSince: sevenHoursAgo })
        .where(eq(tasks.id, task.id))
        .run();
      advancePast(7 * 60 * 60 * 1000);
      applyRunwaySnapshot(
        app,
        snapshot([
          {
            providerId: "anthropic",
            pctUsed: 100,
            resetAt: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
          },
        ]),
      );

      await dispatchQueuedTasks(app);

      const [stillHeld] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(stillHeld.status).toBe("claimed");
      expect(stillHeld.dispatchHeld).toBe(true);
      expect(stillHeld.dispatchFailingSince).toBeNull();
    } finally {
      vi.useRealTimers();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    }
  });

  it("keeps the manual claim override during the same quarantine, and holds if it lifts and returns", async () => {
    const { app, cwd, projectId } = await setup("claude");
    try {
      const baseTime = Date.now();
      const resetAt = new Date(baseTime + 48 * 60 * 60 * 1000).toISOString();
      vi.setSystemTime(new Date(baseTime));
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100, resetAt }]));

      const [manualTask] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 204,
          title: "manual override",
          body: "details",
          status: "ready",
        })
        .returning()
        .all();

      // Auto-claim is refused, manual claim is accepted.
      expect((await enqueueTask(app, manualTask.id, { auto: true })).ok).toBe(false);
      vi.setSystemTime(new Date(baseTime + 1_000));
      expect((await enqueueTask(app, manualTask.id, { auto: false })).ok).toBe(true);
      vi.useRealTimers();

      // Dispatches normally because quarantine.since <= task.queuedAt.
      await dispatchQueuedTasks(app);
      const [dispatched] = app.db.select().from(tasks).where(eq(tasks.id, manualTask.id)).all();
      expect(dispatched.status).toBe("in_progress");
      expect(dispatched.dispatchHeld).toBe(false);

      // Now test lift-and-return on a second manual task queued during the first quarantine.
      const [liftedTask] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 205,
          title: "lift and return",
          body: "details",
          status: "ready",
        })
        .returning()
        .all();
      vi.setSystemTime(new Date(baseTime + 2_000));
      expect((await enqueueTask(app, liftedTask.id, { auto: false })).ok).toBe(true);

      // Quarantine lifts, then comes back with a new `since` > queuedAt.
      vi.setSystemTime(new Date(baseTime + 3_000));
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 10, resetAt }]));
      vi.setSystemTime(new Date(baseTime + 4_000));
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100, resetAt }]));
      vi.useRealTimers();

      await dispatchQueuedTasks(app);
      const [reheld] = app.db.select().from(tasks).where(eq(tasks.id, liftedTask.id)).all();
      expect(reheld.status).toBe("claimed");
      expect(reheld.dispatchHeld).toBe(true);
    } finally {
      vi.useRealTimers();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    }
  });

  it("re-stamps since and re-holds when a quarantine expires via resetAt without a healthy snapshot in between", async () => {
    const { app, cwd, projectId } = await setup("claude");
    try {
      const t0 = Math.floor(Date.now() / 1000) * 1000;
      const firstResetAt = new Date(t0 + 60 * 60 * 1000).toISOString();
      const secondResetAt = new Date(t0 + 3 * 60 * 60 * 1000).toISOString();

      vi.setSystemTime(new Date(t0));
      applyRunwaySnapshot(
        app,
        snapshot([{ providerId: "anthropic", pctUsed: 100, resetAt: firstResetAt }]),
      );

      const [task] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 209,
          title: "manual before reset expiry",
          body: "details",
          status: "ready",
        })
        .returning()
        .all();
      vi.setSystemTime(new Date(t0 + 30 * 60 * 1000));
      expect((await enqueueTask(app, task.id, { auto: false })).ok).toBe(true);

      // Next snapshot lands after firstResetAt (no healthy snapshot in between)
      // and reports the provider exhausted again.
      vi.setSystemTime(new Date(t0 + 65 * 60 * 1000));
      applyRunwaySnapshot(
        app,
        snapshot([{ providerId: "anthropic", pctUsed: 100, resetAt: secondResetAt }]),
      );
      vi.useRealTimers();

      await dispatchQueuedTasks(app);
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(row.status).toBe("claimed");
      expect(row.dispatchHeld).toBe(true);
    } finally {
      vi.useRealTimers();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    }
  });

  it("treats a manual claim in the same second as the quarantine as an override", async () => {
    const { app, cwd, projectId } = await setup("claude");
    try {
      const secStart = Math.floor(Date.now() / 1000) * 1000;
      const resetAt = new Date(secStart + 48 * 60 * 60 * 1000).toISOString();

      vi.setSystemTime(new Date(secStart + 400));
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100, resetAt }]));

      const [task] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 210,
          title: "same-second manual override",
          body: "details",
          status: "ready",
        })
        .returning()
        .all();
      vi.setSystemTime(new Date(secStart + 800));
      expect((await enqueueTask(app, task.id, { auto: false })).ok).toBe(true);
      vi.useRealTimers();

      await dispatchQueuedTasks(app);
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(row.status).toBe("in_progress");
      expect(row.dispatchHeld).toBe(false);
    } finally {
      vi.useRealTimers();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    }
  });

  it("does not misclassify unrelated Waiting for details as quota holds", () => {
    expect(isQuotaHoldDetail("Waiting for API quota: handle 429 to close")).toBe(false);
    expect(isQuotaHoldDetail("Waiting for worker slot on quota: x")).toBe(false);
    expect(
      isQuotaHoldDetail(
        "Waiting for claude quota: anthropic quota exhausted, resets when Runway reports room",
      ),
    ).toBe(true);
  });

  it("holds a queued retry when its agent becomes exhausted after enqueue, then dispatches when lifted", async () => {
    const { app, cwd, projectId } = await setup("claude");
    try {
      const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 206);
      expect((await enqueueRetry(app, task.id)).ok).toBe(true);

      const queuedAt = app.db
        .select({ queuedAt: tasks.queuedAt })
        .from(tasks)
        .where(eq(tasks.id, task.id))
        .get()!.queuedAt!;
      const resetAt = new Date(queuedAt.getTime() + 48 * 60 * 60 * 1000).toISOString();
      vi.setSystemTime(new Date(queuedAt.getTime() + 1_000));
      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 100, resetAt }]));
      vi.useRealTimers();

      await dispatchQueuedTasks(app);

      const [heldRow] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(heldRow.status).toBe("claimed");
      expect(heldRow.resumeQueued).toBe(true);
      expect(heldRow.dispatchHeld).toBe(true);
      expect(heldRow.failureReason).toBe(
        `Waiting for claude quota: anthropic quota exhausted, resets ${resetAt}`,
      );

      applyRunwaySnapshot(app, snapshot([{ providerId: "anthropic", pctUsed: 10, resetAt }]));
      await dispatchQueuedTasks(app);

      const [startedRow] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(startedRow.status).toBe("in_progress");
      expect(startedRow.failureReason).toBeNull();
      expect(startedRow.dispatchHeld).toBe(false);
    } finally {
      vi.useRealTimers();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    }
  });

  it("holds an opencode task only when its resolved provider target or opencode itself is quarantined", async () => {
    const { app, cwd, projectId } = await setup("opencode", {
      xai: "opencode/xai",
      "opencode-go": "opencode/opencode-go",
    });
    try {
      const [xaiTask] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 207,
          title: "opencode xai task",
          body: "details",
          modelOverride: "xai/grok-4",
          status: "ready",
        })
        .returning()
        .all();
      const [goTask] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 208,
          title: "opencode go task",
          body: "details",
          modelOverride: "opencode-go/glm",
          status: "ready",
        })
        .returning()
        .all();

      expect((await enqueueTask(app, xaiTask.id, { auto: true })).ok).toBe(true);
      expect((await enqueueTask(app, goTask.id, { auto: true })).ok).toBe(true);

      const queuedAt = app.db
        .select({ queuedAt: tasks.queuedAt })
        .from(tasks)
        .where(eq(tasks.id, xaiTask.id))
        .get()!.queuedAt!;
      const resetAt = new Date(queuedAt.getTime() + 48 * 60 * 60 * 1000).toISOString();
      vi.setSystemTime(new Date(queuedAt.getTime() + 1_000));
      applyRunwaySnapshot(app, snapshot([{ providerId: "xai", pctUsed: 100, resetAt }]));
      vi.useRealTimers();

      await dispatchQueuedTasks(app);

      const [xaiRow] = app.db.select().from(tasks).where(eq(tasks.id, xaiTask.id)).all();
      const [goRow] = app.db.select().from(tasks).where(eq(tasks.id, goTask.id)).all();
      expect(xaiRow.status).toBe("claimed");
      expect(xaiRow.dispatchHeld).toBe(true);
      expect(xaiRow.failureReason).toBe(
        `Waiting for opencode/xai quota: xai quota exhausted, resets ${resetAt}`,
      );
      expect(goRow.status).toBe("in_progress");

      // A no-modelOverride opencode task is also held when any mapped
      // opencode/<provider> is quarantined.
      const [defaultModelTask] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 211,
          title: "opencode default model task",
          body: "details",
          status: "ready",
        })
        .returning()
        .all();
      vi.setSystemTime(new Date(queuedAt.getTime() - 1_000));
      app.db
        .update(tasks)
        .set({ status: "claimed", queuedAt: new Date(queuedAt.getTime() - 1_000) })
        .where(eq(tasks.id, defaultModelTask.id))
        .run();
      vi.useRealTimers();
      await dispatchQueuedTasks(app);
      const [defaultRow] = app.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, defaultModelTask.id))
        .all();
      expect(defaultRow.status).toBe("claimed");
      expect(defaultRow.dispatchHeld).toBe(true);

      // A bare `opencode` quarantine holds an opencode task regardless of its
      // model override.
      applySettingsPatch(app, {
        runway: {
          providerMap: { "opencode-all": "opencode" },
          pollSeconds: 60,
          headroomPercent: 0,
        },
      });
      const [bareTask] = app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber: 212,
          title: "opencode bare quarantine task",
          body: "details",
          modelOverride: "opencode-go/glm",
          status: "ready",
        })
        .returning()
        .all();
      expect((await enqueueTask(app, bareTask.id, { auto: true })).ok).toBe(true);
      const bareQueuedAt = app.db
        .select({ queuedAt: tasks.queuedAt })
        .from(tasks)
        .where(eq(tasks.id, bareTask.id))
        .get()!.queuedAt!;
      vi.setSystemTime(new Date(bareQueuedAt.getTime() + 1_000));
      applyRunwaySnapshot(app, snapshot([{ providerId: "opencode-all", pctUsed: 100, resetAt }]));
      vi.useRealTimers();
      await dispatchQueuedTasks(app);
      const [bareRow] = app.db.select().from(tasks).where(eq(tasks.id, bareTask.id)).all();
      expect(bareRow.status).toBe("claimed");
      expect(bareRow.dispatchHeld).toBe(true);
      expect(bareRow.failureReason).toBe(
        `Waiting for opencode quota: opencode-all quota exhausted, resets ${resetAt}`,
      );
    } finally {
      vi.useRealTimers();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    }
  });
});
