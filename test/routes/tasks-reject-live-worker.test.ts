import { describe, it, expect, vi, onTestFinished, type Mock } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  createTaskProject,
  createSessionId,
  insertTaskRow,
  readTaskRow,
  readSessionRow,
  stubResolveBackend,
} from "../helpers/tasks-routes-harness.js";
import fs from "node:fs";
import { createTaskGitRepo } from "../helpers/task-retry-fixture.js";
import type { SessionBackend } from "../../src/services/session-backend.js";
import { projects, tasks } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("../../src/services/host-git.js", async (io) =>
  (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
);

// POST /api/tasks/:id/reject on a task whose worker is still running (the
// normal state of a task in review): the feedback is typed into that session,
// or — when it can't take it — the worker is replaced. Split out of
// tasks.test.ts, which this repo's file-size ratchet won't let grow; the
// session spawn is faked the same way (node-pty / systemd-run), git is real.
// test/setup.ts gives the file its own database and HOME.
vi.mock("node-pty", () => mockNodePtyFactory());

vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { deliverRejectFeedback } = await import("../../src/services/task-reject.js");

describe("POST /api/tasks/:id/reject on a task with a live worker", () => {
  // A git-repo project, a live `claude` session in it and an in-review task
  // on that session — the starting point of every test here.
  async function liveWorkerTask(
    name: string,
    sessionModel: string | null | undefined,
    task: { status: "reviewing" | "in_progress"; modelOverride: string | null },
  ) {
    const app = await buildTestApp();
    const cwd = createTaskGitRepo("tasks-reject-live-repo-");
    onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const projectId = await createTaskProject(app, cwd, name);
    const activeSessionId = await createSessionId(app, {
      projectId,
      command: "claude",
      ...(sessionModel ? { model: sessionModel } : {}),
    });
    const row = await insertTaskRow(app, {
      projectId,
      title: "under review",
      body: "the widget explodes",
      sessionId: activeSessionId,
      worktreePath: cwd,
      branchName: "mullion/task-reject-live",
      agentCommand: "claude",
      ...task,
    });
    return { app, projectId, activeSessionId, task: row };
  }

  // The reject feedback reaches a worker that is still alive (the normal
  // state of a task in review — the agent idles at its prompt). `liveStatus`
  // is pinned to "no signal" (idle) so the outcome doesn't depend on what a
  // freshly spawned mock PTY happens to look like; `prompt`/`terminate` are
  // the seams under test. `prompt` defaults to a worker that takes the typed
  // prompt, `terminate` to one that stops cleanly.
  async function rejectActiveWorker(
    stubs: { prompt?: Mock; terminate?: Mock; liveStatus?: Mock } = {},
    opts?: { sessionModel?: string | null; taskModelOverride?: string | null },
  ) {
    const overrides = {
      prompt: vi.fn().mockResolvedValue({ ok: true, outputOffset: 0 }),
      terminate: vi.fn().mockResolvedValue(undefined),
      ...stubs,
    };
    const { app, activeSessionId, task } = await liveWorkerTask(
      "reject-live-p",
      opts?.sessionModel,
      { status: "reviewing", modelOverride: opts?.taskModelOverride ?? null },
    );
    const spawnCalls: Parameters<SessionBackend["spawn"]>[0][] = [];
    await stubResolveBackend((_hostId, real) => ({
      liveStatus: () => Promise.resolve({}),
      spawn: (spawnOpts: Parameters<SessionBackend["spawn"]>[0]) => {
        spawnCalls.push(spawnOpts);
        return real.spawn(spawnOpts);
      },
      ...overrides,
    }));
    const res = await POST(app, `/api/tasks/${task.id}/reject`, {
      feedback: "please fix the tests",
    });
    return { res, activeSessionId, taskId: task.id, spawnCalls, app, ...overrides };
  }

  // The reject answered 200 and the task went back to work on the SAME worker.
  function expectKeptWorker(res: Awaited<ReturnType<typeof POST>>, activeSessionId: number) {
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("in_progress");
    expect(res.json().sessionId).toBe(activeSessionId);
  }

  it("types the feedback into a still-active worker instead of re-seeding", async () => {
    const { res, activeSessionId, taskId, app, prompt, terminate } = await rejectActiveWorker();

    expectKeptWorker(res, activeSessionId);
    expect(prompt).toHaveBeenCalledTimes(1);
    const [id, opts] = prompt.mock.calls[0] as [string, { text: string; submit: boolean }];
    expect(id).toBe(String(activeSessionId));
    expect(opts.submit).toBe(true);
    // The live agent already has the spec and preamble — only the feedback
    // and the branch it keeps working on.
    expect(opts.text).toContain("please fix the tests");
    expect(opts.text).toContain("mullion/task-reject-live");
    expect(opts.text).not.toContain("as a Mullion Task Master worker");
    expect(opts.text).not.toContain("the widget explodes");
    const seed = (await readTaskRow(app, taskId)).resumeSeedPrompt;
    expect(seed).toContain("as a Mullion Task Master worker");
    expect(seed).toContain("the widget explodes");
    expect(seed).toContain("please fix the tests");
    expect(terminate).not.toHaveBeenCalled();
    // Issue #4016 — the re-entered worker holds its host's slot again.
    expect((await readTaskRow(app, taskId)).workerHostId).toBe("local");
  });

  // #4360 — a lost connection of the previous spell must not be continued here.
  it("drops the previous spell's lost connection", async () => {
    const { app, task } = await liveWorkerTask("reject-lost-p", null, {
      status: "reviewing",
      modelOverride: null,
    });
    await app.db
      .update(tasks)
      .set({ connectionLostAt: new Date(), connectionRetryPending: true })
      .where(eq(tasks.id, task.id));
    await stubResolveBackend(() => ({
      liveStatus: () => Promise.resolve({}),
      prompt: () => Promise.resolve({ ok: true, outputOffset: 0 }),
    }));
    await POST(app, `/api/tasks/${task.id}/reject`, { feedback: "please fix the tests" });
    expect(await readTaskRow(app, task.id)).toMatchObject({
      connectionLostAt: null,
      connectionRetryPending: false,
    });
  });

  it("leaves a worker whose host is not answering alone, rather than failing the task", async () => {
    const liveStatus = vi.fn().mockRejectedValue(new Error("connect ETIMEDOUT"));
    const { res, activeSessionId, prompt, terminate } = await rejectActiveWorker({ liveStatus });

    // A sleeping host says nothing about the session: no typing, no terminate,
    // and the task is not failed for a spawn that was never attempted.
    expectKeptWorker(res, activeSessionId);
    expect(prompt).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
  });

  it("refuses with a 409, changing nothing and killing nothing, while the worker is blocked on a dialog", async () => {
    const liveStatus = vi.fn((ids: string[]) =>
      Promise.resolve({ [ids[0]]: { permissionState: "pending" } }),
    );
    const { res, activeSessionId, taskId, app, prompt, terminate } = await rejectActiveWorker({
      liveStatus,
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/waiting on a dialog \(permission\)/);
    expect(prompt).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
    // Still in review, with the same worker: the human can reject again later.
    const row = await readTaskRow(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.sessionId).toBe(activeSessionId);
  });

  it("still types into a busy worker, so a stale background job cannot strand the review", async () => {
    const liveStatus = vi.fn((ids: string[]) =>
      Promise.resolve({ [ids[0]]: { activity: "working" } }),
    );
    const { res, activeSessionId, prompt, terminate } = await rejectActiveWorker({ liveStatus });

    expectKeptWorker(res, activeSessionId);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(terminate).not.toHaveBeenCalled();
    // One read of the worker, shared by the route's check and the delivery.
    expect(liveStatus).toHaveBeenCalledTimes(1);
  });

  it("re-seeds the worker when it cannot take a typed prompt", async () => {
    const { res, activeSessionId, terminate } = await rejectActiveWorker({
      prompt: vi.fn().mockResolvedValue({ ok: false, status: 501, error: "unsupported" }),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("in_progress");
    // The feedback must not be dropped: the stuck worker was replaced.
    expect(terminate).toHaveBeenCalledWith(String(activeSessionId));
    expect(res.json().sessionId).not.toBe(activeSessionId);
    expect(res.json().sessionId).not.toBeNull();
  });

  it("terminates and re-seeds a live worker whose launched model differs from the task's resolved model", async () => {
    const { res, activeSessionId, spawnCalls, app, prompt, terminate } = await rejectActiveWorker(
      {},
      { sessionModel: "claude-sonnet-4-5", taskModelOverride: "claude-opus-4-5" },
    );

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("in_progress");
    const newSessionId = res.json().sessionId;
    expect(newSessionId).not.toBe(activeSessionId);
    expect(newSessionId).not.toBeNull();
    expect(prompt).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledWith(String(activeSessionId));
    const newSession = await readSessionRow(app, newSessionId);
    expect(newSession.model).toBe("claude-opus-4-5");
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].model).toBe("claude-opus-4-5");
    expect(spawnCalls[0].initialPrompt).toContain("please fix the tests");
  });

  it("types feedback into a live worker when its launched model matches the task's resolved model", async () => {
    const { res, activeSessionId, spawnCalls, prompt, terminate } = await rejectActiveWorker(
      {},
      { sessionModel: "claude-opus-4-5", taskModelOverride: "claude-opus-4-5" },
    );

    expectKeptWorker(res, activeSessionId);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(terminate).not.toHaveBeenCalled();
    expect(spawnCalls).toHaveLength(0);
  });

  it("types feedback into a live worker when sessions.model is null even if the task resolves a model", async () => {
    const { res, activeSessionId, spawnCalls, prompt, terminate } = await rejectActiveWorker(
      {},
      { sessionModel: null, taskModelOverride: "claude-opus-4-5" },
    );

    expectKeptWorker(res, activeSessionId);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(terminate).not.toHaveBeenCalled();
    expect(spawnCalls).toHaveLength(0);
  });

  it("leaves a mismatched-model worker alone when its host is unreachable", async () => {
    const liveStatus = vi.fn().mockRejectedValue(new Error("connect ETIMEDOUT"));
    const { res, activeSessionId, spawnCalls, prompt, terminate } = await rejectActiveWorker(
      { liveStatus },
      { sessionModel: "claude-sonnet-4-5", taskModelOverride: "claude-opus-4-5" },
    );

    expectKeptWorker(res, activeSessionId);
    expect(prompt).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
    expect(spawnCalls).toHaveLength(0);
  });

  it("leaves a mismatched-model worker alone when deliverRejectFeedback is called without worker and the host is unreachable", async () => {
    const { app, projectId, task } = await liveWorkerTask(
      "reject-live-direct",
      "claude-sonnet-4-5",
      { status: "in_progress", modelOverride: "claude-opus-4-5" },
    );
    const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
    const prompt = vi.fn();
    const terminate = vi.fn().mockRejectedValue(new Error("connect ETIMEDOUT"));
    const liveStatus = vi.fn().mockRejectedValue(new Error("connect ETIMEDOUT"));
    await stubResolveBackend({ prompt, terminate, liveStatus });

    const ok = await deliverRejectFeedback(app, task, project, "please fix the tests");
    expect(ok).toBe(true);
    expect(liveStatus).toHaveBeenCalledTimes(1);
    expect(prompt).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
  });
});
