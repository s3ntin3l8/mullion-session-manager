import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from "vitest";
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { buildTestApp } from "../helpers/app.js";
import { createTaskProject } from "../helpers/task-retry-fixture.js";
import { POST } from "../helpers/inject.js";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";

// POST /api/tasks/:id/rerun-failed-jobs: a human's one re-run of the failed jobs
// of a task parked on a timed-out / flaky check, mocked at the GitHub boundary.

const { mockRerun, mockCheckRuns, mockToken, mockPull } = vi.hoisted(() => ({
  mockPull: vi.fn(),
  mockRerun: vi.fn(),
  mockCheckRuns: vi.fn(),
  mockToken: vi.fn(),
}));
vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>(), { passthrough: ["git"] }),
);
vi.mock("../../src/services/github-write.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  rerunFailedJobs: mockRerun,
  getPullRequestByNumber: mockPull,
}));
vi.mock("../../src/services/github-integration.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  resolveGitHubToken: mockToken,
}));
vi.mock("../../src/services/host-git.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  resolveRepoRef: async () => ({ owner: "o", repo: "r" }),
}));
vi.mock("../../src/services/github.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  fetchCheckRunsForHead: mockCheckRuns,
}));

const { tasks } = await import("../../src/db/schema.js");
type App = Awaited<ReturnType<typeof buildTestApp>>;

const HEAD = "a".repeat(40);

describe("POST /api/tasks/:id/rerun-failed-jobs", () => {
  let app: App;
  let projectId: number;
  beforeAll(() => {
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });
  afterAll(() => {
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });
  beforeEach(async () => {
    app = await buildTestApp();
    projectId = await createTaskProject(app, "/tmp", "ci-rerun");
    mockRerun.mockReset().mockResolvedValue(true);
    mockToken.mockReset().mockResolvedValue("tok");
    mockCheckRuns.mockReset().mockResolvedValue([
      {
        name: "test",
        conclusion: "timed_out",
        url: "https://github.com/o/r/actions/runs/4242/job/9",
      },
    ]);
  });

  function addTask(over: Record<string, unknown> = {}) {
    return app.db
      .insert(tasks)
      .values({
        projectId,
        title: "parked on a timeout",
        status: "reviewing",
        prNumber: 5,
        needsHumanReason: "ci-still-red",
        ciFailureKind: "timeout",
        ciFailureCause: "CI timed out in test, likely a flake",
        lastReviewedHeadSha: HEAD,
        ...over,
      })
      .returning()
      .get();
  }
  const row = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  it("calls GitHub's rerun-failed-jobs once and refuses a second call for the same head", async () => {
    const task = addTask();

    const first = await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ rerun: true, runs: 1 });
    expect(mockRerun).toHaveBeenCalledTimes(1);
    expect(mockRerun).toHaveBeenCalledWith("tok", "o", "r", 4242);
    // `dispatch` carries `actions: write`; the write scope would 403.
    expect(mockToken).toHaveBeenCalledWith(
      expect.anything(),
      { owner: "o", repo: "r" },
      "dispatch",
    );
    expect(row(task.id).ciManualRerunHeadSha).toBe(HEAD);
    expect(row(task.id).needsHumanReason).toBe("ci-still-red");

    const second = await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`);
    expect(second.statusCode).toBe(409);
    expect(mockRerun).toHaveBeenCalledTimes(1);
  });

  it("reports the state the card shows: offered, then requested", async () => {
    const task = addTask();
    const list = async () =>
      (await app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(await list()).toMatchObject({ ciRerun: "offered", ciFailureKind: "timeout" });
    await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`);
    const after = await list();
    expect(after.ciRerun).toBe("requested");
    expect(after).not.toHaveProperty("ciManualRerunHeadSha");
  });

  it("refuses a task whose failure was a real one, or that is not parked", async () => {
    const real = addTask({ ciFailureKind: null, ciFailureCause: null });
    const idle = addTask({ status: "in_progress" });
    expect((await POST(app, `/api/tasks/${real.id}/rerun-failed-jobs`)).statusCode).toBe(409);
    expect((await POST(app, `/api/tasks/${idle.id}/rerun-failed-jobs`)).statusCode).toBe(409);
    expect(mockRerun).not.toHaveBeenCalled();
  });

  it("gives the claim back when GitHub could not be asked, and keeps it when it refused", async () => {
    const task = addTask();
    mockRerun.mockRejectedValueOnce(new Error("rate limited"));
    expect((await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`)).statusCode).toBe(502);
    expect(row(task.id).ciManualRerunHeadSha).toBeNull();

    mockRerun.mockResolvedValueOnce(false);
    expect((await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`)).statusCode).toBe(409);
    expect(row(task.id).ciManualRerunHeadSha).toBe(HEAD);
  });

  it("refuses when no failed Actions run is on the head, or the checks cannot be read", async () => {
    const task = addTask();
    mockCheckRuns.mockResolvedValueOnce([{ name: "codecov", conclusion: "failure" }]);
    expect((await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`)).statusCode).toBe(409);
    mockCheckRuns.mockRejectedValueOnce(new Error("down"));
    expect((await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`)).statusCode).toBe(502);
    mockToken.mockResolvedValueOnce(null);
    expect((await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`)).statusCode).toBe(502);
    expect(mockRerun).not.toHaveBeenCalled();
  });

  const afterRebase = "b".repeat(40);
  const cancelledDone = {
    status: "done",
    needsHumanReason: "merge-check-cancelled",
    ciFailureKind: null,
    ciFailureCause: null,
  };

  it("re-runs a done task's cancelled check on the PR's current head, once", async () => {
    mockPull.mockResolvedValue({ state: "open", merged: false, headSha: afterRebase });
    mockCheckRuns.mockResolvedValue([
      {
        name: "ios",
        conclusion: "cancelled",
        url: "https://github.com/o/r/actions/runs/77/job/1",
      },
    ]);
    const task = addTask(cancelledDone);
    const get = async () =>
      (await app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(await get()).toMatchObject({ ciRerun: "offered" });

    const first = await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`);
    expect(first.statusCode).toBe(200);
    expect(mockRerun).toHaveBeenCalledWith("tok", "o", "r", 77);
    expect(mockCheckRuns.mock.calls[0]![3]).toBe(afterRebase);
    expect(row(task.id).ciManualRerunHeadSha).toBe(afterRebase);
    const after = await get();
    expect(after.ciRerun).toBe("requested");
    expect(after).not.toHaveProperty("ciCancelledRerunHeadSha");

    expect((await POST(app, `/api/tasks/${task.id}/rerun-failed-jobs`)).statusCode).toBe(409);
    expect(mockRerun).toHaveBeenCalledTimes(1);
  });

  it("answers 409 for any other done task, a merged one and a closed PR", async () => {
    mockPull.mockResolvedValue({ state: "closed", merged: false, headSha: afterRebase });
    const rows = [
      addTask({ status: "done" }),
      addTask({ ...cancelledDone, needsHumanReason: "workflow-merge" }),
      addTask({ ...cancelledDone, mergedAt: new Date() }),
      addTask(cancelledDone),
    ];
    for (const t of rows) {
      expect((await POST(app, `/api/tasks/${t.id}/rerun-failed-jobs`)).statusCode).toBe(409);
    }
    mockPull.mockRejectedValue(new Error("down"));
    const unread = addTask(cancelledDone);
    expect((await POST(app, `/api/tasks/${unread.id}/rerun-failed-jobs`)).statusCode).toBe(502);
    expect(mockRerun).not.toHaveBeenCalled();
  });
});
