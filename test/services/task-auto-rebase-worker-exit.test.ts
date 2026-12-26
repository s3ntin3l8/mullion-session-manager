// How task-auto-rebase.ts judges and retries an auto-rebase worker for a done
// task whose PR conflicts: the rapid-exit refund and backoff, the outrun
// refund (settleRapidRebaseExit), an unknown spawn outcome (#2637) and the
// stale worktree clear (#2732, attemptAutoRebase). A reconciler tick only
// dispatches these (attemptMerge reads the PR and hands a conflicting or
// settled one over); the reconciler-side holds stay in
// task-reconciler-rapid-exit.test.ts.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  closeOpenApps,
  fakeInfo,
  mockChildProcessFactory,
  mockNodePtyFactory,
  mockPr as prFixture,
  mockSessionInfo,
  setTask,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";
import { rebaseFixture, type RebaseOpts } from "../helpers/task-rebase-fixture.js";

const { mockResolveRepoRef, mockResolveGitHubToken, mockGetPullRequestByNumber, mockResume } =
  vi.hoisted(() => ({
    mockResolveRepoRef: vi.fn(),
    mockResolveGitHubToken: vi.fn(),
    mockGetPullRequestByNumber: vi.fn(),
    mockResume: vi.fn(),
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
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchRunsForHeadChecked: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
}));
vi.mock("../../src/services/git-worktree.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resumeTaskWorktree: mockResume,
}));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks, resetMergeBackoff } = await import("../../src/services/task-reconciler.js");
const { settleRapidRebaseExit, attemptAutoRebase } =
  await import("../../src/services/task-auto-rebase.js");
const { Session } = await import("../../src/services/pty-manager.js");
const { RAPID_EXIT_BACKOFF_MS } = await import("../../src/services/worker-rapid-exit.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { BrowserManager } = await import("../../src/services/browser-manager.js");
const { deriveWorktreePath } = await import("../../src/services/git-worktree.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

// Load the app up front: openApp() imports it lazily, and the first test
// would otherwise pay that import inside its own timeout.
await import("../../src/app.js");

// test/setup.ts gives every test file its own temp DATABASE_URL.
beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
afterAll(() => {
  closeDb();
  vi.unstubAllEnvs();
});
afterEach(async () => {
  await closeOpenApps();
  vi.restoreAllMocks();
});

const { mockPr, getTask, addSession, setupProject, insertDoneTask, rebaseTask, spawnsAs } =
  rebaseFixture({
    repo: mockResolveRepoRef,
    token: mockResolveGitHubToken,
    getPr: mockGetPullRequestByNumber,
    resume: mockResume,
  });

type Row = ReturnType<typeof getTask>;
type OneTick = {
  opts: RebaseOpts;
  /** Runs after the task is set up, before the tick. */
  before?: (app: TestApp, task: Row) => void;
  want: Partial<Record<keyof Row, unknown>>;
};

/** One tick over a `rebaseTask`, then one assertion per `want` field. */
function oneTick(title: string, slug: string, { opts, before, want }: OneTick) {
  it(title, async () => {
    const { app, task } = await rebaseTask(slug, opts);
    before?.(app, task);
    await reconcileTasks(app);
    const row = getTask(app, task.id);
    for (const [field, value] of Object.entries(want)) {
      expect(row[field as keyof Row], field).toEqual(value);
    }
  });
}

const githubDown = () => mockGetPullRequestByNumber.mockRejectedValue(new Error("github down"));

describe("a worker that exits within seconds", () => {
  it("does not spend a rebase attempt, then respawns after the backoff", async () => {
    const { app, task } = await rebaseTask("p-rapid-rebase", { ranMs: 3_000 });
    const create = vi.spyOn(lifecycle, "createSessionRecord");
    const warn = vi.spyOn(app.log, "warn");

    await reconcileTasks(app);

    let row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(0);
    expect(row.rebaseAbortedAttempts).toBe(1);
    // Kept: the worker may have finished a rebase it never pushed (#4260).
    expect(row.rebaseSpawnHeadSha).toBe("sha-head");
    expect(row.rapidExitRetryAfter!.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
    expect(create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: task.id, sessionId: row.sessionId, elapsedSeconds: 3 }),
      expect.stringContaining("exited within seconds"),
    );

    await setTask(app, task.id, { rapidExitRetryAfter: new Date(Date.now() - 1000) });
    resetMergeBackoff(task.id);
    const respawned = addSession(app, task.projectId);
    spawnsAs(create, respawned.id);
    await reconcileTasks(app);

    row = getTask(app, task.id);
    expect(create).toHaveBeenCalledTimes(1);
    expect(row.rebaseAttempts).toBe(1);
    expect(row.rebaseSpawnHeadSha).toBe("sha-head");
    expect(row.rapidExitRetryAfter).toBeNull();
  });

  it("spawns nothing on a sweep inside the backoff, and retries the rebase once it ends", async () => {
    const { app, task } = await rebaseTask("p-rapid-backoff-sweep", { ranMs: 3_000 });
    // A configured review agent must not be spawned in the backoff either.
    app.db
      .update(projects)
      .set({ defaultReviewAgent: "claude" })
      .where(eq(projects.id, task.projectId))
      .run();
    const create = vi.spyOn(lifecycle, "createSessionRecord");

    await reconcileTasks(app); // aborts the rapid-exit rebase, starts the backoff
    expect(getTask(app, task.id).rebaseAbortedAttempts).toBe(1);

    resetMergeBackoff(task.id);
    await reconcileTasks(app); // a sweep inside the backoff
    let row = getTask(app, task.id);
    expect(create).not.toHaveBeenCalled();
    expect(row.rebaseAttempts).toBe(0);
    expect(row.rebaseAbortedAttempts).toBe(1);
    expect(row.rapidExitRetryAfter).not.toBeNull();
    expect(row.reviewSessionId).toBeNull();

    await setTask(app, task.id, { rapidExitRetryAfter: new Date(Date.now() - 1000) });
    resetMergeBackoff(task.id);
    const respawned = addSession(app, task.projectId);
    spawnsAs(create, respawned.id);
    await reconcileTasks(app); // the backoff is over: the rebase is retried
    row = getTask(app, task.id);
    expect(create).toHaveBeenCalledTimes(1);
    expect(row.rebaseAttempts).toBe(1);
    expect(row.sessionId).toBe(respawned.id);
    expect(row.rapidExitRetryAfter).toBeNull();
  });

  oneTick("still counts a normal rebase session", "p-normal-rebase", {
    opts: { ranMs: 5 * 60_000 },
    want: { rebaseAttempts: 1, rebaseAbortedAttempts: 0, rebaseSpawnHeadSha: null },
  });
  oneTick("counts a quick rebase that moved the PR head", "p-quick-rebase", {
    opts: { ranMs: 3_000, headAtSpawn: "sha-before" },
    want: { rebaseAttempts: 1, rebaseAbortedAttempts: 0 },
  });
  oneTick("fails open when the PR head cannot be read", "p-unreadable-head", {
    opts: { ranMs: 3_000 },
    before: githubDown,
    want: { rebaseAttempts: 1, rebaseAbortedAttempts: 0 },
  });

  it("stops refunding at the third aborted attempt, so the normal give-up applies", async () => {
    const { app, task } = await rebaseTask("p-capped-rebase", {
      ranMs: 3_000,
      attempts: 1,
      aborted: 2,
    });
    const create = vi.spyOn(lifecycle, "createSessionRecord");
    await reconcileTasks(app);
    const row = getTask(app, task.id);
    expect(row.rebaseAbortedAttempts).toBe(3);
    expect(row.rebaseAttempts).toBe(2);
    expect(row.mergeError).toContain("gave up after 2 attempt(s)");
    expect(create).not.toHaveBeenCalled();
  });

  // The worker ran for minutes and pushed (PR head moved off the spawn head).
  describe("a rebase that landed a head main then outran", () => {
    const pushed = { ranMs: 5 * 60_000, headAtSpawn: "sha-before" };
    const clean = { mergeable: true, mergeableState: "clean" };

    oneTick(
      "refunds the attempt when GitHub reports the pushed head mergeable",
      "p-outrun-refund",
      {
        opts: pushed,
        before: () => mockPr("sha-after", clean),
        want: { rebaseAttempts: 0, rebaseOutrunCount: 1, rebaseSpawnHeadSha: null },
      },
    );
    oneTick("does not refund a head that is still conflicting", "p-outrun-dirty", {
      opts: pushed,
      before: () => mockPr("sha-after"),
      want: { rebaseAttempts: 1, rebaseOutrunCount: 0 },
    });
    oneTick("stops refunding after the fifth outrun", "p-outrun-cap", {
      opts: { ...pushed, outruns: 5 },
      before: () => mockPr("sha-after", clean),
      want: { rebaseAttempts: 1, rebaseOutrunCount: 5 },
    });

    it("does not refund while GitHub is still computing, then refunds on a clean later tick", async () => {
      const { app, task } = await rebaseTask("p-outrun-null", pushed);
      mockPr("sha-after", { mergeable: null, mergeableState: "unknown" });
      await reconcileTasks(app);
      let row = getTask(app, task.id);
      expect(row.rebaseAttempts).toBe(1);
      expect(row.rebaseOutrunCount).toBe(0);
      // Undetermined: the attempt marker survives so a later tick judges it.
      expect(row.rebaseSpawnHeadSha).toBe("sha-before");

      resetMergeBackoff(task.id);
      mockPr("sha-after", clean);
      await reconcileTasks(app);
      row = getTask(app, task.id);
      expect(row.rebaseAttempts).toBe(0);
      expect(row.rebaseOutrunCount).toBe(1);
      expect(row.rebaseSpawnHeadSha).toBeNull();
    });

    oneTick("keeps the attempt marker when the PR cannot be read", "p-outrun-unreadable", {
      opts: pushed,
      before: githubDown,
      want: { rebaseAttempts: 1, rebaseSpawnHeadSha: "sha-before" },
    });
  });

  // The worker's live info, read `ms` after its rebase was spawned.
  const infoAt =
    (ms: number, info: (t: number) => Record<string, unknown>) => (app: TestApp, task: Row) =>
      void mockSessionInfo(app, info(task.rebaseStartedAt!.getTime() + ms));
  const apiError = (t: number) => ({
    errorState: "api_error",
    errorDetail: "overloaded",
    errorAt: t,
    lastTurnEndedAt: null,
    workFinishedAt: null,
  });
  const abortedRapidly = {
    rebaseAttempts: 0,
    rebaseAbortedAttempts: 1,
    rebaseStartedAt: null,
    rapidExitRetryAfter: expect.anything(),
  };

  oneTick(
    "judges a null-workFinishedAt api_error rebase worker as a rapid exit",
    "p-rapid-rebase-api-error",
    { opts: { ranMs: 3_000 }, before: infoAt(3_000, apiError), want: abortedRapidly },
  );
  oneTick(
    "does not terminate or count a live rebase worker whose mid-loop turn ended within the window",
    "p-rebase-mid-loop-turn",
    {
      opts: { ranMs: 3_000 },
      // A machine-woken turn end: lastTurnEndedAt moves, workFinishedAt does not.
      before: infoAt(3_000, (t) => ({ lastTurnEndedAt: t, workFinishedAt: null, errorAt: null })),
      want: {
        rebaseAbortedAttempts: 0,
        rebaseAttempts: 1,
        rebaseStartedAt: expect.anything(),
        rapidExitRetryAfter: null,
      },
    },
  );
  oneTick(
    "does not count a live rebase worker with a stale non-api_error errorAt as a rapid exit",
    "p-rebase-recovered-error",
    {
      opts: { ranMs: 3_000 },
      // Production nulls errorAt together with errorState, so a bare
      // "idle + errorAt" never exists. A live worker with a non-null errorAt
      // and no api_error is a tool failure it is still working through.
      before: infoAt(2_000, (t) => ({
        errorState: "tool_failure",
        errorAt: t,
        activity: "working",
        lastTurnEndedAt: null,
        workFinishedAt: null,
      })),
      want: { rebaseAbortedAttempts: 0 },
    },
  );

  for (const [signal, info] of [
    ["lastTurnEndedAt", (t: number) => ({ lastTurnEndedAt: t, workFinishedAt: null })],
    ["errorAt", apiError],
  ] as const) {
    oneTick(
      `judges a killed rebase worker whose only end signal is ${signal} as a rapid exit`,
      `p-rapid-gone-${signal}`,
      {
        opts: { ranMs: 3_000 },
        before: (app, task) => {
          app.db
            .update(sessions)
            .set({ status: "killed" })
            .where(eq(sessions.id, task.sessionId!))
            .run();
          infoAt(3_000, info)(app, task);
        },
        want: abortedRapidly,
      },
    );
  }

  oneTick("judges a worker with no live info on a later tick", "p-rebase-no-info", {
    opts: { ranMs: 3_000 },
    before: (app) => void vi.spyOn(app.pty, "get").mockReturnValue(undefined),
    want: { rebaseAttempts: 1, rebaseAbortedAttempts: 0, rapidExitRetryAfter: null },
  });

  describe("an aborted rebase worker whose terminate failed or was skipped", () => {
    // A reviewing task with a carried approval is the only shape where
    // findRebaseBlocker consults the (dead) worker's session at all.
    async function abortedThenRetried(name: string, opts: { sessionStatus: "active" | "exited" }) {
      const { app, task } = await rebaseTask(name, { ranMs: 3_000 });
      vi.spyOn(app.pty, "get").mockRestore();
      vi.spyOn(Session.prototype, "spawn").mockResolvedValue();
      const worker = app.pty.getOrCreate({
        id: String(task.sessionId),
        command: "claude",
        cwd: "/tmp",
        cols: 80,
        rows: 24,
      });
      const endedAt = task.rebaseStartedAt!.getTime() + 3_000;
      // The api_error death: workFinishedAt stays null, so a session left in
      // the map reads as a suggestions round still in flight.
      vi.spyOn(worker, "toInfo").mockReturnValue(
        fakeInfo({ errorState: "api_error", errorDetail: "overloaded", errorAt: endedAt }) as never,
      );
      app.db
        .update(sessions)
        .set({ status: opts.sessionStatus })
        .where(eq(sessions.id, task.sessionId!))
        .run();
      await setTask(app, task.id, {
        status: "reviewing",
        completedAt: null,
        mergeRequestedAt: null,
        reviewingAt: new Date(Date.now() - 3_600_000),
        worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
        approvalCarriedAt: new Date(),
      });
      const create = vi.spyOn(lifecycle, "createSessionRecord");
      const t0 = Math.floor(Date.now() / 1000) * 1000;
      const now = vi.spyOn(Date, "now").mockReturnValue(t0);
      const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
      // The sweep's judgement of the rapid-exit worker.
      const settle = () => settleRapidRebaseExit(app, getTask(app, task.id), project);
      const retry = () => attemptAutoRebase(app, getTask(app, task.id), project, "main");
      // Just past the backoff, far inside the 30 min suggestions-round hold.
      const pastBackoff = () => {
        const respawned = addSession(app, task.projectId);
        spawnsAs(create, respawned.id);
        now.mockReturnValue(t0 + RAPID_EXIT_BACKOFF_MS + 1000);
        return respawned;
      };
      return { app, task, create, settle, retry, pastBackoff };
    }

    async function expectRetryAtBackoff(ctx: Awaited<ReturnType<typeof abortedThenRetried>>) {
      const { app, task, create, settle, retry, pastBackoff } = ctx;
      await settle();
      expect(getTask(app, task.id).rebaseAbortedAttempts).toBe(1);
      // The dead session is still in the map (terminate failed or was skipped).
      expect(app.pty.get(String(task.sessionId))).toBeDefined();
      expect(create).not.toHaveBeenCalled();

      const respawned = pastBackoff();
      await retry();
      const row = getTask(app, task.id);
      expect(create).toHaveBeenCalledTimes(1);
      expect(row.sessionId).toBe(respawned.id);
      expect(row.rebaseAttempts).toBe(1);
      expect(row.mergeError ?? "").not.toContain("suggestions round is in flight");
    }

    it("retries at the backoff when the terminate throws", async () => {
      const ctx = await abortedThenRetried("p-abort-terminate-throws", { sessionStatus: "active" });
      // A transient failure: the sweep's best-effort stop throws once, and the
      // retry's own stop of the old worker then succeeds.
      vi.spyOn(ctx.app.pty, "terminate").mockRejectedValueOnce(new Error("scope busy"));
      await expectRetryAtBackoff(ctx);
    });

    it("keeps the old worker, records the stop failure and retries on a later tick while the terminate keeps throwing", async () => {
      const ctx = await abortedThenRetried("p-abort-terminate-always", { sessionStatus: "active" });
      const { app, task, create, settle, retry, pastBackoff } = ctx;
      const terminate = vi.spyOn(app.pty, "terminate").mockRejectedValue(new Error("scope busy"));
      await settle();
      expect(getTask(app, task.id).rebaseAbortedAttempts).toBe(1);

      const respawned = pastBackoff();
      // Past the backoff the retry still cannot stop the old worker: it spawns
      // nothing and records the stop failure, leaving the stop for a later tick.
      await retry();
      expect(create).not.toHaveBeenCalled();
      // The catch path itself produced the message, not another blocker.
      expect(getTask(app, task.id).mergeError ?? "").toContain("could not be stopped");
      expect(getTask(app, task.id).rebaseAttempts).toBe(0);

      // The scope recovers: the next tick stops the old worker and respawns.
      terminate.mockResolvedValue(undefined as never);
      await retry();
      expect(create).toHaveBeenCalledTimes(1);
      expect(getTask(app, task.id).sessionId).toBe(respawned.id);
    });

    it("retries at the backoff when the session was not active, so the terminate was skipped", async () => {
      const ctx = await abortedThenRetried("p-abort-not-active", { sessionStatus: "exited" });
      const terminate = vi.spyOn(ctx.app.pty, "terminate");
      await expectRetryAtBackoff(ctx);
      expect(terminate).not.toHaveBeenCalledWith(String(ctx.task.sessionId));
    });
  });

  oneTick(
    "sets no backoff hold when the rapid-exit abort exhausts the attempts",
    "p-exhausted-no-hold",
    {
      opts: { ranMs: 3_000, attempts: 1, aborted: 2 },
      want: { rebaseAbortedAttempts: 3, rapidExitRetryAfter: null },
    },
  );
});

describe("auto-rebase spawn with an unknown outcome (#2637)", () => {
  // A done task whose PR conflicts, with no rebase attempted yet, and a
  // session row standing in for the one an unknown-outcome spawn kept.
  async function setup(name: string) {
    const { app, projectId } = await setupProject(name);
    mockGetPullRequestByNumber.mockResolvedValue(prFixture({ mergeableState: "dirty" }));
    return { app, task: insertDoneTask(app, projectId), kept: addSession(app, projectId) };
  }

  it("adopts the kept session and never spawns a second worker", async () => {
    const { app, task, kept } = await setup("p-rebase");
    const create = vi.spyOn(lifecycle, "createSessionRecord").mockResolvedValue({
      ok: false,
      reason: "outcome-unknown",
      sessionId: kept.id,
    });

    await reconcileTasks(app);

    let row = getTask(app, task.id);
    expect(row.sessionId).toBe(kept.id);
    expect(row.rebaseAttempts).toBe(1);
    expect(row.rebaseStartedAt).not.toBeNull();
    expect(row.mergeError).toContain("in progress");
    const spawnsAfterFirstTick = create.mock.calls.length;

    await reconcileTasks(app);

    row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(1);
    expect(create.mock.calls.length).toBe(spawnsAfterFirstTick);
  });

  // The rebase CAS is status-guarded; a transition that lands while the spawn is
  // in flight loses it. A clean spawn and an adopted unknown-outcome one are
  // handled alike: the session is killed, since nothing points at it.
  it.each([
    ["a clean spawn", false],
    ["an unknown-outcome spawn", true],
  ])("kills the spawned session when the rebase CAS is lost after %s", async (_n, unknown) => {
    const { app, task, kept } = await setup(`p-rebase-loss-${unknown ? "u" : "c"}`);
    const kill = vi.spyOn(lifecycle, "killSession").mockResolvedValue(null);
    vi.spyOn(lifecycle, "createSessionRecord").mockImplementation(async () => {
      // A concurrent transition out of done while the spawn is in flight.
      app.db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, task.id)).run();
      return unknown
        ? { ok: false, reason: "outcome-unknown", sessionId: kept.id }
        : ({ ok: true, row: { id: kept.id }, initialPromptApplied: true } as never);
    });

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.sessionId).toBeNull();
    expect(row.rebaseAttempts).toBe(0);
    expect(kill).toHaveBeenCalledWith(app, kept.id);
  });
});

// #2732 — the auto-rebase retry clears the previous attempt's worktree before
// resuming. That step must go through the checkout helper, so the browser
// state keyed to the (reused) path is released with it. Only the host backend
// and GitHub are faked; the browser manager is a real one on a temp dir.
describe("auto-rebase's stale worktree clear releases the checkout's browser state (#2732)", () => {
  it("deletes the stale checkout's stored state before resuming the worktree", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-rebase-"));
    const manager = new BrowserManager({ enabled: true, maxContexts: 2, dataDir });
    const cwd = "/tmp";
    const branchName = "mullion/task-x";
    const stalePath = deriveWorktreePath(cwd, branchName);
    const { app, projectId } = await setupProject("p-rebase-checkout");
    mockGetPullRequestByNumber.mockResolvedValue(
      prFixture({ headRef: branchName, mergeableState: "dirty" }),
    );
    const project = app.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
    const hostId = project.hostId ?? "local";
    insertDoneTask(app, projectId);

    // The previous attempt's browser state, keyed to the path the retry clears.
    const file = (manager as unknown as { storageStatePath(t: unknown): string }).storageStatePath({
      projectId,
      hostId,
      checkoutRoot: stalePath,
      legacy: false,
    });
    fs.writeFileSync(file, "{}");
    const forget = vi
      .spyOn(app.browser, "forgetCheckout")
      .mockImplementation((p, h, c) => manager.forgetCheckout(p, h, c));

    // The file must already be gone when the worktree is resumed.
    const existedAtResume: boolean[] = [];
    const resumeTaskWorktree = vi.fn().mockImplementation(async () => {
      existedAtResume.push(fs.existsSync(file));
      return null;
    });
    const backend = {
      removeWorktree: vi.fn().mockResolvedValue(true),
      resumeTaskWorktree,
      terminate: vi.fn().mockResolvedValue(undefined),
      resolveSessionsDir: vi.fn().mockResolvedValue(dataDir),
    };
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(
      backend as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>,
    );

    try {
      await reconcileTasks(app);

      expect(resumeTaskWorktree).toHaveBeenCalledWith(cwd, branchName);
      expect(forget).toHaveBeenCalledWith(projectId, hostId, stalePath);
      expect(fs.existsSync(file)).toBe(false);
      expect(existedAtResume).toEqual([false]);
      expect(forget.mock.invocationCallOrder[0]).toBeLessThan(
        resumeTaskWorktree.mock.invocationCallOrder[0],
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
