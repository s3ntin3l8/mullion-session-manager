// Issue #4348 — a task waits for an overloaded host, driven through
// `dispatchQueuedTasks`.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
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

vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb, getDb } = await import("../../src/db/client.js");
const { dispatchQueuedTasks, resetDispatchBackoffForTests, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { previewTaskPlacement } = await import("../../src/services/task-placement-preview.js");
const { previewPlacement, resolveTargetHost } = await import("../../src/services/placement.js");
const { hostOverloadReason, sessionUsesCpu } = await import("../../src/services/host-overload.js");
const { tasks, projects, hosts } = await import("../../src/db/schema.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const hostGitModule = await import("../../src/services/host-git.js");

const tmpDb = path.join(os.tmpdir(), `host-overload-test-${process.pid}.db`);
type App = Awaited<ReturnType<typeof buildApp>>;

const REASON = "starting a program takes 4 s";

describe("dispatch and an overloaded host (#4348)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDispatchBackoffForTests();
    resetDispatchStateForTests();
    getDb().delete(tasks).run();
    getDb().delete(projects).run();
    getDb().delete(hosts).where(ne(hosts.id, "local")).run();
  });

  /** A reading of `hostId`; `overloaded` undefined is an older agent's. */
  function report(app: App, hostId: string, overloaded?: boolean) {
    app.hostCapacityTracker!.record(hostId, {
      platform: "linux",
      logicalCores: 8,
      loadAverage1m: 0,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
      ...(overloaded === undefined
        ? {}
        : {
            resources: {
              coresForAll: 6,
              guaranteedCores: 6,
              borrowCores: 6,
              otherBusyCores: 0,
              sessions: {},
              overloaded: overloaded ? { reason: REASON, since: "2026-12-26T10:00:00Z" } : null,
            },
          }),
    });
  }

  async function addHost(app: App, name: string) {
    const res = await seedHostResponse(app, { name, baseUrl: "http://127.0.0.1:1", token: "t" });
    const hostId = res.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    report(app, hostId);
    return hostId;
  }

  async function setup(names: string[], options: { pinned?: boolean } = {}) {
    const app = await buildApp();
    const ids: string[] = [];
    for (const name of names) ids.push(await addHost(app, name));
    app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, "local")).run();
    const [project] = app.db
      .insert(projects)
      .values({
        name: "overload",
        cwd: "/srv/proj",
        hostId: options.pinned ? ids[0]! : "local",
        placement: options.pinned ? "pinned" : "auto",
        hostCwds: JSON.stringify(Object.fromEntries(ids.map((id) => [id, "/srv/proj"]))),
      })
      .returning()
      .all();
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(
      fakeSessionBackend({
        spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
        createWorktree: vi.fn(async (cwd: string, _b: string, _r: unknown, name?: string) => ({
          created: true as const,
          path: `${cwd}/.mullion-worktrees/${name}`,
          branch: "x",
        })),
      }),
    );
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "origin/main", sha: "deadbeefcafe" },
    });
    const queue = (body = "") =>
      app.db
        .insert(tasks)
        .values({
          projectId: project.id,
          issueNumber: 1,
          title: "t",
          body,
          status: "claimed",
          boardOrder: 1,
          queuedAt: new Date(),
          dispatchFailingSince: new Date(0),
        })
        .returning()
        .all()[0].id;
    return { app, ids, queue, project };
  }

  const row = (app: App, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).all()[0];

  const waiting = `Waiting for a free worker slot on desktop (host desktop is overloaded: ${REASON})`;

  it.each([
    ["auto placement", { pinned: false }, () => ""],
    ["a pinned project", { pinned: true }, () => ""],
    ["a Host: directive", { pinned: false }, (id: string) => `Host: ${id}`],
  ])("waits under %s, and starts once the host recovers", async (_name, options, body) => {
    const { app, ids, queue } = await setup(["desktop"], options);
    report(app, ids[0]!, true);
    const task = queue(body(ids[0]!));

    await dispatchQueuedTasks(app);

    // The old failure clock is cleared: this wait never gives up.
    expect(row(app, task)).toMatchObject({
      status: "claimed",
      failureReason: waiting,
      dispatchHeld: true,
      dispatchFailingSince: null,
    });

    report(app, ids[0]!, false);
    await dispatchQueuedTasks(app);
    expect(row(app, task)).toMatchObject({ status: "in_progress", workerHostId: ids[0] });
    await app.close();
  });

  it("goes to another eligible host", async () => {
    const { app, ids, queue } = await setup(["desktop", "laptop"]);
    report(app, ids[0]!, true);
    const task = queue();

    await dispatchQueuedTasks(app);

    expect(row(app, task).workerHostId).toBe(ids[1]);
    await app.close();
  });

  it("ignores a report that is too old to be used", async () => {
    const { app, ids, queue } = await setup(["desktop"]);
    report(app, ids[0]!, true);
    app.hostCapacityTracker!.get(ids[0]!)!.receivedAt = Date.now() - 10 * 60_000;
    const task = queue();

    await dispatchQueuedTasks(app);

    expect(row(app, task).status).toBe("in_progress");
    await app.close();
  });

  it("waits when placement falls back to an overloaded home host", async () => {
    // Parked is reported ahead of overloaded, so placement names no full host.
    const { app, ids, queue, project } = await setup(["desktop"]);
    report(app, ids[0]!, true);
    app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, ids[0]!)).run();
    app.db.update(projects).set({ hostId: ids[0]! }).where(eq(projects.id, project.id)).run();
    const task = queue();

    expect(
      previewTaskPlacement(app, row(app, task), { ...project, hostId: ids[0]! }),
    ).toMatchObject({
      hostId: null,
      reason: waiting,
      wouldWait: true,
    });

    await dispatchQueuedTasks(app);

    expect(row(app, task)).toMatchObject({
      status: "claimed",
      failureReason: waiting,
      dispatchHeld: true,
      workerHostId: null,
    });
    await app.close();
  });

  it("keeps a report for three heartbeats of the interval set in Settings", async () => {
    const { app, ids } = await setup(["desktop"]);
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { hosts: { heartbeatSeconds: 180 } },
    });
    report(app, ids[0]!, true);
    const entry = app.hostCapacityTracker!.get(ids[0]!)!;
    entry.receivedAt = Date.now() - 150_000;
    expect(hostOverloadReason(app, ids[0]!)).toBe(REASON);
    entry.receivedAt = Date.now() - 10 * 60_000;
    expect(hostOverloadReason(app, ids[0]!)).toBeNull();
    await app.close();
  });

  it("says why in the preview of an explicit target", async () => {
    const { app, ids, project } = await setup(["desktop"]);
    report(app, ids[0]!, true);
    const target = resolveTargetHost(app, {
      project,
      target: { hostId: ids[0]! },
      unattended: true,
      respectTaskSlots: true,
      announce: false,
    });
    expect(target).toMatchObject({ ok: false, detail: waiting });
    await app.close();
  });

  it("starts on a host whose report has no such field", async () => {
    const { app, queue } = await setup(["desktop"]);
    const task = queue();
    await dispatchQueuedTasks(app);
    expect(row(app, task).status).toBe("in_progress");
    await app.close();
  });

  it("excludes the host for task workers only", async () => {
    const { app, ids, project } = await setup(["desktop"]);
    report(app, ids[0]!, true);

    const forTask = previewPlacement(app, { project, unattended: true, respectTaskSlots: true });
    expect(forTask.excluded.find((e) => e.hostId === ids[0])?.reason).toBe(
      `host desktop is overloaded: ${REASON}`,
    );
    expect(previewPlacement(app, { project, unattended: false }).hostId).toBe(ids[0]);
    await app.close();
  });
});

describe("a remote session's processor use (#4570)", () => {
  const resources = (busyCores: number | null) => ({
    coresForAll: 4,
    guaranteedCores: 4,
    borrowCores: 4,
    otherBusyCores: 0,
    sessions: { "7": { busyCores, share: 4, workers: 4, working: true } },
  });
  const appWith = (busyCores: number | null, ageMs: number) =>
    ({
      hostCapacityTracker: {
        heartbeatSeconds: 30,
        get: () => ({
          receivedAt: Date.now() - ageMs,
          capacity: { resources: resources(busyCores) },
        }),
      },
    }) as never;

  it("counts only a fresh report of a session that uses it", () => {
    expect(sessionUsesCpu(appWith(1.5, 0), "h1", 7)).toBe(true);
    expect(sessionUsesCpu(appWith(1.5, 10 * 60_000), "h1", 7)).toBe(false);
    expect(sessionUsesCpu(appWith(0.1, 0), "h1", 7)).toBe(false);
    expect(sessionUsesCpu(appWith(null, 0), "h1", 7)).toBe(false);
    expect(sessionUsesCpu(appWith(1.5, 0), "h1", 8)).toBe(false);
    expect(sessionUsesCpu({} as never, "h1", 7)).toBe(false);
  });
});
