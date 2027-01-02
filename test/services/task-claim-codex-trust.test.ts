import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import type { CodexHookTrust } from "../../src/services/hook-adapters/codex-trust.js";
import { seedHostResponse } from "../helpers/hosts.js";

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
const mockRefreshRemoteHostAgents = vi.fn<() => Promise<void>>(() => Promise.resolve());
vi.mock("../../src/services/host-agents.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  refreshRemoteHostAgents: mockRefreshRemoteHostAgents,
}));
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

import { markStart } from "../helpers/task-claim.js";
const mockGetCodexHookTrust = vi.fn<() => CodexHookTrust>(() => "trusted");
vi.mock("../../src/services/hook-adapters/codex-trust.js", () => ({
  getCodexHookTrust: mockGetCodexHookTrust,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { CODEX_TRUST_HOLD_DETAIL, isCodexTrustHoldDetail } =
  await import("../../src/services/task-codex-trust-hold.js");
const { dispatchClaimedTask } = await import("../../src/services/task-claim-dispatch.js");
const { dispatchQueuedRetry } = await import("../../src/services/task-claim-retry.js");
const { enqueueRetry } = await import("../../src/services/task-retry.js");
const { dispatchQueuedTasks } = await import("../../src/services/task-dispatch.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { createTaskGitRepo, createTaskProject, insertFailedTaskWithPreservedBranch } =
  await import("../helpers/task-retry-fixture.js");

const tmpDb = path.join(os.tmpdir(), `task-claim-codex-trust-${process.pid}.db`);

describe("codex /hooks trust gate at task dispatch", () => {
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
    mockGetCodexHookTrust.mockReset();
    mockGetCodexHookTrust.mockReturnValue("trusted");
  });

  async function setup(defaultAgent = "codex") {
    const app = await buildApp();
    const cwd = createTaskGitRepo("task-claim-codex-trust-repo-");
    const projectId = await createTaskProject(app, cwd, `codex-trust-${Date.now()}`);
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { defaultAgent },
    });
    return { app, cwd, projectId };
  }

  it("holds a local codex claim while trust is pending, then dispatches and clears reason once trusted", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 101,
        title: "codex pending",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, task.id)).ok).toBe(true);

    mockGetCodexHookTrust.mockReturnValue("pending");
    const held = await dispatchClaimedTask(app, task.id);
    expect(held).toEqual({
      ok: false,
      reason: "codex-trust-held",
      detail: CODEX_TRUST_HOLD_DETAIL,
    });

    const [heldRow] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(heldRow.status).toBe("ready");
    expect(heldRow.sessionId).toBeNull();
    expect(heldRow.failureReason).toBe(CODEX_TRUST_HOLD_DETAIL);
    expect(heldRow.dispatchHeld).toBe(true);

    // Subsequent tick while still pending keeps the hold without failing or spawning.
    const heldAgain = await dispatchClaimedTask(app, task.id);
    expect(heldAgain).toMatchObject({ ok: false, reason: "codex-trust-held" });

    // Once trusted, dispatch succeeds and clears the hold reason.
    mockGetCodexHookTrust.mockReturnValue("trusted");
    const dispatched = await dispatchClaimedTask(app, task.id);
    expect(dispatched.ok).toBe(true);

    const [startedRow] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(startedRow.status).toBe("in_progress");
    expect(startedRow.sessionId).not.toBeNull();
    expect(startedRow.failureReason).toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("dispatches a non-codex agent even when codex trust is pending", async () => {
    const { app, cwd, projectId } = await setup("claude");
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 102,
        title: "claude task",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, task.id)).ok).toBe(true);
    mockGetCodexHookTrust.mockReturnValue("pending");

    const dispatched = await dispatchClaimedTask(app, task.id);
    expect(dispatched.ok).toBe(true);
    expect(mockGetCodexHookTrust).not.toHaveBeenCalled();

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("dispatches when codex hook trust is not-installed", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 103,
        title: "not installed",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, task.id)).ok).toBe(true);
    mockGetCodexHookTrust.mockReturnValue("not-installed");

    const dispatched = await dispatchClaimedTask(app, task.id);
    expect(dispatched.ok).toBe(true);

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("fails open and dispatches when getCodexHookTrust throws", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 104,
        title: "throwing trust",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, task.id)).ok).toBe(true);
    mockGetCodexHookTrust.mockImplementation(() => {
      throw new Error("corrupt config.toml");
    });

    const dispatched = await dispatchClaimedTask(app, task.id);
    expect(dispatched.ok).toBe(true);

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("holds a queued retry while codex trust is pending, then dispatches once trusted", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 105);

    expect((await enqueueRetry(app, task.id)).ok).toBe(true);

    mockGetCodexHookTrust.mockReturnValue("pending");
    const held = await dispatchQueuedRetry(app, task.id);
    expect(held).toEqual({
      ok: false,
      reason: "codex-trust-held",
      detail: CODEX_TRUST_HOLD_DETAIL,
    });

    const [heldRow] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(heldRow.status).toBe("ready");
    expect(heldRow.resumeQueued).toBe(true);
    expect(heldRow.failureReason).toBe(CODEX_TRUST_HOLD_DETAIL);

    mockGetCodexHookTrust.mockReturnValue("trusted");
    const dispatched = await dispatchQueuedRetry(app, task.id);
    expect(dispatched.ok).toBe(true);

    const [startedRow] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(startedRow.status).toBe("in_progress");
    expect(startedRow.failureReason).toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("dispatchQueuedTasks continues past a codex-trust-held task so later tasks still dispatch", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const [codexTask] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 106,
        title: "codex first",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();
    const [claudeTask] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 107,
        title: "claude second",
        body: "Agent: claude\n\ndetails",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, codexTask.id)).ok).toBe(true);
    expect((await markStart(app, claudeTask.id)).ok).toBe(true);

    mockGetCodexHookTrust.mockReturnValue("pending");
    await dispatchQueuedTasks(app);

    const [codexRow] = app.db.select().from(tasks).where(eq(tasks.id, codexTask.id)).all();
    const [claudeRow] = app.db.select().from(tasks).where(eq(tasks.id, claudeTask.id)).all();
    expect(codexRow.status).toBe("ready");
    expect(codexRow.failureReason).toBe(CODEX_TRUST_HOLD_DETAIL);
    expect(claudeRow.status).toBe("in_progress");

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("clears the hold reason once trust becomes trusted even if dispatch then hits cap", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 108,
        title: "cap after trust",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, task.id)).ok).toBe(true);
    mockGetCodexHookTrust.mockReturnValue("pending");
    expect((await dispatchClaimedTask(app, task.id)).ok).toBe(false);

    // Fill the concurrency cap (1) with another in_progress task so the next
    // dispatch clears the trust hold and then hits "cap" before spawning.
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { maxConcurrent: 1 } },
    });
    const [other] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 110,
        title: "running",
        body: "details",
        status: "in_progress",
      })
      .returning()
      .all();

    try {
      mockGetCodexHookTrust.mockReturnValue("trusted");
      const capped = await dispatchClaimedTask(app, task.id);
      expect(capped).toMatchObject({ ok: false, reason: "cap" });
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(row.failureReason).toBeNull();
      expect(row.dispatchHeld).toBe(false);
    } finally {
      app.db.delete(tasks).where(eq(tasks.id, other.id)).run();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    }
  });

  /** Fills a cap of 1, so a dispatch stops right after the trust gate. */
  async function fillCap(app: Awaited<ReturnType<typeof buildApp>>, projectId: number) {
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { maxConcurrent: 1 } },
    });
    return app.db
      .insert(tasks)
      .values({ projectId, issueNumber: 199, title: "running", status: "in_progress" })
      .returning()
      .all()[0];
  }

  async function remoteSetup() {
    const app = await buildApp();
    const res = await seedHostResponse(app, {
      name: `remote-codex-host-${Date.now()}`,
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = res.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    app.hostCapacityTracker?.record(hostId, {
      platform: "linux",
      logicalCores: 4,
      loadAverage1m: 0,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    const [project] = app.db
      .insert(projects)
      .values({
        name: `remote-codex-${Date.now()}`,
        cwd: "/srv/remote-proj",
        hostId,
        placement: "pinned",
        defaultAgent: "codex",
      })
      .returning()
      .all();
    const report = (hookTrust?: CodexHookTrust) =>
      app.hostAgentTracker?.recordClis(hostId, [
        { id: "agent:codex", command: "codex", kind: "agent", available: true, hookTrust },
      ] as never);
    const insert = (issueNumber: number, extra: Partial<typeof tasks.$inferInsert> = {}) =>
      app.db
        .insert(tasks)
        .values({
          projectId: project.id,
          issueNumber,
          title: "remote codex",
          body: "details",
          status: "ready",
          ...extra,
        })
        .returning()
        .all()[0];
    const readRow = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).all()[0];
    // Leftover rows would be picked up by later tests' sweeps.
    const close = async () => {
      app.db.delete(tasks).where(eq(tasks.projectId, project.id)).run();
      await app.close();
    };
    const name = res.json().name as string;
    const capped = () => fillCap(app, project.id);
    return { app, hostId, hostName: name, report, insert, readRow, capped, close };
  }

  it("holds a remote claim while its host reports pending, and releases it once trusted", async () => {
    const { app, hostName, report, insert, readRow, capped, close } = await remoteSetup();
    const task = insert(109);
    try {
      expect((await markStart(app, task.id)).ok).toBe(true);
      report("pending");
      const held = await dispatchClaimedTask(app, task.id);
      expect(held).toMatchObject({ ok: false, reason: "codex-trust-held" });
      expect(readRow(task.id)).toMatchObject({
        status: "ready",
        dispatchHeld: true,
        failureReason: `${CODEX_TRUST_HOLD_DETAIL} on host ${hostName}`,
      });
      expect(mockGetCodexHookTrust).not.toHaveBeenCalled();
      expect(isCodexTrustHoldDetail(`${CODEX_TRUST_HOLD_DETAIL} on host mac`)).toBe(true);

      await capped();
      report("trusted");
      expect(await dispatchClaimedTask(app, task.id)).toMatchObject({ reason: "cap" });
      expect(readRow(task.id)).toMatchObject({ failureReason: null, dispatchHeld: false });
    } finally {
      await close();
    }
  });

  it("holds and releases a remote queued retry the same way", async () => {
    const { app, report, insert, readRow, capped, close } = await remoteSetup();
    const task = insert(116, { resumeQueued: true, branchName: "mullion/task-116" });
    try {
      report("pending");
      const held = await dispatchQueuedRetry(app, task.id);
      expect(held).toMatchObject({ ok: false, reason: "codex-trust-held" });

      await capped();
      report("trusted");
      expect(await dispatchQueuedRetry(app, task.id)).toMatchObject({ reason: "cap" });
      expect(readRow(task.id)).toMatchObject({ failureReason: null, dispatchHeld: false });
    } finally {
      await close();
    }
  });

  it("re-reads a held host only once its CLI list is old, without waiting for it", async () => {
    const { app, hostId, report, insert, close } = await remoteSetup();
    const task = insert(118);
    try {
      expect((await markStart(app, task.id)).ok).toBe(true);
      const readAt = (ageMs: number) =>
        app.hostAgentTracker?.record(
          hostId,
          { ...app.hostAgentTracker.get(hostId)!, clisReadAt: Date.now() },
          Date.now() - ageMs,
        );
      report("pending");
      mockRefreshRemoteHostAgents.mockClear();
      // A read that never settles: dispatch must not wait for it.
      mockRefreshRemoteHostAgents.mockReturnValue(new Promise<void>(() => {}));

      readAt(60_000);
      await dispatchClaimedTask(app, task.id);
      expect(mockRefreshRemoteHostAgents).not.toHaveBeenCalled();

      readAt(5 * 60_000);
      const held = await dispatchClaimedTask(app, task.id);
      expect(held).toMatchObject({ reason: "codex-trust-held" });
      expect(mockRefreshRemoteHostAgents).toHaveBeenCalledTimes(1);

      report("trusted");
      readAt(5 * 60_000);
      mockRefreshRemoteHostAgents.mockClear();
      await fillCap(app, task.projectId);
      await dispatchClaimedTask(app, task.id);
      expect(mockRefreshRemoteHostAgents).not.toHaveBeenCalled();
    } finally {
      mockRefreshRemoteHostAgents.mockReturnValue(Promise.resolve());
      await close();
    }
  });

  it("does not hold a remote claim whose host has not reported its hook trust", async () => {
    mockGetCodexHookTrust.mockReturnValue("pending");
    // No list read yet, then a list from an agent without the field.
    for (const listRead of [false, true]) {
      const { app, report, insert, close } = await remoteSetup();
      const task = insert(117);
      try {
        expect((await markStart(app, task.id)).ok).toBe(true);
        if (listRead) report(undefined);
        const outcome = await dispatchClaimedTask(app, task.id);
        expect(outcome).not.toMatchObject({ reason: "codex-trust-held" });
      } finally {
        await close();
      }
    }
    expect(mockGetCodexHookTrust).not.toHaveBeenCalled();
  });

  it("clears a prior placement-hold dispatchFailingSince when codex trust hold takes over and clears", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 111,
        title: "placement hold then codex trust",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, task.id)).ok).toBe(true);

    // Seed a 5.5h placement hold before codexTrustHold runs.
    const priorStamp = new Date(Date.now() - 5.5 * 60 * 60 * 1000);
    app.db
      .update(tasks)
      .set({
        failureReason: "prior placement hold",
        dispatchHeld: true,
        dispatchFailingSince: priorStamp,
      })
      .where(eq(tasks.id, task.id))
      .run();

    mockGetCodexHookTrust.mockReturnValue("pending");
    const held = await dispatchClaimedTask(app, task.id);
    expect(held).toMatchObject({ ok: false, reason: "codex-trust-held" });

    const [heldRow] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(heldRow.failureReason).toBe(CODEX_TRUST_HOLD_DETAIL);
    expect(heldRow.dispatchHeld).toBe(true);
    expect(heldRow.dispatchFailingSince).toBeNull();

    // Now fill the cap and turn trust to trusted: the cleared row must keep dispatchFailingSince null.
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { maxConcurrent: 1 } },
    });
    const [other] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 112,
        title: "running",
        body: "details",
        status: "in_progress",
      })
      .returning()
      .all();

    try {
      mockGetCodexHookTrust.mockReturnValue("trusted");
      const capped = await dispatchClaimedTask(app, task.id);
      expect(capped).toMatchObject({ ok: false, reason: "cap" });
      const [clearedRow] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(clearedRow.failureReason).toBeNull();
      expect(clearedRow.dispatchHeld).toBe(false);
      expect(clearedRow.dispatchFailingSince).toBeNull();
    } finally {
      app.db.delete(tasks).where(eq(tasks.id, other.id)).run();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    }
  });

  it("repairs dispatchHeld=false on a row that already carries CODEX_TRUST_HOLD_DETAIL", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 113,
        title: "repair dispatchHeld",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, task.id)).ok).toBe(true);
    app.db
      .update(tasks)
      .set({
        failureReason: CODEX_TRUST_HOLD_DETAIL,
        dispatchHeld: false,
      })
      .where(eq(tasks.id, task.id))
      .run();

    mockGetCodexHookTrust.mockReturnValue("pending");
    const held = await dispatchClaimedTask(app, task.id);
    expect(held).toEqual({
      ok: false,
      reason: "codex-trust-held",
      detail: CODEX_TRUST_HOLD_DETAIL,
    });

    const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(row.dispatchHeld).toBe(true);
    expect(row.failureReason).toBe(CODEX_TRUST_HOLD_DETAIL);

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("clears stale dispatchFailingSince on a pending tick when row already carries CODEX_TRUST_HOLD_DETAIL and dispatchHeld=true", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 114,
        title: "repair stale clock on pending tick",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, task.id)).ok).toBe(true);
    const priorStamp = new Date(Date.now() - 5.5 * 60 * 60 * 1000);
    app.db
      .update(tasks)
      .set({
        failureReason: CODEX_TRUST_HOLD_DETAIL,
        dispatchHeld: true,
        dispatchFailingSince: priorStamp,
      })
      .where(eq(tasks.id, task.id))
      .run();

    mockGetCodexHookTrust.mockReturnValue("pending");
    const held = await dispatchClaimedTask(app, task.id);
    expect(held).toEqual({
      ok: false,
      reason: "codex-trust-held",
      detail: CODEX_TRUST_HOLD_DETAIL,
    });

    const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(row.failureReason).toBe(CODEX_TRUST_HOLD_DETAIL);
    expect(row.dispatchHeld).toBe(true);
    expect(row.dispatchFailingSince).toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("resets stale dispatchFailingSince in the same tick when codex trust clears and a later step fails", async () => {
    const { app, cwd, projectId } = await setup("codex");
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 115,
        title: "reset stale clock when trust clears",
        body: "details",
        status: "ready",
      })
      .returning()
      .all();

    expect((await markStart(app, task.id)).ok).toBe(true);
    const priorStamp = new Date(Date.now() - 5.5 * 60 * 60 * 1000);
    app.db
      .update(tasks)
      .set({
        failureReason: CODEX_TRUST_HOLD_DETAIL,
        dispatchHeld: true,
        dispatchFailingSince: priorStamp,
      })
      .where(eq(tasks.id, task.id))
      .run();

    // Ensure prior tests' maxConcurrent: 1 setting does not trip the cap before worktree creation.
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { maxConcurrent: 1000 } },
    });

    // Remove the project checkout so worktree creation fails after codexTrustHold clears.
    fs.rmSync(cwd, { recursive: true, force: true });

    mockGetCodexHookTrust.mockReturnValue("trusted");
    const before = Date.now();
    const failed = await dispatchClaimedTask(app, task.id);
    expect(failed).toMatchObject({ ok: false, reason: "worktree-failed" });

    const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(row.dispatchHeld).toBe(false);
    expect(row.dispatchFailingSince).not.toBeNull();
    expect(Math.abs(row.dispatchFailingSince!.getTime() - before)).toBeLessThan(60_000);

    await app.close();
  });
});
