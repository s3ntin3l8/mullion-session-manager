// A worker whose agent dies within seconds must not spend a rebase attempt or
// complete a suggestions round (src/services/worker-rapid-exit.ts). Its own
// file: the reconciler's test file is at its file-size ceiling.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import {
  closeOpenApps,
  fakeInfo,
  mockChildProcessFactory,
  mockNodePtyFactory,
  mockSessionInfo,
  setTask,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";
import { rebaseFixture } from "../helpers/task-rebase-fixture.js";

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
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks, resetMergeBackoff, autoReturnTask } =
  await import("../../src/services/task-reconciler.js");
const { Session } = await import("../../src/services/pty-manager.js");
const { LOCAL_HOST_ID } = await import("../../src/services/host-registry.js");
const { resolveBackend } = await import("../../src/services/session-backend.js");
const reviewSync = await import("../../src/services/task-github-sync.js");
const { RAPID_EXIT_BACKOFF_MS } = await import("../../src/services/worker-rapid-exit.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const reseedModule = await import("../../src/services/task-reseed.js");
const commitsPastBase = await import("../../src/services/commits-past-base.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { eq, ne } = await import("drizzle-orm");

// Load the app up front: openApp() imports it lazily, and the first test
// would otherwise pay that import inside its own timeout.
await import("../../src/app.js");

describe("a worker that exits within seconds", () => {
  // test/setup.ts gives every test file its own temp DATABASE_URL.
  beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
  afterAll(() => {
    closeDb();
    vi.unstubAllEnvs();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeOpenApps();
  });

  const { mockPr, getTask, addSession, setupProject, rebaseTask, spawnsAs } = rebaseFixture({
    repo: mockResolveRepoRef,
    token: mockResolveGitHubToken,
    getPr: mockGetPullRequestByNumber,
    resume: mockResume,
  });
  const reviewAgent = (app: TestApp, projectId: number, agent: string) =>
    app.db
      .update(projects)
      .set({ defaultReviewAgent: agent })
      .where(eq(projects.id, projectId))
      .run();
  const liveSession = (app: TestApp, id: number | null) =>
    app.pty.getOrCreate({ id: String(id), command: "claude", cwd: "/tmp", cols: 80, rows: 24 });

  it("spawns no reviewer during the backoff, and one once the backoff ends", async () => {
    const { app, task } = await rebaseTask("p-rapid-no-reviewer", { ranMs: 3_000 });
    const create = vi.spyOn(lifecycle, "createSessionRecord");
    reviewAgent(app, task.projectId, "claude");

    await reconcileTasks(app); // aborts the rapid-exit rebase, starts the backoff
    expect(getTask(app, task.id).rebaseStartedAt).toBeNull();
    expect(getTask(app, task.id).rapidExitRetryAfter).not.toBeNull();

    // The shape the abort leaves behind: rebaseStartedAt is null, so only the
    // backoff stamp can hold the reviewer spawn back.
    await setTask(app, task.id, {
      status: "reviewing",
      reviewingAt: new Date(Date.now() - 3_600_000), // past the CI wait
      completedAt: null,
      worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
      reviewSessionId: null,
      reviewRunId: null,
    });

    await reconcileTasks(app); // a sweep inside the backoff
    expect(create).not.toHaveBeenCalled();
    expect(getTask(app, task.id).reviewSessionId).toBeNull();
    expect(getTask(app, task.id).reviewSpawnClaimedAt).toBeNull();

    await setTask(app, task.id, { rapidExitRetryAfter: new Date(Date.now() - 1000) });
    await reconcileTasks(app); // past the backoff the held reviewer is eligible again
    expect(create).toHaveBeenCalled();
  });

  it.each(["finished", "api_error"] as const)(
    "retries a %s abort after backoff, terminating the carried reviewer without posting again",
    async (ending) => {
      const { app, task } = await rebaseTask(`p-rapid-reviewer-${ending}`, { ranMs: 3_000 });
      // Use the real manager map and termination path: a permanent get() mock
      // would falsely keep returning api_error info after the session is killed.
      vi.spyOn(app.pty, "get").mockRestore();
      vi.spyOn(Session.prototype, "spawn").mockResolvedValue();
      const worker = liveSession(app, task.sessionId);
      const endedAt = task.rebaseStartedAt!.getTime() + 3_000;
      vi.spyOn(worker, "toInfo").mockReturnValue(
        fakeInfo(
          ending === "api_error"
            ? { errorState: "api_error", errorDetail: "overloaded", errorAt: endedAt }
            : { lastTurnEndedAt: endedAt, workFinishedAt: endedAt },
        ) as never,
      );
      const reviewer = addSession(app, task.projectId);
      liveSession(app, reviewer.id);
      reviewAgent(app, task.projectId, "claude");
      await setTask(app, task.id, {
        status: "reviewing",
        completedAt: null,
        mergeRequestedAt: null,
        reviewingAt: new Date(Date.now() - 3_600_000),
        worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
        approvalCarriedAt: new Date(),
        reviewSessionId: reviewer.id,
        reviewFindingsIngestedSessionId: reviewer.id,
        lastReviewVerdict: "approved",
        lastReviewVerdictAt: new Date(),
      });
      const terminate = vi.spyOn(app.pty, "terminate");
      const post = vi.spyOn(reviewSync, "postReviewFindingsComment");
      const create = vi.spyOn(lifecycle, "createSessionRecord");
      const t0 = Math.floor(Date.now() / 1000) * 1000;
      const now = vi.spyOn(Date, "now").mockReturnValue(t0);

      await reconcileTasks(app);
      let row = getTask(app, task.id);
      expect(row.rebaseStartedAt).toBeNull();
      expect(row.rebaseAttempts).toBe(0);
      expect(row.rebaseAbortedAttempts).toBe(1);
      expect(row.rapidExitRetryAfter!.getTime()).toBe(t0 + RAPID_EXIT_BACKOFF_MS);
      expect(terminate).toHaveBeenCalledExactlyOnceWith(String(task.sessionId));
      expect(app.pty.get(String(task.sessionId))).toBeUndefined();
      expect(
        await resolveBackend(app, LOCAL_HOST_ID).liveStatus([String(task.sessionId)], 1000),
      ).toEqual({
        [String(task.sessionId)]: null,
      });
      expect(
        app.db.select().from(sessions).where(eq(sessions.id, task.sessionId!)).get()!.status,
      ).toBe("killed");
      expect(row.reviewSessionId).toBe(reviewer.id);
      expect(app.pty.get(String(reviewer.id))).toBeDefined();
      expect(create).not.toHaveBeenCalled();

      now.mockReturnValue(t0 + 2 * 60_000);
      await reconcileTasks(app);
      expect(create).not.toHaveBeenCalled();
      expect(terminate).not.toHaveBeenCalledWith(String(reviewer.id));
      expect(getTask(app, task.id).reviewSessionId).toBe(reviewer.id);

      const respawned = addSession(app, task.projectId);
      spawnsAs(create, respawned.id);
      // Ten minutes plus one second: no additional 30-minute suggestions hold.
      now.mockReturnValue(t0 + RAPID_EXIT_BACKOFF_MS + 1000);
      await reconcileTasks(app);
      row = getTask(app, task.id);
      expect(create).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledWith(String(reviewer.id));
      expect(app.pty.get(String(reviewer.id))).toBeUndefined();
      expect(app.db.select().from(sessions).where(eq(sessions.id, reviewer.id)).get()!.status).toBe(
        "killed",
      );
      expect(row.reviewSessionId).toBeNull();
      expect(row.reviewFindingsIngestedSessionId).toBeNull();
      expect(row.sessionId).toBe(respawned.id);
      expect(row.rebaseAttempts).toBe(1);
      expect(row.rebaseStartedAt).not.toBeNull();
      expect(row.rapidExitRetryAfter).toBeNull();
      await reconcileTasks(app);
      expect(post).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);
    },
  );

  // The worker ran for minutes and pushed (PR head moved off the spawn head).
  describe("a rebase that landed a head main then outran", () => {
    const pushed = { ranMs: 5 * 60_000, headAtSpawn: "sha-before" };

    it("refunds a reviewing task's finished attempt at the auto-approve tick", async () => {
      const { app, task } = await rebaseTask("p-outrun-reviewing", pushed);
      await setTask(app, task.id, {
        status: "reviewing",
        reviewingAt: new Date(),
        lastReviewVerdict: "clean",
        mergeRequestedAt: null,
      });
      mockPr("sha-after", { mergeable: true, mergeableState: "clean" });
      await reconcileTasks(app);
      const row = getTask(app, task.id);
      expect(row.rebaseAttempts).toBe(0);
      expect(row.rebaseOutrunCount).toBe(1);
      expect(row.rebaseSpawnHeadSha).toBeNull();
    });

    it("keeps the hold-back and marker on a reviewing task when the settle read is still computing", async () => {
      const { app, task } = await rebaseTask("p-outrun-reviewing-null", pushed);
      await setTask(app, task.id, {
        status: "reviewing",
        reviewingAt: new Date(),
        lastReviewVerdict: "clean",
        mergeRequestedAt: null,
        mergeError: "stale merge error",
      });
      // The DB is shared across this file: rows left by earlier tests would be
      // swept in the same tick and consume the one-shot PR read below, so the
      // settle block never ran. Leave this task as the only one.
      app.db.delete(tasks).where(ne(tasks.id, task.id)).run();
      // First read (the tick's) is clean; the settle re-read is still computing.
      mockPr("sha-after", { mergeable: null, mergeableState: "unknown" });
      const computing = await mockGetPullRequestByNumber();
      mockPr("sha-after", { mergeable: true, mergeableState: "clean" });
      const clean = await mockGetPullRequestByNumber();
      mockGetPullRequestByNumber.mockReset();
      mockGetPullRequestByNumber.mockResolvedValueOnce(clean).mockResolvedValue(computing);
      await reconcileTasks(app);
      let row = getTask(app, task.id);
      expect(row.rebaseAttempts).toBe(1);
      expect(row.rebaseSpawnHeadSha).toBe("sha-before");
      expect(row.rebaseStartedAt).not.toBeNull();
      // The settle block ran (it clears the stale merge error); only the
      // refund was withheld.
      expect(row.mergeError).toBeNull();

      mockGetPullRequestByNumber.mockReset();
      mockGetPullRequestByNumber.mockResolvedValue(clean);
      await reconcileTasks(app);
      row = getTask(app, task.id);
      expect(row.rebaseAttempts).toBe(0);
      expect(row.rebaseOutrunCount).toBe(1);
      expect(row.rebaseSpawnHeadSha).toBeNull();
    });
  });

  // A reviewing task with an approved review whose PR conflicted, and whose
  // rebase worker was spawned at `spawnedAt`.
  async function reviewingRebase(name: string, title: string, spawnedAt: Date) {
    const { app, projectId, session } = await setupProject(name);
    const reviewer = addSession(app, projectId);
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title,
        status: "reviewing",
        claimedAt: spawnedAt,
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        branchName: "mullion/task-x",
        agentCommand: "claude",
        sessionId: session.id,
        reviewSessionId: reviewer.id,
        reviewFindingsIngestedSessionId: reviewer.id,
        lastReviewVerdict: "approved",
        lastReviewVerdictAt: new Date(spawnedAt.getTime() - 60_000),
        lastReviewedHeadSha: "sha-head",
        rebaseAttempts: 1,
        rebaseStartedAt: spawnedAt,
        rebaseSpawnHeadSha: "sha-head",
      })
      .returning()
      .all();
    return { app, session, task };
  }

  // Not a rapid exit: the CI lookup on the auto-approve path fails BEFORE a
  // rebase worker's exit is judged, so the task just waits for a later tick.
  // It shares reviewingRebase() with the rapid-exit settle tests below.
  describe("a reviewing rebase worker whose auto-approve CI lookup fails", () => {
    it("waits to retry a reviewing task whose CI lookup fails", async () => {
      const { app, task } = await reviewingRebase("p-ci-lookup-fails", "ci lookup", new Date());
      mockSessionInfo(app, { workFinishedAt: null });
      mockGetPullRequestByNumber.mockRejectedValue(new Error("github down"));
      const warn = vi.spyOn(app.log, "warn");

      await reconcileTasks(app);

      expect(getTask(app, task.id).status).toBe("reviewing");
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: task.id }),
        "task reconcile: auto-approve CI lookup failed — waiting to retry",
      );
    });
  });

  it("settles a reviewing task's rapid rebase exit through auto-approve", async () => {
    const spawnedAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 10 * 60_000);
    const { app, task } = await reviewingRebase(
      "p-rapid-reviewing",
      "reviewing conflict",
      spawnedAt,
    );
    const finishedAt = spawnedAt.getTime() + 3_000;
    mockSessionInfo(app, { lastTurnEndedAt: finishedAt, workFinishedAt: finishedAt });
    const create = vi.spyOn(lifecycle, "createSessionRecord");

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(0);
    expect(row.rebaseAbortedAttempts).toBe(1);
    expect(row.rapidExitRetryAfter!.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
    expect(create).not.toHaveBeenCalled();
  });

  it("looks at a still-running rebase worker once per tick on the auto-approve path", async () => {
    const spawnedAt = new Date(Date.now() - 60_000);
    const { app, session, task } = await reviewingRebase(
      "p-settle-once",
      "running rebase",
      spawnedAt,
    );
    const get = vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => fakeInfo({ workFinishedAt: null }),
    } as never);

    await reconcileTasks(app);

    expect(getTask(app, task.id).rebaseAttempts).toBe(1);
    const workerLookups = get.mock.calls.filter((c) => String(c[0]) === String(session.id));
    expect(workerLookups).toHaveLength(1);
  });

  // A suggestions round: the approved review's nits sent back to the worker,
  // approval carried, and a worker whose turn "finished" `ranMs` after the
  // round was seeded.
  async function suggestionsTask(name: string, opts: { ranMs: number; exits?: number }) {
    const { app, projectId, session } = await setupProject(name);
    const seededAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 5 * 60_000);
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "nits",
        status: "in_progress",
        sessionId: session.id,
        claimedAt: seededAt,
        startedAt: seededAt,
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        branchName: "mullion/task-x",
        worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
        agentCommand: "claude",
        reviewSessionId: session.id,
        lastReviewVerdict: "approved-with-suggestions",
        lastReviewVerdictAt: new Date(seededAt.getTime() - 60_000),
        lastReviewedHeadSha: "sha-head",
        roundStartHeadSha: "sha-head",
        lastAutoReturnReason: "suggestions",
        approvalCarriedAt: seededAt,
        suggestionsSeedPrompt: "apply the nits",
        resumeSeedPrompt: "apply the nits",
        suggestionsRapidExits: opts.exits ?? 0,
      })
      .returning()
      .all();
    const finishedAt = seededAt.getTime() + opts.ranMs;
    mockSessionInfo(app, { lastTurnEndedAt: finishedAt, workFinishedAt: finishedAt });
    return { app, task };
  }

  it("re-seeds a suggestions worker that ended in 20 s with the head unchanged, instead of completing the round", async () => {
    const { app, task } = await suggestionsTask("p-rapid-suggestions", { ranMs: 20_000 });
    const reseed = vi.spyOn(reseedModule, "reseedTaskIfSessionExited").mockResolvedValue(true);

    await reconcileTasks(app);

    let row = getTask(app, task.id);
    expect(row.status).toBe("in_progress");
    expect(row.suggestionsRapidExits).toBe(1);
    expect(row.rapidExitRetryAfter).not.toBeNull();
    // #3809 — the round is still running: its park-resume marker stays.
    expect(row.resumeSeedPrompt).toBe("apply the nits");
    expect(reseed).not.toHaveBeenCalled();

    await setTask(app, task.id, { rapidExitRetryAfter: new Date(Date.now() - 1000) });
    resetMergeBackoff(task.id);
    await reconcileTasks(app);

    row = getTask(app, task.id);
    expect(reseed).toHaveBeenCalledTimes(1);
    expect(reseed.mock.calls[0][3]).toBe("apply the nits");
    expect(row.status).toBe("in_progress");
    expect(row.rapidExitRetryAfter).toBeNull();
    expect(row.claimedAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("judges a null-workFinishedAt api_error death by its error time, not by failing open", async () => {
    const { app, task } = await suggestionsTask("p-null-finish-suggestions", { ranMs: 20_000 });
    const errorAt = task.claimedAt!.getTime() + 20_000;
    mockSessionInfo(app, {
      errorState: "api_error",
      errorDetail: "overloaded",
      errorAt,
      workFinishedAt: null,
    });
    vi.spyOn(reseedModule, "reseedTaskIfSessionExited").mockResolvedValue(true);

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.status).toBe("in_progress");
    expect(row.suggestionsRapidExits).toBe(1);
    expect(row.rapidExitRetryAfter).not.toBeNull();
  });

  it("still completes the round for a null-workFinishedAt api_error death that ran long", async () => {
    const { app, task } = await suggestionsTask("p-null-finish-long", { ranMs: 20_000 });
    mockSessionInfo(app, {
      errorState: "api_error",
      // Not transient: a transient one is continued (task-connection-lost.ts).
      errorDetail: "billing_error",
      errorAt: task.claimedAt!.getTime() + 5 * 60_000,
      workFinishedAt: null,
    });

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.status).toBe("reviewing");
    expect(row.suggestionsRapidExits).toBe(0);
  });

  it("starts no Hermes run during the rapid-exit backoff, and one once it ends", async () => {
    mockHermesUsable.mockReturnValue(true);
    mockDispatchTaskReview.mockRejectedValue(new Error("stop after dispatch"));
    const { app, task } = await rebaseTask("p-rapid-no-hermes", { ranMs: 3_000 });
    // Mergeable: a conflicting PR is never dispatched at all (#3339), which
    // would hide the backoff this test is about.
    mockPr("sha-head", { mergeable: true, mergeableState: "clean" });
    reviewAgent(app, task.projectId, "hermes");
    await setTask(app, task.id, {
      status: "reviewing",
      reviewingAt: new Date(Date.now() - 3_600_000),
      completedAt: null,
      worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
      rebaseStartedAt: null,
      rebaseSpawnHeadSha: null,
      reviewSessionId: null,
      reviewRunId: null,
      rapidExitRetryAfter: new Date(Date.now() + 5 * 60_000),
    });

    await reconcileTasks(app);
    expect(mockDispatchTaskReview).not.toHaveBeenCalled();

    await setTask(app, task.id, { rapidExitRetryAfter: new Date(Date.now() - 1000) });
    await reconcileTasks(app);
    expect(mockDispatchTaskReview).toHaveBeenCalled();
    mockHermesUsable.mockReturnValue(false);
  });

  it("does not judge a rate-limit-grace worker with commits as a rapid exit", async () => {
    const { app, task } = await suggestionsTask("p-grace-not-rapid", { ranMs: 20_000 });
    await setTask(app, task.id, { lastRateLimitAt: new Date(task.claimedAt!.getTime() + 20_000) });
    vi.spyOn(commitsPastBase, "resolveCommitsPastBase").mockResolvedValue({
      state: "ahead",
    } as never);
    // Only the durable grace admits the task. An errorAt inside the rapid window makes sessionEndedAt(info) non-null, so
    // only the guarded endedAt keeps this from being judged a rapid exit.
    mockSessionInfo(app, {
      lastTurnEndedAt: null,
      workFinishedAt: null,
      errorState: "tool_failure",
      activity: "working",
      errorAt: task.claimedAt!.getTime() + 20_000,
    });

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.suggestionsRapidExits).toBe(0);
    expect(row.rapidExitRetryAfter).toBeNull();
    expect(row.status).toBe("reviewing");
  });

  it("leaves no backoff stamp behind a round that completes, so a following rebase is not delayed", async () => {
    const { app, task } = await suggestionsTask("p-stamp-cleared", { ranMs: 5 * 60_000 });
    // A stamp left by an earlier consumer, on a task whose round is not the
    // suggestions kind that would honour and clear it.
    await setTask(app, task.id, {
      rapidExitRetryAfter: new Date(Date.now() + 600_000),
      lastAutoReturnReason: null,
    });

    await reconcileTasks(app);

    expect(getTask(app, task.id).status).toBe("reviewing");
    expect(getTask(app, task.id).rapidExitRetryAfter).toBeNull();
    // #3809 — the ended round's park-resume marker goes with it.
    expect(getTask(app, task.id).resumeSeedPrompt).toBeNull();
  });

  it("flags a second rapid exit for a human and keeps the approval carried", async () => {
    const { app, task } = await suggestionsTask("p-rapid-suggestions-twice", {
      ranMs: 20_000,
      exits: 1,
    });
    vi.spyOn(reseedModule, "reseedTaskIfSessionExited").mockResolvedValue(true);

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.status).toBe("reviewing");
    expect(row.approvalCarriedAt).not.toBeNull();
    expect(row.needsHumanReason).toBe("no-progress");
    expect(row.autoReturnCapAnnouncedAt).not.toBeNull();
  });

  it("does not penalise a suggestions worker that moved the head quickly", async () => {
    const { app, task } = await suggestionsTask("p-quick-suggestions", { ranMs: 20_000 });
    mockPr("sha-fixed");
    const reseed = vi.spyOn(reseedModule, "reseedTaskIfSessionExited").mockResolvedValue(true);

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.status).toBe("reviewing");
    expect(row.suggestionsRapidExits).toBe(0);
    expect(row.needsHumanReason).toBeNull();
    expect(reseed).not.toHaveBeenCalled();
  });

  it("resets the rapid-exit ledger whenever autoReturnTask seeds a suggestions round", async () => {
    const { app, projectId, session } = await setupProject("p-seed-reset");
    const reseed = vi.spyOn(reseedModule, "reseedTaskIfSessionExited").mockResolvedValue(true);
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "batch",
        status: "reviewing",
        sessionId: session.id,
        prNumber: 9,
        branchName: "mullion/task-x",
        worktreePath: "/tmp/.mullion-worktrees/mullion-task-x",
        agentCommand: "claude",
        reviewSessionId: session.id,
        lastReviewVerdict: "approved-with-suggestions",
        lastReviewVerdictAt: new Date(Date.now() - 60_000),
        lastReviewedHeadSha: "sha-head",
        suggestionsSeedPrompt: "OLD round prompt",
        suggestionsRapidExits: 1,
        rapidExitRetryAfter: new Date(Date.now() + 600_000),
      })
      .returning()
      .all();
    const project = app.db.select().from(projects).where(eq(projects.id, projectId)).get()!;

    const res = await autoReturnTask(app, task, project, {
      reason: "suggestions",
      seedPrompt: "NEW comments-batch prompt",
    });

    expect(res.ok).toBe(true);
    const row = getTask(app, task.id);
    // The spell's baseline is frozen here, not left on lastReviewedHeadSha
    // for a later ingest to move.
    expect(row.roundStartHeadSha).toBe("sha-head");
    expect(row.suggestionsSeedPrompt).toBe("NEW comments-batch prompt");
    expect(row.resumeSeedPrompt).toBe("NEW comments-batch prompt");
    expect(row.suggestionsRapidExits).toBe(0);
    expect(row.rapidExitRetryAfter).toBeNull();

    // End to end: the new round's worker ends in 20 s with the head unchanged;
    // the guard re-seeds the NEW prompt, not the previous round's.
    const finishedAt = row.claimedAt!.getTime() + 20_000;
    mockSessionInfo(app, { lastTurnEndedAt: finishedAt, workFinishedAt: finishedAt });
    await reconcileTasks(app);
    expect(getTask(app, task.id).suggestionsRapidExits).toBe(1);
    await setTask(app, task.id, { rapidExitRetryAfter: new Date(Date.now() - 1000) });
    resetMergeBackoff(task.id);
    await reconcileTasks(app);
    expect(reseed).toHaveBeenCalledTimes(2);
    expect(reseed.mock.calls[1][3]).toBe("NEW comments-batch prompt");
  });
});
