// #4610 — a session reviewer that stops on its provider's usage limit is held
// until the reset: no verdict, comment or round, one fresh review after it, and
// no other review with the same agent on the same host meanwhile. Every case
// runs through the reconciler tick. The retry rule itself is Hermes's
// (review-provider-limit.test.ts).
import { describe, it, expect, vi } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  fakeInfo,
  inertBackendMembers,
  getTask,
  openApp,
  setTask,
  writeFindings,
} from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => h.mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const backendModule = await import("../../src/services/session-backend.js");
const { projects, sessions, sessionEvents, tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

setupReconcilerTestLifecycle("task-reconciler-review-session-hold");

const HOUR = 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);

type Info = Record<string, unknown>;
const LIMITED: Info = { errorState: "api_error", errorDetail: "rate_limit" };

/** What each session's live status says; unlisted sessions are just running. */
function liveSessions(app: TestApp) {
  const infos = new Map<number, Info>();
  vi.spyOn(app.pty, "get").mockImplementation(
    (id: string) => ({ toInfo: () => fakeInfo(infos.get(Number(id))) }) as never,
  );
  return infos;
}

function addProject(app: TestApp, reviewAgent: string) {
  return app.db
    .insert(projects)
    .values({
      name: `hold-${reviewAgent}-${Math.random()}`,
      cwd: "/tmp",
      defaultReviewAgent: reviewAgent,
    })
    .returning()
    .get().id;
}

function addSession(app: TestApp, projectId: number, command: string, hostId?: string) {
  return app.db
    .insert(sessions)
    .values({ projectId, command, cwd: "/tmp", createdAt: ago(2 * HOUR), hostId })
    .returning()
    .get().id;
}

function addTask(app: TestApp, projectId: number, values: Partial<typeof tasks.$inferInsert> = {}) {
  return app.db
    .insert(tasks)
    .values({
      projectId,
      title: "held",
      body: "spec",
      status: "reviewing",
      reviewingAt: ago(2 * HOUR),
      worktreePath: "/tmp",
      ...values,
    })
    .returning()
    .get().id;
}

/** A `stop_failure` naming when the quota returns, as the host recorded it. */
let seq = 0;
function limitEvent(app: TestApp, sessionId: number, resetAt: Date | null) {
  app.db
    .insert(sessionEvents)
    .values({
      sessionId,
      kind: "stop_failure",
      seq: ++seq,
      ts: Date.now() - 60_000,
      payload: JSON.stringify({
        error: "You've hit your usage limit.",
        ...(resetAt ? { resetAt: resetAt.toISOString() } : {}),
      }),
    })
    .run();
}

/** Lets the held reset pass: the reviewer's own message now names a past time. */
async function passReset(app: TestApp, taskId: number, sessionId: number) {
  app.db.delete(sessionEvents).where(eq(sessionEvents.sessionId, sessionId)).run();
  await setTask(app, taskId, { reviewProviderResetAt: ago(HOUR) });
}

/** A task whose reviewer session stopped on a limit that lifts `resetIn` from now. */
async function limitedReview(agent = "codex", resetIn: number | null = 3 * HOUR) {
  const app = await openApp();
  const infos = liveSessions(app);
  const projectId = addProject(app, agent);
  const sessionId = addSession(app, projectId, agent);
  const taskId = addTask(app, projectId, { reviewSessionId: sessionId });
  infos.set(sessionId, LIMITED);
  limitEvent(app, sessionId, resetIn === null ? null : new Date(Date.now() + resetIn));
  return { app, infos, projectId, sessionId, taskId };
}

async function setTaskMaster(app: TestApp, taskMaster: Record<string, unknown>) {
  await app.inject({ method: "PATCH", url: "/api/settings", payload: { taskMaster } });
}

const listed = async (app: TestApp, taskId: number) =>
  (await app.inject({ method: "GET", url: "/api/tasks" }))
    .json()
    .find((t: { id: number }) => t.id === taskId);

const sessionStatus = (app: TestApp, id: number) =>
  app.db.select().from(sessions).where(eq(sessions.id, id)).get()!.status;

const reviewSessionsOf = (app: TestApp, taskId: number) =>
  app.db.select().from(sessions).where(eq(sessions.taskId, taskId)).all();

function expectHeldWithoutVerdict(row: typeof tasks.$inferSelect, sessionId: number) {
  expect(row.status).toBe("reviewing");
  expect(row.reviewSessionId).toBe(sessionId);
  expect(row.reviewProviderLimitedSessionId).toBe(sessionId);
  expect(row.lastReviewVerdict).toBeNull();
  expect(row.reviewFindings).toBeNull();
  expect(row.reviewFindingsIngestedSessionId).toBeNull();
  expect(row.reviewPostPending).toBeNull();
  expect(row.autoReturnRounds).toBe(0);
  expect(row.inconclusiveReviewRearmCount).toBe(0);
}

describe("holding a session review at the reviewer's usage limit", () => {
  it.each([
    ["codex", "Codex"],
    ["claude", "Claude Code"],
  ])("holds a local %s review past every grace window", async (agent, name) => {
    const { app, infos, sessionId, taskId } = await limitedReview(agent);

    await reconcileTasks(app);
    expectHeldWithoutVerdict(await getTask(app, taskId), sessionId);
    // The live error expires, and the durable grace stamp is long past.
    infos.delete(sessionId);
    await setTask(app, taskId, { lastRateLimitAt: ago(HOUR) });
    await reconcileTasks(app);
    expectHeldWithoutVerdict(await getTask(app, taskId), sessionId);

    expect(reconcilerMocks.mockCreatePullRequestReview).not.toHaveBeenCalled();
    expect((await listed(app, taskId)).reviewProviderLimit).toEqual({
      resetAt: (await getTask(app, taskId)).reviewProviderResetAt!.toISOString(),
      reviewer: name,
    });
  });

  it.each(["codex", "claude"])("holds a %s review that ran on a remote host", async (agent) => {
    const app = await openApp();
    const projectId = addProject(app, agent);
    const sessionId = addSession(app, projectId, agent, "remote-1");
    const taskId = addTask(app, projectId, { reviewSessionId: sessionId });
    limitEvent(app, sessionId, new Date(Date.now() + 3 * HOUR));
    const liveStatus = vi.fn().mockResolvedValue({ [sessionId]: fakeInfo(LIMITED) });
    vi.spyOn(backendModule, "resolveBackend").mockReturnValue({
      ...inertBackendMembers(),
      liveStatus,
    } as unknown as ReturnType<typeof backendModule.resolveBackend>);

    await reconcileTasks(app);
    await reconcileTasks(app);
    expectHeldWithoutVerdict(await getTask(app, taskId), sessionId);
  });

  it.each([
    ["a limit with no known reset", LIMITED, null],
    ["a reviewer that stopped for another reason", { errorState: "api_error" }, 3 * HOUR],
    ["a limit that has already reset", LIMITED, -HOUR],
  ])("leaves %s to the ordinary path", async (_name, info, resetIn) => {
    const { app, infos, sessionId, taskId } = await limitedReview("codex", resetIn);
    infos.set(sessionId, info);
    await setTaskMaster(app, { rateLimitGraceMinutes: 0 });

    await reconcileTasks(app);
    const row = await getTask(app, taskId);
    expect(row.lastReviewVerdict).toBe("inconclusive");
    expect(row.reviewProviderLimitedSessionId).toBeNull();
    await setTaskMaster(app, { rateLimitGraceMinutes: -1 });
  });

  it("starts exactly one new review after the reset, and holds that one too", async () => {
    const { app, infos, sessionId, taskId } = await limitedReview();
    await setTaskMaster(app, { reviewProviderAutoRetry: true });
    await reconcileTasks(app);
    expect(reviewSessionsOf(app, taskId)).toHaveLength(0);

    await passReset(app, taskId, sessionId);
    infos.delete(sessionId);
    await reconcileTasks(app);
    const next = (await getTask(app, taskId)).reviewSessionId!;
    expect(next).not.toBeNull();
    expect(next).not.toBe(sessionId);
    expect(sessionStatus(app, sessionId)).toBe("killed");
    await reconcileTasks(app);
    expect((await getTask(app, taskId)).reviewSessionId).toBe(next);

    infos.set(next, LIMITED);
    limitEvent(app, next, new Date(Date.now() + HOUR));
    await reconcileTasks(app);
    expectHeldWithoutVerdict(await getTask(app, taskId), next);
    await setTaskMaster(app, { reviewProviderAutoRetry: false });
  });

  it("keeps the old session when it cannot be ended, so two reviewers never share a worktree", async () => {
    const { app, sessionId, taskId } = await limitedReview();
    await setTaskMaster(app, { reviewProviderAutoRetry: true });
    await reconcileTasks(app);
    await passReset(app, taskId, sessionId);
    vi.spyOn(app.pty, "terminate").mockRejectedValue(new Error("unreachable"));

    await reconcileTasks(app);
    expect((await getTask(app, taskId)).reviewSessionId).toBe(sessionId);
    expect(sessionStatus(app, sessionId)).toBe("active");
    await setTaskMaster(app, { reviewProviderAutoRetry: false });
  });

  it("stays held after the reset with the automatic retry off", async () => {
    const { app, sessionId, taskId } = await limitedReview();
    await reconcileTasks(app);
    await passReset(app, taskId, sessionId);
    await reconcileTasks(app);
    expectHeldWithoutVerdict(await getTask(app, taskId), sessionId);
  });

  it("makes another task wait for the same agent, and starts it after the reset", async () => {
    const { app, projectId, sessionId, taskId } = await limitedReview();
    await reconcileTasks(app);
    const same = addTask(app, projectId);
    const other = addTask(app, addProject(app, "claude"));

    await reconcileTasks(app);
    expect((await getTask(app, same)).reviewSessionId).toBeNull();
    expect((await getTask(app, other)).reviewSessionId).not.toBeNull();
    expect((await listed(app, same)).reviewProviderLimit).toMatchObject({ reviewer: "Codex" });
    expect((await listed(app, same)).reviewPhase).toBeNull();

    await passReset(app, taskId, sessionId);
    await reconcileTasks(app);
    const started = await getTask(app, same);
    expect(started.reviewSessionId).not.toBeNull();
    expect(started.reviewProviderLimitedSessionId).toBeNull();
  });

  it("does not wait for a limit held on another host", async () => {
    const { app, projectId, sessionId } = await limitedReview();
    await reconcileTasks(app);
    app.db.update(sessions).set({ hostId: "remote-1" }).where(eq(sessions.id, sessionId)).run();
    const liveStatus = vi.fn().mockRejectedValue(new Error("unreachable"));
    const real = backendModule.resolveBackend;
    vi.spyOn(backendModule, "resolveBackend").mockImplementation((a, hostId) =>
      hostId === "remote-1"
        ? ({ liveStatus } as unknown as ReturnType<typeof real>)
        : real(a, hostId),
    );
    const local = addTask(app, projectId);
    await reconcileTasks(app);
    expect((await getTask(app, local)).reviewSessionId).not.toBeNull();
  });

  it("ingests findings written during the hold", async () => {
    const { app, infos, sessionId, taskId } = await limitedReview();
    await reconcileTasks(app);
    infos.set(sessionId, { lastTurnEndedAt: Date.now() });
    writeFindings(
      app,
      taskId,
      0,
      JSON.stringify({ verdict: "approved", summary: "ok", findings: [] }),
    );

    await reconcileTasks(app);
    const row = await getTask(app, taskId);
    expect(row.lastReviewVerdict).toBe("approved");
    expect(row.reviewProviderLimitedSessionId).toBeNull();
    expect((await listed(app, taskId)).reviewProviderLimit).toBeNull();
  });

  it("hands a reset beyond the park limit to a human and does not wait for it", async () => {
    const { app, sessionId, taskId } = await limitedReview("codex", 72 * HOUR);
    await setTaskMaster(app, { reviewProviderAutoRetry: true });
    await reconcileTasks(app);
    let row = await getTask(app, taskId);
    expectHeldWithoutVerdict(row, sessionId);
    expect(row.needsHumanReason).toBe("rate-limited");

    await passReset(app, taskId, sessionId);
    await reconcileTasks(app);
    row = await getTask(app, taskId);
    expect(row.reviewSessionId).toBe(sessionId);
    await setTaskMaster(app, { reviewProviderAutoRetry: false });
  });

  it("re-judges the park limit for an unchanged held and waiting review", async () => {
    const { app, projectId, taskId } = await limitedReview();
    await reconcileTasks(app);
    const waiting = addTask(app, projectId);
    await reconcileTasks(app);
    const reasons = async () => [
      (await getTask(app, taskId)).needsHumanReason,
      (await getTask(app, waiting)).needsHumanReason,
    ];
    expect(await reasons()).toEqual([null, null]);

    await setTaskMaster(app, { rateLimitMaxParkHours: 1 });
    await reconcileTasks(app);
    expect(await reasons()).toEqual(["rate-limited", "rate-limited"]);

    await setTaskMaster(app, { rateLimitMaxParkHours: 48 });
    await reconcileTasks(app);
    expect(await reasons()).toEqual([null, null]);
  });

  it("lets a human re-review a held task, also with another reviewer", async () => {
    const { app, sessionId, taskId } = await limitedReview();
    await reconcileTasks(app);
    await setTask(app, taskId, { reviewAgent: "claude" });

    const res = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/re-review` });
    expect(res.statusCode).toBe(200);
    expect(sessionStatus(app, sessionId)).toBe("killed");
    await reconcileTasks(app);
    const row = await getTask(app, taskId);
    expect(row.reviewProviderLimitedSessionId).toBeNull();
    expect(reviewSessionsOf(app, taskId).map((s) => s.id)).toEqual([row.reviewSessionId]);
  });

  it("starts a waiting task a human re-reviews, despite the held one", async () => {
    const { app, projectId } = await limitedReview();
    await reconcileTasks(app);
    const same = addTask(app, projectId);
    await reconcileTasks(app);

    const res = await app.inject({ method: "POST", url: `/api/tasks/${same}/re-review` });
    expect(res.statusCode).toBe(200);
    await reconcileTasks(app);
    expect((await getTask(app, same)).reviewSessionId).not.toBeNull();
  });
});
