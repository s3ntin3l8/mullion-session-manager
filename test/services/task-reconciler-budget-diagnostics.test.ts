// A worker failed on its budget keeps its scrollback tail in failureDiagnostics
// (#3155). Its own file: the reconciler's test file is at its file-size ceiling.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { seedHostResponse } from "../helpers/hosts.js";
import {
  fakeInfo,
  mockChildProcessFactory,
  mockNodePtyFactory,
  openApp,
  closeOpenApps,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const scrollbackRender = await import("../../src/services/scrollback-render.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const workingInfo = () => fakeInfo({ activity: "working" });

// Load the app up front: openApp() imports it lazily, and the first test
// would otherwise pay that import inside its own timeout.
await import("../../src/app.js");

describe("budget failure keeps the worker's scrollback tail", () => {
  // test/setup.ts gives every test file its own temp DATABASE_URL.
  beforeAll(() => {
    vi.stubEnv("MULLION_TASK_BUDGET_MINUTES", "1");
    vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true");
  });
  afterAll(() => {
    closeDb();
    vi.unstubAllEnvs();
  });
  afterEach(async () => {
    await closeOpenApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function setup(ptyExtras: Record<string, unknown>) {
    const app = await openApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const session = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId: project.json().id, command: "bash" },
    });
    const sessionId = session.json().id as number;
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId: project.json().id,
        title: "t",
        status: "claimed",
        sessionId,
        claimedAt,
      })
      .returning()
      .all();
    const terminate = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: workingInfo,
      getRenderableScrollback: () => Buffer.from("raw"),
      size: { cols: 80, rows: 24 },
      ...ptyExtras,
    } as never);
    return { app, taskId: row.id, sessionId, terminate };
  }

  const getTask = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  it("stores the rendered tail (alternate-screen marker kept, ANSI stripped)", async () => {
    const { app, taskId, sessionId, terminate } = await setup({});
    vi.spyOn(scrollbackRender, "renderScrollback").mockResolvedValue(
      "--- alternate screen ---\n\u001b[31mxcodebuild: command not found\u001b[0m\n",
    );

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("budget exceeded");
    expect(row.failureDiagnostics).toContain("xcodebuild: command not found");
    expect(row.failureDiagnostics).toContain("--- alternate screen ---");
    expect(row.failureDiagnostics).not.toContain("\u001b");
    expect(terminate).toHaveBeenCalledWith(String(sessionId));
    const [s] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
    expect(s.status).toBe("killed");
  });

  it("still fails the task and kills the session when the read throws", async () => {
    const { app, taskId, sessionId, terminate } = await setup({
      getRenderableScrollback: () => {
        throw new Error("scrollback gone");
      },
    });

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureDiagnostics).toBeNull();
    expect(terminate).toHaveBeenCalledWith(String(sessionId));
  });

  it("still fails the task and kills the session when the read hangs past the bound", async () => {
    const { app, taskId, sessionId, terminate } = await setup({});
    vi.spyOn(scrollbackRender, "renderScrollback").mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const done = reconcileTasks(app);
    await vi.advanceTimersByTimeAsync(6_000);
    await done;

    const row = getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureDiagnostics).toBeNull();
    expect(terminate).toHaveBeenCalledWith(String(sessionId));
  });

  // Issue #3193 — a budget failure must remove the worktree on the host the
  // worker actually ran on, using that host's project path (projects.hostCwds),
  // never the primary's project.cwd. The #3193 incident sent the primary path
  // to a macbook agent, which rejected it and left the worktree behind.
  it("removes a budget-failed remote worker's worktree with the worker host's mapped path, never the primary's cwd (#3193)", async () => {
    const app = await openApp();
    const projectRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "budget-remote-p", cwd: "/tmp" },
    });
    const projectId = projectRes.json().id as number;
    const hostRes = await seedHostResponse(app, {
      name: "Remote",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const remoteHostId = hostRes.json().id as string;
    const remoteCwd = "/Users/bjoern/Projects/branchdam-mobile";
    const worktreePath = `${remoteCwd}/.mullion-worktrees/mullion-task-1`;

    const { sessions, projects } = await import("../../src/db/schema.js");
    const [session] = app.db
      .insert(sessions)
      .values({ projectId, command: "claude", hostId: remoteHostId, status: "active" })
      .returning()
      .all();
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "t",
        status: "claimed",
        sessionId: session.id,
        claimedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        worktreePath,
      })
      .returning()
      .all();
    app.db
      .update(projects)
      .set({ hostCwds: JSON.stringify({ [remoteHostId]: remoteCwd }) })
      .where(eq(projects.id, projectId))
      .run();

    const sessionBackendModule = await import("../../src/services/session-backend.js");
    const realResolveBackend = sessionBackendModule.resolveBackend;
    const removeWorktreeIfCleanMock = vi.fn().mockResolvedValue({ removed: true });
    const resolveBackendSpy = vi
      .spyOn(sessionBackendModule, "resolveBackend")
      .mockImplementation((appArg, hostId) => {
        const real = realResolveBackend(appArg, hostId);
        if (hostId !== remoteHostId) return real;
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === "liveStatus") return async () => ({ [session.id]: workingInfo() });
            if (prop === "getRenderedScrollback") return async () => "tail";
            if (prop === "removeWorktreeIfClean") return removeWorktreeIfCleanMock;
            if (prop === "terminate") return async () => undefined;
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      });

    await reconcileTasks(app);

    expect(getTask(app, row.id).status).toBe("failed");
    expect(removeWorktreeIfCleanMock).toHaveBeenCalledWith(worktreePath, remoteCwd);
    expect(removeWorktreeIfCleanMock.mock.calls[0][1]).not.toBe("/tmp");
    resolveBackendSpy.mockRestore();
  });
});
