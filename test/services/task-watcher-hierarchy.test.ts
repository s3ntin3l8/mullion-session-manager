// #701 — fillParentIssueTitles, exercised end to end against a real DB via
// buildApp() (same pattern as task-watcher-dependencies.test.ts), with only
// the GitHub network layer mocked. Complements
// test/services/github-labeled-issues.test.ts's parent_issue_url/
// sub_issues_summary parsing coverage and task-watcher-ingest.test.ts's
// upsertIssueTask three-state-write coverage — this file is specifically
// about the title-fill pass itself (dedup-per-parent, per-sweep cap,
// cross-repo fetch, and the give-up-after-N-failures backoff).
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import type * as GitHubIntegrationModule from "../../src/services/github-integration.js";
import type * as GitHubModule from "../../src/services/github.js";

const { noteGitHubBudget, resetGitHubBudgetForTests } =
  await import("../../src/services/github-budget.js");
const mockClaimTask = vi.hoisted(() => vi.fn());
const mockResolveRepoRef = vi.hoisted(() => vi.fn());
const mockResolveGitHubToken = vi.hoisted(() => vi.fn());
const mockListLabeledIssues = vi.hoisted(() => vi.fn());
const mockGetIssueState = vi.hoisted(() => vi.fn());
const mockListBlockedByIssues = vi.hoisted(() => vi.fn());
const mockGetIssueTitle = vi.hoisted(() => vi.fn());
const mockGetIssueSummary = vi.hoisted(() => vi.fn());
const mockBroadcastTaskEvent = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/task-claim.js", () => ({
  claimTask: mockClaimTask,
  enqueueTask: mockClaimTask,
}));
vi.mock("../../src/services/host-git.js", () => ({
  resolveRepoRef: mockResolveRepoRef,
  // repo-key.ts resolves ownership through the Result variant (#2233).
  resolveRepoRefResult: async (...args: unknown[]) => {
    const value = await mockResolveRepoRef(...args);
    return value === undefined ? { ok: false, error: "unreachable" } : { ok: true, value };
  },
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubIntegrationModule>();
  return { ...actual, resolveGitHubToken: mockResolveGitHubToken };
});
vi.mock("../../src/services/github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubModule>();
  return { ...actual, listLabeledIssues: mockListLabeledIssues };
});
vi.mock("../../src/services/github-write.js", () => ({
  getIssueState: mockGetIssueState,
  listBlockedByIssues: mockListBlockedByIssues,
  getIssueTitle: mockGetIssueTitle,
  getIssueSummary: mockGetIssueSummary,
}));
vi.mock("../../src/services/task-events.js", () => ({
  broadcastTaskEvent: mockBroadcastTaskEvent,
}));

// The app's own taskWatcherPlugin (plugins/task-watcher.ts) calls
// startTaskWatcher(app) in onReady. The first app.inject() below boots the app
// before any test calls vi.useFakeTimers(), so that second watcher would arm a
// REAL setInterval (MULLION_TASK_POLL_INTERVAL=1) that fake timers can't
// control. It polls the same DB and calls the same mocks as the sweep each
// test drives itself, so under host CPU contention the two watchers split a
// sweep's work (#1492). Stub the plugin out; these tests start their own.
vi.mock("../../src/plugins/task-watcher.js", async () => {
  const { default: fp } = await import("fastify-plugin");
  return { taskWatcherPlugin: fp(async () => {}) };
});

const { GitHubRateLimitError } = await import("../../src/services/github-fetch.js");
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-watcher-hierarchy-test-${process.pid}.db`);

describe("fillParentIssueTitles — sub-issue hierarchy (#701)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cleanup: (() => void) | null = null;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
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
    nextIssueNumber = 100;
    mockClaimTask.mockReset();
    mockClaimTask.mockResolvedValue({ ok: true });
    mockResolveRepoRef.mockReset();
    mockResolveRepoRef.mockResolvedValue({ owner: "test-owner", repo: "test-repo" });
    mockResolveGitHubToken.mockReset();
    mockResolveGitHubToken.mockResolvedValue("ghp_token");
    mockListLabeledIssues.mockReset();
    mockListLabeledIssues.mockResolvedValue([]);
    mockGetIssueState.mockReset();
    mockGetIssueState.mockResolvedValue({ state: "open", labels: ["mullion-task"] });
    mockListBlockedByIssues.mockReset();
    mockListBlockedByIssues.mockResolvedValue([]);
    mockGetIssueTitle.mockReset();
    mockGetIssueSummary.mockReset();
    mockBroadcastTaskEvent.mockReset();
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    app.db.delete(tasks).run();
    app.db.delete(projects).run();
    vi.useRealTimers();
  });

  async function createProject(): Promise<number> {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-watcher-hierarchy-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: `p-${crypto.randomBytes(4).toString("hex")}`,
        cwd,
      },
    });
    return res.json().id as number;
  }

  // dependencyCount: 0 ("clear") and status: "backlog" keep these tasks out
  // of both autoClaimReadyTasks (ready-only) and resolveStaleTaskBlockers
  // (excludes dependencyCount === 0 rows) — this file is only about the
  // parent-title pass, and a stray listBlockedByIssues/claimTask call would
  // be noise unrelated to what these tests assert.
  // Per-file counter (reset in beforeEach) so children in one project never
  // collide on the (project_id, issue_number) unique index.
  let nextIssueNumber = 100;

  function insertChildTask(
    projectId: number,
    overrides: Partial<typeof tasks.$inferInsert> = {},
  ): number {
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: nextIssueNumber++,
        title: "child",
        status: "backlog",
        boardOrder: 0,
        dependencyCount: 0,
        parentIssueRepo: "test-owner/test-repo",
        ...overrides,
      })
      .returning({ id: tasks.id })
      .all();
    return row.id;
  }

  function getTask(taskId: number) {
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    return row;
  }

  // Calibrated for exactly ONE project in the sweep. startTaskWatcher's
  // real (unmocked) sweepTimer doesn't fire at a flat 10s — it fires at
  // `(rows.length - 1) * STARTUP_STAGGER_MS + margin`, where the staggered
  // per-project initial-fetch dance pushes it later for every additional
  // project (STARTUP_STAGGER_MS = 2s, margin = max(pollIntervalMs*2, 10s)
  // = 10s for this file's env). With 1 project that's exactly 10s; with
  // more, use runOneSweepWithProjectCount below instead, or this silently
  // asserts against a sweep that hasn't actually run yet.
  async function runOneSweep() {
    await runOneSweepWithProjectCount(1);
  }

  async function runOneSweepWithProjectCount(projectCount: number) {
    vi.useFakeTimers();
    cleanup = startTaskWatcher(app);
    const staggerMs = (projectCount - 1) * 2_000;
    await vi.advanceTimersByTimeAsync(staggerMs + 10_000);
  }

  // A long wait with one sweep at its end: the refresh TTLs read Date.now(),
  // so jumping the clock skips the hundreds of idle 1 s ticks in between.
  async function skipAhead(ms: number) {
    vi.setSystemTime(Date.now() + ms - 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
  }

  // #4238 — the display-only passes are background work: with the reserve
  // reached they are not made at all, and nothing counts as a failed attempt.
  it("skips the display-only checks while the request budget is in reserve", async () => {
    const projectId = await createProject();
    const t1 = insertChildTask(projectId, { parentIssueNumber: 30 });
    noteGitHubBudget(
      "Bearer ghp_token",
      "/user",
      new Headers({
        "x-ratelimit-limit": "100",
        "x-ratelimit-remaining": "1",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
      }),
    );
    try {
      await runOneSweep();

      expect(mockGetIssueTitle).not.toHaveBeenCalled();
      expect(mockGetIssueSummary).not.toHaveBeenCalled();
      expect(mockListLabeledIssues).toHaveBeenCalled();
      expect(getTask(t1).parentIssueTitle).toBeNull();
      // The unlabel read-back changes task status, so the reserve leaves it on.
      expect(mockGetIssueState).toHaveBeenCalled();
    } finally {
      resetGitHubBudgetForTests();
    }
  });

  // A token mint refused during the pause skips only the GitHub part.
  it("still auto-claims when no token can be minted during the pause", async () => {
    const projectId = await createProject();
    insertChildTask(projectId, { status: "ready" });
    mockResolveGitHubToken.mockRejectedValue(new GitHubRateLimitError("paused", 429, 60_000));
    const error = vi.spyOn(app.log, "error");

    await runOneSweep();

    expect(mockClaimTask).toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("fetches once per distinct parent and fills every sibling's title", async () => {
    const projectId = await createProject();
    mockGetIssueTitle.mockResolvedValue("Phase 5 — Tier-1 project introspection");
    const t1 = insertChildTask(projectId, { parentIssueNumber: 30 });
    const t2 = insertChildTask(projectId, { parentIssueNumber: 30 });
    const t3 = insertChildTask(projectId, { parentIssueNumber: 30 });
    const t4 = insertChildTask(projectId, { parentIssueNumber: 30 });

    await runOneSweep();

    expect(mockGetIssueTitle).toHaveBeenCalledTimes(1);
    expect(mockGetIssueTitle).toHaveBeenCalledWith("ghp_token", "test-owner", "test-repo", 30);
    for (const id of [t1, t2, t3, t4]) {
      expect(getTask(id).parentIssueTitle).toBe("Phase 5 — Tier-1 project introspection");
    }
  });

  it("fetches against the PARENT's own repo, not the project's repo, for a cross-repo parent", async () => {
    const projectId = await createProject();
    mockGetIssueTitle.mockResolvedValue("Upstream epic");
    const taskId = insertChildTask(projectId, {
      parentIssueNumber: 7,
      parentIssueRepo: "other-owner/other-repo",
    });

    await runOneSweep();

    expect(mockGetIssueTitle).toHaveBeenCalledWith("ghp_token", "other-owner", "other-repo", 7);
    expect(getTask(taskId).parentIssueTitle).toBe("Upstream epic");
  });

  it("never re-fetches a title that's already filled", async () => {
    const projectId = await createProject();
    mockGetIssueTitle.mockResolvedValue("Phase 1");
    insertChildTask(projectId, { parentIssueNumber: 21 });

    await runOneSweep();
    expect(mockGetIssueTitle).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    // A second sweep tick with nothing new to fill makes zero further calls
    // — the "one cheap SELECT per sweep forever, doing nothing further"
    // behavior the pass's own doc comment describes.
    expect(mockGetIssueTitle).toHaveBeenCalledTimes(1);
  });

  it("broadcasts a kind:'hierarchy' event for every row a filled title covers", async () => {
    const projectId = await createProject();
    mockGetIssueTitle.mockResolvedValue("Phase 9");
    const t1 = insertChildTask(projectId, { parentIssueNumber: 28 });
    const t2 = insertChildTask(projectId, { parentIssueNumber: 28 });

    await runOneSweep();

    expect(mockBroadcastTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: t1, projectId, kind: "hierarchy" }),
    );
    expect(mockBroadcastTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: t2, projectId, kind: "hierarchy" }),
    );
  });

  // Independent review, PR #702 — the token used to fetch a shared parent
  // used to be hard-coded to `group.rows[0]`'s own project. Since a group
  // can span more than one Mullion project, a group whose lowest-id row
  // happened to belong to a project with no working token would silently
  // starve forever even when a sibling project in the same group had one.
  it("falls back to a sibling project's token when the first-grouped row's own project has none", async () => {
    const workingProjectId = await createProject();
    const brokenCwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-watcher-hierarchy-notoken-"));
    const brokenRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: `p-${crypto.randomBytes(4).toString("hex")}`,
        cwd: brokenCwd,
      },
    });
    const brokenProjectId = brokenRes.json().id as number;

    // Simulates "not a GitHub repo" / "host unreachable" — the real
    // condition that leaves a project absent from githubContext. Matched
    // by substring, not exact equality — routes/projects.ts path.resolve()s
    // a project's cwd on create, and this only needs to identify which of
    // the two temp dirs a call is about, not assert the resolution is a
    // no-op.
    mockResolveRepoRef.mockImplementation(async (_app: unknown, params: { cwd: string }) => {
      if (params.cwd.includes("task-watcher-hierarchy-notoken-")) return null;
      return { owner: "test-owner", repo: "test-repo" };
    });
    mockGetIssueTitle.mockResolvedValue("Shared parent");

    // The broken-project task is inserted FIRST, so it gets the lower id
    // and sorts first in the candidate query's `.orderBy(tasks.id)` —
    // exactly the ordering the fix must not blindly trust as the group's
    // token source.
    const brokenTaskId = insertChildTask(brokenProjectId, { parentIssueNumber: 50 });
    const workingTaskId = insertChildTask(workingProjectId, { parentIssueNumber: 50 });

    // Two projects registered — see runOneSweepWithProjectCount's own
    // comment for why the flat runOneSweep() helper isn't calibrated for
    // this and would assert before the real sweep has actually run.
    await runOneSweepWithProjectCount(2);

    expect(mockGetIssueTitle).toHaveBeenCalledWith("ghp_token", "test-owner", "test-repo", 50);
    expect(getTask(brokenTaskId).parentIssueTitle).toBe("Shared parent");
    expect(getTask(workingTaskId).parentIssueTitle).toBe("Shared parent");
  });

  // Hermes review, PR #702 — the give-up key is shared across every
  // project in a group, so if one project's token happens to be
  // under-scoped for this specific parent (403/404) while a sibling
  // project's own token can see it fine, the group must try that other
  // token too before counting the parent as failed — not stop at the
  // first token it happened to find.
  it("tries every distinct project token in the group before counting a failure", async () => {
    const projectAId = await createProject();
    const bCwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-watcher-hierarchy-projectb-"));
    const bRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: `p-${crypto.randomBytes(4).toString("hex")}`,
        cwd: bCwd,
      },
    });
    const projectBId = bRes.json().id as number;

    mockResolveRepoRef.mockImplementation(async (_app: unknown, params: { cwd: string }) => {
      if (params.cwd.includes("task-watcher-hierarchy-projectb-")) {
        return { owner: "project-b", repo: "repo-b" };
      }
      return { owner: "project-a", repo: "repo-a" };
    });
    mockResolveGitHubToken.mockImplementation(async (_app: unknown, repoRef: { owner: string }) =>
      repoRef.owner === "project-a" ? "token-a" : "token-b",
    );
    // token-a (project A's own token) can't see the shared parent;
    // token-b (project B's) can — a realistic under-scoped-token scenario.
    mockGetIssueTitle.mockImplementation(async (token: string) => {
      if (token === "token-a") throw new Error("token-a lacks access to this parent");
      return "Shared parent";
    });

    // projectA's task is inserted FIRST, so token-a is the first candidate
    // tried — exactly the ordering that must NOT stop the group at one
    // failure.
    const taskAId = insertChildTask(projectAId, { parentIssueNumber: 70 });
    const taskBId = insertChildTask(projectBId, { parentIssueNumber: 70 });

    await runOneSweepWithProjectCount(2);

    expect(mockGetIssueTitle).toHaveBeenCalledTimes(2);
    expect(mockGetIssueTitle).toHaveBeenCalledWith("token-a", "test-owner", "test-repo", 70);
    expect(mockGetIssueTitle).toHaveBeenCalledWith("token-b", "test-owner", "test-repo", 70);
    expect(getTask(taskAId).parentIssueTitle).toBe("Shared parent");
    expect(getTask(taskBId).parentIssueTitle).toBe("Shared parent");
  });

  it("resets the attempt counter after a successful fetch, not counting a prior failure against a later streak", async () => {
    const projectId = await createProject();
    const taskId = insertChildTask(projectId, { parentIssueNumber: 62 });

    let shouldFail = true;
    mockGetIssueTitle.mockImplementation(async () => {
      if (shouldFail) throw new Error("transient");
      return "Filled";
    });

    await runOneSweep(); // sweep 1: fails once — attempts=1
    expect(getTask(taskId).parentIssueTitle).toBeNull();

    shouldFail = false;
    await vi.advanceTimersByTimeAsync(1_000); // sweep 2: succeeds — attempts reset
    expect(getTask(taskId).parentIssueTitle).toBe("Filled");

    // Simulate a later re-arm (a real re-parenting nulls the title via
    // upsertIssueTask's own CASE WHEN — see task-watcher-ingest.test.ts)
    // and start failing again.
    app.db.update(tasks).set({ parentIssueTitle: null }).where(eq(tasks.id, taskId)).run();
    shouldFail = true;
    mockGetIssueTitle.mockClear();

    await vi.advanceTimersByTimeAsync(1_000); // sweep 3: fail #1 of the new streak
    await vi.advanceTimersByTimeAsync(1_000); // sweep 4: fail #2
    expect(mockGetIssueTitle).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000); // sweep 5: fail #3 — gives up
    expect(mockGetIssueTitle).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1_000); // sweep 6: must NOT attempt a 4th time
    expect(mockGetIssueTitle).toHaveBeenCalledTimes(3);
  });

  it("has no parent-title candidates and makes no call when parentIssueNumber is null", async () => {
    const projectId = await createProject();
    insertChildTask(projectId, { parentIssueNumber: null, parentIssueRepo: null });

    await runOneSweep();

    expect(mockGetIssueTitle).not.toHaveBeenCalled();
  });

  it("respects the per-sweep cap, deferring the remainder to a later sweep", async () => {
    const projectId = await createProject();
    mockGetIssueTitle.mockImplementation(async (_t, _o, _r, n: number) => `Parent ${n}`);
    // MAX_PARENT_TITLE_FETCHES_PER_SWEEP is 20 — 25 distinct parents means
    // 5 must be deferred.
    const ids: number[] = [];
    for (let i = 0; i < 25; i++) {
      ids.push(insertChildTask(projectId, { parentIssueNumber: 1000 + i }));
    }

    await runOneSweep();
    expect(mockGetIssueTitle).toHaveBeenCalledTimes(20);
    const filledAfterFirstSweep = ids.filter((id) => getTask(id).parentIssueTitle !== null).length;
    expect(filledAfterFirstSweep).toBe(20);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockGetIssueTitle).toHaveBeenCalledTimes(25);
    expect(ids.every((id) => getTask(id).parentIssueTitle !== null)).toBe(true);
  });

  // #1492 regression: the app's own plugin watcher must not run alongside the
  // watcher a test starts itself. Real timers here on purpose — an unmocked
  // plugin arms a real 1s setInterval at boot that a fake-timer sweep can't
  // see, so waiting real time past one interval is what exposes it.
  it("does not run a second, real-time watcher from the app's own plugin", async () => {
    const projectId = await createProject();
    mockGetIssueTitle.mockResolvedValue("Parent");
    insertChildTask(projectId, { parentIssueNumber: 4242 });

    await new Promise((resolve) => setTimeout(resolve, 1_500));

    expect(mockGetIssueTitle).not.toHaveBeenCalled();
  });

  it("gives up on a persistently-failing parent after MAX_PARENT_TITLE_ATTEMPTS, without blocking other parents", async () => {
    const projectId = await createProject();
    const badTask = insertChildTask(projectId, { parentIssueNumber: 404 });
    const goodTask = insertChildTask(projectId, { parentIssueNumber: 200 });
    mockGetIssueTitle.mockImplementation(async (_t, _o, _r, n: number) => {
      if (n === 404) throw new Error("not found");
      return "Good parent";
    });

    await runOneSweep();
    expect(getTask(goodTask).parentIssueTitle).toBe("Good parent");
    expect(getTask(badTask).parentIssueTitle).toBeNull();
    expect(mockGetIssueTitle).toHaveBeenCalledWith("ghp_token", "test-owner", "test-repo", 404);

    mockGetIssueTitle.mockClear();
    await vi.advanceTimersByTimeAsync(1_000); // sweep 2 — 2nd attempt on 404
    await vi.advanceTimersByTimeAsync(1_000); // sweep 3 — 3rd attempt on 404 (MAX_PARENT_TITLE_ATTEMPTS)
    await vi.advanceTimersByTimeAsync(1_000); // sweep 4 — must NOT attempt a 4th time

    const attemptsOn404 = mockGetIssueTitle.mock.calls.filter((c) => c[3] === 404).length;
    expect(attemptsOn404).toBe(2); // sweeps 2 and 3 only — capped at MAX_PARENT_TITLE_ATTEMPTS total (1 + 2)
    expect(getTask(badTask).parentIssueTitle).toBeNull();
  });

  describe("refreshParentIssueMeta (#2919)", () => {
    it("stores the epic's own state and progress on every sibling with one fetch", async () => {
      const projectId = await createProject();
      mockGetIssueTitle.mockResolvedValue("Epic");
      mockGetIssueSummary.mockResolvedValue({
        title: "Epic",
        state: "open",
        subIssues: { total: 7, completed: 3 },
      });
      const a = insertChildTask(projectId, { parentIssueNumber: 30 });
      const b = insertChildTask(projectId, { parentIssueNumber: 30 });
      await runOneSweep();
      expect(mockGetIssueSummary).toHaveBeenCalledTimes(1);
      for (const id of [a, b]) {
        const row = getTask(id);
        expect(row.parentIssueState).toBe("open");
        expect(row.parentSubIssueTotal).toBe(7);
        expect(row.parentSubIssueCompleted).toBe(3);
      }
    });

    it("records a closed epic and a parent with no sub-issue summary", async () => {
      const projectId = await createProject();
      mockGetIssueTitle.mockResolvedValue("Gone");
      mockGetIssueSummary.mockResolvedValue({ title: "Gone", state: "closed", subIssues: null });
      const a = insertChildTask(projectId, { parentIssueNumber: 31 });
      await runOneSweep();
      const row = getTask(a);
      expect(row.parentIssueState).toBe("closed");
      expect(row.parentSubIssueTotal).toBeNull();
    });

    it("refreshes a parent only after the TTL, terminal children included, and writes only changes", async () => {
      const projectId = await createProject();
      mockGetIssueTitle.mockResolvedValue("Epic");
      mockGetIssueSummary.mockResolvedValue({
        title: "Epic",
        state: "open",
        subIssues: { total: 2, completed: 1 },
      });
      const open = insertChildTask(projectId, { parentIssueNumber: 32 });
      // A done child of an epic recorded as closed is still re-checked after
      // the TTL, so a reopened epic is not stranded as closed.
      const doneChild = insertChildTask(projectId, {
        parentIssueNumber: 33,
        status: "done",
        parentIssueState: "closed",
      });
      await runOneSweep();
      expect(mockGetIssueSummary).toHaveBeenCalledTimes(2);
      expect(getTask(doneChild).parentIssueState).toBe("open");
      const stamped = getTask(open).updatedAt;
      mockBroadcastTaskEvent.mockClear();
      await skipAhead(5 * 60_000);
      expect(mockGetIssueSummary).toHaveBeenCalledTimes(2);
      // Past the TTL only the parent with open work is re-fetched (same values:
      // no row rewritten, no hierarchy event); the settled one waits 6 hours.
      await skipAhead(6 * 60_000);
      expect(mockGetIssueSummary.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(mockGetIssueSummary.mock.calls.slice(2).every((c) => c[3] === 32)).toBe(true);
      expect(getTask(open).updatedAt).toEqual(stamped);
      expect(
        mockBroadcastTaskEvent.mock.calls.filter((c) => c[0].kind === "hierarchy"),
      ).toHaveLength(0);
      const before = mockGetIssueSummary.mock.calls.length;
      vi.setSystemTime(Date.now() + 7 * 60 * 60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockGetIssueSummary.mock.calls.slice(before).some((c) => c[3] === 33)).toBe(true);
      // A real change is written and announced.
      mockGetIssueSummary.mockResolvedValue({
        title: "Epic",
        state: "open",
        subIssues: { total: 2, completed: 2 },
      });
      await skipAhead(11 * 60_000);
      expect(getTask(open).parentSubIssueCompleted).toBe(2);
      expect(mockBroadcastTaskEvent.mock.calls.some((c) => c[0].kind === "hierarchy")).toBe(true);
    });

    it("fetches at most 20 parents per sweep and the rest on the next one", async () => {
      const projectId = await createProject();
      mockGetIssueTitle.mockResolvedValue("Epic");
      mockGetIssueSummary.mockResolvedValue({ title: "Epic", state: "open", subIssues: null });
      for (let n = 200; n < 221; n++) insertChildTask(projectId, { parentIssueNumber: n });
      await runOneSweep();
      const seen = new Set(mockGetIssueSummary.mock.calls.map((c) => c[3]));
      // Every parent is covered once the following sweep has run; none twice.
      expect(seen.size).toBe(mockGetIssueSummary.mock.calls.length);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(new Set(mockGetIssueSummary.mock.calls.map((c) => c[3])).size).toBe(21);
      expect(mockGetIssueSummary).toHaveBeenCalledTimes(21);
    });

    it("backs a parent that keeps failing off to the long interval", async () => {
      const projectId = await createProject();
      mockGetIssueTitle.mockResolvedValue("Epic");
      mockGetIssueSummary.mockRejectedValue(new Error("404"));
      insertChildTask(projectId, { parentIssueNumber: 90 });
      await runOneSweep();
      for (let i = 0; i < 5; i++) await skipAhead(11 * 60_000);
      // 3 attempts at the short interval, then nothing until the long one.
      expect(mockGetIssueSummary).toHaveBeenCalledTimes(3);
    });

    it("tolerates a failing fetch and leaves the columns null", async () => {
      const projectId = await createProject();
      mockGetIssueTitle.mockResolvedValue("Epic");
      mockGetIssueSummary.mockRejectedValue(new Error("boom"));
      const a = insertChildTask(projectId, { parentIssueNumber: 34 });
      await runOneSweep();
      expect(getTask(a).parentIssueState).toBeNull();
    });
  });
});
