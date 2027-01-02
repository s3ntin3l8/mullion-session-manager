// #4629 — the working sessions of a feature build count against the worker slots.
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import type { NotificationEvent } from "../../src/shared/types.js";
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
vi.mock("../../src/services/host-git.js", async (io) =>
  (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
);

const { buildApp } = await import("../../src/app.js");
const { closeDb, getDb } = await import("../../src/db/client.js");
const { createSessionRecord } = await import("../../src/services/session-lifecycle.js");
const { dispatchQueuedTasks, resetDispatchBackoffForTests, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { getTaskUsage, refreshUsageForEvent } = await import("../../src/services/task-usage.js");
const { getTaskStats } = await import("../../src/services/task-stats-query.js");
const { countSlots, SLOT_OFFER_MS } = await import("../../src/services/task-slot-usage.js");
const { refreshFeatureSlots } = await import("../../src/services/task-slot-refresh.js");
const { settleFeatureSlots } = await import("../../src/services/task-child-slots.js");
const { hasBusyChildren } = await import("../../src/services/task-feature-worker.js");
const { tasks, projects, hosts, sessions, sessionUsage, settings, taskParts, sessionMessages } =
  await import("../../src/db/schema.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const hostGitModule = await import("../../src/services/host-git.js");

const tmpDb = path.join(os.tmpdir(), `task-feature-slots-test-${process.pid}.db`);
type App = Awaited<ReturnType<typeof buildApp>>;

const working = { alive: true, activity: "working", agentTurnInFlight: true };
const finished = () => ({
  alive: true,
  activity: "idle",
  agentTurnInFlight: false,
  lastTurnEndedAt: Date.now(),
  workFinishedAt: Date.now(),
});

describe("worker slots of a feature build (#4629)", () => {
  /** What each session reports, by id; an absent one is working. */
  let live: Record<string, object | null> = {};
  let app: App;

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
    live = {};
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetDispatchBackoffForTests();
    resetDispatchStateForTests();
    getDb().delete(sessionMessages).run();
    getDb().delete(tasks).run();
    getDb().delete(sessions).run();
    getDb().delete(projects).run();
    getDb().delete(settings).run();
    getDb().delete(hosts).where(ne(hosts.id, "local")).run();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
    await app.close();
  });

  async function addHost(name: string, limit: number | null) {
    const res = await seedHostResponse(app, { name, baseUrl: "http://127.0.0.1:1", token: "t" });
    const hostId = res.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    app.hostCapacityTracker?.record(hostId, {
      platform: "linux",
      logicalCores: 8,
      loadAverage1m: name === "host-a" ? 0 : 3,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    app.db.update(hosts).set({ maxConcurrentTasks: limit }).where(eq(hosts.id, hostId)).run();
    return hostId;
  }

  async function setup(opts: { max?: number; aLimit?: number | null; withB?: boolean } = {}) {
    process.env.MULLION_TASK_MAX_CONCURRENT = String(opts.max ?? 20);
    app = await buildApp();
    const a = await addHost("host-a", opts.aLimit ?? null);
    const b = opts.withB ? await addHost("host-b", null) : "";
    app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, "local")).run();
    const [project] = app.db
      .insert(projects)
      .values({
        name: "feature",
        cwd: "/srv/local-proj",
        hostId: "local",
        placement: "auto",
        hostCwds: JSON.stringify({ [a]: "/srv/a/p", ...(b ? { [b]: "/srv/b/p" } : {}) }),
      })
      .returning()
      .all();
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(
      fakeSessionBackend({
        spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
        liveStatus: vi.fn(async (ids: string[]) =>
          Object.fromEntries(ids.map((id) => [id, (id in live ? live[id] : working) as never])),
        ),
        createWorktree: vi.fn(async (cwd: string, _b: string, _s: unknown, name?: string) => ({
          created: true,
          path: `${cwd}/.mullion-worktrees/${name ?? "x"}`,
          branch: name ?? "x",
        })),
      }),
    );
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "origin/main", sha: "deadbeefcafe" },
    });
    const orchestrator = app.db
      .insert(sessions)
      .values({ projectId: project.id, command: "bash", hostId: a })
      .returning()
      .get();
    const task = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "Epic",
        status: "in_progress",
        featureMode: true,
        sessionId: orchestrator.id,
        workerHostId: a,
        claimedAt: new Date(),
      })
      .returning()
      .get();
    return { a, b, project, task, orchestrator };
  }
  type Ctx = Awaited<ReturnType<typeof setup>>;

  function addPart(ctx: Ctx, key: string) {
    return app.db
      .insert(taskParts)
      .values({ taskId: ctx.task.id, key, title: key })
      .returning()
      .get();
  }

  function spawn(ctx: Ctx, partId: number, target?: { hostId: string }) {
    return createSessionRecord(app, {
      projectId: ctx.project.id,
      command: "bash",
      parentSessionId: ctx.orchestrator.id,
      partId,
      isolate: true,
      isolateBase: async () => ({ ok: true, baseRef: "origin/main" }),
      ...(target ? { target } : {}),
    });
  }

  function addNormalTasks(ctx: Ctx, n: number, status: "in_progress" | "ready") {
    return Array.from({ length: n }, (_, i) =>
      app.db
        .insert(tasks)
        .values({
          projectId: ctx.project.id,
          title: `t${i}`,
          body: "do it",
          status,
          ...(status === "in_progress" ? { workerHostId: ctx.a } : { queuedAt: new Date() }),
        })
        .returning()
        .get(),
    );
  }

  const part = (id: number) => app.db.select().from(taskParts).where(eq(taskParts.id, id)).get()!;
  const messages = () => app.db.select().from(sessionMessages).all();

  it("runs four children beside a waiting orchestrator under a host limit of 4", async () => {
    const ctx = await setup({ aLimit: 4 });
    const parts = ["1", "2", "3", "4", "5"].map((k) => addPart(ctx, k));
    for (const p of parts.slice(0, 4)) {
      expect(await spawn(ctx, p.id)).toMatchObject({ ok: true, row: { hostId: ctx.a } });
    }
    const fifth = await spawn(ctx, parts[4]!.id);
    expect(fifth).toMatchObject({ ok: false, reason: "no-free-slot" });
    expect(part(parts[4]!.id)).toMatchObject({ state: "planned", sessionId: null });
    expect(part(parts[4]!.id).slotWaitSince).not.toBeNull();
    expect(await hasBusyChildren(app, ctx.orchestrator.id)).toBe(true);

    live[String(ctx.orchestrator.id)] = finished();
    await refreshFeatureSlots(app);
    expect(countSlots(app.db).byHost.get(ctx.a)).toBe(4);
  });

  it("counts a part's child for its task, on a remote host too (#4817)", async () => {
    const ctx = await setup({ aLimit: 1 });
    const first = addPart(ctx, "1").id;
    const spawned = await spawn(ctx, first);
    if (!spawned.ok) throw new Error("spawn failed");
    const childId = spawned.row.id;
    expect(spawned.row.taskId).toBeNull();
    // The one refused for want of a slot, and the part already taken, leave no row.
    expect(await spawn(ctx, addPart(ctx, "2").id)).toMatchObject({ reason: "no-free-slot" });
    expect(await spawn(ctx, first)).toMatchObject({ reason: "invalid-options" });
    expect(app.db.select().from(sessionUsage).all()).toMatchObject([
      { sessionId: childId, taskId: ctx.task.id, role: "worker", roundReason: "part" },
    ]);

    const used = {
      inputTokens: 5,
      cacheCreationInputTokens: 2,
      cacheReadInputTokens: 9,
      outputTokens: 3,
    };
    const none = { ...used, inputTokens: 0, cacheCreationInputTokens: 0 };
    vi.mocked(sessionBackendModule.resolveBackend).mockReturnValue(
      fakeSessionBackend({
        getUsage: vi.fn().mockResolvedValue({
          ok: true,
          state: {
            file: "f",
            offset: 1,
            base: { ...none, cacheReadInputTokens: 0, outputTokens: 0 },
            current: used,
            recent: [],
            model: null,
          },
        }),
      }),
    );
    // The event path: the child's row has no `sessions.taskId` to go by.
    refreshUsageForEvent(app, {
      kind: "status_change",
      sessionId: String(childId),
      payload: { turnCompleted: true },
    } as unknown as NotificationEvent);
    await vi.waitFor(() => expect(getTaskUsage(app, ctx.task.id).byRoundReason.part).toEqual(used));

    app.db.update(tasks).set({ mergedAt: new Date() }).where(eq(tasks.id, ctx.task.id)).run();
    const { tokens } = getTaskStats(app, { days: 7, timeZone: "UTC" }).current;
    expect(tokens.byRound).toMatchObject([
      { role: "worker", roundReason: "part", taskCount: 1, newInput: 7, output: 3 },
    ]);
  });

  it("names the part of every child, also after it was started again (#4873)", async () => {
    const ctx = await setup();
    const { id } = addPart(ctx, "Schedule form");
    expect(await spawn(ctx, id)).toMatchObject({ ok: true });
    app.db
      .update(taskParts)
      .set({ state: "planned", sessionId: null, branch: null })
      .where(eq(taskParts.id, id))
      .run();
    expect(await spawn(ctx, id)).toMatchObject({ ok: true });
    const res = await app.inject({ url: `/api/tasks/${ctx.task.id}/usage` });
    expect(res.json().sessions).toMatchObject([
      { partTitle: "Schedule form" },
      { partTitle: "Schedule form" },
    ]);
    expect(res.json().sessions[0]).not.toHaveProperty("partId");
  });

  it("starts the fifth child on a second host", async () => {
    const ctx = await setup({ aLimit: 4, withB: true });
    const results = [];
    for (const key of ["1", "2", "3", "4", "5"]) {
      results.push(await spawn(ctx, addPart(ctx, key).id));
    }
    expect(results.map((r) => r.ok && r.row.hostId)).toEqual([ctx.a, ctx.a, ctx.a, ctx.a, ctx.b]);
  });

  it("keeps a named host, however free another one is", async () => {
    const ctx = await setup({ aLimit: 1, withB: true });
    expect(await spawn(ctx, addPart(ctx, "1").id, { hostId: ctx.a })).toMatchObject({ ok: true });
    const second = addPart(ctx, "2");
    expect(await spawn(ctx, second.id, { hostId: ctx.a })).toMatchObject({
      ok: false,
      reason: "no-free-slot",
    });
    expect(JSON.parse(part(second.id).slotNeeds!)).toMatchObject({ target: { hostId: ctx.a } });
    // Its wait is for that host: nothing is offered while it is full.
    await settleFeatureSlots(app);
    expect(messages()).toHaveLength(0);
  });

  it("starts one child with every slot taken, and refuses the second", async () => {
    const ctx = await setup({ max: 3, aLimit: 3 });
    addNormalTasks(ctx, 3, "in_progress");
    expect(await spawn(ctx, addPart(ctx, "1").id)).toMatchObject({ ok: true });
    const second = await spawn(ctx, addPart(ctx, "2").id);
    expect(second).toMatchObject({ ok: false, reason: "no-free-slot" });
    expect(second.ok === false && "detail" in second && second.detail).toContain('part "2"');
  });

  it("never gives two spawns the same last slot", async () => {
    const ctx = await setup({ max: 2 });
    await spawn(ctx, addPart(ctx, "1").id);
    const both = [addPart(ctx, "2"), addPart(ctx, "3")];
    const results = await Promise.all(both.map((p) => spawn(ctx, p.id)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(countSlots(app.db, { forTaskId: ctx.task.id }).total).toBe(2);
  });

  it("holds a freed slot for the waiting part, for ten minutes", async () => {
    const ctx = await setup({ max: 3 });
    const first = await spawn(ctx, addPart(ctx, "1").id);
    const [normal] = addNormalTasks(ctx, 1, "in_progress");
    addNormalTasks(ctx, 1, "in_progress");
    const waiting = addPart(ctx, "2");
    expect(await spawn(ctx, waiting.id)).toMatchObject({ ok: false, reason: "no-free-slot" });
    live[String(ctx.orchestrator.id)] = finished();
    await settleFeatureSlots(app);
    expect(messages()).toHaveLength(0);

    app.db.update(tasks).set({ status: "reviewing" }).where(eq(tasks.id, normal!.id)).run();
    const [queued] = addNormalTasks(ctx, 1, "ready");
    await settleFeatureSlots(app);
    await settleFeatureSlots(app);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]!.targetSessionId).toBe(ctx.orchestrator.id);
    // The child, the other task and the held slot: auto-claim finds no room.
    expect(first.ok).toBe(true);
    expect(countSlots(app.db).total).toBe(3);
    await dispatchQueuedTasks(app);
    const status = () => app.db.select().from(tasks).where(eq(tasks.id, queued!.id)).get()!.status;
    expect(status()).toBe("ready");

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + SLOT_OFFER_MS });
    await dispatchQueuedTasks(app);
    expect(status()).toBe("in_progress");
    expect(part(waiting.id)).toMatchObject({ slotWaitSince: null, slotOfferedAt: null });
    expect(messages()).toHaveLength(1);
  });

  it("lets the waiting part start in the slot held for it", async () => {
    const ctx = await setup({ max: 2 });
    const one = addPart(ctx, "1");
    const child = await spawn(ctx, one.id);
    const waiting = addPart(ctx, "2");
    addNormalTasks(ctx, 1, "in_progress");
    expect(await spawn(ctx, waiting.id)).toMatchObject({ ok: false });
    live[String(child.ok && child.row.id)] = finished();
    live[String(ctx.orchestrator.id)] = finished();
    await settleFeatureSlots(app);
    expect(part(waiting.id).slotOfferedAt).not.toBeNull();

    // The orchestrator woke to the message; the first child stays done.
    delete live[String(ctx.orchestrator.id)];
    expect(await spawn(ctx, waiting.id)).toMatchObject({ ok: true });
    expect(part(waiting.id)).toMatchObject({ slotWaitSince: null, childWorking: true });
  });

  it("offers one free slot to one waiting part of a build", async () => {
    const ctx = await setup({ max: 2 });
    await spawn(ctx, addPart(ctx, "1").id);
    const [normal] = addNormalTasks(ctx, 1, "in_progress");
    const waiting = [addPart(ctx, "2"), addPart(ctx, "3")];
    for (const p of waiting) await spawn(ctx, p.id);
    live[String(ctx.orchestrator.id)] = finished();
    app.db.update(tasks).set({ status: "reviewing" }).where(eq(tasks.id, normal!.id)).run();
    await settleFeatureSlots(app);
    await settleFeatureSlots(app);
    expect(messages()).toHaveLength(1);
    expect(waiting.map((p) => part(p.id).slotOfferedAt !== null)).toEqual([true, false]);
  });

  it("frees the slot of a child that ended its turn, died or lost its host", async () => {
    const ctx = await setup();
    const p = addPart(ctx, "1");
    const child = await spawn(ctx, p.id);
    const id = String(child.ok && child.row.id);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 });
    const held = async () => {
      await refreshFeatureSlots(app);
      return part(p.id).childWorking;
    };
    expect(await held()).toBe(true);
    live[id] = finished();
    expect(await held()).toBe(false);
    // A later turn counts again.
    live[id] = working;
    expect(await held()).toBe(true);
    live[id] = { alive: false };
    expect(await held()).toBe(false);
    live[id] = working;
    await refreshFeatureSlots(app);
    vi.mocked(sessionBackendModule.resolveBackend).mockReturnValue(
      fakeSessionBackend({ liveStatus: vi.fn().mockRejectedValue(new Error("gone")) }),
    );
    expect(await held()).toBe(false);
    // The slot is free, but the stall check still counts the unread child as busy.
    expect(await hasBusyChildren(app, ctx.orchestrator.id)).toBe(true);
  });

  it("stops counting a killed child at once", async () => {
    const ctx = await setup();
    await spawn(ctx, addPart(ctx, "1").id);
    expect(countSlots(app.db).total).toBe(2);
    app.db.update(sessions).set({ status: "killed" }).run();
    expect(countSlots(app.db).total).toBe(1);
  });
});
