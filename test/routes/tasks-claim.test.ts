import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createGitRepo,
  createTaskProject,
  insertTaskRow,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import fs from "node:fs";
import { spawn as childSpawn } from "node:child_process";
import { deriveTaskBranchName, deriveWorktreePath } from "../../src/services/git-worktree.js";
import { tasks } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { seedHostResponse } from "../helpers/hosts.js";
import { GET, POST, PATCH } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

const { dispatchQueuedTasks } = await import("../../src/services/task-dispatch.js");

describe("POST /api/tasks/:id/claim (issue #216)", () => {
  setupTasksRouteTestLifecycle("tasks-claim-route-test");

  function insertTask(app: TestApp, projectId: number, issueNumber: number) {
    return insertTaskRow(app, {
      projectId,
      issueNumber,
      title: "Fix the thing",
      body: "some details",
      htmlUrl: `https://github.com/o/r/issues/${issueNumber}`,
      // The claim route's gate is "ready" (6.9/#233, Hermes review PR
      // #471 — "pending" is a status nothing can produce anymore).
      status: "ready",
    });
  }

  // An app, a project on a fresh git repo, and (when `issueNumber` is given)
  // a ready task in it — the starting point of most tests below.
  async function claimSetup(issueNumber?: number) {
    const app = await buildTestApp();
    const cwd = createGitRepo();
    const projectId = await createTaskProject(app, cwd, "claim-p");
    const task = issueNumber === undefined ? null : await insertTask(app, projectId, issueNumber);
    return { app, cwd, projectId, task: task! };
  }

  const claim = (app: TestApp, id: number) => POST(app, `/api/tasks/${id}/claim`);
  const row = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  // The claim asks for a sweep, which starts the worker.
  const started = (app: TestApp, id: number) =>
    vi.waitFor(() => expect(row(app, id).sessionId).not.toBeNull());

  it("marks the task, then the sweep creates a worktree and marks it in_progress", async () => {
    const { app, cwd, task } = await claimSetup(42);

    const res = await claim(app, task.id);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ status: "ready", sessionId: null, claimedAt: null });
    expect(res.json().queuedAt).not.toBeNull();

    // The branch is named after task.id, not issueNumber, which is nullable.
    const branchName = deriveTaskBranchName(task);
    const worktreePath = deriveWorktreePath(cwd, branchName);
    await started(app, task.id);
    expect(row(app, task.id)).toMatchObject({ status: "in_progress", worktreePath, branchName });
    expect(row(app, task.id).claimedAt).not.toBeNull();
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it("launches the claude worker with --strict-mcp-config unless leanLaunch is off", async () => {
    const { app, projectId, task } = await claimSetup(43);
    // The argv of the latest dtach-master launch, which carries the command.
    const workerArgv = async (id: number) => {
      vi.mocked(childSpawn).mockClear();
      await claim(app, id);
      await started(app, id);
      const launches = vi.mocked(childSpawn).mock.calls.map(([, args]) => JSON.stringify(args));
      return launches.find((argv) => argv.includes("claude "));
    };

    const lean = await workerArgv(task.id);
    expect(lean).toContain("--mcp-config");
    expect(lean).toContain("--strict-mcp-config");

    await PATCH(app, "/api/settings", { taskMaster: { leanLaunch: false } });
    const second = await insertTask(app, projectId, 44);
    const full = await workerArgv(second.id);
    expect(full).toContain("--mcp-config");
    expect(full).not.toContain("--strict-mcp-config");
  });

  it("only one of two concurrent claims for the same task wins (Hermes review, PR #280)", async () => {
    const { app, task } = await claimSetup(45);

    const [first, second] = await Promise.all([claim(app, task.id), claim(app, task.id)]);

    // The mark is set in one transaction, so the loser 409s.
    const winner = first.statusCode === 202 ? first : second;
    const loser = first.statusCode === 202 ? second : first;
    expect(winner.statusCode).toBe(202);
    expect(loser.statusCode).toBe(409);
  });

  it("says whether a claim has to wait for a slot (#4919)", async () => {
    const { app, cwd, projectId, task } = await claimSetup(41);
    await PATCH(app, `/api/projects/${projectId}`, { maxConcurrentTasks: 1 });
    app.db.update(tasks).set({ dependencyCount: 0 }).where(eq(tasks.id, task.id)).run();
    const claimed = async (id: number) => (await POST(app, `/api/tasks/${id}/claim`, {})).json();

    expect(await claimed(task.id)).toMatchObject({ startQueue: true, waitingForSlot: false });
    await started(app, task.id);
    const next = await insertTask(app, projectId, 42);
    app.db.update(tasks).set({ dependencyCount: 0 }).where(eq(tasks.id, next.id)).run();
    expect(await claimed(next.id)).toMatchObject({ waitingForSlot: true });
    // The second claim's sweep must not outlive the app and the repo.
    // One tick first: the scheduled sweep has to start before it can be awaited.
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((onSwept) => void dispatchQueuedTasks(app, { onSwept }));
    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("404s for an unknown task id", async () => {
    const app = await buildTestApp();
    expect((await claim(app, 999999)).statusCode).toBe(404);
  });

  it("409s when the task is not ready", async () => {
    const { app, task } = await claimSetup(43);

    expect((await claim(app, task.id)).statusCode).toBe(202);

    expect((await claim(app, task.id)).statusCode).toBe(409);
  });

  it("un-archives an archived ready task on a manual claim", async () => {
    const { app, task } = await claimSetup(45);
    app.db.update(tasks).set({ archivedAt: new Date() }).where(eq(tasks.id, task.id)).run();

    const res = await claim(app, task.id);
    expect(res.statusCode).toBe(202);
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(row.archivedAt).toBeNull();
  });

  it("409s when the task is archived and superseded", async () => {
    const { app, task } = await claimSetup(44);
    app.db
      .update(tasks)
      .set({ archivedAt: new Date(), supersededAt: new Date() })
      .where(eq(tasks.id, task.id))
      .run();

    const res = await claim(app, task.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("archived");
  });

  it("queues on an unreachable remote host; the failed start leaves it queued in Ready", async () => {
    const app = await buildTestApp();
    const host = await seedHostResponse(app, {
      name: "Remote",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const project = await POST(app, "/api/projects", {
      allowDuplicate: true,
      name: "remote-p",
      cwd: "/tmp/remote",
      hostId: host.json().id as string,
    });
    const task = await insertTask(app, project.json().id, 44);

    expect((await claim(app, task.id)).statusCode).toBe(202);

    await vi.waitFor(() => expect(row(app, task.id).failureReason).not.toBeNull());
    expect(row(app, task.id)).toMatchObject({ status: "ready", sessionId: null });
    expect(row(app, task.id).queuedAt).not.toBeNull();
  });

  it("403s when MULLION_TASK_MASTER_ENABLED is false (independent review, PR #471)", async () => {
    // The rest of this describe block runs with the flag on (see this
    // file's top-level beforeAll); toggle it off just for this test to
    // prove claim is actually gated, not just documented as gated. This
    // is the exact bypass the independent review found: before this
    // check existed, a task created via the (deliberately un-gated)
    // local board with status: "ready" could reach claim with the flag
    // off.
    process.env.MULLION_TASK_MASTER_ENABLED = "false";
    try {
      const { app, task } = await claimSetup(46);

      expect((await claim(app, task.id)).statusCode).toBe(403);

      const listed = await GET(app, "/api/tasks");
      const stillReady = (listed.json() as { id: number; status: string }[]).find(
        (t) => t.id === task.id,
      );
      expect(stillReady?.status).toBe("ready");
    } finally {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    }
  });

  // Settings UI follow-up — the claim gate now checks the *resolved*
  // enabled state, so a settings override must be able to block claiming
  // even with the env var on (this suite's own beforeAll default).
  it("403s when settings.taskMaster.enabled overrides an env default of true to off", async () => {
    const app = await buildTestApp();
    await PATCH(app, "/api/settings", { taskMaster: { enabled: "off" } });
    try {
      const projectId = await createTaskProject(app, createGitRepo(), "claim-p");
      const task = await insertTask(app, projectId, 47);

      expect((await claim(app, task.id)).statusCode).toBe(403);
    } finally {
      await PATCH(app, "/api/settings", { taskMaster: { enabled: "inherit" } });
    }
  });

  it("resolves the worker agent from the issue body's Agent: line over the project/global default (6.2/#215)", async () => {
    const { app, projectId } = await claimSetup();
    await PATCH(app, `/api/projects/${projectId}`, { defaultAgent: "opencode" });
    const row_ = await insertTaskRow(app, {
      projectId,
      issueNumber: 52,
      title: "Fix the thing",
      body: "Some spec.\nAgent: codex\nMore text.",
      htmlUrl: "https://github.com/o/r/issues/52",
      status: "ready",
    });

    expect((await claim(app, row_.id)).statusCode).toBe(202);

    // agentCommand is stamped when the worker starts.
    await started(app, row_.id);

    const listed = await GET(app, "/api/tasks");
    const claimed = (listed.json() as { id: number; agentCommand: string | null }[]).find(
      (t) => t.id === row_.id,
    );
    expect(claimed?.agentCommand).toBe("codex");
  });

  it("still claims manually with an agent that has no seed channel", async () => {
    const { app, projectId } = await claimSetup();
    // pi has no hook adapter, so no seed channel.
    await PATCH(app, `/api/projects/${projectId}`, { defaultAgent: "pi" });
    const task = await insertTask(app, projectId, 53);

    expect((await claim(app, task.id)).statusCode).toBe(202);

    await started(app, task.id);
    expect(row(app, task.id).seedDelivered).toBe(false);
  });
});
