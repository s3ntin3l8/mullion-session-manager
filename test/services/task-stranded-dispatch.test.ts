// Issue #4408 — a server that stops between a dispatch's reservation and its
// session write. Each "stop" leaves a real dispatch hanging, closes the app and
// boots a second one on the same database.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import { fakeSessionBackend } from "../helpers/task-claim.js";
import type { SessionBackend } from "../../src/services/session-backend.js";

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

// Made-up worktree paths: the worktree check (#4379) has its own suites.
vi.mock("../../src/services/host-git.js", async (io) =>
  (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
);

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { dispatchQueuedTasks, resetDispatchBackoffForTests, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { retryStrandedDispatches } = await import("../../src/services/task-stranded-dispatch.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { retryOwedStops } = await import("../../src/services/session-stop-owed.js");
const { tasks, projects, sessions } = await import("../../src/db/schema.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const hostGitModule = await import("../../src/services/host-git.js");

const tmpDb = path.join(os.tmpdir(), `task-stranded-dispatch-test-${process.pid}.db`);
type App = Awaited<ReturnType<typeof buildApp>>;

const never = () => new Promise<never>(() => {});
const BRANCH = "mullion/task-1-kept";

describe("recovery of a dispatch the server stopped in (#4408)", () => {
  let app: App | null = null;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  afterEach(async () => {
    app?.db.delete(tasks).run();
    app?.db.delete(sessions).run();
    app?.db.delete(projects).run();
    await app?.close();
    app = null;
    vi.restoreAllMocks();
    resetDispatchBackoffForTests();
    resetDispatchStateForTests();
  });

  function useBackend(overrides: Partial<SessionBackend> = {}) {
    const backend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      createWorktree: vi.fn(async (cwd: string, _b: string, _r: unknown, name?: string) => ({
        created: true,
        path: `${cwd}/.mullion-worktrees/${name ?? "mullion-task-x"}`,
        branch: "x",
      })),
      resumeTaskWorktree: vi.fn(async (cwd: string, branch: string) => ({
        path: `${cwd}/.mullion-worktrees/kept`,
        branch,
      })),
      ...overrides,
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(backend);
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "origin/main", sha: "deadbeefcafe" },
    });
    return backend;
  }

  async function queueTask(values: Partial<typeof tasks.$inferInsert> = {}) {
    app = await buildApp();
    await app.ready();
    const [project] = app.db
      .insert(projects)
      .values({ name: "p", cwd: "/srv/proj" })
      .returning()
      .all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        issueNumber: 1,
        title: "t",
        body: "do it",
        status: "claimed",
        queuedAt: new Date(),
        ...values,
      })
      .returning()
      .all();
    return task.id;
  }

  const row = (id: number) => app!.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  async function restart() {
    await app!.close();
    closeDb();
    resetDispatchStateForTests();
    app = await buildApp();
    await app.ready();
  }

  /** Starts a dispatch that never gets past `stuck`, then stops the server. */
  async function stopMidDispatch(id: number, stuck: object) {
    void dispatchQueuedTasks(app!);
    await vi.waitFor(() => expect(stuck).toHaveBeenCalled());
    expect(row(id)).toMatchObject({ status: "in_progress", sessionId: null });
  }

  const started = (id: number) =>
    vi.waitFor(() => {
      expect(row(id).status).toBe("in_progress");
      expect(row(id).sessionId).not.toBeNull();
    });

  it("queues a fresh claim again after boot and then dispatches it", async () => {
    const first = useBackend({ createWorktree: vi.fn(never) });
    const id = await queueTask();
    await stopMidDispatch(id, first.createWorktree);
    expect(row(id).dispatchReservation).toBe("claim");

    vi.restoreAllMocks();
    const second = useBackend();
    await restart();
    await started(id);
    expect(second.clearOrphanedTaskWorktree).toHaveBeenCalled();
    expect(row(id)).toMatchObject({
      resumeQueued: false,
      dispatchReservation: null,
      failureReason: null,
    });
  });

  it("resumes the preserved branch of an interrupted retry", async () => {
    const first = useBackend({ resumeTaskWorktree: vi.fn(never) });
    const id = await queueTask({
      resumeQueued: true,
      branchName: BRANCH,
      worktreePath: "/srv/proj/.mullion-worktrees/kept",
      resumeSeedPrompt: "finish the round",
    });
    await stopMidDispatch(id, first.resumeTaskWorktree);
    expect(row(id)).toMatchObject({ dispatchReservation: "retry", resumeQueued: false });

    vi.restoreAllMocks();
    const second = useBackend();
    await restart();
    await started(id);

    expect(second.resumeTaskWorktree).toHaveBeenCalledWith("/srv/proj", BRANCH);
    expect(second.clearOrphanedTaskWorktree).not.toHaveBeenCalled();
    expect(second.createWorktree).not.toHaveBeenCalled();
    expect(row(id)).toMatchObject({ branchName: BRANCH, resumeSeedPrompt: "finish the round" });
  });

  /** A row reserved before `dispatchReservation` existed. */
  async function legacyRow(values: Partial<typeof tasks.$inferInsert>) {
    useBackend();
    const id = await queueTask({ status: "ready" });
    app!.db
      .update(tasks)
      .set({ status: "in_progress", claimedAt: new Date(), branchName: BRANCH, ...values })
      .where(eq(tasks.id, id))
      .run();
    vi.restoreAllMocks();
    return id;
  }

  const hostBranches = (...names: string[]) =>
    vi.spyOn(hostGitModule, "resolveHostBranches").mockResolvedValue({
      ok: true,
      value: names.map((name) => ({ name, isCurrent: false })),
    });

  it("resumes, never recreates, an existing branch reserved before the marker", async () => {
    const id = await legacyRow({});
    const second = useBackend();
    hostBranches("main", BRANCH);
    await restart();
    await started(id);

    expect(second.resumeTaskWorktree).toHaveBeenCalled();
    expect(second.clearOrphanedTaskWorktree).not.toHaveBeenCalled();
    expect(second.createWorktree).not.toHaveBeenCalled();
  });

  it("cuts a fresh worktree when an old row's branch does not exist", async () => {
    // Left by an earlier spell: a claim does not clear them.
    const id = await legacyRow({ baseSha: "0ld", seedDelivered: true });
    const second = useBackend();
    hostBranches("main");
    await restart();
    await started(id);

    expect(second.createWorktree).toHaveBeenCalled();
    expect(second.resumeTaskWorktree).not.toHaveBeenCalled();
    expect(row(id).resumeQueued).toBe(false);
  });

  it("asks the host the retry would resume on, not the old reservation's", async () => {
    // Placed on another host, stopped before any worker session row.
    const id = await legacyRow({ workerHostId: "host-b" });
    const second = useBackend();
    const branches = vi
      .spyOn(hostGitModule, "resolveHostBranches")
      .mockImplementation(async (_app, hostId) => ({
        ok: true,
        value: hostId === "host-b" ? [{ name: BRANCH, isCurrent: false }] : [],
      }));
    await restart();
    await started(id);

    expect(branches).toHaveBeenCalledWith(expect.anything(), "local", "/srv/proj");
    expect(second.createWorktree).toHaveBeenCalled();
    expect(second.resumeTaskWorktree).not.toHaveBeenCalled();
    expect(row(id).resumeQueued).toBe(false);
  });

  it("waits for the host of an old row, and survives a failed write", async () => {
    const id = await legacyRow({});
    useBackend();
    const branches = vi
      .spyOn(hostGitModule, "resolveHostBranches")
      .mockResolvedValue({ ok: false, reason: "unreachable", detail: "down" });
    await restart();
    await vi.waitFor(() => expect(branches).toHaveBeenCalled());
    await reconcileTasks(app!);
    expect(row(id)).toMatchObject({ status: "in_progress", sessionId: null });

    branches.mockResolvedValue({ ok: true, value: [] });
    const update = vi.spyOn(app!.db, "update").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY");
    });
    await retryStrandedDispatches(app!);
    expect(update).toHaveBeenCalled();
    expect(row(id).status).toBe("in_progress");

    await retryStrandedDispatches(app!);
    expect(row(id).status).toBe("claimed");
  });

  it("ends the unlinked worker before the task is dispatched again", async () => {
    const first = useBackend({ spawn: vi.fn(never) });
    const id = await queueTask();
    await stopMidDispatch(id, first.spawn);
    const [worker] = app!.db.select().from(sessions).where(eq(sessions.taskId, id)).all();
    expect(worker.status).toBe("active");

    vi.restoreAllMocks();
    const second = useBackend();
    await restart();
    await started(id);

    expect(second.terminate).toHaveBeenCalledWith(String(worker.id));
    expect(vi.mocked(second.terminate).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(second.spawn).mock.invocationCallOrder[0],
    );
    expect(row(id).sessionId).not.toBe(worker.id);
  });

  it("does not dispatch again while the worker's host cannot be reached", async () => {
    const first = useBackend({ spawn: vi.fn(never) });
    const id = await queueTask();
    await stopMidDispatch(id, first.spawn);
    const [worker] = app!.db.select().from(sessions).where(eq(sessions.taskId, id)).all();

    vi.restoreAllMocks();
    const down = () => Promise.reject(new Error("unreachable"));
    const second = useBackend({ terminate: vi.fn(down), liveness: vi.fn(down) });
    await restart();
    await vi.waitFor(() => expect(second.terminate).toHaveBeenCalled());
    await reconcileTasks(app!);
    await dispatchQueuedTasks(app!);
    expect(row(id)).toMatchObject({ status: "in_progress", sessionId: null });
    expect(second.spawn).not.toHaveBeenCalled();

    // The host is back: the owed stop lands, and the next tick re-queues.
    vi.mocked(second.terminate).mockResolvedValue(undefined);
    vi.mocked(second.liveness).mockResolvedValue({ [String(worker.id)]: "alive" });
    await retryOwedStops(app!);
    await reconcileTasks(app!);
    await started(id);
  });

  it("leaves a dispatch that is running normally alone", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const backend = useBackend({
      spawn: vi.fn(async () => {
        await gate;
        return { initialPromptApplied: true };
      }),
    });
    const id = await queueTask();
    const sweep = dispatchQueuedTasks(app!);
    await vi.waitFor(() => expect(backend.spawn).toHaveBeenCalled());

    await reconcileTasks(app!);
    expect(row(id)).toMatchObject({ status: "in_progress", sessionId: null });
    expect(backend.terminate).not.toHaveBeenCalled();

    finish();
    await sweep;
    await started(id);
  });
});
