import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import { desc, eq } from "drizzle-orm";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { sessions, tasks } from "../../src/db/schema.js";
import { seedHostResponse } from "../helpers/hosts.js";
import { fakeSessionBackend, type TestApp } from "../helpers/tasks-routes-harness.js";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const sessionBackendModule = await import("../../src/services/session-backend.js");
const { waitForTaskRunning } = await import("../helpers/retry-task.js");

describe("POST /api/tasks/:id/retry worker host resolution (#3192)", () => {
  beforeAll(() => {
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  it("resumes on the worker's remote host (with its host_cwds path) rather than the project's local host", async () => {
    const REMOTE_CWD = "/Users/dev/remote-repo";
    const BRANCH = "mullion/task-3192";
    const REMOTE_WT = `${REMOTE_CWD}/.mullion-worktrees/mullion-task-3192`;

    const localBackend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      resumeTaskWorktree: vi.fn().mockResolvedValue(null),
    });
    const remoteBackend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      resumeTaskWorktree: vi.fn().mockResolvedValue({ path: REMOTE_WT, branch: BRANCH }),
    });

    const app = (await buildTestApp()) as TestApp;

    const hostRes = await seedHostResponse(app, {
      name: "MacBook",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const remoteHostId = hostRes.json().id as string;

    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((_app, hostId) =>
      hostId === remoteHostId ? remoteBackend : localBackend,
    );

    const projectRes = await POST(app, "/api/projects", {
      allowDuplicate: true,
      createDir: true,
      name: "remote-worker-retry-p",
      cwd: "/tmp/local-repo",
      hostId: "local",
      hostCwds: { [remoteHostId]: REMOTE_CWD },
    });
    const projectId = projectRes.json().id as number;

    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "remote task",
        status: "failed",
        branchName: BRANCH,
        worktreePath: REMOTE_WT,
      })
      .returning()
      .all();

    const [workerSession] = app.db
      .insert(sessions)
      .values({
        projectId,
        taskId: task.id,
        name: `Task #${task.id} · worker`,
        command: "claude",
        hostId: remoteHostId,
        status: "exited",
      })
      .returning()
      .all();

    app.db.update(tasks).set({ sessionId: workerSession.id }).where(eq(tasks.id, task.id)).run();

    const res = await POST(app, `/api/tasks/${task.id}/retry`);
    expect(res.statusCode).toBe(202);

    await waitForTaskRunning(app, task.id);

    expect(remoteBackend.resumeTaskWorktree).toHaveBeenCalledWith(REMOTE_CWD, BRANCH);
    expect(localBackend.resumeTaskWorktree).not.toHaveBeenCalled();

    const taskSessions = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.taskId, task.id))
      .orderBy(desc(sessions.id))
      .all();
    expect(taskSessions[0]?.id).not.toBe(workerSession.id);
    expect(taskSessions[0]?.hostId).toBe(remoteHostId);
  });
});
