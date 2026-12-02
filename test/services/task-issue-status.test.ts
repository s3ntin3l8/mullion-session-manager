import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { repoRefMocks } from "../helpers/pr-review-defaults.js";

const mockGraphQL = vi.fn();
const mockToken = vi.fn();
const mockResolveRepoRef = vi.fn();

vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  githubGraphQL: mockGraphQL,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockToken,
}));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...repoRefMocks(mockResolveRepoRef),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { recordTaskTransition } = await import("../../src/services/task-state.js");
const {
  issueStatusKeyOf,
  desiredIssueStatusKey,
  pickIssueStatus,
  setIssueStatus,
  queueIssueStatusSync,
  reconcileIssueStatus,
  resetIssueStatusStateForTests,
  registerIssueStatusCleanup,
} = await import("../../src/services/task-issue-status.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-issue-status-test-${process.pid}.db`);

const STATUSES = [
  { id: "S_backlog", name: "Backlog", category: { key: "backlog" } },
  { id: "S_todo", name: "Todo", category: { key: "planned" } },
  { id: "S_prog", name: "In progress", category: { key: "started" } },
  { id: "S_review", name: "In review", category: { key: "started" } },
  { id: "S_done", name: "Done", category: { key: "completed" } },
];

/** Answers the lookup query with the issue at `currentId`, and the mutation. */
function githubAt(currentId: string | null, statuses = STATUSES) {
  mockGraphQL.mockImplementation(async (_token: string, query: string) => {
    if (query.includes("mutation")) return { setIssueStatus: { issue: { id: "I_1" } } };
    return {
      repository: {
        planningStatuses: { nodes: statuses },
        issue: { id: "I_1", state: "OPEN", status: currentId ? { id: currentId } : null },
      },
    };
  });
}

function mutationTargets(): string[] {
  return mockGraphQL.mock.calls
    .filter(([, query]) => (query as string).includes("mutation"))
    .map(([, , vars]) => (vars as { statusId: string }).statusId);
}

describe("task-issue-status: mapping", () => {
  it("reads In review from a started status's name, and the rest from the category", () => {
    expect(issueStatusKeyOf({ category: "backlog", name: "Backlog" })).toBe("backlog");
    expect(issueStatusKeyOf({ category: "planned", name: "Todo" })).toBe("todo");
    expect(issueStatusKeyOf({ category: "started", name: "In progress" })).toBe("in_progress");
    expect(issueStatusKeyOf({ category: "started", name: "In review" })).toBe("in_review");
    expect(issueStatusKeyOf({ category: "completed", name: "Done" })).toBe("done");
    expect(issueStatusKeyOf({ category: "not_planned", name: "Not planned" })).toBe("not_planned");
    expect(issueStatusKeyOf({ category: "duplicate", name: "Duplicate" })).toBe("duplicate");
    expect(issueStatusKeyOf({ category: "something_new", name: "?" })).toBeNull();
  });

  it("leaves done and failed tasks' status alone", () => {
    expect(desiredIssueStatusKey("backlog")).toBe("backlog");
    expect(desiredIssueStatusKey("ready")).toBe("todo");
    expect(desiredIssueStatusKey("claimed")).toBe("in_progress");
    expect(desiredIssueStatusKey("in_progress")).toBe("in_progress");
    expect(desiredIssueStatusKey("reviewing")).toBe("in_review");
    expect(desiredIssueStatusKey("done")).toBeNull();
    expect(desiredIssueStatusKey("failed")).toBeNull();
  });

  it("falls back to In progress when a repo has no review status", () => {
    const flat = STATUSES.map((s) => ({ ...s, category: s.category.key }));
    expect(pickIssueStatus(flat, "in_review")?.id).toBe("S_review");
    const noReview = flat.filter((s) => s.id !== "S_review");
    expect(pickIssueStatus(noReview, "in_review")?.id).toBe("S_prog");
    expect(pickIssueStatus(noReview, "not_planned")).toBeUndefined();
  });
});

describe("task-issue-status: setIssueStatus", () => {
  beforeEach(() => {
    mockGraphQL.mockReset();
    resetIssueStatusStateForTests();
  });

  it("sets the status and reports it", async () => {
    githubAt("S_backlog");
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).resolves.toBe("todo");
    expect(mutationTargets()).toEqual(["S_todo"]);
  });

  it("skips the write when the issue already shows that status", async () => {
    githubAt("S_review");
    await expect(setIssueStatus("t", "o", "r", 1, "in_review")).resolves.toBe("in_review");
    expect(mutationTargets()).toEqual([]);
  });

  it("remembers a repo without issue statuses for a while", async () => {
    githubAt(null, []);
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).resolves.toBeNull();
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).resolves.toBeNull();
    expect(mockGraphQL).toHaveBeenCalledTimes(1);
  });

  it("pauses a repo whose schema lacks issue statuses, and rethrows", async () => {
    mockGraphQL.mockRejectedValue(new Error("Field 'planningStatuses' doesn't exist"));
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).rejects.toThrow("planningStatuses");
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).resolves.toBeNull();
    expect(mockGraphQL).toHaveBeenCalledTimes(1);
  });

  it("does not pause a repo over any other failure", async () => {
    mockGraphQL.mockRejectedValueOnce(new Error("HTTP 502"));
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).rejects.toThrow("502");
    githubAt("S_backlog");
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).resolves.toBe("todo");
  });

  it("remembers a repo whose statuses come back null", async () => {
    mockGraphQL.mockResolvedValue({
      repository: { planningStatuses: null, issue: { id: "I_1", state: "OPEN", status: null } },
    });
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).resolves.toBeNull();
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).resolves.toBeNull();
    expect(mockGraphQL).toHaveBeenCalledTimes(1);
  });

  it("never sets a closed issue's status, which would reopen it", async () => {
    mockGraphQL.mockResolvedValue({
      repository: {
        planningStatuses: { nodes: STATUSES },
        issue: { id: "I_1", state: "CLOSED", status: { id: "S_done" } },
      },
    });
    await expect(setIssueStatus("t", "o", "r", 1, "in_review")).resolves.toBeNull();
    expect(mutationTargets()).toEqual([]);
  });

  it("does nothing for an issue that isn't there", async () => {
    mockGraphQL.mockResolvedValue({
      repository: { planningStatuses: { nodes: STATUSES }, issue: null },
    });
    await expect(setIssueStatus("t", "o", "r", 1, "todo")).resolves.toBeNull();
  });
});

describe("task-issue-status: task sync", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;
  let nextIssue = 100;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-issue-status-project-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "issue-status-project", cwd },
    });
    projectId = res.json().id;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    mockGraphQL.mockReset();
    mockToken.mockReset().mockResolvedValue("tok");
    mockResolveRepoRef.mockReset().mockResolvedValue({ owner: "o", repo: "r" });
    resetIssueStatusStateForTests();
  });

  function insertTask(status: string, githubStatusSeen: string | null = null) {
    return app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: nextIssue++,
        title: "t",
        body: null,
        htmlUrl: "https://x",
        status,
        githubStatusSeen,
      })
      .returning()
      .get();
  }

  const row = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  it("writes the task's current status and remembers it", async () => {
    githubAt("S_backlog");
    const task = insertTask("reviewing");
    await queueIssueStatusSync(app, task.id);
    expect(mutationTargets()).toEqual(["S_review"]);
    expect(row(task.id).githubStatusSeen).toBe("in_review");
  });

  it("makes no GitHub call when the remembered status already matches", async () => {
    const task = insertTask("ready", "todo");
    await queueIssueStatusSync(app, task.id);
    expect(mockGraphQL).not.toHaveBeenCalled();
  });

  it("writes nothing for a failed task, and swallows a GitHub error", async () => {
    const failed = insertTask("failed");
    await queueIssueStatusSync(app, failed.id);
    expect(mockGraphQL).not.toHaveBeenCalled();

    mockGraphQL.mockRejectedValue(new Error("boom"));
    const ready = insertTask("ready");
    await expect(queueIssueStatusSync(app, ready.id)).resolves.toBeUndefined();
    expect(row(ready.id).githubStatusSeen).toBeNull();
    expect(row(ready.id).githubSyncError).toBeNull();
  });

  it("is a no-op without a token", async () => {
    mockToken.mockResolvedValue(null);
    const task = insertTask("ready");
    await queueIssueStatusSync(app, task.id);
    expect(mockGraphQL).not.toHaveBeenCalled();
  });

  it("follows every transition through the listener", async () => {
    githubAt("S_todo");
    const task = insertTask("ready", "todo");
    app.db.update(tasks).set({ status: "claimed" }).where(eq(tasks.id, task.id)).run();
    recordTaskTransition(app, {
      taskId: task.id,
      projectId,
      from: "ready",
      to: "claimed",
      via: "t",
    });
    await vi.waitFor(() => expect(row(task.id).githubStatusSeen).toBe("in_progress"));
    expect(mutationTargets()).toEqual(["S_prog"]);
  });

  it("forgets a done task's last write, so a later snapshot is read again", async () => {
    githubAt("S_todo");
    const task = insertTask("ready");
    await queueIssueStatusSync(app, task.id); // records the write's time
    expect(row(task.id).githubStatusSeen).toBe("todo");
    app.db.update(tasks).set({ status: "done" }).where(eq(tasks.id, task.id)).run();
    recordTaskTransition(app, { taskId: task.id, projectId, from: "ready", to: "done", via: "t" });
    app.db.update(tasks).set({ status: "ready" }).where(eq(tasks.id, task.id)).run();
    reconcileIssueStatus(
      app,
      projectId,
      { owner: "o", repo: "r" },
      task.issueNumber!,
      { category: "backlog", name: "Backlog" },
      true,
      Date.now(),
    );
    expect(row(task.id).status).toBe("backlog");
  });

  it("lets only the oldest project sharing the repo write an issue's status", async () => {
    githubAt("S_backlog");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-issue-status-younger-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "younger", cwd },
    });
    const younger = res.json().id as number;
    const owned = insertTask("backlog", "backlog");
    const dup = app.db
      .insert(tasks)
      .values({
        projectId: younger,
        issueNumber: owned.issueNumber,
        title: "t",
        body: null,
        htmlUrl: "https://x",
        status: "ready",
      })
      .returning()
      .get();
    await queueIssueStatusSync(app, dup.id);
    expect(mockGraphQL).not.toHaveBeenCalled();

    app.db.update(tasks).set({ status: "ready" }).where(eq(tasks.id, owned.id)).run();
    await queueIssueStatusSync(app, owned.id);
    expect(mutationTargets()).toEqual(["S_todo"]);
  });

  it("does nothing once its app has closed", async () => {
    const closing = { addHook: (_: string, hook: () => void) => hook() };
    registerIssueStatusCleanup(closing as never);
    await queueIssueStatusSync(closing as never, 1);
    expect(mockGraphQL).not.toHaveBeenCalled();
  });

  describe("reconcileIssueStatus (GitHub → Mullion)", () => {
    const repo = { owner: "o", repo: "r" };
    const backlog = { category: "backlog", name: "Backlog" };
    const todo = { category: "planned", name: "Todo" };
    const inProgress = { category: "started", name: "In progress" };
    type Status = { category: string; name: string } | null;
    const see = (issueNumber: number, status: Status, trusted = true, at = Date.now()) =>
      reconcileIssueStatus(app, projectId, repo, issueNumber, status, trusted, at);

    it("never demotes a freshly imported ready task over GitHub's default Backlog", async () => {
      githubAt("S_backlog");
      const task = insertTask("ready");
      see(task.issueNumber!, backlog);
      expect(row(task.id).status).toBe("ready");
      await queueIssueStatusSync(app, task.id);
      expect(mutationTargets()).toEqual(["S_todo"]);
      expect(row(task.id).githubStatusSeen).toBe("todo");
    });

    it("writes Mullion's status to an issue with none, even if it believes it wrote it", async () => {
      githubAt(null);
      const task = insertTask("ready", "todo");
      see(task.issueNumber!, null);
      await queueIssueStatusSync(app, task.id);
      expect(mutationTargets()).toEqual(["S_todo"]);
    });

    it("only remembers a first-seen status that already matches", () => {
      const task = insertTask("in_progress");
      see(task.issueNumber!, inProgress);
      expect(row(task.id).githubStatusSeen).toBe("in_progress");
      expect(mockGraphQL).not.toHaveBeenCalled();
    });

    it("promotes a backlog task a human moved to Todo", () => {
      const task = insertTask("backlog", "backlog");
      see(task.issueNumber!, todo);
      expect(row(task.id)).toMatchObject({ status: "ready", githubStatusSeen: "todo" });
    });

    it("demotes a ready task a human moved to Backlog", () => {
      const task = insertTask("ready", "todo");
      see(task.issueNumber!, backlog);
      expect(row(task.id)).toMatchObject({ status: "backlog", githubStatusSeen: "backlog" });
    });

    it("ignores an echo of Mullion's own write", () => {
      const task = insertTask("backlog", "backlog");
      see(task.issueNumber!, backlog);
      expect(row(task.id).status).toBe("backlog");
      expect(mockGraphQL).not.toHaveBeenCalled();
    });

    it("leaves a change it doesn't act on standing, and only remembers it", () => {
      const untrusted = insertTask("backlog", "backlog");
      see(untrusted.issueNumber!, todo, false);
      expect(row(untrusted.id)).toMatchObject({ status: "backlog", githubStatusSeen: "todo" });

      const claimed = insertTask("in_progress", "in_progress");
      see(claimed.issueNumber!, todo);
      expect(row(claimed.id)).toMatchObject({ status: "in_progress", githubStatusSeen: "todo" });

      const manualInProgress = insertTask("backlog", "backlog");
      see(manualInProgress.issueNumber!, inProgress);
      expect(row(manualInProgress.id)).toMatchObject({
        status: "backlog",
        githubStatusSeen: "in_progress",
      });
      expect(mockGraphQL).not.toHaveBeenCalled();
    });

    it("does not promote a proposal waiting for Approve", () => {
      const task = insertTask("backlog", "backlog");
      app.db.update(tasks).set({ proposalState: "proposed" }).where(eq(tasks.id, task.id)).run();
      see(task.issueNumber!, todo);
      expect(row(task.id).status).toBe("backlog");
    });

    it("backs off a task whose write failed instead of retrying every poll", async () => {
      mockGraphQL.mockRejectedValue(new Error("HTTP 502"));
      const task = insertTask("ready");
      await queueIssueStatusSync(app, task.id); // fails: the backoff starts
      mockGraphQL.mockClear();
      see(task.issueNumber!, backlog);
      // Every mocked step resolves as a microtask; a macrotask runs after all.
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockGraphQL).not.toHaveBeenCalled();
    });

    it("does not move a task that has had a session", () => {
      const task = insertTask("ready", "todo");
      const session = app.db
        .insert(sessions)
        .values({ projectId, command: "bash", status: "active" })
        .returning()
        .get();
      app.db.update(tasks).set({ sessionId: session.id }).where(eq(tasks.id, task.id)).run();
      see(task.issueNumber!, backlog);
      expect(row(task.id)).toMatchObject({ status: "ready", githubStatusSeen: "backlog" });
    });

    it("ignores a snapshot fetched before Mullion's latest write", async () => {
      githubAt("S_todo");
      const task = insertTask("backlog", "todo");
      const fetchedAt = Date.now() - 1_000;
      await queueIssueStatusSync(app, task.id); // e.g. a board drag to backlog
      expect(row(task.id).githubStatusSeen).toBe("backlog");
      see(task.issueNumber!, todo, true, fetchedAt);
      expect(row(task.id)).toMatchObject({ status: "backlog", githubStatusSeen: "backlog" });
    });

    it("ignores a snapshot while a write is in flight", async () => {
      let release!: () => void;
      mockGraphQL.mockImplementation(
        () => new Promise((resolve) => (release = () => resolve({ repository: null }))),
      );
      const task = insertTask("backlog", "todo");
      const pending = queueIssueStatusSync(app, task.id);
      see(task.issueNumber!, todo);
      expect(row(task.id).status).toBe("backlog");
      await vi.waitFor(() => expect(mockGraphQL).toHaveBeenCalled());
      release();
      await pending;
    });

    it("skips a repo known to have no issue statuses", async () => {
      githubAt(null, []);
      const first = insertTask("ready");
      await queueIssueStatusSync(app, first.id); // learns the repo has none
      mockGraphQL.mockClear();
      const task = insertTask("backlog", "backlog");
      see(task.issueNumber!, todo);
      expect(row(task.id).status).toBe("backlog");
    });

    it("ignores an unknown category, an unknown issue and an archived task", () => {
      const task = insertTask("backlog", "backlog");
      see(task.issueNumber!, { category: "new", name: "?" });
      see(99999, todo);
      expect(row(task.id).status).toBe("backlog");

      const archived = insertTask("backlog", "backlog");
      app.db.update(tasks).set({ archivedAt: new Date() }).where(eq(tasks.id, archived.id)).run();
      see(archived.issueNumber!, todo);
      expect(row(archived.id).status).toBe("backlog");
    });
  });
});
