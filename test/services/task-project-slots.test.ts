// Issue #4215 — the per-project task limit, driven through the dispatch sweep
// and the two reservations (fresh claim and queued retry).
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import { fakeSessionBackend } from "../helpers/task-claim.js";

vi.mock("node-pty", () => ({ spawn: vi.fn() }));
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb, getDb } = await import("../../src/db/client.js");
const { dispatchQueuedTasks, resetDispatchBackoffForTests, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { enqueueTask, dispatchClaimedTask, dispatchQueuedRetry } =
  await import("../../src/services/task-claim.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { applySettingsPatch } = await import("../../src/services/settings.js");
const { countOccupiedSlots } = await import("../../src/services/task-watcher.js");
const { projectClaimBudgets } = await import("../../src/services/task-project-slots.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const hostGitModule = await import("../../src/services/host-git.js");

const tmpDb = path.join(os.tmpdir(), `task-project-slots-test-${process.pid}.db`);
const WAIT = "Waiting for a free task slot in this project";
type App = Awaited<ReturnType<typeof buildApp>>;

describe("per-project task limit (#4215)", () => {
  let app: App;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MAX_CONCURRENT = "3";
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  beforeEach(() => {
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(
      fakeSessionBackend({
        spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
        createWorktree: vi.fn(async (baseCwd: string, _b: string, _r: unknown, name?: string) => ({
          created: true,
          path: `${baseCwd}/.mullion-worktrees/${name ?? "mullion-task-x"}`,
          branch: "x",
        })),
      }),
    );
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "origin/main", sha: "deadbeefcafe" },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDispatchBackoffForTests();
    resetDispatchStateForTests();
    getDb().delete(tasks).run();
    getDb().delete(projects).run();
  });

  function addProject(name: string, limit: number | null) {
    const [project] = app.db
      .insert(projects)
      .values({ name, cwd: `/srv/${name}`, maxConcurrentTasks: limit })
      .returning()
      .all();
    return project.id;
  }

  function add(projectId: number, values: Partial<typeof tasks.$inferInsert> = {}) {
    const [row] = app.db
      .insert(tasks)
      .values({ projectId, title: "t", body: "do it", status: "claimed", ...values })
      .returning()
      .all();
    return row.id;
  }

  const row = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const leaveInProgress = (id: number) =>
    app.db.update(tasks).set({ status: "reviewing" }).where(eq(tasks.id, id)).run();

  it("starts two hand-claimed tasks one after the other, showing why the second waits", async () => {
    const projectId = addProject("limited", 1);
    const first = add(projectId, { status: "ready", boardOrder: 1 });
    const second = add(projectId, { status: "ready", boardOrder: 2 });
    const other = add(addProject("free", null), { boardOrder: 3 });
    await enqueueTask(app, first, { auto: false });
    await enqueueTask(app, second, { auto: false });

    await dispatchQueuedTasks(app);

    expect(row(first).status).toBe("in_progress");
    expect(row(second)).toMatchObject({
      status: "claimed",
      failureReason: WAIT,
      dispatchHeld: true,
      dispatchFailingSince: null,
    });
    // A full project does not end the sweep.
    expect(row(other).status).toBe("in_progress");

    // The next sweep keeps the hold as it is.
    await dispatchQueuedTasks(app);
    expect(row(second).failureReason).toBe(WAIT);

    leaveInProgress(first);
    await dispatchQueuedTasks(app);
    expect(row(second)).toMatchObject({
      status: "in_progress",
      failureReason: null,
      dispatchHeld: false,
    });
  });

  it("starts a waiting task on the next sweep once the limit is raised", async () => {
    const projectId = addProject("limited", 1);
    add(projectId, { status: "in_progress" });
    const waiting = add(projectId);
    await dispatchQueuedTasks(app);
    expect(row(waiting).status).toBe("claimed");

    app.db.update(projects).set({ maxConcurrentTasks: null }).run();
    await dispatchQueuedTasks(app);
    expect(row(waiting).status).toBe("in_progress");
  });

  it("does not let two concurrent reservations exceed the limit", async () => {
    const projectId = addProject("limited", 1);
    const ids = [add(projectId), add(projectId)];

    const outcomes = await Promise.all(ids.map((id) => dispatchClaimedTask(app, id)));

    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.find((o) => !o.ok)).toMatchObject({ reason: "project-cap", limit: 1 });
    expect(ids.map((id) => row(id).status).sort()).toEqual(["claimed", "in_progress"]);
  });

  it("holds a queued retry of a full project", async () => {
    const projectId = addProject("limited", 1);
    add(projectId, { status: "in_progress" });
    const retry = add(projectId, {
      resumeQueued: true,
      branchName: "mullion/task-retry",
      worktreePath: "/srv/limited/.mullion-worktrees/mullion-task-retry",
      // Left over from an earlier wait for the original host.
      retryHostId: "local",
      retryStrandedOnHost: true,
    });

    const outcome = await dispatchQueuedRetry(app, retry);

    expect(outcome).toMatchObject({ ok: false, reason: "project-cap", detail: WAIT });
    expect(row(retry)).toMatchObject({
      status: "claimed",
      resumeQueued: true,
      failureReason: WAIT,
      dispatchHeld: true,
      retryHostId: null,
      retryStrandedOnHost: false,
    });
  });

  it("keeps the project wait when the review limit is also reached, and counts a review hold", async () => {
    applySettingsPatch(app, { taskMaster: { maxInReview: 1 } });
    try {
      const full = addProject("full", 1);
      const free = addProject("free", 1);
      add(full, { status: "in_progress" });
      add(free, { status: "reviewing" });
      const ofFull = add(full);
      const ofFree = add(free);

      expect(await dispatchClaimedTask(app, ofFull)).toMatchObject({ reason: "project-cap" });
      expect(await dispatchClaimedTask(app, ofFree)).toMatchObject({ reason: "review-cap" });

      // The review hold uses up both budgets; the full project's hold neither.
      expect(countOccupiedSlots(app)).toBe(2);
      expect(projectClaimBudgets(app).hasRoom(free)).toBe(false);
    } finally {
      applySettingsPatch(app, { taskMaster: { maxInReview: 0 } });
    }
  });
});
