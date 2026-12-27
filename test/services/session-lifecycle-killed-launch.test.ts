import { describe, it, expect, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { buildTestApp } from "../helpers/app.js";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";

// Issue #4436 — a session killed between its row's insert and the end of its
// spawn must leave no program running. Every backend call is faked.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>()),
);

const sessionBackendModule = await import("../../src/services/session-backend.js");
const { HostOutcomeUnknownError } = await import("../../src/services/remote-host-errors.js");
const { sessions, taskParts, tasks } = await import("../../src/db/schema.js");

const WT = "/tmp/proj/.mullion-worktrees/session-killed";
const BRANCH = "mullion/session-killed";

function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const entered = new Promise<void>((resolve) => (reached = resolve));
  const hold = async () => {
    reached();
    await opened;
  };
  return { hold, entered, open };
}

describe("killing a session while it is launching (#4436)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup() {
    const app = await buildTestApp();
    const backend = {
      createWorktree: vi.fn().mockResolvedValue({ created: true, path: WT, branch: BRANCH }),
      removeWorktree: vi.fn().mockResolvedValue(true),
      deleteBranch: vi.fn().mockResolvedValue({ deleted: true }),
      terminate: vi.fn().mockResolvedValue(undefined),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      spawn: vi.fn().mockResolvedValue({}),
      liveness: vi.fn().mockResolvedValue({}),
    };
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(
      backend as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>,
    );
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p-killed", cwd: "/tmp" },
    });
    const projectId = project.json().id as number;
    const create = (extra: Record<string, unknown> = {}) =>
      app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId, command: "bash", ...extra },
      });
    const lastRow = () => app.db.select().from(sessions).all().at(-1)!;
    const kill = (id: number, query = "") =>
      app.inject({ method: "DELETE", url: `/api/sessions/${id}${query}` });
    return { app, backend, create, lastRow, kill };
  }

  it("does not spawn a session killed between insert and spawn", async () => {
    const { app, backend, create, lastRow, kill } = await setup();
    const stash = gate();
    backend.stashSeed.mockImplementation(stash.hold);

    const creating = create({ seedPrompt: "hello", worktree: { baseRef: "main" } });
    await stash.entered;
    const id = lastRow().id;
    // As if this child was building a part of a feature build.
    const [task] = app.db
      .insert(tasks)
      .values({ projectId: lastRow().projectId!, issueNumber: 1, title: "feature" })
      .returning()
      .all();
    app.db
      .insert(taskParts)
      .values({
        taskId: task.id,
        key: "a",
        title: "a",
        sessionId: id,
        branch: BRANCH,
        state: "working",
      })
      .run();
    expect((await kill(id)).statusCode).toBeLessThan(300);
    stash.open();

    expect((await creating).statusCode).toBe(409);
    expect(backend.spawn).not.toHaveBeenCalled();
    expect(lastRow()).toMatchObject({ id, status: "killed", stopPendingSince: null });
    expect(backend.removeWorktree).toHaveBeenCalledWith(WT, "/tmp");
    expect(backend.deleteBranch).toHaveBeenCalledWith("/tmp", BRANCH, { force: true });
    expect(app.db.select().from(taskParts).get()).toMatchObject({
      state: "planned",
      sessionId: null,
      branch: null,
    });
    await app.close();
  });

  it("terminates again when the kill completed while the spawn was in flight", async () => {
    const { app, backend, create, lastRow, kill } = await setup();
    const spawn = gate();
    backend.spawn.mockImplementation(async () => {
      await spawn.hold();
      return {};
    });

    const creating = create();
    await spawn.entered;
    const id = lastRow().id;
    // As if the recipe's marker had been set before the spawn.
    app.db.update(sessions).set({ setupStatus: "running" }).where(eq(sessions.id, id)).run();
    await kill(id);
    expect(backend.terminate).toHaveBeenCalledTimes(1);
    spawn.open();

    expect((await creating).statusCode).toBe(409);
    expect(backend.terminate).toHaveBeenCalledTimes(2);
    expect(lastRow()).toMatchObject({
      status: "killed",
      stopPendingSince: null,
      setupStatus: null,
    });
    await app.close();
  });

  it("keeps the stop owed when an unknown-outcome spawn cannot be stopped", async () => {
    const { app, backend, create, lastRow, kill } = await setup();
    const spawn = gate();
    backend.spawn.mockImplementation(async () => {
      await spawn.hold();
      throw new HostOutcomeUnknownError("h1", new Error("closed"));
    });
    backend.terminate.mockRejectedValue(new Error("unreachable"));

    const creating = create();
    await spawn.entered;
    await kill(lastRow().id);
    spawn.open();

    expect((await creating).statusCode).toBe(409);
    expect(backend.terminate).toHaveBeenCalledTimes(2);
    expect(lastRow().status).toBe("killed");
    expect(lastRow().stopPendingSince).not.toBeNull();
    await app.close();
  });

  it("leaves no running child when the parent is killed with cascade=kill", async () => {
    const { app, backend, create, lastRow, kill } = await setup();
    const parentId = (await create()).json().id as number;
    backend.spawn.mockClear();
    const stash = gate();
    backend.stashSeed.mockImplementation(stash.hold);

    const creating = create({ parentSessionId: parentId, seedPrompt: "hello" });
    await stash.entered;
    const childId = lastRow().id;
    await kill(parentId, "?cascade=kill");
    stash.open();

    expect((await creating).statusCode).toBe(409);
    expect(backend.spawn).not.toHaveBeenCalled();
    expect(lastRow()).toMatchObject({ id: childId, status: "killed" });
    await app.close();
  });
});
