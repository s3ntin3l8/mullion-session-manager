// #2459 — the budget deadline of a finished worker whose worktree cannot be
// read. The worker host may only be briefly unreachable (a redeploy, a
// dropped VPN, a reboot), so the budget failure is deferred for a bounded
// number of reconcile ticks instead of throwing away committed work.
//
// The harness is a copy of test/services/task-reconciler-unknown-state.test.ts's
// (a temp DB, a real app, a mocked git-status edge), not an import from it:
// this file is its own test-volume family, task-budget-salvage.

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";

// Every mock fn is hoisted: these modules transitively import each other
// during file evaluation, so a plain top-level const would be read before it
// ran ("Cannot access before initialization").
const { mockResolveHostGitStatus, mockResolveRepoRef, mockResolveGitHubToken } = vi.hoisted(() => ({
  mockResolveHostGitStatus: vi.fn(),
  mockResolveRepoRef: vi.fn(),
  mockResolveGitHubToken: vi.fn(),
}));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveHostGitStatus: mockResolveHostGitStatus,
  resolveRepoRef: mockResolveRepoRef,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
}));

// A session is a real pty in production; here it only has to exist so the
// reconciler can join a task to it. The same fake the reconciler's own test
// file uses.
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

// Creating a session for real would reach systemd-run (the scope guard in
// test/global-setup.ts blocks exactly that — issue #2003). The same fake the
// reconciler's own test file uses.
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
const { closeDb, getDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { resetUnknownVerdictWarningsForTests } =
  await import("../../src/services/commits-past-base.js");
const {
  bumpUnknownVerdict,
  evaluateBudgetSalvage,
  resetBudgetSalvageDeferralsForTests,
  UNKNOWN_VERDICT_DEFER_TICKS,
} = await import("../../src/services/task-budget-salvage.js");
const { sessions, settings, tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-budget-salvage-${process.pid}.db`);

// Low-entropy on purpose (not a real commit hash) — a realistic-looking
// 40-char hex string trips detect-secrets' hex-high-entropy heuristic.
const BASE_SHA = "0000000111122223333444455556666777788889"; // pragma: allowlist secret

/** A resolved git status — HEAD is `hash`, `ahead`/`behind` aside. */
function gitStatus(hash: string | null, isClean = true) {
  return {
    ok: true,
    value: {
      isRepo: true,
      status: { branch: "mullion/task-999", hash, ahead: 0, behind: 0, files: [], isClean },
    },
  };
}

/** The "the host could not be asked" answer — a remote worker that is down. */
function unreachable() {
  return { ok: false, reason: "unreachable", detail: "connection refused" };
}

/** The live session info the reconciler derives its status from. */
function fakeInfo(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    activity: "idle",
    errorState: "idle",
    errorDetail: null,
    errorAt: null,
    lastTurnEndedAt: null,
    outstandingBackgroundTasks: [],
    ...overrides,
    // Derived from the same override, so a fixture that ends the turn also
    // ends the work — the reconciler's #722 gate reads `workFinishedAt` (the
    // last turn end that meant the agent's work is done), not
    // `lastTurnEndedAt` (when a turn ended at all).
    workFinishedAt:
      "workFinishedAt" in overrides
        ? (overrides.workFinishedAt as number | null)
        : ((overrides.lastTurnEndedAt as number | null) ?? null),
  };
}

describe("#2459 — the budget gate defers an unreadable worktree, bounded", () => {
  const MIN = 60_000;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    // The budget salvage only fires with Task Master enabled.
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_BUDGET_MINUTES = "60";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
    delete process.env.MULLION_TASK_BUDGET_MINUTES;
  });

  beforeEach(() => {
    mockResolveHostGitStatus.mockReset();
    mockResolveRepoRef.mockReset().mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockReset().mockResolvedValue("tok");
    resetUnknownVerdictWarningsForTests();
    resetBudgetSalvageDeferralsForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // A task left in_progress would be swept by the next test's reconcile.
    try {
      getDb().delete(tasks).run();
      getDb().delete(settings).run();
    } catch {
      // No DB yet.
    }
  });

  /** A finished worker, two hours into a 60-minute budget. */
  async function overBudgetTask(app: Awaited<ReturnType<typeof buildApp>>) {
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const session = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId: project.json().id, command: "bash" },
    });
    const claimedAt = new Date(Date.now() - 120 * MIN);
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId: project.json().id,
        title: "t",
        status: "in_progress",
        sessionId: session.json().id as number,
        claimedAt,
        startedAt: claimedAt,
        budgetUsedMs: 120 * MIN + 1,
        worktreePath: "/tmp/mullion-task-worktree",
        branchName: "mullion/task-999",
        baseSha: BASE_SHA,
      })
      .returning()
      .all();
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => fakeInfo({ lastTurnEndedAt: Date.now() - MIN }),
    } as never);
    return row.id;
  }

  function getTask(app: Awaited<ReturnType<typeof buildApp>>, taskId: number) {
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    return row;
  }

  /** Runs one reconcile tick per git-status answer, returns the task after. */
  async function ticks(answers: unknown[]) {
    const app = await buildApp();
    try {
      const taskId = await overBudgetTask(app);
      const seen: Array<{ status: string; failureReason: string | null }> = [];
      for (const answer of answers) {
        mockResolveHostGitStatus.mockResolvedValue(answer);
        await reconcileTasks(app);
        const row = getTask(app, taskId);
        seen.push({ status: row.status, failureReason: row.failureReason });
      }
      return seen;
    } finally {
      await app.close();
    }
  }

  it("does not fail the task on the first unreadable tick", async () => {
    const [first] = await ticks([unreachable()]);
    expect(first).toEqual({ status: "in_progress", failureReason: null });
  });

  it("fails it after three consecutive unreadable ticks, naming the unreadable worktree", async () => {
    expect(UNKNOWN_VERDICT_DEFER_TICKS).toBe(3);
    const seen = await ticks([unreachable(), unreachable(), unreachable()]);
    expect(seen.slice(0, 2).map((s) => s.status)).toEqual(["in_progress", "in_progress"]);
    expect(seen[2]).toEqual({
      status: "failed",
      failureReason:
        "budget exceeded after 60 minutes — the worktree's commits could not be verified, so a Retry may recover work",
    });
  });

  it("resets the count when a readable 'none' verdict follows, failing with the plain reason", async () => {
    const seen = await ticks([unreachable(), gitStatus(BASE_SHA)]);
    expect(seen[0].status).toBe("in_progress");
    expect(seen[1]).toEqual({
      status: "failed",
      failureReason: "budget exceeded after 60 minutes",
    });
  });

  it("does not carry a stale count into a fresh unknown spell after a resolved verdict", async () => {
    // Two unknowns, then the worktree reads 'ahead' (salvaged to reviewing):
    // the count is cleared, so it cannot leak into a later spell.
    const seen = await ticks([unreachable(), unreachable(), gitStatus("abcdef1")]);
    expect(seen.map((s) => s.status)).toEqual(["in_progress", "in_progress", "reviewing"]);
    expect(seen[2].failureReason).toBeNull();
  });

  it("a resolved verdict that does not fail the task still ends the unknown spell", async () => {
    // In production a resolved 'none' can leave the task in_progress (the
    // rate-limit grace gate); the next unknown spell must then start at 1,
    // not carry on from the count before the resolved tick.
    const app = await buildApp();
    try {
      const task = getTask(app, await overBudgetTask(app));
      const nowMs = Date.now();
      expect(bumpUnknownVerdict(task, nowMs)).toBe(1);
      expect(bumpUnknownVerdict(task, nowMs)).toBe(2);
      mockResolveHostGitStatus.mockResolvedValue(gitStatus(BASE_SHA));
      const session = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId!)).get();
      const decision = await evaluateBudgetSalvage({
        app,
        task,
        hostId: "local",
        liveInfo: fakeInfo({ lastTurnEndedAt: nowMs - MIN }) as never,
        dbStatus: session!.status,
        taskMasterEnabled: true,
        nowMs,
      });
      expect(decision).toEqual({ salvage: false, defer: false, failureSuffix: "" });
      expect(bumpUnknownVerdict(task, nowMs)).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("still salvages 'ahead' and still fails 'none' (resolved verdicts are unchanged)", async () => {
    const [ahead] = await ticks([gitStatus("abcdef1")]);
    expect(ahead).toEqual({ status: "reviewing", failureReason: null });
    const [none] = await ticks([gitStatus(BASE_SHA)]);
    expect(none).toEqual({ status: "failed", failureReason: "budget exceeded after 60 minutes" });
  });

  it("keeps today's plain failure for an unreadable worktree with Task Master disabled", async () => {
    process.env.MULLION_TASK_MASTER_ENABLED = "false";
    try {
      const [first] = await ticks([unreachable()]);
      expect(first).toEqual({
        status: "failed",
        failureReason: "budget exceeded after 60 minutes",
      });
    } finally {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    }
  });
});

describe("#2459 — the consecutive-unknown map's cap never extends a deferral", () => {
  const MIN = 60_000;
  const claimedAt = new Date(0);
  const task = (id: number) => ({ id, claimedAt }) as never;

  beforeEach(() => resetBudgetSalvageDeferralsForTests());

  it("counts per claim, and a re-claim starts a fresh spell", () => {
    expect(bumpUnknownVerdict(task(1), 0)).toBe(1);
    expect(bumpUnknownVerdict(task(1), MIN)).toBe(2);
    expect(bumpUnknownVerdict({ id: 1, claimedAt: new Date(5) } as never, 2 * MIN)).toBe(1);
  });

  it("does not evict a live spell at the cap: a new task is not deferred instead", () => {
    for (let id = 1; id <= 500; id++) bumpUnknownVerdict(task(id), 0);
    expect(bumpUnknownVerdict(task(501), MIN)).toBe(UNKNOWN_VERDICT_DEFER_TICKS);
    // The live spells kept their counts.
    expect(bumpUnknownVerdict(task(1), MIN)).toBe(2);
  });

  it("evicts stale spells at the cap to make room", () => {
    for (let id = 1; id <= 500; id++) bumpUnknownVerdict(task(id), 0);
    expect(bumpUnknownVerdict(task(501), 31 * MIN)).toBe(1);
  });
});
