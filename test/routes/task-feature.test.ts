// #4620 — the routes a feature build declares with and is answered through
// (routes/task-feature.ts). The reconciler side is in
// test/services/task-reconciler-feature.test.ts.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import type * as TaskReseed from "../../src/services/task-reseed.js";
import type * as FeatureWorker from "../../src/services/task-feature-worker.js";
import type * as HostGit from "../../src/services/host-git.js";
import type * as SessionKill from "../../src/services/session-lifecycle-kill.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq } from "drizzle-orm";

const { mockPrompt, mockBusy, mockStatus, mockCommits, mockKill } = vi.hoisted(() => ({
  mockKill: vi.fn(),
  mockCommits: vi.fn(),
  mockPrompt: vi.fn(),
  mockBusy: vi.fn(),
  mockStatus: vi.fn(),
}));
vi.mock("../../src/services/task-reseed.js", async (io) => ({
  ...(await io<typeof TaskReseed>()),
  promptLiveTaskWorker: mockPrompt,
}));
vi.mock("../../src/services/task-feature-worker.js", async (io) => ({
  ...(await io<typeof FeatureWorker>()),
  hasBusyChildren: mockBusy,
}));
vi.mock("../../src/services/commits-past-base.js", () => ({
  resolveCommitsPastBase: mockCommits,
}));
vi.mock("../../src/services/session-lifecycle-kill.js", async (io) => ({
  ...(await io<typeof SessionKill>()),
  killSession: mockKill,
}));
vi.mock("../../src/services/host-git.js", async (io) => ({
  ...(await io<typeof HostGit>()),
  resolveHostGitStatus: mockStatus,
}));

const tmpDb = path.join(os.tmpdir(), `task-feature-route-test-${process.pid}.db`);
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { sessions, tasks } = await import("../../src/db/schema.js");
const { bindBranchPreview, upsertBranchPreview } =
  await import("../../src/services/preview-registry.js");

const git = (isClean: boolean) => ({
  ok: true,
  value: { isRepo: true, status: { isClean, hasConflicts: false, files: [] } },
});

describe("feature build routes (#4620)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-feature-route-project-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "task-feature-project", cwd },
    });
    projectId = res.json().id;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(() => {
    mockPrompt.mockReset().mockResolvedValue("typed");
    mockBusy.mockReset().mockResolvedValue(false);
    mockStatus.mockReset().mockResolvedValue(git(true));
    mockCommits.mockReset().mockResolvedValue({ state: "ahead" });
    mockKill.mockReset().mockResolvedValue(null);
  });

  const newTask = (over: Partial<typeof tasks.$inferInsert> = {}) => {
    const sessionId = app.db
      .insert(sessions)
      .values({ projectId, command: "bash", cwd: "/tmp", name: "s" } as never)
      .returning()
      .get().id;
    return app.db
      .insert(tasks)
      .values({
        projectId,
        title: "t",
        status: "in_progress",
        featureMode: true,
        worktreePath: "/tmp/wt",
        sessionId,
        ...over,
      })
      .returning()
      .get();
  };
  const read = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const post = (url: string, payload?: object) => app.inject({ method: "POST", url, payload });
  const stop = (sessionId: number) =>
    post(`/api/sessions/${sessionId}/task-stop`, { kind: "preview", note: "look" });
  const done = (sessionId: number) => post(`/api/sessions/${sessionId}/task-done`);
  const answer = (taskId: number, payload?: object) =>
    post(`/api/tasks/${taskId}/feature-reply`, payload);

  it.each([
    ["an ordinary task", { featureMode: false }],
    ["a task in review", { status: "reviewing" }],
  ])("refuses %s", async (_name, over) => {
    const task = newTask(over);
    for (const res of [await stop(task.sessionId!), await done(task.sessionId!)]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().message).toContain("feature build");
    }
    expect(read(task.id).featureStopAt).toBeNull();
  });

  it("stores a stop, and done replaces it", async () => {
    const task = newTask();
    expect((await stop(task.sessionId!)).statusCode).toBe(200);
    expect(read(task.id)).toMatchObject({
      featureStopKind: "preview",
      featureStopNote: "look",
      needsHumanReason: "feature-stop",
    });
    expect((await done(task.sessionId!)).statusCode).toBe(200);
    const row = read(task.id);
    expect(row.featureDoneAt).not.toBeNull();
    expect(row.featureStopAt).toBeNull();
    expect(row.needsHumanReason).toBeNull();
  });

  const withPreview = (branchName: string) => {
    const task = newTask({ branchName });
    const { slug } = upsertBranchPreview(app, projectId, branchName);
    // Any session row will do: killSession is mocked.
    bindBranchPreview(app, slug, { sessionId: task.sessionId!, upstreamPort: 4000 });
    return task;
  };

  it("ends the branch's preview at a preview stop only, and stores the stop if that fails", async () => {
    mockKill.mockRejectedValue(new Error("host offline"));
    withPreview("feat/other");
    const task = withPreview("feat/mine");
    for (const kind of ["plan", "question"]) {
      await post(`/api/sessions/${task.sessionId}/task-stop`, { kind, note: "n" });
    }
    expect(mockKill).not.toHaveBeenCalled();
    expect((await stop(task.sessionId!)).json()).toMatchObject({ ok: true });
    expect(mockKill.mock.calls.map(([, id]) => id)).toEqual([task.sessionId]);
    expect(read(task.id).featureStopKind).toBe("preview");
  });

  it.each([
    ["a child in a turn", () => mockBusy.mockResolvedValue(true), "child session"],
    ["a dirty worktree", () => mockStatus.mockResolvedValue(git(false)), "uncommitted"],
    ["nothing committed", () => mockCommits.mockResolvedValue({ state: "none" }), "no commits"],
  ])("refuses done with %s", async (_name, arrange, message) => {
    const task = newTask();
    arrange();
    const res = await done(task.sessionId!);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain(message);
    expect(read(task.id).featureDoneAt).toBeNull();
  });

  it("types the reply once when it arrives twice", async () => {
    const task = newTask();
    await stop(task.sessionId!);
    const [a, b] = await Promise.all([
      answer(task.id, { text: "go on" }),
      answer(task.id, { text: "go on" }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect((await answer(task.id, { text: "go on" })).statusCode).toBe(409);
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(mockPrompt.mock.calls[0][2]).toBe("go on");
    expect(read(task.id)).toMatchObject({ featureStopAt: null, needsHumanReason: null });
  });

  it('types "Continue" for an empty reply', async () => {
    const task = newTask();
    await stop(task.sessionId!);
    expect((await answer(task.id)).statusCode).toBe(200);
    expect(mockPrompt.mock.calls[0][2]).toBe("Continue");
  });

  it.each(["declined", "unreachable"])("keeps the stop when the reply is %s", async (outcome) => {
    const task = newTask();
    await stop(task.sessionId!);
    mockPrompt.mockResolvedValue(outcome);
    expect((await answer(task.id)).statusCode).toBe(409);
    expect(read(task.id).needsHumanReason).toBe("feature-stop");
  });

  it("answers 404 for an unknown task", async () => {
    expect((await answer(999_999)).statusCode).toBe(404);
  });
});
