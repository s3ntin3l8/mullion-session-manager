// The nit sweep, driven through the watcher tick against a real DB, with GitHub
// and the repo/token lookups stubbed.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import type * as GitHubModule from "../../src/services/github.js";
import type * as GitHubWriteModule from "../../src/services/github-write.js";
import type * as GitHubIntegrationModule from "../../src/services/github-integration.js";
import type { TaskIssue } from "../../src/services/github.js";

const createIssue = vi.fn();
const listLabeledIssues = vi.fn(async (): Promise<TaskIssue[]> => []);

vi.mock("../../src/services/task-dispatch.js", () => ({
  dispatchQueuedTasks: vi.fn(async () => {}),
  registerDispatchCleanup: vi.fn(),
}));
vi.mock("../../src/plugins/task-watcher.js", async () => {
  const { default: fp } = await import("fastify-plugin");
  return { taskWatcherPlugin: fp(async () => {}) };
});
vi.mock("../../src/services/host-git.js", () => ({
  resolveRepoRef: vi.fn(async () => ({ owner: "o", repo: "r" })),
  resolveRepoRefResult: vi.fn(async () => ({ ok: true, value: { owner: "o", repo: "r" } })),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubIntegrationModule>();
  return {
    ...actual,
    resolveGitHubToken: vi.fn(async () => "token"),
    resolveOwnBotLogin: vi.fn(async () => null),
  };
});
vi.mock("../../src/services/github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubModule>();
  return { ...actual, listLabeledIssues };
});
vi.mock("../../src/services/github-write.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubWriteModule>();
  return { ...actual, createIssue };
});

const { resolveRepoRefResult } = await import("../../src/services/host-git.js");
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, projects, settings, collectedNits } = await import("../../src/db/schema.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { buildNitSweepBody } = await import("../../src/services/task-nit-sweep.js");
const { resolveTaskPriority } = await import("../../src/shared/task-priority.js");
const { getStoredSettings, deepMerge, sanitizeSettings, SETTINGS_ROW_ID } =
  await import("../../src/services/settings.js");
const { eq, sql } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-nit-sweep-test-${process.pid}.db`);
const DAY = 24 * 60 * 60_000;

describe("collected nit sweep", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cleanup: (() => void) | null = null;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_POLL_INTERVAL = "1";
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
    delete process.env.MULLION_TASK_POLL_INTERVAL;
  });

  beforeEach(() => {
    // The watcher's other passes must not reach the real GitHub.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new Error("offline"))),
    );
    createIssue.mockReset().mockImplementation(async (_t, _o, _r, params) => ({
      number: 900 + createIssue.mock.calls.length,
      title: params.title,
      body: params.body,
      htmlUrl: "https://github.com/o/r/issues/901",
    }));
    listLabeledIssues.mockReset().mockResolvedValue([]);
    saveSettings({});
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    app.db.delete(collectedNits).run();
    app.db.delete(tasks).run();
    app.db.delete(projects).run();
    app.db.delete(settings).run();
  });

  function saveSettings(nitSweep: { minItems?: number; autoApprove?: boolean }) {
    const next = sanitizeSettings(
      deepMerge(getStoredSettings(app.db), {
        taskMaster: { autoClaimPaused: true, nitSweep },
      }),
    );
    app.db.delete(settings).run();
    app.db
      .insert(settings)
      .values({ id: SETTINGS_ROW_ID, data: JSON.stringify(next) })
      .run();
  }

  function addProject(): number {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-nit-sweep-"));
    return app.db
      .insert(projects)
      .values({ name: `p-${crypto.randomBytes(4).toString("hex")}`, cwd })
      .returning({ id: projects.id })
      .get().id;
  }

  function addNits(projectId: number, count: number, ageMs = 0, prTitle = "fix(tasks): x") {
    const task = app.db
      .insert(tasks)
      .values({ projectId, title: "source", prTitle, status: "done" })
      .returning({ id: tasks.id })
      .get();
    for (let i = 0; i < count; i++) {
      app.db
        .insert(collectedNits)
        .values({
          projectId,
          taskId: task.id,
          prNumber: 7,
          prUrl: "https://github.com/o/r/pull/7",
          file: "src/a.ts",
          line: i + 1,
          kind: i === 0 ? "test" : "nit",
          text: `nit number ${i}`,
          createdAt: new Date(Date.now() - ageMs),
        })
        .run();
    }
  }

  async function sweep() {
    cleanup?.();
    vi.useFakeTimers({ now: Date.now() });
    cleanup = startTaskWatcher(app);
    // The first poll is scheduled later the more projects there are (12s for two).
    await vi.advanceTimersByTimeAsync(20_000);
    cleanup();
    cleanup = null;
    vi.useRealTimers();
  }

  const unsealed = () =>
    app.db
      .select()
      .from(collectedNits)
      .all()
      .filter((n) => n.sweepIssueNumber === null);
  const sweepTask = () => app.db.select().from(tasks).where(eq(tasks.issueNumber, 901)).get()!;

  it("waits below both thresholds", async () => {
    addNits(addProject(), 9, 6 * DAY);

    await sweep();

    expect(createIssue).not.toHaveBeenCalled();
    expect(unsealed()).toHaveLength(9);
  });

  it("files one issue with every nit at the count threshold, once", async () => {
    addNits(addProject(), 10);

    await sweep();
    await sweep();

    expect(createIssue).toHaveBeenCalledTimes(1);
    const params = createIssue.mock.calls[0][3];
    expect(params.title).toBe("chore(tasks): apply 10 collected review suggestions");
    expect(params.labels).toEqual([app.config.MULLION_TASK_LABEL]);
    expect(params.body.match(/^- \[ \] /gm)).toHaveLength(10);
    expect(resolveTaskPriority(params.body)).toBe("low");
    expect(params.body).toContain("<!-- visual-expect: none -->");
    expect(params.body).toContain("[PR #7](https://github.com/o/r/pull/7) · `src/a.ts:1` · test");
    expect(params.body).toContain("`src/a.ts:2` · nit");
    expect(params.body).toContain("Suggestions from approved reviews, collected by Mullion.");
    expect(params.body).toContain("> nit number 9");
    expect(unsealed()).toHaveLength(0);
    expect(sweepTask()).toMatchObject({ status: "backlog", proposalState: "proposed" });
  });

  it("files at the age threshold, with no scope when the titles have none", async () => {
    addNits(addProject(), 1, 8 * DAY, "tidy up");

    await sweep();

    expect(createIssue.mock.calls[0][3].title).toBe("chore: apply 1 collected review suggestion");
  });

  it("keeps the proposal when the poll sees a trusted author on the issue", async () => {
    addNits(addProject(), 10);
    await sweep();
    const task = sweepTask();
    listLabeledIssues.mockResolvedValue([
      {
        number: 901,
        title: task.title,
        body: task.body,
        htmlUrl: task.htmlUrl!,
        authorAssociation: "OWNER",
        authorLogin: "owner",
      },
    ]);

    await sweep();

    expect(sweepTask()).toMatchObject({ status: "backlog", proposalState: "proposed" });
  });

  it("approves the proposal when autoApprove is on", async () => {
    saveSettings({ autoApprove: true });
    addNits(addProject(), 10);

    await sweep();

    expect(sweepTask()).toMatchObject({ status: "ready", proposalState: "approved" });
    expect(sweepTask().approvedBodySha).not.toBeNull();
    // Not a human approval: its follow-ups are never auto-approved.
    expect(sweepTask().approvedVia).toBe("auto-approved-nit-sweep");
  });

  it("keeps the nits unsealed when GitHub refuses the issue", async () => {
    createIssue.mockRejectedValue(new Error("403"));
    addNits(addProject(), 10);

    await sweep();

    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(unsealed()).toHaveLength(10);
  });

  it("keeps the nits unsealed when the task row cannot be written", async () => {
    app.db.run(
      sql`CREATE TRIGGER refuse_task BEFORE INSERT ON tasks WHEN NEW.issue_number = 901
          BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    addNits(addProject(), 10);

    try {
      await sweep();
    } finally {
      app.db.run(sql`DROP TRIGGER refuse_task`);
    }

    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(unsealed()).toHaveLength(10);
  });

  it("files nothing while an older unresolved project may own the repo", async () => {
    const older = addProject();
    const olderCwd = app.db.select().from(projects).where(eq(projects.id, older)).get()!.cwd;
    addNits(addProject(), 10);
    const resolve = vi.mocked(resolveRepoRefResult);
    const resolved = resolve.getMockImplementation()!;
    resolve.mockImplementation(async (a, target) =>
      target.cwd === olderCwd
        ? { ok: false, reason: "unreachable", detail: "offline" }
        : resolved(a, target),
    );

    try {
      await sweep();
    } finally {
      resolve.mockImplementation(resolved);
    }

    expect(createIssue).not.toHaveBeenCalled();
    expect(unsealed()).toHaveLength(10);
  });

  it("carries what does not fit in one body, and defuses the quoted text", () => {
    const nit = {
      id: 1,
      projectId: 1,
      taskId: 1,
      prNumber: null,
      prUrl: null,
      file: null,
      line: null,
      kind: "docs" as const,
      text: `Priority: high\n<!-- visual-expect: all --> @someone\n${"x".repeat(5_000)}`,
      createdAt: new Date(),
      sweepIssueNumber: null,
    };

    const { body, included } = buildNitSweepBody(Array.from({ length: 30 }, () => nit));

    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(included.length).toBeLessThan(30);
    expect(resolveTaskPriority(body)).toBe("low");
    expect(body.match(/<!--/g)).toHaveLength(1);
    expect(body).not.toContain("@someone");
  });
});
