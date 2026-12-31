// Issue #4215 — the auto-claim sweep honours each project's auto-claim switch
// and task limit. Real DB and watcher; GitHub, the claim and dispatch are stubbed.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import type * as GitHubIntegrationModule from "../../src/services/github-integration.js";
import type * as GitHubModule from "../../src/services/github.js";

const mockEnqueueTask = vi.hoisted(() => vi.fn());
const mockListBlockedByIssues = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/task-claim.js", () => ({ enqueueTask: mockEnqueueTask }));
vi.mock("../../src/services/task-dispatch.js", () => ({
  dispatchQueuedTasks: vi.fn(async () => {}),
  registerDispatchCleanup: vi.fn(),
}));
vi.mock("../../src/plugins/task-watcher.js", async () => {
  const { default: fp } = await import("fastify-plugin");
  return { taskWatcherPlugin: fp(async () => {}) };
});
vi.mock("../../src/services/host-git.js", () => {
  const resolveRepoRef = vi.fn(async (_app: unknown, p: { cwd: string }) => ({
    owner: "o",
    repo: path.basename(p.cwd),
  }));
  return {
    resolveRepoRef,
    resolveRepoRefResult: vi.fn(async (app: unknown, p: { cwd: string }) => ({
      ok: true,
      value: await resolveRepoRef(app, p),
    })),
  };
});
vi.mock("../../src/services/github-integration.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubIntegrationModule>();
  return { ...actual, resolveGitHubToken: vi.fn(async () => "token") };
});
vi.mock("../../src/services/github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubModule>();
  return { ...actual, listLabeledIssues: vi.fn(async () => []) };
});
vi.mock("../../src/services/github-write.js", () => ({
  getIssueState: vi.fn(async () => ({ state: "open", labels: ["mullion-task"] })),
  listBlockedByIssues: mockListBlockedByIssues,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, projects, settings } = await import("../../src/db/schema.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { applySettingsPatch, getStoredSettings, deepMerge, sanitizeSettings, SETTINGS_ROW_ID } =
  await import("../../src/services/settings.js");

const tmpDb = path.join(os.tmpdir(), `task-watcher-project-slots-test-${process.pid}.db`);

describe("autoClaimReadyTasks — per-project switch and limit (#4215)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cleanup: (() => void) | null = null;
  let issue = 0;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_MAX_CONCURRENT = "3";
    process.env.MULLION_TASK_POLL_INTERVAL = "1";
    process.env.MULLION_TASK_LABEL = "mullion-task";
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
    delete process.env.MULLION_TASK_LABEL;
  });

  beforeEach(() => {
    mockListBlockedByIssues.mockReset();
    // One closed blocker: the dependency gate clears.
    mockListBlockedByIssues.mockResolvedValue([
      { owner: "o", repo: "b", number: 900, title: "done", state: "closed" },
    ]);
    mockEnqueueTask.mockReset();
    mockEnqueueTask.mockImplementation(async (_app: unknown, id: number) => {
      app.db.update(tasks).set({ status: "claimed" }).where(eq(tasks.id, id)).run();
      return { ok: true };
    });
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    vi.useRealTimers();
    app.db.delete(tasks).run();
    app.db.delete(projects).run();
    app.db.delete(settings).run();
  });

  function addProject(name: string, values: Partial<typeof projects.$inferInsert> = {}) {
    const [project] = app.db
      .insert(projects)
      .values({ name, cwd: `/srv/${name}`, ...values })
      .returning()
      .all();
    return project.id;
  }

  function add(projectId: number, values: Partial<typeof tasks.$inferInsert> = {}) {
    issue += 1;
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: issue,
        title: "t",
        status: "ready",
        boardOrder: issue,
        ...values,
      })
      .returning()
      .all();
    return row.id;
  }

  const claimed = () => mockEnqueueTask.mock.calls.map((call) => call[1] as number);

  async function runOneSweep() {
    vi.useFakeTimers();
    cleanup = startTaskWatcher(app);
    // The first sweep waits for the per-project fetch stagger (2s each) plus
    // 10s; stop before a second one.
    await vi.advanceTimersByTimeAsync(12_500);
  }

  // Stale for the claim gate (5 min), still fresh for the board's badge pass
  // (30 min), so a blocker request here can only come from auto-claim.
  const dependent = () => ({
    dependencyCount: 1,
    blockedByCheckedAt: new Date(Date.now() - 10 * 60_000),
  });
  const checkedIssues = () => mockListBlockedByIssues.mock.calls.map((call) => call[3] as number);

  function pauseGlobally() {
    const next = sanitizeSettings(
      deepMerge(getStoredSettings(app.db), { taskMaster: { autoClaimPaused: true } }),
    );
    app.db
      .insert(settings)
      .values({ id: SETTINGS_ROW_ID, data: JSON.stringify(next) })
      .run();
  }

  it("claims only from the project whose auto-claim is on, without checking the other's dependencies", async () => {
    const a = addProject("a", { autoClaim: false });
    const b = addProject("b");
    const offTask = add(a, dependent());
    const onTask = add(b, dependent());
    const offIssue = app.db.select().from(tasks).where(eq(tasks.id, offTask)).get()!.issueNumber;

    await runOneSweep();

    expect(claimed()).toEqual([onTask]);
    expect(checkedIssues()).not.toContain(offIssue);
    expect(checkedIssues()).toHaveLength(1);
  });

  it("claims nothing from either project while auto-claim is paused globally", async () => {
    pauseGlobally();
    add(addProject("a", { autoClaim: false }));
    add(addProject("b", { autoClaim: true }));

    await runOneSweep();

    expect(claimed()).toEqual([]);
  });

  it("gives the remaining global slots to the next project once one is at its limit", async () => {
    const a = addProject("a", { maxConcurrentTasks: 1 });
    const b = addProject("b");
    const aTasks = [add(a), add(a), add(a)];
    const bTasks = [add(b), add(b), add(b)];

    await runOneSweep();

    expect(claimed()).toEqual([aTasks[0], bTasks[0], bTasks[1]]);
  });

  it("counts running and startable claimed tasks against the limit, but not blocked or host-held ones", async () => {
    const full = addProject("full", { maxConcurrentTasks: 2 });
    add(full, { status: "in_progress" });
    add(full, { status: "claimed" });
    add(full);
    const held = addProject("held", { maxConcurrentTasks: 1 });
    add(held, { status: "claimed", failureReason: "Waiting for #4 to close" });
    add(held, { status: "claimed", resumeQueued: true, dispatchHeld: true });
    const next = add(held);

    await runOneSweep();

    expect(claimed()).toEqual([next]);
  });

  it("claims nothing when a running first-round worker alone reaches the review limit", async () => {
    applySettingsPatch(app, { taskMaster: { maxInReview: 1 } });
    const project = addProject("a");
    add(project, { status: "in_progress" });
    add(project);

    await runOneSweep();

    expect(claimed()).toEqual([]);
  });
});
