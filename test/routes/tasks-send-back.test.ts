import { describe, it, expect, vi, onTestFinished } from "vitest";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  createTaskProject,
  createSessionId,
  insertTaskRow,
  readTaskRow,
  stubResolveBackend,
} from "../helpers/tasks-routes-harness.js";
import { createTaskGitRepo } from "../helpers/task-retry-fixture.js";
import type { SessionBackend } from "../../src/services/session-backend.js";
import { sessions, tasks } from "../../src/db/schema.js";
import { registerTaskTransitionListener } from "../../src/services/task-state.js";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("../../src/services/host-git.js", async (io) =>
  (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
);

// POST /api/tasks/:id/reject on an APPROVED task ("Send back"): a `done`,
// unmerged task with a PR goes back to `reviewing` with its worktree recreated
// and then through the ordinary reject spell. The worker that approved it has
// usually exited, so the re-seed path is the normal one. Session spawn is faked
// (node-pty / systemd-run), git is real; the worktree recreation is stubbed.
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { mockForceRemove } = vi.hoisted(() => ({
  mockForceRemove: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../src/services/checkout-removal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  forceRemoveCheckout: mockForceRemove,
}));

describe("POST /api/tasks/:id/reject on an approved, unmerged task", () => {
  async function approvedTask(overrides: Record<string, unknown> = {}, spawnFails = false) {
    const app = await buildTestApp();
    const cwd = createTaskGitRepo("tasks-send-back-repo-");
    onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const projectId = await createTaskProject(app, cwd, "send-back");
    const oldSessionId = await createSessionId(app, { projectId, command: "claude" });
    // The worker that got the task approved has exited.
    app.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, oldSessionId)).run();
    const task = await insertTaskRow(app, {
      projectId,
      title: "approved work",
      body: "the widget explodes",
      status: "done",
      sessionId: oldSessionId,
      worktreePath: null,
      branchName: "mullion/task-send-back",
      agentCommand: "claude",
      prNumber: 7,
      prUrl: "https://github.com/o/r/pull/7",
      mergeRequestedAt: new Date(),
      mergeError: "Held: a non-required check is red",
      completedAt: new Date(),
      ...overrides,
    });
    const resume = vi.fn().mockResolvedValue({ path: cwd, branch: "mullion/task-send-back" });
    const spawnCalls: Parameters<SessionBackend["spawn"]>[0][] = [];
    await stubResolveBackend((_hostId, real) => ({
      liveStatus: () => Promise.resolve({}),
      resumeTaskWorktree: resume,
      spawn: (o: Parameters<SessionBackend["spawn"]>[0]) => {
        spawnCalls.push(o);
        if (spawnFails) return Promise.reject(new Error("no pty"));
        return real.spawn(o);
      },
    }));
    return { app, cwd, task, oldSessionId, resume, spawnCalls };
  }

  // Transitions are broadcast, not stored: collect them from the listener seam.
  const seen: { taskId: number; edge: string }[] = [];
  let onTransition:
    | ((
        app: Parameters<Parameters<typeof registerTaskTransitionListener>[0]>[0],
        taskId: number,
        edge: string,
      ) => void)
    | null = null;
  registerTaskTransitionListener((app, t) => {
    onTransition?.(app, t.taskId, `${t.from}->${t.to}`);
    seen.push({ taskId: t.taskId, edge: `${t.from}->${t.to}:${t.via}` });
  });
  function transitions(_app: unknown, taskId: number) {
    return seen.filter((t) => t.taskId === taskId).map((t) => t.edge);
  }

  it("sends it back to its worker with the feedback in the re-seed prompt", async () => {
    const { app, cwd, task, oldSessionId, resume, spawnCalls } = await approvedTask({
      staleBaseRefreshes: 2,
      // #4647 — sending a task back ends the permission to resolve threads.
      openThreadsAccepted: new Date(),
    });

    const res = await POST(app, `/api/tasks/${task.id}/reject`, { feedback: "fix the red check" });

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("in_progress");
    expect(res.json().sessionId).not.toBe(oldSessionId);
    expect(resume).toHaveBeenCalledTimes(1);
    const row = await readTaskRow(app, task.id);
    expect(row.mergeRequestedAt).toBeNull();
    expect(row.mergeError).toBeNull();
    expect(row.staleBaseRefreshes).toBe(0);
    expect(row.openThreadsAccepted).toBeNull();
    expect(row.worktreePath).toBe(cwd);
    expect(row.mergedAt).toBeNull();
    // A human send-back spends neither automatic cap.
    expect(row.autoReturnRounds).toBe(task.autoReturnRounds);
    expect(row.postApproveCiFixAttempts).toBe(task.postApproveCiFixAttempts);
    expect(transitions(app, task.id)).toEqual(
      expect.arrayContaining(["done->reviewing:reject", "reviewing->in_progress:reject"]),
    );
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].initialPrompt).toContain("fix the red check");
  });

  it("fails the task with its worktree kept when the re-seed fails", async () => {
    const { app, cwd, task } = await approvedTask({}, true);

    const res = await POST(app, `/api/tasks/${task.id}/reject`, { feedback: "x" });

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("failed");
    expect((await readTaskRow(app, task.id)).worktreePath).toBe(cwd);
  });

  async function expectRefused(
    overrides: Record<string, unknown>,
    message: RegExp,
    resumeResult?: null,
  ) {
    const { app, task, resume } = await approvedTask(overrides);
    if (resumeResult === null) resume.mockResolvedValue(null);
    const before = await readTaskRow(app, task.id);
    const res = await POST(app, `/api/tasks/${task.id}/reject`, { feedback: "x" });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(message);
    expect(await readTaskRow(app, task.id)).toEqual(before);
    expect(transitions(app, task.id)).toEqual([]);
  }

  it("loses to a merge that lands between the reopen and the reject write", async () => {
    const { app, task } = await approvedTask();
    onTransition = (a, id, edge) => {
      if (id === task.id && edge === "done->reviewing") {
        a.db.update(tasks).set({ mergedAt: new Date() }).where(eq(tasks.id, id)).run();
      }
    };
    onTestFinished(() => {
      onTransition = null;
    });

    const res = await POST(app, `/api/tasks/${task.id}/reject`, { feedback: "x" });

    expect(res.statusCode).toBe(409);
    const row = await readTaskRow(app, task.id);
    expect(row.status).toBe("reviewing");
    expect(row.mergedAt).not.toBeNull();
  });

  it("loses to an auto-rebase that claims the task while the worktree is recreated", async () => {
    const { app, task, resume } = await approvedTask();
    resume.mockImplementation(async () => {
      app.db.update(tasks).set({ rebaseStartedAt: new Date() }).where(eq(tasks.id, task.id)).run();
      return { path: "/tmp/rebase-wt", branch: "mullion/task-send-back" };
    });
    mockForceRemove.mockClear();

    const res = await POST(app, `/api/tasks/${task.id}/reject`, { feedback: "x" });

    expect(res.statusCode).toBe(409);
    const row = await readTaskRow(app, task.id);
    expect(row.status).toBe("done");
    expect(row.rebaseStartedAt).not.toBeNull();
    // Only the stale-path removal before the recreate: the rebase's worktree is kept.
    expect(mockForceRemove).toHaveBeenCalledTimes(1);
  });

  it("refuses a merged task", async () => {
    await expectRefused({ mergedAt: new Date() }, /merged/);
  });

  it("refuses while a live auto-rebase owns the worktree", async () => {
    await expectRefused({ rebaseStartedAt: new Date() }, /auto-rebase/);
  });

  it("refuses when the worktree cannot be recreated", async () => {
    await expectRefused({}, /task's worktree .+ could not be recreated/, null);
  });

  it("refuses a task whose agent takes no seed", async () => {
    await expectRefused({ agentCommand: "bash" }, /cannot take a seed/);
  });

  it("still refuses a done task without a PR", async () => {
    await expectRefused({ prNumber: null, prUrl: null }, /Cannot reject a task in status "done"/);
  });
});
