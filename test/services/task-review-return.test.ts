// #4327 — a changes-requested review whose worker restart failed is kept and
// sent again. Everything goes through reconcileTasks, from the findings file on.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { seedHostResponse } from "../helpers/hosts.js";

const mockCreateSessionRecord = vi.fn();
const mockTerminate = vi.fn();
const mockLiveStatus = vi.fn();
const mockIssueContext = vi.fn();
const mockPullRequest = vi.fn();
const mockPromote = vi.fn();

vi.mock("../../src/services/session-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, createSessionRecord: mockCreateSessionRecord };
});
vi.mock("../../src/services/session-backend.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const real = actual.resolveBackend as (...args: unknown[]) => object;
  // The real backend, with the two members these tests drive.
  const resolveBackend = (...args: unknown[]) =>
    new Proxy(real(...args), {
      get(target, prop) {
        if (prop === "terminate") return mockTerminate;
        if (prop === "liveStatus") return mockLiveStatus;
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return { ...actual, resolveBackend };
});
// Approve opens the pull request first; there is no real worktree to push.
vi.mock("../../src/services/task-promote.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  promoteTaskToPR: mockPromote,
}));
vi.mock("../../src/services/task-issue-context.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveTaskIssueContextSafe: mockIssueContext,
}));
// A readable pull request, so the retry pass can see that it has ended.
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRepoRef: async () => ({ owner: "o", repo: "r" }),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: async () => "token",
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockPullRequest,
}));
vi.mock("../../src/services/session-browsers.js", () => ({
  closeSessionBrowserBindings: vi.fn(),
}));

process.env.MULLION_TASK_MASTER_ENABLED = "true";
const { buildApp } = await import("../../src/app.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { taskReviewFindingsPath } = await import("../../src/services/task-prompt.js");
const { HostUnreachableError } = await import("../../src/services/remote-host-errors.js");
const { PendingReviewReturn } = await import("../../src/db/pending-review-return.js");
const { reviewReturnDelayMs } = await import("../../src/services/task-review-return-record.js");
const { holdHost, releaseHost } = await import("../../src/services/host-holds.js");

type App = Awaited<ReturnType<typeof buildApp>>;

const FINDINGS = JSON.stringify({
  verdict: "changes-requested",
  summary: "Fix the flaky retry.",
  findings: [{ path: "a.ts", line: 3, severity: "warning", body: "UNIQUE-FINDING-TEXT" }],
});
const unreachable = () => new HostUnreachableError("h", new Error("Host connection lost"));
const MINUTE = 60_000;

describe("reconcileTasks — a review return whose restart failed (#4327)", () => {
  let app: App;
  let projectId: number;

  beforeAll(async () => {
    app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "review-return", cwd: "/tmp" },
    });
    projectId = res.json().id;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Earlier tests' tasks must not take part in this one's ticks.
    app.db.delete(tasks).run();
    mockTerminate.mockResolvedValue(undefined);
    mockLiveStatus.mockResolvedValue({});
    mockIssueContext.mockResolvedValue(undefined);
    mockPullRequest.mockResolvedValue({ state: "open", merged: false, mergedAt: null });
    spawnSucceeds();
    mockPromote.mockResolvedValue({
      ok: true,
      prUrl: "https://github.com/o/r/pull/9",
      prNumber: 9,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => vi.useRealTimers());

  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const row = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const newSession = (hostId: string | null = null) =>
    app.db
      .insert(sessions)
      .values({ projectId, command: "claude", cwd: "/tmp", status: "active", hostId })
      .returning()
      .get();

  function spawnSucceeds() {
    mockCreateSessionRecord.mockImplementation(async () => ({
      ok: true,
      row: newSession(),
      initialPromptApplied: true,
    }));
  }
  const spawnRefused = () =>
    mockCreateSessionRecord.mockResolvedValue({ ok: false, reason: "spawn-failed" });

  /** A reviewing task whose review has just finished, asking for changes. */
  function reviewFinished() {
    const worker = newSession();
    const review = newSession();
    const task = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "fix: t",
        status: "reviewing",
        sessionId: worker.id,
        reviewSessionId: review.id,
        worktreePath: "/tmp/wt",
        agentCommand: "claude",
        claimedAt: new Date(),
      })
      .returning()
      .get();
    fs.writeFileSync(
      taskReviewFindingsPath(path.dirname(app.pty.hookSocketPath), task.id, 0),
      FINDINGS,
    );
    mockLiveStatus.mockResolvedValue({
      [String(review.id)]: {
        activity: "idle",
        attention: false,
        lastTurnEndedAt: Date.now(),
        workFinishedAt: Date.now(),
        outstandingBackgroundTasks: [],
        subagentCount: 0,
      },
    });
    return { task, worker, review };
  }

  /** The first attempt, failing on the worker's terminate. */
  async function failedReturn() {
    mockTerminate.mockRejectedValue(unreachable());
    const seeded = reviewFinished();
    await reconcileTasks(app);
    expect(row(seeded.task.id)).toMatchObject({ status: "reviewing", autoReturnRounds: 0 });
    expect(row(seeded.task.id).pendingReviewReturn).not.toBeNull();
    return seeded;
  }

  const seedSent = () => mockCreateSessionRecord.mock.calls.at(-1)?.[1].initialPrompt as string;

  it("sends the same findings once the host answers, spending exactly one round", async () => {
    const { task } = await failedReturn();
    expect(mockCreateSessionRecord).not.toHaveBeenCalled();

    mockTerminate.mockResolvedValue(undefined);
    later(MINUTE);
    await reconcileTasks(app);

    expect(seedSent()).toContain("UNIQUE-FINDING-TEXT");
    expect(row(task.id)).toMatchObject({
      status: "in_progress",
      autoReturnRounds: 1,
      pendingReviewReturn: null,
    });
  });

  it("waits for a host that is being updated, without using an attempt (#4351)", async () => {
    const { task } = await failedReturn();
    const before = row(task.id).pendingReviewReturn;
    const calls = mockTerminate.mock.calls.length;
    mockTerminate.mockResolvedValue(undefined);
    holdHost("local", "box");
    try {
      later(MINUTE);
      await reconcileTasks(app);
      expect(mockTerminate).toHaveBeenCalledTimes(calls);
      expect(row(task.id).pendingReviewReturn).toEqual(before);
    } finally {
      releaseHost("local");
    }

    await reconcileTasks(app);
    expect(row(task.id)).toMatchObject({ status: "in_progress", pendingReviewReturn: null });
  });

  it("does the same when the spawn fails instead of the terminate", async () => {
    spawnRefused();
    const { task } = reviewFinished();
    await reconcileTasks(app);
    expect(row(task.id)).toMatchObject({ status: "reviewing", autoReturnRounds: 0 });
    expect(row(task.id).pendingReviewReturn?.reachableFailures).toBe(1);

    spawnSucceeds();
    later(MINUTE);
    await reconcileTasks(app);
    expect(seedSent()).toContain("UNIQUE-FINDING-TEXT");
    expect(row(task.id)).toMatchObject({ status: "in_progress", autoReturnRounds: 1 });
  });

  it("waits until an attempt is due, up to 15 minutes apart", async () => {
    const { task } = await failedReturn();
    for (const minutes of [1, 2, 4, 8, 15, 15]) {
      const calls = mockTerminate.mock.calls.length;
      later(minutes * MINUTE - 1000);
      await reconcileTasks(app);
      expect(mockTerminate).toHaveBeenCalledTimes(calls);
      later(1000);
      await reconcileTasks(app);
      expect(mockTerminate).toHaveBeenCalledTimes(calls + 1);
    }
    // Unreachable without limit, and never a round.
    expect(row(task.id)).toMatchObject({ needsHumanReason: null, autoReturnRounds: 0 });
    expect(row(task.id).pendingReviewReturn?.stopped).toBe(false);
    expect(reviewReturnDelayMs(40)).toBe(15 * MINUTE);
  });

  it("tries at once when a host that was seen down comes back", async () => {
    const host = await seedHostResponse(app, {
      name: "Mac",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = host.json().id as string;
    const tracker = app.hostHeartbeatTracker!;
    tracker.recordSuccess(hostId);
    const { task } = await failedReturn();
    // Findings files are read from the host, so ingest locally and then move the record.
    const record = row(task.id).pendingReviewReturn!;
    app.db
      .update(tasks)
      .set({
        pendingReviewReturn: new PendingReviewReturn({ ...record, hostId }),
      })
      .where(eq(tasks.id, task.id))
      .run();
    tracker.recordFailure(hostId);
    await reconcileTasks(app);
    expect(mockTerminate).toHaveBeenCalledTimes(1);
    const shown = (await app.inject({ url: `/api/tasks/${task.id}` })).json();
    expect(shown.pendingReviewReturn).toMatchObject({ hostId: hostId, hostUnreachable: true });

    tracker.recordSuccess(hostId);
    mockTerminate.mockResolvedValue(undefined);
    await reconcileTasks(app);
    expect(row(task.id).status).toBe("in_progress");
  });

  it("delivers after a restart, from a new app on the same database", async () => {
    const { task } = await failedReturn();
    await app.close();
    closeDb();
    app = await buildApp();
    mockTerminate.mockResolvedValue(undefined);
    later(MINUTE);
    await reconcileTasks(app);
    expect(seedSent()).toContain("UNIQUE-FINDING-TEXT");
    expect(row(task.id)).toMatchObject({ status: "in_progress", autoReturnRounds: 1 });
  });

  it("stops after five failures with a reachable host", async () => {
    spawnRefused();
    const { task } = reviewFinished();
    for (let attempt = 1; attempt <= 7; attempt++) {
      await reconcileTasks(app);
      later(15 * MINUTE);
    }
    expect(mockCreateSessionRecord).toHaveBeenCalledTimes(5);
    expect(row(task.id)).toMatchObject({
      status: "reviewing",
      needsHumanReason: "review-return-failed",
      autoReturnRounds: 0,
    });
    const shown = (await app.inject({ url: `/api/tasks/${task.id}` })).json();
    expect(shown.pendingReviewReturn).toBeNull();
  });

  it.each(["approve", "reject", "give-up", "re-review"])(
    "drops the findings on %s and never sends them",
    async (action) => {
      const { task } = await failedReturn();
      mockTerminate.mockResolvedValue(undefined);
      const res = await app.inject({
        method: "POST",
        url: `/api/tasks/${task.id}/${action}`,
        payload: action === "reject" ? { feedback: "Do it differently." } : {},
      });
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(res.body).not.toContain("seedPrompt");
      // Dropped by the action's own write, not by a later tick.
      expect(row(task.id).pendingReviewReturn).toBeNull();
      mockCreateSessionRecord.mockClear();

      later(15 * MINUTE);
      await reconcileTasks(app);

      expect(row(task.id).pendingReviewReturn).toBeNull();
      for (const call of mockCreateSessionRecord.mock.calls) {
        expect(call[1].initialPrompt ?? "").not.toContain("Fix the flaky retry.");
      }
    },
  );

  it.each([
    ["approve", mockPromote, "done"],
    ["reject", mockIssueContext, "in_progress"],
  ])("lets %s win over a retry that falls due while it runs", async (action, slow, status) => {
    const { task } = await failedReturn();
    mockTerminate.mockResolvedValue(undefined);
    later(MINUTE);
    const answer = slow === mockPromote ? await mockPromote() : undefined;
    slow.mockImplementationOnce(async () => {
      await reconcileTasks(app);
      expect(row(task.id)).toMatchObject({ status: "reviewing", autoReturnRounds: 0 });
      return answer;
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/${action}`,
      payload: action === "reject" ? { feedback: "Do it differently." } : {},
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(row(task.id)).toMatchObject({
      status,
      autoReturnRounds: 0,
      pendingReviewReturn: null,
    });
  });

  it("keeps and still sends the findings when an approve fails", async () => {
    const { task } = await failedReturn();
    mockPromote.mockResolvedValueOnce({ ok: false, reason: "push-failed" });
    const res = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/approve` });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    mockTerminate.mockResolvedValue(undefined);
    later(MINUTE);
    await reconcileTasks(app);
    expect(seedSent()).toContain("UNIQUE-FINDING-TEXT");
  });

  it("does not re-read a closed pull request on every tick of its grace window", async () => {
    const { task } = await failedReturn();
    app.db.update(tasks).set({ prNumber: 9 }).where(eq(tasks.id, task.id)).run();
    mockPullRequest.mockResolvedValue({ state: "closed", merged: false, mergedAt: null });
    later(MINUTE);
    await reconcileTasks(app);
    const reads = mockPullRequest.mock.calls.length;
    later(MINUTE / 6);
    await reconcileTasks(app);
    expect(mockPullRequest).toHaveBeenCalledTimes(reads);
    expect(row(task.id).pendingReviewReturn).not.toBeNull();
  });

  it("drops the findings, and the needs-human flag, when a newer review is armed", async () => {
    const { task } = await failedReturn();
    app.db
      .update(tasks)
      .set({ reviewSessionId: newSession().id, needsHumanReason: "review-return-failed" })
      .where(eq(tasks.id, task.id))
      .run();
    mockTerminate.mockClear().mockResolvedValue(undefined);
    later(MINUTE);
    await reconcileTasks(app);
    expect(row(task.id)).toMatchObject({ pendingReviewReturn: null, needsHumanReason: null });
    expect(mockCreateSessionRecord).not.toHaveBeenCalled();
  });

  it.each(["mergedAt", "archivedAt"] as const)(
    "starts no worker once %s is recorded, though the task still reads reviewing",
    async (column) => {
      const { task } = await failedReturn();
      app.db
        .update(tasks)
        .set({ [column]: new Date() })
        .where(eq(tasks.id, task.id))
        .run();
      mockTerminate.mockResolvedValue(undefined);
      later(MINUTE);
      await reconcileTasks(app);
      expect(row(task.id)).toMatchObject({ autoReturnRounds: 0, pendingReviewReturn: null });
      expect(mockCreateSessionRecord).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["merged", { state: "closed", merged: true, mergedAt: null }, "done"],
    ["closed", { state: "closed", merged: false, mergedAt: null }, "reviewing"],
  ])("starts no worker on a %s pull request nothing has recorded yet", async (_, pr, status) => {
    const { task } = await failedReturn();
    app.db.update(tasks).set({ prNumber: 9 }).where(eq(tasks.id, task.id)).run();
    mockPullRequest.mockResolvedValue(pr);
    mockTerminate.mockResolvedValue(undefined);
    later(MINUTE);
    await reconcileTasks(app);
    expect(row(task.id)).toMatchObject({ status, autoReturnRounds: 0 });
    expect(mockCreateSessionRecord).not.toHaveBeenCalled();
  });

  it("lets a Re-review armed during the first attempt win", async () => {
    const { task } = reviewFinished();
    mockIssueContext.mockImplementationOnce(async () => {
      const res = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/re-review` });
      expect(res.statusCode, res.body).toBeLessThan(300);
      return undefined;
    });
    await reconcileTasks(app);
    expect(mockIssueContext).toHaveBeenCalled();
    expect(row(task.id)).toMatchObject({
      status: "reviewing",
      autoReturnRounds: 0,
      pendingReviewReturn: null,
    });
    for (const call of mockCreateSessionRecord.mock.calls) {
      expect(call[1].initialPrompt ?? "").not.toContain("UNIQUE-FINDING-TEXT");
    }
  });

  it("parks on the round cap reached meanwhile", async () => {
    const { task } = await failedReturn();
    app.db.update(tasks).set({ autoReturnRounds: 99 }).where(eq(tasks.id, task.id)).run();
    later(MINUTE);
    await reconcileTasks(app);
    expect(row(task.id)).toMatchObject({ needsHumanReason: "cap", pendingReviewReturn: null });
    expect(row(task.id).autoReturnCapAnnouncedAt).not.toBeNull();
    expect(mockCreateSessionRecord).not.toHaveBeenCalled();
  });

  it("starts one worker when two ticks overlap", async () => {
    const { task } = await failedReturn();
    mockTerminate.mockClear().mockResolvedValue(undefined);
    later(MINUTE);
    await Promise.all([reconcileTasks(app), reconcileTasks(app)]);
    expect(mockCreateSessionRecord).toHaveBeenCalledTimes(1);
    expect(row(task.id)).toMatchObject({ status: "in_progress", autoReturnRounds: 1 });
  });

  it("keeps the seed prompt out of the task payloads", async () => {
    const { task } = await failedReturn();
    for (const url of [`/api/tasks/${task.id}`, "/api/tasks"]) {
      const res = await app.inject({ url });
      expect(res.body).not.toContain("seedPrompt");
      expect(res.body).not.toContain("End your turn and stay running");
    }
    const shown = (await app.inject({ url: `/api/tasks/${task.id}` })).json();
    expect(shown.pendingReviewReturn).toMatchObject({ hostId: "local", hostUnreachable: false });
    expect(shown.waitKind).toBe("other");
    // A raw row, as the routes that answer with one serialise it.
    expect(JSON.stringify(row(task.id))).not.toContain("seedPrompt");
  });
});
