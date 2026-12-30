// #4619 — starting a feature build over HTTP, and the hold on its sub-issues.
// Real DB, watcher and claim; GitHub and dispatch stubbed.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as GitHubIntegrationModule from "../../src/services/github-integration.js";

const github = vi.hoisted(() => ({
  request: vi.fn(),
  addLabels: vi.fn(),
}));

vi.mock("../../src/services/task-dispatch.js", () => ({
  dispatchQueuedTasks: vi.fn(async () => {}),
  dispatchReviewCapHeld: vi.fn(async () => {}),
  registerDispatchCleanup: vi.fn(),
  clearDispatchBackoff: vi.fn(),
}));
vi.mock("../../src/plugins/task-watcher.js", async () => {
  const { default: fp } = await import("fastify-plugin");
  return { taskWatcherPlugin: fp(async () => {}) };
});
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/github-request.js", () => ({ githubRequest: github.request }));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  addLabels: github.addLabels,
}));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveRepoRef: vi.fn(async () => ({ owner: "o", repo: "r" })),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GitHubIntegrationModule>()),
  resolveGitHubToken: vi.fn(async () => "tok"),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, taskParts, projects, settings } = await import("../../src/db/schema.js");
const { startTaskWatcher, upsertIssueTask } = await import("../../src/services/task-watcher.js");
const { dispatchClaimedTask, enqueueTask } = await import("../../src/services/task-claim.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-feature-mode-test-${process.pid}.db`);
const url = (n: number) => `https://github.com/o/r/issues/${n}`;

describe("feature mode (#4619)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cleanup: (() => void) | null = null;
  let projectId: number;
  let epic: Record<string, unknown>;
  let subIssues: { number: number; state: string }[];

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    process.env.MULLION_TASK_POLL_INTERVAL = "1";
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
    delete process.env.MULLION_TASK_POLL_INTERVAL;
  });

  beforeEach(() => {
    projectId = app.db.insert(projects).values({ name: "p", cwd: "/srv/p" }).returning().get().id;
    epic = {
      number: 7,
      title: "feat: the epic",
      body: "one feature",
      html_url: url(7),
      state: "open",
      user: { login: "me" },
      author_association: "OWNER",
    };
    subIssues = [
      { number: 8, state: "open" },
      { number: 9, state: "closed" },
    ];
    github.request.mockReset();
    github.request.mockImplementation(async (...args: unknown[]) =>
      String(args[4]).includes("/sub_issues")
        ? subIssues.map((s) => ({ ...s, title: "part", html_url: url(s.number) }))
        : epic,
    );
    github.addLabels.mockReset();
    github.addLabels.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    vi.useRealTimers();
    app.db.delete(tasks).run();
    app.db.delete(projects).run();
    app.db.delete(settings).run();
  });

  function add(issueNumber: number, values: Partial<typeof tasks.$inferInsert> = {}) {
    return app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber,
        title: `t${issueNumber}`,
        htmlUrl: url(issueNumber),
        status: "ready",
        boardOrder: issueNumber,
        dependencyCount: 0,
        ...values,
      })
      .returning()
      .get().id;
  }
  const child = { parentIssueRepo: "o/r", parentIssueNumber: 7 };
  const row = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const epicRow = () => app.db.select().from(tasks).where(eq(tasks.issueNumber, 7)).get();

  const start = () =>
    app.inject({
      method: "POST",
      url: "/api/epics/feature-mode",
      payload: { repo: "o/r", number: 7 },
    });
  it("creates the epic's task, labels the issue and queues it", async () => {
    const res = await start();
    expect(res.statusCode).toBe(200);
    expect(github.addLabels).toHaveBeenCalledWith("tok", "o", "r", 7, [
      app.config.MULLION_TASK_LABEL,
    ]);
    expect(epicRow()).toMatchObject({ status: "claimed", featureMode: true, subIssueTotal: 2 });

    const listed = await app.inject({ method: "GET", url: "/api/tasks" });
    expect(listed.json()[0]).toMatchObject({ featureMode: true });
  });

  it("reads every page of the epic's sub-issues", async () => {
    const part = (number: number, state: string) => ({ number, state, html_url: url(number) });
    const first = Array.from({ length: 100 }, (_, i) => part(200 + i, "closed"));
    github.request.mockImplementation(async (...args: unknown[]) => {
      const path = String(args[4]);
      if (!path.includes("/sub_issues")) return epic;
      return path.endsWith("&page=1") ? first : [part(400, "open")];
    });
    expect((await start()).statusCode).toBe(200);
  });

  it("queues an existing parked task without touching the label", async () => {
    epic.labels = [{ name: app.config.MULLION_TASK_LABEL }];
    const id = add(7, { status: "backlog" });
    // Ingested by a webhook: no parent stored yet.
    const part = add(8);
    expect((await start()).statusCode).toBe(200);
    expect(github.addLabels).not.toHaveBeenCalled();
    expect(row(id)).toMatchObject({ status: "claimed", featureMode: true });
    expect(row(part)).toMatchObject(child);
  });

  it.each([
    ["the epic is closed", () => (epic.state = "closed"), "is closed"],
    ["no sub-issue is open", () => (subIssues = [{ number: 9, state: "closed" }]), "no open"],
    ["the author is not trusted", () => (epic.author_association = "NONE"), "not trusted"],
    ["the number is a pull request", () => (epic.pull_request = {}), "pull request"],
  ])("refuses when %s", async (_name, arrange, message) => {
    arrange();
    const res = await start();
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain(message);
    expect(github.addLabels).not.toHaveBeenCalled();
    expect(epicRow()).toBeUndefined();
  });

  it("refuses a second start", async () => {
    expect((await start()).statusCode).toBe(200);
    const res = await start();
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("already in feature mode");
  });

  it("refuses while sub-issues are being worked on, and names them", async () => {
    add(8, { ...child, status: "in_progress" });
    add(10, { ...child, status: "reviewing" });
    const res = await start();
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("#8, #10");
    expect(epicRow()).toBeUndefined();
    expect(github.addLabels).not.toHaveBeenCalled();
  });

  it("refuses when a sub-issue is claimed while the label is being added", async () => {
    const part = add(8, child);
    github.addLabels.mockImplementation(async () => {
      await enqueueTask(app, part, { auto: false });
    });
    expect((await start()).statusCode).toBe(409);
    expect(row(part).status).toBe("claimed");
    expect(epicRow()?.featureMode).toBe(false);
  });

  it("holds nothing when GitHub fails to add the label", async () => {
    const part = add(8, child);
    github.addLabels.mockRejectedValue(new Error("boom"));
    expect((await start()).statusCode).toBe(502);
    expect(epicRow()).toBeUndefined();
    expect((await enqueueTask(app, part, { auto: false })).ok).toBe(true);
  });

  it("refuses every way of claiming a part", async () => {
    await start();
    const part = add(8, child);
    const message = "Part of the feature build of #7";

    for (const action of ["claim", "do-next"]) {
      const res = await app.inject({ method: "POST", url: `/api/tasks/${part}/${action}` });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toBe(message);
    }
    const failed = add(11, { ...child, status: "failed", branchName: "mullion/task-x" });
    const retried = await app.inject({ method: "POST", url: `/api/tasks/${failed}/retry` });
    expect(retried.statusCode).toBe(409);
    expect(retried.json().message).toBe(message);
  });

  it("holds a part that was added after it was queued, until the build ends", async () => {
    await start();
    const part = add(12, { ...child, status: "claimed" });
    expect(await dispatchClaimedTask(app, part)).toMatchObject({ reason: "feature-held" });
    expect(row(part)).toMatchObject({ status: "claimed", failureReason: expect.any(String) });
  });

  /** What the task list says holds the sub-issue: the claim path must agree. */
  async function listedHold(id: number) {
    const rows = (await app.inject({ method: "GET", url: "/api/tasks" })).json() as {
      id: number;
      featureBuildOf: number | null;
    }[];
    return rows.find((t) => t.id === id)!.featureBuildOf;
  }

  it("keeps holding while the build failed or its pull request is unmerged", async () => {
    await start();
    const id = epicRow()!.id;
    const part = add(8, child);
    const tryClaim = () => enqueueTask(app, part, { auto: false });

    app.db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, id)).run();
    expect(row(id).featureMode).toBe(true);
    expect((await tryClaim()).ok).toBe(false);
    expect(await listedHold(part)).toBe(7);

    app.db.update(tasks).set({ status: "done", prNumber: 3 }).where(eq(tasks.id, id)).run();
    expect((await tryClaim()).ok).toBe(false);

    // Merged, but the merged parts' sub-issues are not closed yet.
    app.db.update(tasks).set({ mergedAt: new Date() }).where(eq(tasks.id, id)).run();
    expect((await tryClaim()).ok).toBe(false);

    app.db.update(tasks).set({ featureFinishedAt: new Date() }).where(eq(tasks.id, id)).run();
    expect(await listedHold(part)).toBeNull();
    expect((await tryClaim()).ok).toBe(true);
  });

  const sighting = (subIssues?: { total: number; completed: number }) =>
    upsertIssueTask(app, projectId, {
      number: 7,
      title: "feat: the epic",
      body: "one feature",
      htmlUrl: url(7),
      authorLogin: "me",
      authorAssociation: "OWNER",
      subIssues,
    });

  it("holds a planned build's epic and sub-issues until a person starts it", async () => {
    sighting({ total: 2, completed: 0 });
    const id = epicRow()!.id;
    expect(row(id).status).toBe("backlog");
    const part = add(8, child);
    const other = add(20);

    await sweepUntil(() => expect(row(other).status).toBe("claimed"));
    expect(row(id).status).toBe("backlog");
    expect(row(part).status).toBe("ready");
    expect(await listedHold(part)).toBe(7);

    expect((await start()).statusCode).toBe(200);
    expect(row(id)).toMatchObject({ status: "claimed", featureMode: true });

    app.db.update(tasks).set({ status: "cancelled" }).where(eq(tasks.id, id)).run();
    expect(row(id).featureMode).toBe(false);
    await sweepUntil(() => expect(row(part).status).toBe("claimed"));
  }, 60_000);

  it("refuses an epic as one task once a later sighting brings its counts", async () => {
    // A webhook sighting has no sub-issue counts.
    sighting();
    const id = epicRow()!.id;
    sighting({ total: 2, completed: 0 });
    expect(row(id).status).toBe("ready");
    const part = add(8, child);
    const other = add(20);

    await sweepUntil(() => expect(row(other).status).toBe("claimed"));
    expect(row(id).status).toBe("ready");
    expect(row(part).status).toBe("ready");
    for (const action of ["claim", "do-next"]) {
      const res = await app.inject({ method: "POST", url: `/api/tasks/${id}/${action}` });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("Build as one feature");
    }
    app.db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, id)).run();
    const retried = await app.inject({ method: "POST", url: `/api/tasks/${id}/retry` });
    expect(retried.json().message).toContain("Build as one feature");
    // A failed epic that nobody is building holds nothing.
    expect(await listedHold(part)).toBeNull();
    expect((await enqueueTask(app, part, { auto: false })).ok).toBe(true);
  }, 60_000);

  it("holds an epic queued before its counts were known, and still builds it", async () => {
    const id = add(7, { status: "claimed", subIssueTotal: 2 });
    expect(await dispatchClaimedTask(app, id)).toMatchObject({ reason: "feature-held" });
    expect((await start()).statusCode).toBe(200);
    expect(row(id)).toMatchObject({ status: "claimed", featureMode: true, failureReason: null });
  });

  it.each([
    ["cancelled", { status: "cancelled" }],
    ["archived", { status: "backlog", archivedAt: new Date() }],
    ["superseded", { status: "backlog", supersededAt: new Date() }],
  ] as const)("holds nothing for a %s epic task", async (_name, values) => {
    add(7, { subIssueTotal: 2, ...values });
    const part = add(8, child);
    expect(await listedHold(part)).toBeNull();
    expect((await enqueueTask(app, part, { auto: false })).ok).toBe(true);
  });

  it.each(["cancelled", "failed"] as const)("starts a %s build again", async (status) => {
    const id = add(7, {
      status,
      failureReason: "label lost",
      completedAt: new Date(),
      archivedAt: new Date(),
    });
    expect((await start()).statusCode).toBe(200);
    expect(github.addLabels).toHaveBeenCalledWith("tok", "o", "r", 7, [
      app.config.MULLION_TASK_LABEL,
    ]);
    expect(row(id)).toMatchObject({
      status: "claimed",
      featureMode: true,
      failureReason: null,
      completedAt: null,
      archivedAt: null,
    });
  });

  it("treats an epic with a branch as started: it resumes, and is not built", async () => {
    const id = add(7, { subIssueTotal: 2, resumeQueued: true, branchName: "mullion/task-x" });
    expect((await enqueueTask(app, id, { auto: false })).ok).toBe(true);
    app.db.update(tasks).set({ status: "cancelled" }).where(eq(tasks.id, id)).run();
    expect((await start()).statusCode).toBe(409);
  });

  it("gives the board the parts and the sub-issues a build holds (#4623)", async () => {
    const id = add(7, { featureMode: true, status: "in_progress" });
    // The sub-issue's task may be in another project than the epic's.
    const second = app.db.insert(projects).values({ name: "q", cwd: "/srv/q" }).returning().get();
    const part = add(8, { ...child, projectId: second.id });
    const other = add(30, { parentIssueRepo: "o/r", parentIssueNumber: 31 });
    app.db.insert(taskParts).values({ taskId: id, key: "api", title: "API" }).run();
    const read = async () => {
      const rows = (await app.inject({ method: "GET", url: "/api/tasks" })).json() as {
        id: number;
        featureBuildOf: number | null;
        featureParts: object[];
      }[];
      return (taskId: number) => rows.find((t) => t.id === taskId)!;
    };

    const prepare = vi.spyOn(app.db.$client, "prepare");
    const running = await read();
    const queries = prepare.mock.calls.length;
    // The list must not run one query per task.
    for (let n = 100; n < 120; n += 1) add(n, child);
    prepare.mockClear();
    await read();
    expect(prepare.mock.calls.length).toBe(queries);
    prepare.mockRestore();
    expect(running(id).featureParts).toEqual([
      expect.objectContaining({ key: "api", title: "API", state: "planned", prNumber: null }),
    ]);
    expect(running(part)).toMatchObject({ featureBuildOf: 7, featureParts: [] });
    expect(running(other).featureBuildOf).toBeNull();

    app.db.update(tasks).set({ status: "cancelled" }).where(eq(tasks.id, id)).run();
    expect((await read())(part).featureBuildOf).toBeNull();
  });

  /** Runs poll ticks until `done` holds. */
  async function sweepUntil(done: () => void) {
    vi.useFakeTimers();
    cleanup = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(12_500);
    await vi.waitFor(done, { timeout: 20_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    cleanup();
    cleanup = null;
    vi.useRealTimers();
  }
});
