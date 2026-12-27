// #4652 — a written review verdict is used when the reviewer goes quiet without
// ever reporting `finished` (broken or lost agent hooks).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  getTask,
  openApp,
  setTask,
  createSessionAndTaskWithReviewAgent,
  mockFinishedSessionIds,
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
const { QUIET_VERDICT_MS } = await import("../../src/services/task-quiet-verdict.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const APPROVED = JSON.stringify({ verdict: "approved", summary: "Fine." });
const CHANGES = JSON.stringify({
  verdict: "changes-requested",
  summary: "Fix it.",
  findings: [{ path: "a.ts", line: 1, severity: "critical", body: "Broken." }],
});
const NOTICE = "used a review verdict without a finished signal";

describe("reconcileTasks — a quiet reviewer's written verdict (#4652)", () => {
  setupReconcilerTestLifecycle("task-reconciler-quiet-verdict");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function reviewing(host: "local" | "remote") {
    const app = await openApp();
    const projectId = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "quiet", cwd: "/tmp" },
      })
    ).json().id as number;
    let hostId = "local";
    if (host === "remote") {
      const res = await seedHostResponse(app, {
        name: "Remote",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      hostId = res.json().id as string;
      app.db
        .update(projects)
        .set({ hostCwds: JSON.stringify({ [hostId]: "/remote/proj" }) })
        .where(eq(projects.id, projectId))
        .run();
    }
    const mk = () =>
      app.db
        .insert(sessions)
        .values({ projectId, command: "agy", hostId, status: "active" })
        .returning()
        .get().id;
    const workerId = mk();
    const reviewId = mk();
    const task = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "t",
        status: "reviewing",
        sessionId: workerId,
        reviewSessionId: reviewId,
        worktreePath: "/tmp",
        agentCommand: "codex",
        claimedAt: new Date(),
      })
      .returning()
      .get();

    // What the review session's host reports; a test mutates it between ticks.
    const state = {
      content: APPROVED as string | null,
      info: {
        attention: true,
        attentionKind: "silence",
        lastActivityAt: 1_000,
      } as Record<string, unknown>,
    };
    const real = sessionBackendModule.resolveBackend;
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((appArg, id) => {
      if (id !== hostId) return real(appArg, id);
      return {
        ...inertBackendMembers(),
        liveStatus: async (ids: string[]) =>
          Object.fromEntries(ids.map((i) => [i, fakeInfo(state.info)])),
        readTaskReviewFindings: async () => state.content,
        terminate: vi.fn().mockResolvedValue(undefined),
      } as never;
    });
    const warn = vi.spyOn(app.log, "warn");
    const notices = () => warn.mock.calls.filter((c) => String(c[1]).includes(NOTICE));
    const tick = async (afterMs = 0) => {
      vi.setSystemTime(Date.now() + afterMs);
      await reconcileTasks(app);
    };
    return { app, taskId: task.id, reviewId, hostId, state, notices, tick };
  }

  describe.each(["local", "remote"] as const)("on the %s host", (host) => {
    it("uses an approving verdict once, after the grace period", async () => {
      const { app, taskId, reviewId, hostId, state, notices, tick } = await reviewing(host);

      await tick();
      await tick(QUIET_VERDICT_MS - 1_000);
      expect((await getTask(app, taskId)).lastReviewVerdict).toBeNull();

      await tick(1_000);
      // The `finished` signal arrives late, after the verdict was used.
      state.info.lastTurnEndedAt = Date.now();
      await tick(QUIET_VERDICT_MS);

      const row = await getTask(app, taskId);
      expect(row.lastReviewVerdict).toBe("approved");
      expect(row.reviewFindings?.match(/Fine\./g)).toHaveLength(1);
      expect(notices()).toHaveLength(1);
      expect(notices()[0][0]).toEqual({ taskId, sessionId: reviewId, hostId, agent: "agy" });
    });

    it("returns the task to the worker on changes-requested, once", async () => {
      const { app, taskId, state, tick } = await reviewing(host);
      state.content = CHANGES;
      reconcilerMocks.mockReseedTaskIfSessionExited.mockResolvedValue(true);

      await tick();
      await tick(QUIET_VERDICT_MS);
      await tick(QUIET_VERDICT_MS);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("in_progress");
      expect(row.autoReturnRounds).toBe(1);
      expect(reconcilerMocks.mockReseedTaskIfSessionExited).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ["is busy", { activity: "working", attention: false }],
    ["has a background task behind a quiet screen", { outstandingBackgroundTasks: [{}] }],
    ["has a subagent behind a quiet screen", { subagentCount: 1 }],
    ["waits for a permission", { permissionState: "pending" }],
    ["waits for a plan decision", { planState: "pending" }],
    ["waits for an answer", { questionState: "pending" }],
  ])("does not use the verdict while the session %s", async (_name, info) => {
    const { app, taskId, state, tick } = await reviewing("local");
    Object.assign(state.info, info);

    await tick();
    await tick(QUIET_VERDICT_MS);
    await tick(QUIET_VERDICT_MS);

    expect((await getTask(app, taskId)).lastReviewVerdict).toBeNull();
  });

  it("does not use a freeform file", async () => {
    const { app, taskId, state, tick } = await reviewing("local");
    state.content = "Looks fine to me.";

    await tick();
    await tick(QUIET_VERDICT_MS);

    expect((await getTask(app, taskId)).lastReviewVerdict).toBeNull();
  });

  it("starts the wait again while output is printed or the file changes", async () => {
    const { app, taskId, state, tick } = await reviewing("remote");
    await tick();
    state.info.lastActivityAt = 2_000;
    await tick(QUIET_VERDICT_MS);
    state.content = CHANGES;
    await tick(QUIET_VERDICT_MS);
    expect((await getTask(app, taskId)).lastReviewVerdict).toBeNull();

    await tick(QUIET_VERDICT_MS);
    expect((await getTask(app, taskId)).lastReviewVerdict).toBe("changes-requested");
  });

  it("does not carry the wait over to a new review session in the same round", async () => {
    const { app, taskId, hostId, tick } = await reviewing("local");
    await tick();
    const { projectId } = await getTask(app, taskId);
    const next = app.db
      .insert(sessions)
      .values({ projectId, command: "agy", hostId, status: "active" })
      .returning()
      .get();
    await setTask(app, taskId, { reviewSessionId: next.id });

    await tick(QUIET_VERDICT_MS);

    expect((await getTask(app, taskId)).lastReviewVerdict).toBeNull();
  });

  it("reads the verdict at once, and logs nothing, after a finished signal", async () => {
    const { app, taskId, state, notices, tick } = await reviewing("local");
    state.info = { lastTurnEndedAt: Date.now() };

    await tick();

    expect((await getTask(app, taskId)).lastReviewVerdict).toBe("approved");
    expect(notices()).toHaveLength(0);
  });

  it("does not spawn a reviewer while the old findings file cannot be removed", async () => {
    const app = await openApp();
    const { taskId, sessionId } = await createSessionAndTaskWithReviewAgent(
      app,
      "in_progress",
      "codex",
    );
    await setTask(app, taskId, { agentCommand: "codex" });
    mockFinishedSessionIds(app, sessionId);
    const real = sessionBackendModule.resolveBackend;
    const remove = vi.fn().mockRejectedValue(new Error("EACCES"));
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((appArg, id) => {
      const backend = real(appArg, id);
      return new Proxy(backend, {
        get: (target, key) => {
          if (key === "deleteTaskReviewFindings") return remove;
          const value = Reflect.get(target, key) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });

    await reconcileTasks(app);

    expect(remove).toHaveBeenCalled();
    const row = await getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.reviewSessionId).toBeNull();
    expect(row.reviewSpawnClaimedAt).toBeNull();
  });
});
