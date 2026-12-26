// #3175 — a remote worker whose agent restarted mid-turn is untracked there
// (liveStatus answers null). The reconciler polls and heals it through the
// agent's own RPCs instead of failing a finished worker at the budget.
import { describe, expect, it, vi } from "vitest";
import {
  reconcilerMocks,
  mockPushDeliveryFactory,
  mockHermesIntegrationFactory,
  mockHermesTaskReviewFactory,
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  mockTaskReseedFactory,
  mockHostGitFactory,
  mockGitWorktreeFactory,
  mockGithubIntegrationFactory,
  mockGithubWriteFactory,
  mockGithubFactory,
  setupReconcilerTestLifecycle,
  inertBackendMembers,
  fakeInfo,
  gitStatus,
  openApp,
} from "../helpers/task-reconciler-harness.js";
import { seedHostResponse } from "../helpers/hosts.js";

vi.mock("../../src/services/push-delivery.js", (io) => mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { pruneRemoteHealBackoff, healUntrackedRemoteSession } =
  await import("../../src/services/session-adopt-remote.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const { mockResolveHostGitStatus } = reconcilerMocks;
const MIN = 60_000;
const { REMOTE_HEAL_BACKOFF_MS } = await import("../../src/services/session-adopt-remote.js");

describe("reconcileTasks — healing an untracked remote session (#3175)", () => {
  setupReconcilerTestLifecycle("task-reconciler-remote-heal");

  /** An in_progress worker on a remote host, 3 h in (the budget is 120 min). */
  async function remoteWorker(
    backend: Record<string, unknown>,
    opts: { claimedAgoMin?: number } = {},
  ) {
    const app = await openApp();
    const projectId = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "remote-heal", cwd: "/tmp" },
      })
    ).json().id as number;
    const host = await seedHostResponse(app, {
      name: "Remote",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = host.json().id as string;
    const [session] = app.db
      .insert(sessions)
      .values({ projectId, command: "claude", hostId, status: "active" })
      .returning()
      .all();
    const claimedAt = new Date(Date.now() - (opts.claimedAgoMin ?? 180) * MIN);
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "t",
        status: "in_progress",
        sessionId: session.id,
        claimedAt,
        startedAt: claimedAt,
        budgetUsedMs: Date.now() - claimedAt.getTime(),
        worktreePath: "/remote/wt",
        branchName: "mullion/task-1",
        baseSha: "0000000",
      })
      .returning()
      .all();
    app.db
      .update(projects)
      .set({ hostCwds: JSON.stringify({ [hostId]: "/remote/proj" }) })
      .where(eq(projects.id, projectId))
      .run();
    const realResolveBackend = sessionBackendModule.resolveBackend;
    const fake = { ...inertBackendMembers(), terminate: vi.fn().mockResolvedValue(undefined) };
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((appArg, id) =>
      id === hostId
        ? ({
            ...fake,
            getRenderedScrollback: async () => "tail",
            removeWorktreeIfClean: async () => ({ removed: true }),
            ...backend,
          } as never)
        : realResolveBackend(appArg, id),
    );
    const read = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    return { app, task, session, hostId, read };
  }

  /** A finished worker's live info: its work ended after the claim. */
  const finishedInfo = () => fakeInfo({ lastTurnEndedAt: Date.now() - MIN });
  const workingInfo = () =>
    fakeInfo({ activity: "working", agentTurnInFlight: true, lastActivityAt: Date.now() });

  /** An agent whose liveStatus answers null until the session is reattached. */
  function agent(
    o: {
      liveness?: "alive" | "dead" | "unknown";
      livenessError?: Error;
      reattach?: "reattached" | "not-running" | "refused" | Error;
      afterInfo?: unknown;
    } = {},
  ) {
    let reattached = false;
    const reattachSurviving = vi.fn(async (_opts: unknown) => {
      const r = o.reattach ?? "reattached";
      if (r instanceof Error) throw r;
      reattached = r === "reattached";
      return r;
    });
    const liveness = vi.fn(async (ids: string[]) => {
      if (o.livenessError) throw o.livenessError;
      return Object.fromEntries(ids.map((i) => [i, o.liveness ?? "alive"]));
    });
    const liveStatus = vi.fn(async (ids: string[]) =>
      Object.fromEntries(ids.map((i) => [i, reattached ? (o.afterInfo ?? finishedInfo()) : null])),
    );
    return { reattachSurviving, liveness, liveStatus };
  }

  it("a finished worker is reattached and moves on instead of failing at the budget", async () => {
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("abcdef1", true));
    const spies = agent();
    const { app, read, session } = await remoteWorker(spies);
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);

    await reconcileTasks(app);

    expect(spies.liveness).toHaveBeenCalledWith([String(session.id)]);
    expect(spies.reattachSurviving).toHaveBeenCalledTimes(1);
    expect(spies.reattachSurviving.mock.calls[0][0]).toMatchObject({
      id: String(session.id),
      cwd: "/remote/proj",
      replayStopSince: expect.any(Number),
    });
    // The re-read must bypass the 1.5 s cache that still says null.
    expect(spies.liveStatus).toHaveBeenLastCalledWith(
      [String(session.id)],
      expect.any(Number),
      undefined,
      { fresh: true },
    );
    expect(read().status).toBe("reviewing");
    expect(read().failureReason).toBeNull();
  });

  it("a dead master takes today's failure path and never reattaches", async () => {
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("0000000", true));
    const spies = agent({ liveness: "dead" });
    const { app, read } = await remoteWorker(spies);
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);

    await reconcileTasks(app);

    expect(spies.reattachSurviving).not.toHaveBeenCalled();
    expect(read().status).toBe("failed");
    expect(read().failureReason).toContain("budget exceeded");
  });

  it("an agent that cannot be reached leaves the task untouched this tick", async () => {
    const spies = agent({ livenessError: new Error("connection refused") });
    const { app, read } = await remoteWorker(spies);

    await reconcileTasks(app);

    expect(spies.reattachSurviving).not.toHaveBeenCalled();
    expect(read().status).toBe("in_progress");
    expect(read().failureReason).toBeNull();
  });

  it("an unverifiable master is retried, not failed, until the budget is gone", async () => {
    const spies = agent({ liveness: "unknown" });
    const { app, read } = await remoteWorker(spies, { claimedAgoMin: 30 });

    await reconcileTasks(app);

    expect(spies.reattachSurviving).not.toHaveBeenCalled();
    expect(read().status).toBe("in_progress");
  });

  it("an agent too old to reattach leaves the task untouched before the budget", async () => {
    const spies = agent({ reattach: "refused" });
    const { app, read } = await remoteWorker(spies, { claimedAgoMin: 30 });

    await reconcileTasks(app);

    expect(spies.reattachSurviving).toHaveBeenCalledTimes(1);
    expect(read().status).toBe("in_progress");
    expect(read().failureReason).toBeNull();
  });

  it("an agent too old to reattach still fails at the budget", async () => {
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("0000000", true));
    const spies = agent({ reattach: "refused" });
    const { app, read } = await remoteWorker(spies);
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);

    await reconcileTasks(app);

    expect(read().status).toBe("failed");
    expect(read().failureReason).toContain("budget exceeded");
  });

  it("a master the agent finds dead on reattach takes the failure path without a retry", async () => {
    mockResolveHostGitStatus.mockResolvedValue(gitStatus("0000000", true));
    const spies = agent({ reattach: "not-running" });
    const { app, read } = await remoteWorker(spies);
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);

    await reconcileTasks(app);

    expect(spies.reattachSurviving).toHaveBeenCalledTimes(1);
    expect(read().status).toBe("failed");
    expect(read().failureReason).toContain("budget exceeded");
  });

  it("a worker still mid-turn after the reattach is left alone", async () => {
    const spies = agent({ afterInfo: workingInfo() });
    const { app, read } = await remoteWorker(spies, { claimedAgoMin: 30 });

    await reconcileTasks(app);

    expect(spies.reattachSurviving).toHaveBeenCalledTimes(1);
    expect(read().status).toBe("in_progress");
    expect(read().failureReason).toBeNull();
  });

  it("a second tick inside the backoff does not reattach again", async () => {
    const spies = agent({ reattach: new Error("agent restarting") });
    const { app, read } = await remoteWorker(spies);

    await reconcileTasks(app);
    await reconcileTasks(app);

    expect(spies.reattachSurviving).toHaveBeenCalledTimes(1);
    // Down is not dead: even past the budget the task is not failed for it.
    expect(read().status).toBe("in_progress");
  });

  it("asks again once the backoff has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const spies = agent({ reattach: new Error("agent restarting") });
      const { app } = await remoteWorker(spies);
      await reconcileTasks(app);
      vi.setSystemTime(Date.now() + REMOTE_HEAL_BACKOFF_MS + 1);
      await reconcileTasks(app);
      expect(spies.reattachSurviving).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets a session's backoff when its task has ended", async () => {
    const spies = agent({ reattach: new Error("agent restarting") });
    const { app, task, session, hostId } = await remoteWorker(spies);
    const [project] = app.db.select().from(projects).all();
    const heal = () =>
      healUntrackedRemoteSession(
        app,
        hostId,
        session,
        project,
        { [String(session.id)]: null },
        1000,
        spies as never,
      );

    expect(await heal()).toBe(true);
    expect(await heal()).toBe(true);
    expect(spies.reattachSurviving).toHaveBeenCalledTimes(1);

    app.db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, task.id)).run();
    pruneRemoteHealBackoff(app);

    expect(await heal()).toBe(true);
    expect(spies.reattachSurviving).toHaveBeenCalledTimes(2);
  });

  it("never touches a local session or one the host already tracks", async () => {
    const spies = agent();
    const { app, session, hostId } = await remoteWorker(spies);
    const [project] = app.db.select().from(projects).all();
    const tracked = { [String(session.id)]: finishedInfo() as never };

    expect(
      await healUntrackedRemoteSession(
        app,
        hostId,
        session,
        project,
        tracked,
        1000,
        spies as never,
      ),
    ).toBe(false);
    expect(
      await healUntrackedRemoteSession(
        app,
        "local",
        session,
        project,
        { [String(session.id)]: null },
        1000,
        spies as never,
      ),
    ).toBe(false);
    expect(spies.liveness).not.toHaveBeenCalled();
  });
});
