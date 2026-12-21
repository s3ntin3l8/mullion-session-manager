// failReviewingGate's diagnostic snapshot (the no-commits failure path).
// The reconciler's own test file covers the transition itself and is at its
// file-size ceiling, so the snapshot's tests live here, calling the function
// directly with a stub backend.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type { killSession as KillSessionFn } from "../../src/services/session-lifecycle.js";

const {
  mockResolveHostGitStatus,
  mockResolveHostBranches,
  mockCommitHostWipChanges,
  mockRemoveCheckoutIfClean,
  mockDeleteTaskBranch,
  mockSyncTaskTransition,
  mockKillSession,
} = vi.hoisted(() => ({
  mockResolveHostGitStatus: vi.fn(),
  mockResolveHostBranches: vi.fn(),
  mockCommitHostWipChanges: vi.fn(),
  mockRemoveCheckoutIfClean: vi.fn(),
  mockDeleteTaskBranch: vi.fn(),
  mockSyncTaskTransition: vi.fn(),
  mockKillSession: vi.fn(),
}));

vi.mock("../../src/services/session-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<{ killSession: typeof KillSessionFn }>();
  return {
    ...actual,
    killSession: (...args: Parameters<typeof KillSessionFn>) =>
      mockKillSession.getMockImplementation()
        ? mockKillSession(...args)
        : actual.killSession(...args),
  };
});

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveHostGitStatus: mockResolveHostGitStatus,
  resolveHostBranches: mockResolveHostBranches,
  commitHostWipChanges: mockCommitHostWipChanges,
}));
vi.mock("../../src/services/checkout-removal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  removeCheckoutIfClean: mockRemoveCheckoutIfClean,
}));
vi.mock("../../src/services/task-branch-delete.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteTaskBranch: mockDeleteTaskBranch,
}));
vi.mock("../../src/services/task-github-sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  syncTaskTransition: mockSyncTaskTransition,
}));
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
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawn: vi.fn(() => {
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

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { failReviewingGate } = await import("../../src/services/task-gate-failure.js");
const { enqueueRetry } = await import("../../src/services/task-retry.js");
const { projects, sessions, tasks, sessionEvents } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-gate-failure-${process.pid}.db`);

describe("failReviewingGate — failure diagnostics", () => {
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
    mockResolveHostGitStatus.mockReset();
    mockResolveHostBranches.mockReset();
    mockResolveHostBranches.mockResolvedValue({
      ok: true,
      value: [
        {
          name: "mullion/task-999",
          isCurrent: false,
          sha: "0000000000000000000000000000000000000000",
        },
      ],
    });
    mockCommitHostWipChanges.mockReset();
    mockRemoveCheckoutIfClean.mockReset();
    mockRemoveCheckoutIfClean.mockResolvedValue({ removed: true });
    mockDeleteTaskBranch.mockReset();
    mockDeleteTaskBranch.mockResolvedValue({ deleted: true });
    mockSyncTaskTransition.mockReset();
    mockSyncTaskTransition.mockResolvedValue(undefined);
    mockKillSession.mockReset();
  });

  async function setup(scrollback: () => Promise<Buffer>) {
    const app = await buildApp();
    const projectRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p-diag", cwd: "/tmp" },
    });
    const projectId = projectRes.json().id as number;
    const sessionRes = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    const sessionId = sessionRes.json().id as number;
    const claimedAt = new Date(Date.now() - 20 * 60_000);
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "t",
        status: "in_progress",
        sessionId,
        claimedAt,
        worktreePath: "/tmp/mullion-task-worktree",
        branchName: "mullion/task-999",
        baseSha: "0000000000000000000000000000000000000000",
        agentCommand: "agy",
        model: "gemini-3.8-flash-medium",
      })
      .returning()
      .all();
    app.db
      .insert(sessionEvents)
      .values({ sessionId, seq: 1, kind: "agentIdle", ts: Date.now(), payload: null })
      .run();
    const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
    const [session] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
    const backend = {
      getScrollback: scrollback,
      removeWorktreeIfClean: vi.fn().mockResolvedValue(undefined),
    };
    const run = () =>
      failReviewingGate(
        app,
        task,
        session,
        project,
        backend as never,
        "in_progress",
        "agent ended its turn with no commits on mullion/task-999",
        new Date(),
      );
    const row = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    return { app, run, row, task, session, project, backend };
  }

  it("stores the scrollback tail, agent, model, runtime, git status and salvage outcome", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
    const { app, run, row } = await setup(async () =>
      Buffer.from(`\u001b[31m${lines}\u001b[0m\nsk-ant-abc123secret\nI give up\n`),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: {
        isRepo: true,
        status: { files: [{ path: "x.ts", status: "M" }], hash: "0000000" },
      },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: true } });

    await run();

    const r = row();
    expect(r.status).toBe("failed");
    const d = r.failureDiagnostics!;
    expect(d).toContain("Agent: agy");
    expect(d).toContain("Model: gemini-3.8-flash-medium");
    expect(d).toContain("Runtime: 20 min");
    expect(d).toContain("M x.ts");
    expect(d).toContain("committed a WIP commit");
    expect(d).toContain("agentIdle");
    expect(d).toContain("I give up");
    expect(d).not.toContain("line 5\n"); // only the last 40 lines
    expect(d).not.toContain("\u001b");
    expect(d).not.toContain("sk-ant-abc123secret");
    await app.close();
  });

  it("still fails the task and names what was unavailable when collection throws", async () => {
    const { app, run, row } = await setup(async () => {
      throw new Error("session gone");
    });
    mockResolveHostGitStatus.mockRejectedValue(new Error("git exploded"));
    mockCommitHostWipChanges.mockResolvedValue({
      ok: true,
      value: { committed: false, error: "git add -u failed" },
    });

    await run();

    const r = row();
    expect(r.status).toBe("failed");
    expect(r.failureReason).toContain("no commits");
    expect(r.failureDiagnostics).toContain("Terminal tail: unavailable");
    expect(r.failureDiagnostics).toContain("Git status: unavailable");
    expect(r.failureDiagnostics).toContain("failed (git add -u failed)");
    await app.close();
  });

  it("says git status was not collected when the task has no worktree (#3554)", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { files: [{ path: "should-not-appear.ts", status: "M" }] } },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });

    await failReviewingGate(
      app,
      { ...task, worktreePath: null },
      session,
      project,
      backend as never,
      "in_progress",
      "agent ended its turn with no commits",
      new Date(),
    );

    const d = row().failureDiagnostics!;
    expect(d).toContain("Git status: not collected");
    expect(d).not.toContain("should-not-appear.ts");
    expect(mockResolveHostGitStatus).not.toHaveBeenCalled();
    await app.close();
  });

  it("fails the gate open when the WIP salvage outcome is unknown (#2621)", async () => {
    const { app, run, row } = await setup(async () => Buffer.from("tail"));
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: false, status: null },
    });
    mockCommitHostWipChanges.mockResolvedValue({
      ok: false,
      reason: "outcome-unknown",
      detail: "channel closed",
    });

    await run();

    // Fails open: the WIP salvage is skipped, nothing is retried.
    expect(mockCommitHostWipChanges).toHaveBeenCalledTimes(1);
    expect(row().status).not.toBe("completed");
    await app.close();
  });

  it("caps an oversized scrollback", async () => {
    const { app, run, row } = await setup(async () => Buffer.from("z".repeat(200_000)));
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: false, status: null },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });

    await run();

    expect(row().failureDiagnostics!.length).toBeLessThanOrEqual(4000);
    await app.close();
  });

  it("deletes empty branch and clears branch/worktree on an infrastructure failure at baseSha so enqueueRetry resets to ready", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { files: [], hash: "0000000" } },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });

    await failReviewingGate(
      app,
      task,
      session,
      project,
      backend as never,
      "in_progress",
      "infrastructure failure: Could not reach GitHub: The operation was aborte… (no commits on mullion/task-999)",
      new Date(),
    );

    expect(mockRemoveCheckoutIfClean).toHaveBeenCalledTimes(1);
    expect(mockDeleteTaskBranch).toHaveBeenCalledWith(
      app,
      expect.objectContaining({ hostId: project.hostId }),
      "mullion/task-999",
    );
    expect(row()).toMatchObject({
      status: "failed",
      branchName: null,
      worktreePath: null,
    });
    expect(await enqueueRetry(app, task.id)).toEqual({ ok: true });
    expect(row()).toMatchObject({
      status: "ready",
      resumeQueued: false,
      failureReason: null,
    });
    await app.close();
  });

  it("preserves branch/worktree on an infrastructure failure when HEAD is ahead of baseSha (seeded round)", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { files: [], hash: "1111111" } },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });

    await failReviewingGate(
      app,
      task,
      session,
      project,
      backend as never,
      "in_progress",
      "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
      new Date(),
    );

    expect(mockDeleteTaskBranch).not.toHaveBeenCalled();
    expect(row()).toMatchObject({
      status: "failed",
      branchName: "mullion/task-999",
      worktreePath: "/tmp/mullion-task-worktree",
    });
    await app.close();
  });

  it("preserves branch/worktree on an infrastructure failure when deleting the empty branch fails", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { files: [], hash: "0000000" } },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });
    mockDeleteTaskBranch.mockResolvedValue({ deleted: false, reason: "delete-failed" });

    await failReviewingGate(
      app,
      task,
      session,
      project,
      backend as never,
      "in_progress",
      "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
      new Date(),
    );

    expect(mockDeleteTaskBranch).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({
      status: "failed",
      branchName: "mullion/task-999",
      worktreePath: "/tmp/mullion-task-worktree",
    });
    await app.close();
  });

  it("preserves branch/worktree on an infrastructure failure when a WIP salvage commit was created", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { files: [{ path: "a.ts", status: "M" }], hash: "0000000" } },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: true } });

    await failReviewingGate(
      app,
      task,
      session,
      project,
      backend as never,
      "in_progress",
      "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
      new Date(),
    );

    expect(mockDeleteTaskBranch).not.toHaveBeenCalled();
    expect(row()).toMatchObject({
      status: "failed",
      branchName: "mullion/task-999",
      worktreePath: "/tmp/mullion-task-worktree",
    });
    await app.close();
  });

  it("runs syncTaskTransition after cleanup completes", async () => {
    const order: string[] = [];
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { files: [], hash: "0000000" } },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });
    mockRemoveCheckoutIfClean.mockImplementation(async () => {
      order.push("removeCheckoutIfClean");
      return { removed: true };
    });
    mockDeleteTaskBranch.mockImplementation(async () => {
      order.push("deleteTaskBranch");
      return { deleted: true };
    });
    mockSyncTaskTransition.mockImplementation(async () => {
      order.push("syncTaskTransition");
    });

    await failReviewingGate(
      app,
      task,
      session,
      project,
      backend as never,
      "in_progress",
      "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
      new Date(),
    );

    expect(order).toEqual(["removeCheckoutIfClean", "deleteTaskBranch", "syncTaskTransition"]);
    expect(row()).toMatchObject({ status: "failed", branchName: null, worktreePath: null });
    await app.close();
  });

  it("skips branch deletion and sync when Retry claims the task during cleanup", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    try {
      mockResolveHostGitStatus.mockResolvedValue({
        ok: true,
        value: { isRepo: true, status: { files: [], hash: "0000000" } },
      });
      mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });
      mockRemoveCheckoutIfClean.mockImplementation(async () => {
        expect(await enqueueRetry(app, task.id)).toEqual({ ok: true });
        return { removed: true };
      });

      await failReviewingGate(
        app,
        task,
        session,
        project,
        backend as never,
        "in_progress",
        "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
        new Date(),
      );

      expect(mockResolveHostBranches).not.toHaveBeenCalled();
      expect(mockDeleteTaskBranch).not.toHaveBeenCalled();
      expect(mockSyncTaskTransition).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        "failed",
      );
      expect(row()).toMatchObject({
        status: "claimed",
        branchName: "mullion/task-999",
        worktreePath: "/tmp/mullion-task-worktree",
      });
    } finally {
      await app.close();
    }
  });

  it("skips worktree removal, branch deletion and sync when Retry claims the task during killSession", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    try {
      mockResolveHostGitStatus.mockResolvedValue({
        ok: true,
        value: { isRepo: true, status: { files: [], hash: "0000000" } },
      });
      mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });
      mockKillSession.mockImplementationOnce(async () => {
        expect(await enqueueRetry(app, task.id)).toEqual({ ok: true });
      });

      await failReviewingGate(
        app,
        task,
        session,
        project,
        backend as never,
        "in_progress",
        "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
        new Date(),
      );

      expect(mockRemoveCheckoutIfClean).not.toHaveBeenCalled();
      expect(mockResolveHostBranches).not.toHaveBeenCalled();
      expect(mockDeleteTaskBranch).not.toHaveBeenCalled();
      expect(mockSyncTaskTransition).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        "failed",
      );
      expect(row()).toMatchObject({
        status: "claimed",
        branchName: "mullion/task-999",
        worktreePath: "/tmp/mullion-task-worktree",
      });
    } finally {
      await app.close();
    }
  });

  it("skips branch deletion and sync when Retry claims the task during branch tip inspection", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    try {
      mockResolveHostGitStatus.mockResolvedValue({
        ok: true,
        value: { isRepo: true, status: { files: [], hash: "0000000" } },
      });
      mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });
      mockResolveHostBranches.mockImplementation(async () => {
        expect(await enqueueRetry(app, task.id)).toEqual({ ok: true });
        return {
          ok: true,
          value: [
            {
              name: "mullion/task-999",
              isCurrent: false,
              sha: "0000000000000000000000000000000000000000",
            },
          ],
        };
      });

      await failReviewingGate(
        app,
        task,
        session,
        project,
        backend as never,
        "in_progress",
        "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
        new Date(),
      );

      expect(mockDeleteTaskBranch).not.toHaveBeenCalled();
      expect(mockSyncTaskTransition).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        "failed",
      );
      expect(row()).toMatchObject({
        status: "claimed",
        branchName: "mullion/task-999",
        worktreePath: "/tmp/mullion-task-worktree",
      });
    } finally {
      await app.close();
    }
  });

  it("clears branch/worktree when the branch list succeeds but the branch is already absent", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { files: [], hash: "0000000" } },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });
    mockResolveHostBranches.mockResolvedValue({ ok: true, value: [] });

    await failReviewingGate(
      app,
      task,
      session,
      project,
      backend as never,
      "in_progress",
      "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
      new Date(),
    );

    expect(mockDeleteTaskBranch).not.toHaveBeenCalled();
    expect(row()).toMatchObject({
      status: "failed",
      branchName: null,
      worktreePath: null,
    });
    await app.close();
  });

  it("preserves branch/worktree when resolveHostBranches cannot read the host", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { files: [], hash: "0000000" } },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });
    mockResolveHostBranches.mockResolvedValue({ ok: false, reason: "offline" });

    await failReviewingGate(
      app,
      task,
      session,
      project,
      backend as never,
      "in_progress",
      "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
      new Date(),
    );

    expect(mockDeleteTaskBranch).not.toHaveBeenCalled();
    expect(row()).toMatchObject({
      status: "failed",
      branchName: "mullion/task-999",
      worktreePath: "/tmp/mullion-task-worktree",
    });
    await app.close();
  });

  it("preserves branch/worktree when HEAD is at baseSha but the branch ref moved ahead", async () => {
    const { app, row, task, session, project, backend } = await setup(async () =>
      Buffer.from("tail"),
    );
    mockResolveHostGitStatus.mockResolvedValue({
      ok: true,
      value: { isRepo: true, status: { files: [], hash: "0000000" } },
    });
    mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: false } });
    mockResolveHostBranches.mockResolvedValue({
      ok: true,
      value: [
        {
          name: "mullion/task-999",
          isCurrent: false,
          sha: "1111111111111111111111111111111111111111",
        },
      ],
    });

    await failReviewingGate(
      app,
      task,
      session,
      project,
      backend as never,
      "in_progress",
      "infrastructure failure: Could not reach GitHub: ECONNRESET (no commits on mullion/task-999)",
      new Date(),
    );

    expect(mockDeleteTaskBranch).not.toHaveBeenCalled();
    expect(row()).toMatchObject({
      status: "failed",
      branchName: "mullion/task-999",
      worktreePath: "/tmp/mullion-task-worktree",
    });
    await app.close();
  });
});
