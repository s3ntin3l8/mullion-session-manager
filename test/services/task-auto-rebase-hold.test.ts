// attemptAutoRebase holds while another worker round or a review post is in
// flight in the task's worktree, bounded by REBASE_HOLD_MAX_MS.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import {
  closeOpenApps,
  mockChildProcessFactory,
  mockNodePtyFactory,
  mockPr,
  openApp,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";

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
vi.mock("../../src/services/git-worktree.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resumeTaskWorktree: mockResume,
}));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { attemptAutoRebase, resetRebaseHolds, REBASE_HOLD_MAX_MS } =
  await import("../../src/services/task-auto-rebase.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

// Load the app up front: openApp() imports it lazily, and the first test
// would otherwise pay that import inside its own timeout.
await import("../../src/app.js");

describe("auto-rebase hold-back", () => {
  // test/setup.ts gives every test file its own temp DATABASE_URL.
  beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
  afterAll(() => {
    closeDb();
    vi.unstubAllEnvs();
  });
  beforeEach(() => resetRebaseHolds());
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await closeOpenApps();
  });

  async function setup(name: string, taskValues: Record<string, unknown>) {
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockResume.mockResolvedValue({
      path: "/tmp/.mullion-worktrees/mullion-task-x",
      branch: "mullion/task-x",
    });
    mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ title: "fix: x", mergeable: false, mergeableState: "dirty" }),
    );
    const app = await openApp();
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
      .values({ projectId, command: "claude", cwd: "/tmp", status: "active" })
      .returning()
      .all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "conflicted",
        status: "done",
        claimedAt: new Date(),
        completedAt: new Date(),
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        mergeRequestedAt: new Date(),
        branchName: "mullion/task-x",
        agentCommand: "claude",
        sessionId: session.id,
        ...taskValues,
      } as never)
      .returning()
      .all();
    const project = app.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
    return { app, task: task as typeof tasks.$inferSelect, project };
  }
  const getTask = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const sessionStatus = (app: TestApp, id: number) =>
    app.db.select().from(sessions).where(eq(sessions.id, id)).get()!.status;
  // A worker round still in flight: its turn has not finished.
  const stillWorking = (app: TestApp) =>
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => ({ workFinishedAt: null, lastTurnEndedAt: null }),
    } as never);
  // createSessionRecord succeeds, handing back the task's own session.
  const createSucceeds = (sessionId: number | null) =>
    vi.spyOn(lifecycle, "createSessionRecord").mockResolvedValue({
      ok: true,
      row: { id: sessionId },
      initialPromptApplied: true,
    } as never);
  // Date.now() pinned at t0; pastHoldLimit() moves it past REBASE_HOLD_MAX_MS.
  function pinNow() {
    const t0 = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(t0);
    return { pastHoldLimit: () => now.mockReturnValue(t0 + REBASE_HOLD_MAX_MS + 1000) };
  }

  it("(a) holds while a carried-approval worker is still working, counting no attempt", async () => {
    const { app, task, project } = await setup("hold-carried", {
      status: "reviewing",
      approvalCarriedAt: new Date(),
    });
    stillWorking(app);
    const create = vi.spyOn(lifecycle, "createSessionRecord");
    await attemptAutoRebase(app, task, project, "main");
    expect(create).not.toHaveBeenCalled();
    expect(getTask(app, task.id).rebaseAttempts).toBe(0);
    expect(getTask(app, task.id).mergeError).toContain("a worker round is still running");
  });

  it("(a) holds a carried-approval round that ended on an api_error (null workFinishedAt) until the hold limit", async () => {
    // The round was admitted as finished through the api_error branch, which
    // stamps errorAt but never workFinishedAt, so the in-flight test
    // (`workFinishedAt === null`) keeps holding: bounded only by
    // REBASE_HOLD_MAX_MS.
    const { app, task, project } = await setup("hold-api-error", {
      status: "reviewing",
      approvalCarriedAt: new Date(),
    });
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => ({
        workFinishedAt: null,
        lastTurnEndedAt: null,
        errorState: "api_error",
        errorDetail: "overloaded",
        errorAt: Date.now(),
      }),
    } as never);
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined as never);
    const create = createSucceeds(task.sessionId);
    const { pastHoldLimit } = pinNow();
    await attemptAutoRebase(app, task, project, "main");
    expect(create).not.toHaveBeenCalled();
    expect(getTask(app, task.id).rebaseAttempts).toBe(0);
    expect(getTask(app, task.id).mergeError).toContain("a worker round is still running");
    pastHoldLimit();
    await attemptAutoRebase(app, getTask(app, task.id), project, "main");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("(a) holds a task still in progress", async () => {
    const { app, task, project } = await setup("hold-in-progress", { status: "in_progress" });
    const create = vi.spyOn(lifecycle, "createSessionRecord");
    await attemptAutoRebase(app, task, project, "main");
    expect(create).not.toHaveBeenCalled();
    expect(getTask(app, task.id).rebaseAttempts).toBe(0);
  });

  it("(b) holds while a review post is pending", async () => {
    const { app, task, project } = await setup("hold-post", { reviewPostPending: "{}" });
    const create = vi.spyOn(lifecycle, "createSessionRecord");
    await attemptAutoRebase(app, task, project, "main");
    expect(create).not.toHaveBeenCalled();
    const row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(0);
    expect(row.mergeError).toContain("review post is pending");
  });

  it("(c) proceeds after the hold limit and warns", async () => {
    const { app, task, project } = await setup("hold-expiry", { reviewPostPending: "{}" });
    const create = createSucceeds(task.sessionId);
    const warn = vi.spyOn(app.log, "warn");
    const { pastHoldLimit } = pinNow();
    await attemptAutoRebase(app, task, project, "main");
    expect(create).not.toHaveBeenCalled();
    pastHoldLimit();
    await attemptAutoRebase(app, getTask(app, task.id), project, "main");
    expect(create).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: task.id, blocker: "a review post is pending" }),
      expect.stringContaining("held back past the limit"),
    );
  });

  it("(c) terminates a still-live worker round before the expired hold removes its worktree", async () => {
    const { app, task, project } = await setup("hold-expiry-live", {
      status: "reviewing",
      approvalCarriedAt: new Date(),
    });
    stillWorking(app);
    const terminate = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined as never);
    createSucceeds(task.sessionId);
    const { pastHoldLimit } = pinNow();
    await attemptAutoRebase(app, task, project, "main");
    expect(terminate).not.toHaveBeenCalled();
    pastHoldLimit();
    await attemptAutoRebase(app, getTask(app, task.id), project, "main");
    expect(terminate).toHaveBeenCalledWith(String(task.sessionId));
    expect(sessionStatus(app, task.sessionId!)).toBe("killed");
  });

  it("(c) does not terminate a live round when no seed-capable agent is recorded", async () => {
    const { app, task, project } = await setup("hold-expiry-no-seed", {
      status: "reviewing",
      approvalCarriedAt: new Date(),
      agentCommand: "not-a-seedable-agent",
    });
    stillWorking(app);
    const terminate = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined as never);
    const { pastHoldLimit } = pinNow();
    await attemptAutoRebase(app, task, project, "main");
    pastHoldLimit();
    await attemptAutoRebase(app, getTask(app, task.id), project, "main");
    expect(terminate).not.toHaveBeenCalled();
    expect(sessionStatus(app, task.sessionId!)).toBe("active");
    expect(getTask(app, task.id).mergeError).toContain("no seed-capable agent");
  });

  it("(d) spawns as before when nothing blocks", async () => {
    const { app, task, project } = await setup("hold-none", {});
    const create = createSucceeds(task.sessionId);
    await attemptAutoRebase(app, task, project, "main");
    expect(create).toHaveBeenCalledTimes(1);
    expect(getTask(app, task.id).rebaseAttempts).toBe(1);
  });
});
