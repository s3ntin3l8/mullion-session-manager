// A rebase worker its provider rate-limited must not spend a rebase attempt:
// the attempt is refunded and the next one waits for the quota's reset
// (holdRateLimitedRebase, src/services/task-auto-rebase.ts). The incident shape:
// a Codex worker stopped at "try again at 7:56 PM." whose in-memory error state
// was later cleared, so it read as `working` and was never judged at all.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockResume,
  mockHermesUsable,
  mockDispatchTaskReview,
} = vi.hoisted(() => ({
  mockResolveRepoRef: vi.fn(),
  mockResolveGitHubToken: vi.fn(),
  mockGetPullRequestByNumber: vi.fn(),
  mockResume: vi.fn(),
  mockHermesUsable: vi.fn().mockReturnValue(false),
  mockDispatchTaskReview: vi.fn(),
}));

// Hermes is the network edge only; the dispatch sweep itself runs for real.
vi.mock("../../src/services/hermes-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hermesTaskReviewerUsable: mockHermesUsable,
}));
vi.mock("../../src/services/hermes-task-review.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  dispatchTaskReview: mockDispatchTaskReview,
}));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkHostTaskWorktree: (await import("../helpers/unchecked-worktree.js")).checkHostTaskWorktree,
  resolveRepoRef: mockResolveRepoRef,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
  fetchPullRequestReviewThreads: vi.fn().mockResolvedValue({ threads: [], truncated: false }),
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchRunsForHeadChecked: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
}));
vi.mock("../../src/services/git-worktree.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resumeTaskWorktree: mockResume,
}));
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));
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
const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks, resetMergeBackoff } = await import("../../src/services/task-reconciler.js");
const { RATE_LIMIT_UNKNOWN_RESET_BACKOFF_MS, MAX_REBASE_ATTEMPTS } =
  await import("../../src/services/task-auto-rebase.js");
const { readRateLimitReset } = await import("../../src/services/rate-limit-reset.js");
const { MinimaxPlanResetReader, setMinimaxPlanResetReader } =
  await import("../../src/services/minimax-plan-reset.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const { isTaskBusy } = await import("../../src/services/task-slow-work.js");
const { tasks, sessions, sessionEvents } = await import("../../src/db/schema.js");
const { holdHost, releaseHost, resetHostHoldsForTests } =
  await import("../../src/services/host-holds.js");
const { MAX_RAPID_REBASE_ABORTS } = await import("../../src/services/worker-rapid-exit.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-auto-rebase-rate-limit-${process.pid}.db`);

function fakeInfo(overrides: Record<string, unknown> = {}) {
  return {
    activity: "idle",
    attention: false,
    attentionKind: null,
    permissionState: "idle",
    planState: "idle",
    gateState: "idle",
    gatePrompt: null,
    promoteState: "idle",
    promoteSummary: null,
    elicitationState: "idle",
    elicitationServer: null,
    questionState: "idle",
    questionHeader: null,
    errorState: "idle",
    errorDetail: null,
    errorAt: null,
    endedReason: null,
    exitCode: null,
    compactState: "idle",
    subagentCount: 0,
    lastTurnEndedAt: null,
    workFinishedAt: null,
    outstandingBackgroundTasks: [],
    ...overrides,
  };
}

/** Codex's time-only wording, for a local wall-clock time `msAhead` from now. */
function codexTimeOnly(msAhead: number): { message: string; reset: Date } {
  const reset = new Date(Date.now() + msAhead);
  reset.setSeconds(0, 0);
  const h = reset.getHours();
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  const mm = String(reset.getMinutes()).padStart(2, "0");
  return {
    message: `You've hit your usage limit. Upgrade to Pro or try again at ${hour12}:${mm} ${h < 12 ? "AM" : "PM"}.`,
    reset,
  };
}

describe("a rebase worker its provider rate-limited", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  const apps: Array<{ close: () => Promise<unknown> }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    resetHostHoldsForTests();
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });

  async function rebaseTask(
    name: string,
    opts: {
      attempts?: number;
      aborted?: number;
      info?: Record<string, unknown>;
      reviewing?: boolean;
    } = {},
  ) {
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockResume.mockResolvedValue({
      path: "/tmp/.mullion-worktrees/mullion-task-x",
      branch: "mullion/task-x",
    });
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/o/r/pull/9",
      nodeId: "PR_node9",
      draft: false,
      headSha: "sha-head",
      headRef: "mullion/task-x",
      baseRef: "main",
      title: "feat: do the thing",
      state: "open",
      merged: false,
      mergeable: false,
      mergeableState: "dirty",
    });
    const app = await buildApp();
    apps.push(app);
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name, cwd: "/tmp" },
    });
    const projectId = created.json().id as number;
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { autoApprove: true },
    });
    const [session] = app.db
      .insert(sessions)
      .values({ projectId, command: "codex", cwd: "/tmp", status: "active" })
      .returning()
      .all();
    // Spawned 5 minutes ago: inside REBASE_ATTEMPT_STALE_MS, so without the
    // hold the attempt would read as still in progress.
    const spawnedAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 5 * 60_000);
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "conflicted",
        status: opts.reviewing ? "reviewing" : "done",
        claimedAt: new Date(),
        completedAt: new Date(),
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        mergeRequestedAt: opts.reviewing ? null : new Date(),
        branchName: "mullion/task-x",
        agentCommand: "codex",
        sessionId: session.id,
        rebaseAttempts: opts.attempts ?? MAX_REBASE_ATTEMPTS,
        rebaseAbortedAttempts: opts.aborted ?? 0,
        rebaseStartedAt: spawnedAt,
        rebaseSpawnHeadSha: "sha-head",
      })
      .returning()
      .all();
    // What the incident's worker read as once its error state was cleared:
    // mid-turn (`generating`), no turn end, no error.
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => fakeInfo({ activity: "working", ...opts.info }),
    } as never);
    const terminate = vi.spyOn(app.pty, "terminate");
    const stopFailure = (error: string, ts: number) =>
      app.db
        .insert(sessionEvents)
        .values({
          sessionId: session.id,
          seq: 1,
          kind: "stop_failure",
          ts,
          payload: JSON.stringify({ error, errorDetails: null }),
        })
        .run();
    return { app, task, session, spawnedAt, terminate, stopFailure };
  }

  const getTask = (app: Awaited<ReturnType<typeof buildApp>>, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  it("refunds the last attempt, holds until the stated reset and says so", async () => {
    const { app, task, session, spawnedAt, terminate, stopFailure } = await rebaseTask("p-rl-hold");
    const { message, reset } = codexTimeOnly(90 * 60_000);
    stopFailure(message, spawnedAt.getTime() + 20_000);
    const create = vi.spyOn(lifecycle, "createSessionRecord");

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS - 1);
    expect(row.rebaseAbortedAttempts).toBe(1);
    expect(row.rebaseStartedAt).toBeNull();
    // Kept: the worker may have finished a rebase it never pushed (#4260).
    expect(row.rebaseSpawnHeadSha).toBe("sha-head");
    // The end of the stated minute (Codex truncates to minutes).
    expect(row.rapidExitRetryAfter?.getTime()).toBe(reset.getTime() + 60_000);
    expect(row.rateLimitMessage).toBe(message);
    expect(row.mergeError).toContain("hit its provider's rate limit, retrying after");
    expect(row.mergeError).not.toContain("gave up");
    expect(row.needsHumanReason).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledWith(String(session.id));
    expect(app.db.select().from(sessions).where(eq(sessions.id, session.id)).get()!.status).toBe(
      "killed",
    );
  });

  // A reviewing task with no review yet is skipped by the reviewer passes while
  // its rebase is inside the window; the in-flight judge must still hold it.
  it("holds a reviewing task's rate-limited rebase inside the attempt window", async () => {
    const { app, task, session, spawnedAt, terminate, stopFailure } = await rebaseTask(
      "p-rl-reviewing",
      { reviewing: true },
    );
    const { message, reset } = codexTimeOnly(90 * 60_000);
    stopFailure(message, spawnedAt.getTime() + 20_000);

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.status).toBe("reviewing");
    expect(row.rebaseStartedAt).toBeNull();
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS - 1);
    expect(row.rapidExitRetryAfter?.getTime()).toBe(reset.getTime() + 60_000);
    expect(row.rateLimitMessage).toBe(message);
    expect(row.reviewSessionId).toBeNull();
    expect(terminate).toHaveBeenCalledWith(String(session.id));
  });

  // Issue #4351 — the stop would be refused on a held host, so nothing changes
  // until the release.
  it("leaves a rate-limited rebase on a held host for the next pass", async () => {
    const { app, task, session, spawnedAt, terminate, stopFailure } = await rebaseTask(
      "p-rl-held",
      { reviewing: true },
    );
    stopFailure(codexTimeOnly(90 * 60_000).message, spawnedAt.getTime() + 20_000);
    holdHost("local", "local");

    await reconcileTasks(app);

    expect(getTask(app, task.id).rebaseStartedAt).toEqual(spawnedAt);
    expect(getTask(app, task.id).rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(terminate).not.toHaveBeenCalled();

    releaseHost("local");
    await reconcileTasks(app);

    expect(getTask(app, task.id).rebaseStartedAt).toBeNull();
    expect(terminate).toHaveBeenCalledWith(String(session.id));
  });

  // Issue #4335 — the in-flight hold stops the worker: a kill its host is slow
  // to answer must not hold the rest of the reconcile pass.
  it("finishes the pass while the held worker's kill is still unanswered", async () => {
    const { app, task, session, spawnedAt, terminate, stopFailure } = await rebaseTask(
      "p-rl-slow-kill",
      { reviewing: true },
    );
    stopFailure(codexTimeOnly(90 * 60_000).message, spawnedAt.getTime() + 20_000);
    let answer!: () => void;
    terminate.mockReturnValue(new Promise<void>((resolve) => (answer = resolve)));
    const status = () =>
      app.db.select().from(sessions).where(eq(sessions.id, session.id)).get()!.status;

    await reconcileTasks(app);

    expect(terminate).toHaveBeenCalledWith(String(session.id));
    expect(isTaskBusy(task.id)).toBe(true);
    expect(status()).toBe("active");

    answer();
    await vi.waitFor(() => expect(isTaskBusy(task.id)).toBe(false));
    expect(status()).toBe("killed");
  });

  it("respawns once the reset has passed, clearing the rate-limit marker", async () => {
    const { app, task, spawnedAt, stopFailure } = await rebaseTask("p-rl-respawn");
    stopFailure(codexTimeOnly(90 * 60_000).message, spawnedAt.getTime() + 20_000);
    await reconcileTasks(app);
    expect(getTask(app, task.id).rapidExitRetryAfter).not.toBeNull();

    app.db
      .update(tasks)
      .set({ rapidExitRetryAfter: new Date(Date.now() - 1000) })
      .where(eq(tasks.id, task.id))
      .run();
    resetMergeBackoff(task.id);
    const [respawned] = app.db
      .insert(sessions)
      .values({ projectId: task.projectId, command: "codex", cwd: "/tmp", status: "active" })
      .returning()
      .all();
    const create = vi.spyOn(lifecycle, "createSessionRecord").mockResolvedValue({
      ok: true,
      row: { id: respawned.id },
      initialPromptApplied: true,
    } as never);
    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(create).toHaveBeenCalledTimes(1);
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(row.rapidExitRetryAfter).toBeNull();
    expect(row.rateLimitMessage).toBeNull();
    expect(row.mergeError).toContain("an auto-rebase attempt is in progress");
  });

  it("ignores a rate limit raised before this attempt began", async () => {
    const { app, task, spawnedAt, terminate, stopFailure } = await rebaseTask("p-rl-stale");
    stopFailure(codexTimeOnly(90 * 60_000).message, spawnedAt.getTime() - 60_000);

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(row.rebaseStartedAt).not.toBeNull();
    expect(row.rapidExitRetryAfter).toBeNull();
    expect(row.mergeError).toContain("an auto-rebase attempt is in progress");
    expect(terminate).not.toHaveBeenCalled();
  });

  it("waits a fixed backoff on a live rate limit that states no reset, as a counted abort", async () => {
    const t0 = Math.floor(Date.now() / 1000) * 1000;
    const { app, task, terminate } = await rebaseTask("p-rl-unknown", {
      info: { errorState: "api_error", errorDetail: "rate_limit", errorAt: t0 - 1000 },
    });
    vi.spyOn(Date, "now").mockReturnValue(t0);

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS - 1);
    expect(row.rebaseAbortedAttempts).toBe(1);
    expect(row.rapidExitRetryAfter?.getTime()).toBe(t0 + RATE_LIMIT_UNKNOWN_RESET_BACKOFF_MS);
    expect(row.mergeError).toContain("rate limit");
    expect(terminate).toHaveBeenCalled();
  });

  it("anchors a time-only reset to when the provider said it, not when it is read", async () => {
    const { app, session, stopFailure } = await rebaseTask("p-rl-anchor");
    // Said 2 hours ago, reset 1 hour after that: already past. Anchored to
    // the read instead, "try again at <then>" would roll a day forward.
    const said = Date.now() - 2 * 3_600_000;
    const passed = new Date(said + 3_600_000);
    const h = passed.getHours();
    const hh = h % 12 === 0 ? 12 : h % 12;
    const mm = String(passed.getMinutes()).padStart(2, "0");
    stopFailure(`try again at ${hh}:${mm} ${h < 12 ? "AM" : "PM"}.`, said);

    expect(readRateLimitReset(app, session.id).reset).toBeNull();
  });
  it("stops holding once the shared abort budget is spent, naming the rate limit", async () => {
    const { app, task, spawnedAt, terminate, stopFailure } = await rebaseTask("p-rl-bound", {
      aborted: MAX_RAPID_REBASE_ABORTS - 1,
    });
    const { message } = codexTimeOnly(90 * 60_000);
    stopFailure(message, spawnedAt.getTime() + 20_000);
    const create = vi.spyOn(lifecycle, "createSessionRecord");

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(row.rapidExitRetryAfter).toBeNull();
    expect(row.needsHumanReason).toBe("rebase-exhausted");
    expect(row.mergeError).toContain("provider is rate-limited");
    expect(row.mergeError).toContain(message);
    expect(create).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalled();
  });

  it("does not wait for a reset beyond the park limit", async () => {
    const { app, task, spawnedAt, stopFailure } = await rebaseTask("p-rl-beyond-cap");
    // agy's wording, 102h out: past the default 24h rateLimitMaxParkHours.
    stopFailure("Quota exhausted. Resets in 102h16m12s.", spawnedAt.getTime() + 20_000);

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.rapidExitRetryAfter).toBeNull();
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(row.mergeError).toContain("provider is rate-limited");
  });

  describe("a MiniMax Token Plan quota (#3726)", () => {
    const MCODE_QUOTA = "Usage limit reached. (mcode error code 42212)";

    /** An mcode rebase worker whose plan endpoint answers `planReset`. */
    async function minimaxRebase(name: string, planReset: Date) {
      const ctx = await rebaseTask(name);
      ctx.app.db
        .update(sessions)
        .set({ command: "mcode", model: "minimax/MiniMax-M3.1-Flash" })
        .where(eq(sessions.id, ctx.session.id))
        .run();
      const reader = new MinimaxPlanResetReader({ readCredential: () => null });
      const read = vi.spyOn(reader, "read").mockResolvedValue(planReset);
      setMinimaxPlanResetReader(ctx.app, reader);
      return { ...ctx, read };
    }

    it("holds until the plan's exhausted window ends", async () => {
      const planReset = new Date(Math.floor(Date.now() / 1000) * 1000 + 90 * 60_000);
      const { app, task, spawnedAt, stopFailure, read } = await minimaxRebase(
        "p-rl-minimax",
        planReset,
      );
      stopFailure(MCODE_QUOTA, spawnedAt.getTime() + 20_000);

      await reconcileTasks(app);

      const row = getTask(app, task.id);
      expect(read).toHaveBeenCalled();
      expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS - 1);
      expect(row.rapidExitRetryAfter?.getTime()).toBe(planReset.getTime());
      expect(row.rateLimitMessage).toBe(MCODE_QUOTA);
      expect(row.mergeError).toContain("hit its provider's rate limit, retrying after");
    });

    it("does not wait for a weekly reset beyond the park limit", async () => {
      const { app, task, spawnedAt, stopFailure } = await minimaxRebase(
        "p-rl-minimax-weekly",
        new Date(Date.now() + 3 * 24 * 3600_000),
      );
      stopFailure(MCODE_QUOTA, spawnedAt.getTime() + 20_000);

      await reconcileTasks(app);

      const row = getTask(app, task.id);
      expect(row.rapidExitRetryAfter).toBeNull();
      expect(row.mergeError).toContain("provider is rate-limited");
    });

    it("does not ask MiniMax about a quota from before this attempt", async () => {
      const { app, spawnedAt, stopFailure, read } = await minimaxRebase(
        "p-rl-minimax-stale",
        new Date(Date.now() + 3600_000),
      );
      stopFailure(MCODE_QUOTA, spawnedAt.getTime() - 10 * 60_000);

      await reconcileTasks(app);

      expect(read).not.toHaveBeenCalled();
    });
  });

  it("does not hold a worker that already moved the PR head", async () => {
    const { app, task, spawnedAt, terminate, stopFailure } = await rebaseTask("p-rl-pushed");
    stopFailure(codexTimeOnly(90 * 60_000).message, spawnedAt.getTime() + 20_000);
    mockGetPullRequestByNumber.mockResolvedValue({
      ...(await mockGetPullRequestByNumber()),
      headSha: "sha-pushed",
    });

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.rateLimitMessage).toBeNull();
    expect(row.rebaseAbortedAttempts).toBe(0);
    expect(terminate).not.toHaveBeenCalled();
  });
  it("refunds at once when the stated reset passed before the first tick", async () => {
    const { app, task, spawnedAt, terminate, stopFailure } = await rebaseTask("p-rl-expired");
    // The attempt spawned 5 min ago; the provider said "Resets in 1m" 4 min ago.
    stopFailure("Quota exhausted. Resets in 1m.", spawnedAt.getTime() + 60_000);
    const [respawned] = app.db
      .insert(sessions)
      .values({ projectId: task.projectId, command: "codex", cwd: "/tmp", status: "active" })
      .returning()
      .all();
    const create = vi.spyOn(lifecycle, "createSessionRecord").mockResolvedValue({
      ok: true,
      row: { id: respawned.id },
      initialPromptApplied: true,
    } as never);

    await reconcileTasks(app);

    // Refunded (1 -> 0 counted attempts past the budget), then the same tick
    // spawned the retry: back to the budget, with the abort recorded.
    const row = getTask(app, task.id);
    expect(terminate).toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(row.sessionId).toBe(respawned.id);
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(row.rebaseAbortedAttempts).toBe(1);
    expect(row.rapidExitRetryAfter).toBeNull();
    expect(row.rateLimitMessage).toBeNull();
    expect(row.mergeError).toContain("an auto-rebase attempt is in progress");
  });
  it("gives up without blaming a rate limit when the reset passed and the abort budget is spent", async () => {
    const { app, task, spawnedAt, stopFailure } = await rebaseTask("p-rl-expired-spent", {
      aborted: MAX_RAPID_REBASE_ABORTS - 1,
    });
    stopFailure("Quota exhausted. Resets in 1m.", spawnedAt.getTime() + 60_000);

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(row.rateLimitMessage).toBeNull();
    expect(row.mergeError).toContain("auto-rebase gave up after");
    expect(row.mergeError).not.toContain("rate-limited");
  });
});
